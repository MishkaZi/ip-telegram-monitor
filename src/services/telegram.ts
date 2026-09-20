/**
 * Telegram Bot Service
 *
 * This module handles all Telegram bot interactions:
 * - Sending notifications
 * - Handling user commands
 * - Formatting messages
 *
 * Key Concepts:
 * - Bot API: Using node-telegram-bot-api to interact with Telegram
 * - Command Handlers: Functions that respond to specific commands (/start, /ip, etc.)
 * - Retry Logic: Exponential backoff for failed message sends
 * - Message Formatting: Using Telegram's markdown for nice-looking messages
 */

import TelegramBot from 'node-telegram-bot-api';
import { config } from '../config/env';
import { getLogger } from '../utils/logger';
import { getCurrentIP as fetchCurrentIP } from './ip-checker';
import { getCurrentIP, getHistory, getHistoryCount } from './storage';
import type { QBittorrentService } from './qbittorrent';
import type { TorrentMonitorService } from './torrent-monitor';
import type { WeatherMonitorService } from './weather-monitor';
import type { TorrentSearchResult } from './torapi';
import { searchTorrents, resolveTorrentSource } from './torapi';
import { ImgenApiError, type ImgenGenerateParams, type ImgenJob, type ImgenStatus } from './imgen-client';
import { AUTO_MODEL_ID, formatStatusLine, type ImgenChatSettings, type ImgenMonitorService } from './imgen-monitor';

/** Header of the force-reply prompt; replies starting with it are image prompts. */
const IMAGE_PROMPT_HEADER = '✏️ Describe the image';

/** Every reply-keyboard label - tapping one cancels a pending image prompt. */
const MENU_BUTTONS = new Set([
  '🔍 Search Torrents', '🎨 Image', '🌤 Weather', '📊 IP Monitor',
  '🌐 Current IP', '✅ Status', '📊 History', '⬅️ Back to Main',
  '✏️ New Image', '⚙️ Image Settings', '📡 Image Server', '⚡ Wake PC',
]);

/** Max remembered image requests for inline buttons. */
const IMAGE_REQUEST_CACHE_SIZE = 50;

function chunk<T>(items: T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size));
  return rows;
}

function progressBar(percent: number): string {
  const filled = Math.round(Math.min(100, Math.max(0, percent)) / 10);
  return '▓'.repeat(filled) + '░'.repeat(10 - filled);
}

/**
 * Telegram Bot Manager Class
 */
export class TelegramService {
  private bot: TelegramBot;
  private chatId: number;
  private startTime: Date;

  // Torrent-related services (injected after construction)
  private qbittorrent?: QBittorrentService;
  private torrentMonitor?: TorrentMonitorService;

  // Weather service (injected after construction)
  private weatherMonitor?: WeatherMonitorService;

  // Search result cache for inline buttons
  // Telegram has 64-byte limit on callback_data, so we cache results with IDs
  private searchCache: Map<string, TorrentSearchResult> = new Map();
  private nextCacheId = 0;

  // Pagination state for torrent searches
  private searchPagination: Map<number, { query: string; page: number; allResults: TorrentSearchResult[] }> = new Map();

  // Image generation service (injected after construction)
  private imgenMonitor?: ImgenMonitorService;

  // Chats waiting for an image prompt after tapping "✏️ New Image"
  private pendingImagePrompt: Set<number> = new Set();

  // Recent image requests for inline buttons (callback_data is capped at 64 bytes)
  private imageRequests: Map<string, { jobId: string; params: ImgenGenerateParams; seed?: number }> = new Map();
  private nextImageRequestId = 0;

  constructor() {
    // Initialize the bot with your token
    // polling: false because we don't want to poll for messages yet
    this.bot = new TelegramBot(config.TELEGRAM_BOT_TOKEN, { polling: false });
    this.chatId = parseInt(config.TELEGRAM_CHAT_ID, 10);
    this.startTime = new Date();

    getLogger().info('Telegram service initialized');
  }

  /**
   * Set torrent-related services
   * Called from index.ts after all services are initialized
   *
   * @param qbittorrent - qBittorrent service instance
   * @param torrentMonitor - Torrent monitor service instance
   */
  setTorrentServices(qbittorrent: QBittorrentService, torrentMonitor: TorrentMonitorService): void {
    this.qbittorrent = qbittorrent;
    this.torrentMonitor = torrentMonitor;
    getLogger().info('Torrent services injected into Telegram service');
  }

  /**
   * Set the weather monitor service
   * Called from index.ts after all services are initialized
   */
  setWeatherService(weatherMonitor: WeatherMonitorService): void {
    this.weatherMonitor = weatherMonitor;
    getLogger().info('Weather service injected into Telegram service');
  }

  /**
   * Set the image generation service
   * Called from index.ts after all services are initialized
   */
  setImgenService(imgenMonitor: ImgenMonitorService): void {
    this.imgenMonitor = imgenMonitor;
    getLogger().info('Image generation service injected into Telegram service');
  }

  /**
   * Start listening for commands
   * This enables polling to receive messages from users
   */
  startListening(): void {
    this.bot.startPolling();
    this.registerCommandHandlers();
    getLogger().info('Telegram bot is now listening for commands');
  }

  /**
   * Stop the bot (for graceful shutdown)
   */
  async stop(): Promise<void> {
    getLogger().info('Stopping Telegram bot...');
    await this.bot.stopPolling();
  }

  /**
   * Create main keyboard with Torrents and IP Monitor buttons
   */
  private getKeyboard(): TelegramBot.ReplyKeyboardMarkup {
    return {
      keyboard: [
        [
          { text: '🔍 Search Torrents' },
          { text: '🎨 Image' }
        ],
        [
          { text: '🌤 Weather' },
          { text: '📊 IP Monitor' }
        ]
      ],
      resize_keyboard: true,
    };
  }

  /**
   * Create IP Monitor submenu keyboard
   */
  private getIPMonitorKeyboard(): TelegramBot.ReplyKeyboardMarkup {
    return {
      keyboard: [
        [
          { text: '🌐 Current IP' },
          { text: '✅ Status' }
        ],
        [
          { text: '📊 History' }
        ],
        [
          { text: '⬅️ Back to Main' }
        ]
      ],
      resize_keyboard: true,
    };
  }

  /**
   * Register all command handlers
   */
  private registerCommandHandlers(): void {
    // Listen for ALL messages (buttons and commands)
    this.bot.on('message', (msg) => this.handleMessage(msg));

    // Listen for inline button clicks (callback queries)
    this.bot.on('callback_query', (query) => this.handleCallbackQuery(query));
  }

  /**
   * Handle all incoming messages
   */
  private async handleMessage(msg: TelegramBot.Message): Promise<void> {
    // SECURITY: Only respond to authorized user
    if (msg.chat.id !== this.chatId) {
      getLogger().warn(`Unauthorized access attempt from chat ID: ${msg.chat.id} (${msg.from?.username || 'unknown'})`);

      // Optionally notify the unauthorized user
      await this.bot.sendMessage(
        msg.chat.id,
        '🚫 Unauthorized. This bot is private.'
      ).catch(() => {}); // Ignore errors for unauthorized users

      return; // Stop processing
    }

    const text = msg.text?.trim() || '';

    // Waiting for an image prompt (after "✏️ New Image"). Menu buttons,
    // commands and replies to other prompts cancel the wait and are handled below.
    if (this.pendingImagePrompt.has(msg.chat.id)) {
      this.pendingImagePrompt.delete(msg.chat.id);
      const replyToOtherPrompt =
        Boolean(msg.reply_to_message) && !msg.reply_to_message?.text?.startsWith(IMAGE_PROMPT_HEADER);
      if (text && !text.startsWith('/') && !MENU_BUTTONS.has(text) && !replyToOtherPrompt) {
        await this.handleImageGenerate(msg.chat.id, text);
        return;
      }
    }

    // Handle commands and button presses
    if (text === '/start') {
      await this.handleStart(msg);
    } else if (text === '📊 IP Monitor') {
      await this.handleIPMonitor(msg);
    } else if (text === '⬅️ Back to Main') {
      await this.handleBackToMain(msg);
    } else if (text === '/ip' || text === '🌐 Current IP') {
      await this.handleGetIP(msg);
    } else if (text === '/status' || text === '✅ Status') {
      await this.handleStatus(msg);
    } else if (text.startsWith('/history') || text === '📊 History') {
      const regex = /\/history(\s+\d+)?/;
      const match = regex.exec(text);
      await this.handleHistory(msg, match);
    } else if (text === '/weather' || text === '🌤 Weather') {
      await this.handleWeather(msg);
    } else if (text === '🎨 Image' || text === '/image' || text === '/img') {
      await this.handleImageMenu(msg);
    } else if (text === '✏️ New Image') {
      await this.handleNewImageButton(msg);
    } else if (text.startsWith('/img ') || text.startsWith('/image ')) {
      await this.handleImageGenerate(msg.chat.id, text.replace(/^\/(img|image)\s+/, ''));
    } else if (text === '⚙️ Image Settings' || text === '/imgset') {
      await this.handleImageSettings(msg.chat.id);
    } else if (text === '📡 Image Server' || text === '/imgstatus') {
      await this.handleImageServerStatus(msg.chat.id);
    } else if (text === '⚡ Wake PC' || text === '/wake') {
      await this.handleWakePC(msg.chat.id);
    } else if (text === '/cancel') {
      await this.sendMessage(msg.chat.id, 'Cancelled.', { reply_markup: this.getKeyboard() });
    } else if (text === '🔍 Search Torrents') {
      await this.handleTorrentSearchButton(msg);
    } else if (text.startsWith('/torrent ') || text.startsWith('/t ')) {
      await this.handleTorrentSearch(msg);
    } else if (msg.reply_to_message?.text?.startsWith(IMAGE_PROMPT_HEADER)) {
      // Reply to an image prompt (e.g. after a bot restart cleared the pending state)
      await this.handleImageGenerate(msg.chat.id, text);
    } else if (msg.reply_to_message) {
      // User replied to our force reply prompt - treat as search query
      await this.handleTorrentSearch(msg);
    } else if (text.length > 0) {
      // Unrecognized text. This happens when a client is showing a STALE reply
      // keyboard from an older bot version (e.g. a "Back" button whose label no
      // longer matches any handler) - taps used to silently do nothing, which
      // reads as "the back button doesn't work". Log the raw text so we can see
      // what was actually sent, and return the user to the main menu so they are
      // never stranded.
      getLogger().info(`Unrecognized message text (returning to main menu): ${JSON.stringify(text)}`);
      await this.handleStart(msg);
    }
  }

  /**
   * Handle /start command
   */
  private async handleStart(msg: TelegramBot.Message): Promise<void> {
    const message = `
👋 Welcome to Torrent & IP Monitor Bot!

🔍 Search and download torrents from multiple trackers
🎨 Generate images on the gaming PC (local AI)
🌤 Daily weather briefing with extreme-weather alerts
📊 Monitor your server's IP address changes

Use the buttons below to get started!
    `.trim();

    await this.sendMessage(msg.chat.id, message, {
      reply_markup: this.getKeyboard()
    });
  }

  /**
   * Handle IP Monitor button - show IP monitoring submenu
   */
  private async handleIPMonitor(msg: TelegramBot.Message): Promise<void> {
    const message = `
📊 IP Monitor

Your server's IP is being monitored every ${config.CHECK_INTERVAL_MS / 60000} minutes.
You'll receive automatic notifications when it changes.

Use the buttons below:
    `.trim();

    await this.sendMessage(msg.chat.id, message, {
      reply_markup: this.getIPMonitorKeyboard()
    });
  }

  /**
   * Handle Back to Main button
   */
  private async handleBackToMain(msg: TelegramBot.Message): Promise<void> {
    await this.handleStart(msg);
  }

  /**
   * Handle Search Torrents button - prompt user with force reply
   */
  private async handleTorrentSearchButton(msg: TelegramBot.Message): Promise<void> {
    await this.bot.sendMessage(
      msg.chat.id,
      '🔍 Enter search query:\n\nType what you want to find (movie, series, game, etc.)',
      {
        reply_markup: {
          force_reply: true,
          input_field_placeholder: 'Search query...'
        }
      }
    );
  }

  /**
   * Handle /weather command and "🌤 Weather" button - on-demand briefing
   */
  private async handleWeather(msg: TelegramBot.Message): Promise<void> {
    if (!this.weatherMonitor) {
      await this.sendMessage(
        msg.chat.id,
        '❌ Weather feature is not enabled.',
        { reply_markup: this.getKeyboard() }
      );
      return;
    }

    try {
      getLogger().info(`User ${msg.chat.id} requested weather briefing`);
      await this.sendMessage(msg.chat.id, '🌤 Fetching weather...');

      const briefing = await this.weatherMonitor.getCurrentBriefing();

      await this.sendMessage(msg.chat.id, briefing, {
        reply_markup: this.getKeyboard(),
      });
    } catch (error) {
      getLogger().error('Failed to fetch weather for /weather command', error);
      await this.sendMessage(
        msg.chat.id,
        '❌ Failed to fetch weather. Please try again later.',
        { reply_markup: this.getKeyboard() }
      );
    }
  }

  /**
   * Handle /ip command
   */
  private async handleGetIP(msg: TelegramBot.Message): Promise<void> {
    try {
      getLogger().info(`User ${msg.chat.id} requested current IP`);

      // Fetch the current IP
      const ip = await fetchCurrentIP();

      // Get the stored IP to show when it was last checked
      const storedIP = getCurrentIP();
      const isMatching = storedIP === ip;

      const message = `
🌐 Current Server IP

IP Address: \`${ip}\`
${isMatching ? '✅ Matches last known IP' : '⚠️ Different from last known IP'}

Last checked: Just now
      `.trim();

      await this.sendMessage(msg.chat.id, message, {
        parse_mode: 'Markdown',
        reply_markup: this.getIPMonitorKeyboard()
      });
    } catch (error) {
      getLogger().error('Failed to fetch IP for /ip command', error);
      await this.sendMessage(
        msg.chat.id,
        '❌ Failed to fetch current IP address. Please try again later.',
        { reply_markup: this.getKeyboard() }
      );
    }
  }

  /**
   * Handle /status command
   */
  private async handleStatus(msg: TelegramBot.Message): Promise<void> {
    const currentIP = getCurrentIP();
    const totalChanges = getHistoryCount();
    const uptime = this.getUptime();
    const checkInterval = config.CHECK_INTERVAL_MS / 60000;
    const imageLine = this.imgenMonitor?.isEnabled()
      ? `\nImage server: ${formatStatusLine(this.imgenMonitor.getCachedStatus())}`
      : '';

    const message = `
✅ IP Monitor Status

Current IP: \`${currentIP || 'Not yet checked'}\`
Uptime: ${uptime}
Check interval: ${checkInterval} minutes
Total IP changes: ${totalChanges}
Monitoring: Active ✓${imageLine}
    `.trim();

    await this.sendMessage(msg.chat.id, message, {
      parse_mode: 'Markdown',
      reply_markup: this.getIPMonitorKeyboard()
    });
  }

  /**
   * Handle /history command
   */
  private async handleHistory(
    msg: TelegramBot.Message,
    match: RegExpExecArray | null
  ): Promise<void> {
    // Parse the limit from the command (e.g., "/history 20")
    // match[1] will be the number after /history, or undefined
    const limitStr = match?.[1]?.trim();
    let limit = 10; // Default

    if (limitStr) {
      limit = Math.min(parseInt(limitStr, 10), 50); // Max 50
    }

    const history = getHistory(limit);

    if (history.length === 0) {
      await this.sendMessage(
        msg.chat.id,
        '📊 No IP changes recorded yet.\n\nI\'ll notify you when your IP changes!',
        { reply_markup: this.getIPMonitorKeyboard() }
      );
      return;
    }

    // Format history entries
    const entries = history
      .map((entry, index) => {
        const date = new Date(entry.timestamp);
        const formattedDate = date.toLocaleString('en-US', {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        });

        const arrow = entry.previousIp ? `${entry.previousIp} → ${entry.ip}` : `${entry.ip} (first)`;

        return `${index + 1}. \`${arrow}\`\n   ${formattedDate}`;
      })
      .join('\n\n');

    const totalCount = getHistoryCount();

    const message = `
📊 IP Change History (Last ${history.length})

${entries}

Total: ${totalCount} changes recorded
    `.trim();

    await this.sendMessage(msg.chat.id, message, {
      parse_mode: 'Markdown',
      reply_markup: this.getIPMonitorKeyboard()
    });
  }

  /**
   * Get provider emoji
   */
  private getProviderEmoji(provider: string): string {
    const emojis: Record<string, string> = {
      'RuTracker': '🔴',
      'Kinozal': '🎬',
      'RuTor': '🟢',
      'NoNameClub': '🔵'
    };
    return emojis[provider] || '📁';
  }

  /**
   * Handle /torrent command - search for torrents
   */
  private async handleTorrentSearch(msg: TelegramBot.Message): Promise<void> {
    const logger = getLogger();

    // Check if torrent services are available
    if (!this.qbittorrent || !this.torrentMonitor) {
      await this.sendMessage(
        msg.chat.id,
        '❌ Torrent features not configured. Check qBittorrent connection.',
        { reply_markup: this.getKeyboard() }
      );
      return;
    }

    const text = msg.text?.trim() || '';

    // Extract query from command or reply
    let query = '';
    if (text.startsWith('/torrent ')) {
      query = text.substring(9).trim();
    } else if (text.startsWith('/t ')) {
      query = text.substring(3).trim();
    } else if (msg.reply_to_message) {
      // User replied to our force reply prompt
      query = text;
    }

    // Validate query
    if (!query || query.length < 2) {
      await this.sendMessage(
        msg.chat.id,
        '❌ Search query too short. Minimum 2 characters.\n\nExample: `/t Game Title`',
        {
          parse_mode: 'Markdown',
          reply_markup: this.getKeyboard()
        }
      );
      return;
    }

    logger.info(`User ${msg.chat.id} searching torrents: ${query}`);

    try {
      // Show searching message
      await this.sendMessage(msg.chat.id, `🔍 Searching for: ${query}...`);

      // Search via TorAPI
      const results = await searchTorrents(query);

      if (results.length === 0) {
        await this.sendMessage(
          msg.chat.id,
          `❌ No torrents found for: "${query}"\n\nTry a different search term.`,
          { reply_markup: this.getKeyboard() }
        );
        return;
      }

      // Store pagination state
      this.searchPagination.set(msg.chat.id, {
        query,
        page: 0,
        allResults: results
      });

      // Display first page (10 results)
      await this.displaySearchResults(msg.chat.id, query, results, 0);

      logger.info(`Sent ${results.length} torrent results to user`);

    } catch (error) {
      logger.error('Failed to search torrents', error);
      await this.sendMessage(
        msg.chat.id,
        '❌ Search failed. TorAPI may be unavailable.\n\nMake sure TorAPI Docker container is running.',
        { reply_markup: this.getKeyboard() }
      );
    }
  }

  /**
   * Display search results with pagination
   */
  private async displaySearchResults(chatId: number, query: string, allResults: TorrentSearchResult[], page: number): Promise<void> {
    const resultsPerPage = 10;
    const startIdx = page * resultsPerPage;
    const endIdx = startIdx + resultsPerPage;
    const pageResults = allResults.slice(startIdx, endIdx);
    const hasMore = endIdx < allResults.length;

    // Reverse results so best (highest seeds) appear at bottom
    const reversedResults = [...pageResults].reverse();

    // Send each result as text message
    for (const result of reversedResults) {
      // Cache the result
      const cacheId = `t${this.nextCacheId++}`;
      this.searchCache.set(cacheId, result);

      // Get provider emoji
      const providerEmoji = this.getProviderEmoji(result.provider);

      // Format message compactly: Emoji Provider | Size | Seeds on same line, then title
      const message = `${providerEmoji} ${result.provider} | 📦 ${result.size} | 🌱 ${result.seeds} seeds\n\n${result.name}`;

      // Create inline keyboard with two buttons
      const inlineKeyboard: TelegramBot.InlineKeyboardButton[][] = [
        [
          {
            text: '⬇️ Download',
            callback_data: JSON.stringify({ action: 'dl', id: cacheId })
          },
          {
            text: '🌐 Open',
            url: result.url
          }
        ]
      ];

      // Send as text message
      await this.bot.sendMessage(
        chatId,
        message,
        {
          reply_markup: {
            inline_keyboard: inlineKeyboard
          }
        }
      );
    }

    // Cleanup old cache entries (keep the most recent 500)
    // Searches can return hundreds of results across pages, and evicting too
    // eagerly makes older Download buttons report "Result expired".
    while (this.searchCache.size > 500) {
      const firstKey = this.searchCache.keys().next().value;
      if (!firstKey) {
        break;
      }
      this.searchCache.delete(firstKey);
    }

    // Add "Load More" button if there are more results, plus main menu keyboard
    if (hasMore) {
      const loadMoreKeyboard: TelegramBot.InlineKeyboardButton[][] = [
        [
          {
            text: '📥 Load More Results',
            callback_data: JSON.stringify({ action: 'more', query, page: page + 1 })
          }
        ]
      ];

      await this.bot.sendMessage(
        chatId,
        `📊 Showing ${endIdx} of ${allResults.length} results`,
        {
          reply_markup: {
            inline_keyboard: loadMoreKeyboard
          }
        }
      );

      // Send main menu keyboard so user can navigate
      await this.bot.sendMessage(
        chatId,
        '⬇️ Use buttons below to start new search or check IP monitor:',
        {
          reply_markup: this.getKeyboard()
        }
      );
    } else {
      await this.bot.sendMessage(
        chatId,
        `✅ All ${allResults.length} results displayed\n\nUse buttons below:`,
        { reply_markup: this.getKeyboard() }
      );
    }
  }

  /**
   * Handle inline button clicks (callback queries)
   * Called when user clicks a download button
   */
  private async handleCallbackQuery(query: TelegramBot.CallbackQuery): Promise<void> {
    const logger = getLogger();

    // SECURITY: inline buttons are only honoured in the authorized chat
    if (query.message?.chat.id !== this.chatId) {
      logger.warn(`Unauthorized callback query from chat ID: ${query.message?.chat.id}`);
      await this.bot.answerCallbackQuery(query.id, { text: '🚫 Unauthorized' }).catch(() => {});
      return;
    }

    try {
      // Parse callback data
      const data = JSON.parse(query.data || '{}') as { action: string; id?: string; query?: string; page?: number };

      if (typeof data.action === 'string' && data.action.startsWith('img')) {
        await this.handleImageCallback(query, data.action, data.id);
        return;
      }

      if (data.action === 'more') {
        // Load more results
        await this.bot.answerCallbackQuery(query.id, {
          text: '📥 Loading more results...'
        });

        const pagination = this.searchPagination.get(query.message!.chat.id);
        if (pagination && data.page !== undefined) {
          await this.displaySearchResults(
            query.message!.chat.id,
            pagination.query,
            pagination.allResults,
            data.page
          );
        }
        return;
      }

      if (data.action === 'dl' && data.id) {
        const chatId = query.message!.chat.id;

        // Get torrent info from cache
        const result = this.searchCache.get(data.id);

        if (!result) {
          await this.bot.answerCallbackQuery(query.id, {
            text: '❌ Result expired. Please search again.',
            show_alert: true
          });
          return;
        }

        // A callback query can only be answered once, so this is the single ack.
        // Everything after this point reports back as a chat message instead.
        await this.bot.answerCallbackQuery(query.id, {
          text: '⏳ Adding to downloads...'
        });

        logger.info(`User downloading: ${result.name}`);

        // Resolve to a magnet or .torrent file (falls back across strategies)
        const source = await resolveTorrentSource(result);

        if (!source) {
          await this.sendMessage(
            chatId,
            `❌ Could not get a download link for:\n\n${result.name}\n\nThe ${result.provider} tracker did not return a magnet or a downloadable .torrent file. Try another result.`,
            { reply_markup: this.getKeyboard() }
          );
          logger.error(`Failed to resolve download source for ${result.provider} ID: ${result.id}`);
          return;
        }

        // Add to qBittorrent
        let hash: string;
        try {
          hash = await this.qbittorrent!.addTorrent(source);
        } catch (error) {
          logger.error('Failed to add torrent to qBittorrent', error);

          const reason = error instanceof Error ? error.message : String(error);

          await this.sendMessage(
            chatId,
            `❌ qBittorrent rejected the torrent:\n\n${result.name}\n\n${reason}`,
            { reply_markup: this.getKeyboard() }
          );
          return;
        }

        // Track torrent for completion notification
        this.torrentMonitor!.trackTorrent(hash, result.name, result.size);

        // Send confirmation
        await this.sendMessage(
          chatId,
          `✅ Added to downloads:\n\n${result.name}\nSize: ${result.size}\n\nqBittorrent is downloading...\nYou'll receive a notification when complete.`,
          { reply_markup: this.getKeyboard() }
        );

        // Cleanup cache
        this.searchCache.delete(data.id);

        logger.info(`Torrent added and tracked: ${hash}`);
      }

    } catch (error) {
      logger.error('Failed to handle callback query', error);

      // The query may already be answered; a failure here must not mask the
      // original error, so report it in the chat as well.
      try {
        await this.bot.answerCallbackQuery(query.id, {
          text: '❌ Download failed.',
          show_alert: true
        });
      } catch {
        // Query already answered or expired - nothing more to do here
      }

      if (query.message) {
        await this.sendMessage(
          query.message.chat.id,
          '❌ Download failed. Check the bot logs for details.',
          { reply_markup: this.getKeyboard() }
        );
      }
    }
  }

  /**
   * Send an IP change notification
   */
  async sendIPChange(oldIP: string | null, newIP: string): Promise<void> {
    const message = `
🔔 IP Address Changed!

Old IP: \`${oldIP || 'None'}\`
New IP: \`${newIP}\`

Detected at: ${new Date().toLocaleString()}
    `.trim();

    await this.sendMessage(this.chatId, message, {
      parse_mode: 'Markdown',
      reply_markup: this.getKeyboard()
    });
  }

  /**
   * Send a daily weather briefing (or on-demand).
   * Plain text - the message is pre-formatted by WeatherMonitorService.
   *
   * @param message - Fully formatted briefing text
   */
  async sendWeatherBriefing(message: string): Promise<void> {
    await this.sendMessage(this.chatId, message, {
      reply_markup: this.getKeyboard(),
    });
  }

  /**
   * Send torrent completion notification
   * Called by TorrentMonitorService when a download finishes
   *
   * @param name - Torrent name
   * @param size - File size (e.g., "4.5 GB")
   * @param savePath - Download location
   */
  async sendTorrentComplete(name: string, size: string, savePath: string): Promise<void> {
    const message = `
🎉 Download Complete!

${name}

Size: ${size}
Location: \`${savePath}\`

Completed at: ${new Date().toLocaleString()}
    `.trim();

    await this.sendMessage(this.chatId, message, {
      parse_mode: 'Markdown',
      reply_markup: this.getKeyboard()
    });
  }

  /**
   * Send an image server online/offline notification
   * Called by ImgenMonitorService on status transitions
   */
  async sendImgenStatus(message: string): Promise<void> {
    await this.sendMessage(this.chatId, message);
  }

  // ==================================
  // IMAGE GENERATION
  // ==================================

  /**
   * Create Image submenu keyboard
   */
  private getImageKeyboard(): TelegramBot.ReplyKeyboardMarkup {
    return {
      keyboard: [
        [{ text: '✏️ New Image' }],
        [{ text: '⚙️ Image Settings' }, { text: '📡 Image Server' }],
        [{ text: '⚡ Wake PC' }, { text: '⬅️ Back to Main' }],
      ],
      resize_keyboard: true,
    };
  }

  private async ensureImgen(chatId: number): Promise<boolean> {
    if (this.imgenMonitor?.isEnabled()) return true;
    await this.sendMessage(chatId, '❌ Image generation is not enabled (IMGEN_API_KEY is not set).', {
      reply_markup: this.getKeyboard(),
    });
    return false;
  }

  private describeImgenError(error: unknown): string {
    if (error instanceof ImgenApiError) {
      if (error.status === 404) return 'that image is no longer on the server (results are kept for 30 minutes).';
      return error.message;
    }
    return error instanceof Error ? error.message : String(error);
  }

  private rememberImageRequest(jobId: string, params: ImgenGenerateParams, seed?: number): string {
    const token = (this.nextImageRequestId++).toString(36);
    this.imageRequests.set(token, { jobId, params, seed });
    if (this.imageRequests.size > IMAGE_REQUEST_CACHE_SIZE) {
      const oldest = this.imageRequests.keys().next().value;
      if (oldest !== undefined) this.imageRequests.delete(oldest);
    }
    return token;
  }

  /**
   * Handle "🎨 Image" button - show image submenu with server status
   */
  private async handleImageMenu(msg: TelegramBot.Message): Promise<void> {
    if (!(await this.ensureImgen(msg.chat.id))) return;

    const imgen = this.imgenMonitor!;
    const status = await imgen.getStatus().catch(() => null);
    const settings = imgen.getSettings(msg.chat.id);

    const message = [
      '🎨 Image Generation',
      '',
      `Server: ${formatStatusLine(status)}`,
      `Settings: ${imgen.describeSettings(settings, status)}`,
      '',
      'Tap ✏️ New Image, or send /img <prompt> anytime.',
    ].join('\n');

    await this.sendMessage(msg.chat.id, message, { reply_markup: this.getImageKeyboard() });
  }

  /**
   * Handle "✏️ New Image" button - ask for the prompt with force reply
   */
  private async handleNewImageButton(msg: TelegramBot.Message): Promise<void> {
    if (!(await this.ensureImgen(msg.chat.id))) return;

    this.pendingImagePrompt.add(msg.chat.id);
    const status = this.imgenMonitor!.getCachedStatus();
    const offlineNote =
      !status || !status.online ? `\n\n⚠️ ${formatStatusLine(status)} - generation will fail until it is back.` : '';

    await this.bot.sendMessage(
      msg.chat.id,
      `${IMAGE_PROMPT_HEADER}:\n\nWrite what you want to see. /cancel to abort.${offlineNote}`,
      {
        reply_markup: {
          force_reply: true,
          input_field_placeholder: 'A red fox in a snowy forest…',
        },
      }
    );
  }

  private async sendImageOffline(chatId: number, status: ImgenStatus | null): Promise<void> {
    const lines = ['🔴 Image server is offline', formatStatusLine(status)];
    if (status?.pcState === 'comfy-down') lines.push('', 'The PC is on but ComfyUI is not running.');

    const canWake = Boolean(status?.wakeConfigured) && status?.pcState !== 'comfy-down';
    await this.sendMessage(chatId, lines.join('\n'), {
      reply_markup: canWake
        ? { inline_keyboard: [[{ text: '⚡ Wake PC', callback_data: JSON.stringify({ action: 'imgWake' }) }]] }
        : this.getImageKeyboard(),
    });
  }

  private formatImageProgress(job: ImgenJob): string {
    const p = job.params;
    const details = `${p.width}×${p.height}${p.batch > 1 ? ` ×${p.batch}` : ''} · ${p.model}`;

    if (job.status === 'held') {
      return `🎮 Waiting - the PC is busy gaming.\nThe image starts automatically when the game closes.\n${details}`;
    }
    if (job.status === 'writing') {
      return `✍️ Understanding your idea and writing a detailed prompt…\n${details}`;
    }
    const attempt = job.review && job.review.round > 1 ? ` (attempt ${job.review.round}/${job.review.maxRounds})` : '';
    if (job.status === 'checking') {
      return `🔍 Inspecting the result${attempt}…\n${details}`;
    }
    if (job.progress && attempt) {
      const fixing = job.review?.notes.length ? `\n🔧 Fixing: ${job.review.notes.join(' · ').slice(0, 300)}` : '';
      return `🎨 Redrawing${attempt} ${progressBar(job.progress.percent)} ${job.progress.percent}%\nstep ${job.progress.value}/${job.progress.max} · ${details}${fixing}`;
    }
    if (job.status === 'queued') {
      return `🕒 Queued${job.queuePosition ? ` · position ${job.queuePosition}` : ''}…\n${details}`;
    }
    if (job.progress) {
      return `🎨 Generating ${progressBar(job.progress.percent)} ${job.progress.percent}%\nstep ${job.progress.value}/${job.progress.max} · ${details}`;
    }
    return `🎨 Starting…\n${details}`;
  }

  private formatImageCaption(job: ImgenJob): string {
    const p = job.params;
    const seconds = job.durationMs ? ` · ${(job.durationMs / 1000).toFixed(1)}s` : '';
    const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
    const meta = `${p.model} · ${p.width}×${p.height} · seed ${p.seed}${seconds}`;
    if (job.aiWritten && job.originalPrompt) {
      // Telegram captions are limited to 1024 characters
      const check =
        job.review?.verdict === 'passed'
          ? ` · ✅ checked${job.review.round > 1 ? ` (${job.review.round} attempts)` : ''}`
          : job.review?.verdict === 'best-effort'
            ? ` · ⚠️ best of ${job.review.round} attempts`
            : '';
      return `✨ ${cut(p.prompt, 600)}\n\n💡 ${cut(job.originalPrompt, 180)}\n${meta}${check}`;
    }
    return `${cut(p.prompt, 800)}\n\n${meta}`;
  }

  /**
   * Generate image(s) for a prompt using this chat's settings, show live
   * progress, then send the results as photos.
   *
   * @param repeat - Previous request to run again with a new seed ("🔁 Again")
   */
  private async handleImageGenerate(chatId: number, prompt: string, repeat?: ImgenGenerateParams): Promise<void> {
    if (!(await this.ensureImgen(chatId))) return;

    const logger = getLogger();
    const imgen = this.imgenMonitor!;
    let progressMessageId: number | undefined;

    try {
      let params: ImgenGenerateParams;
      if (repeat) {
        params = { ...repeat, seed: -1 };
      } else {
        if (!prompt.trim()) {
          await this.sendMessage(chatId, '✏️ The prompt is empty - send some text.', {
            reply_markup: this.getImageKeyboard(),
          });
          return;
        }
        const status = await imgen.getStatus(true);
        if (!status.online) {
          await this.sendImageOffline(chatId, status);
          return;
        }
        params = imgen.buildRequest(chatId, prompt.trim(), status);
      }

      logger.info(`Image generation requested (${params.model}, ${params.width}x${params.height} x${params.batch})`);

      let job: ImgenJob;
      try {
        job = await imgen.generate(params);
      } catch (error) {
        if (error instanceof ImgenApiError && error.status === 503) {
          await this.sendImageOffline(chatId, await imgen.getStatus(true).catch(() => null));
          return;
        }
        throw error;
      }

      const token = this.rememberImageRequest(job.id, params);
      const cancelKeyboard: TelegramBot.InlineKeyboardMarkup = {
        inline_keyboard: [[{ text: '❌ Cancel', callback_data: JSON.stringify({ action: 'imgCancel', id: token }) }]],
      };

      const progress = await this.bot.sendMessage(chatId, this.formatImageProgress(job), { reply_markup: cancelKeyboard });
      progressMessageId = progress.message_id;
      await this.bot.sendChatAction(chatId, 'upload_photo').catch(() => {});

      // Telegram rate-limits edits, so update at most every 3 seconds
      let lastText = '';
      let lastEditAt = 0;
      let lastActionAt = Date.now();
      const final = await imgen.waitForJob(job.id, async (update) => {
        const now = Date.now();
        const text = this.formatImageProgress(update);
        if (text !== lastText && now - lastEditAt >= 3000) {
          lastText = text;
          lastEditAt = now;
          await this.bot
            .editMessageText(text, { chat_id: chatId, message_id: progressMessageId, reply_markup: cancelKeyboard })
            .catch(() => {});
        }
        if (now - lastActionAt > 4500) {
          lastActionAt = now;
          await this.bot.sendChatAction(chatId, 'upload_photo').catch(() => {});
        }
      });

      if (final.status !== 'done') {
        const reason =
          final.status === 'cancelled'
            ? '🚫 Cancelled.'
            : final.status === 'expired'
              ? '⏳ The PC stayed busy for too long and the request expired. Send it again when the game is over.'
              : `❌ Generation failed: ${final.error ?? 'unknown error'}`;
        await this.bot.editMessageText(reason, { chat_id: chatId, message_id: progressMessageId }).catch(() => {});
        return;
      }

      // "🔁 Again" reuses the AI-written prompt and chosen model instead of rewriting it
      const againParams: ImgenGenerateParams = final.aiWritten
        ? { model: final.params.model, prompt: final.params.prompt, width: final.params.width, height: final.params.height, batch: final.params.batch }
        : params;
      this.imageRequests.set(token, { jobId: final.id, params: againParams, seed: final.params.seed });
      await this.bot.deleteMessage(chatId, progressMessageId).catch(() => {});
      progressMessageId = undefined;

      for (let i = 0; i < final.images; i++) {
        const image = await imgen.fetchImage(final.id, i, 'jpg');
        const isLast = i === final.images - 1;

        const buttons: TelegramBot.InlineKeyboardButton[] = [
          {
            text: final.images > 1 ? `📄 PNG ${i + 1}` : '📄 PNG',
            callback_data: JSON.stringify({ action: 'imgPng', id: `${token}.${i}` }),
          },
        ];
        if (isLast) {
          buttons.unshift({ text: '🔁 Again', callback_data: JSON.stringify({ action: 'imgAgain', id: token }) });
        }

        await this.sendPhoto(
          chatId,
          image,
          { caption: isLast ? this.formatImageCaption(final) : undefined, reply_markup: { inline_keyboard: [buttons] } },
          { filename: `imgen-${final.params.seed}-${i + 1}.jpg`, contentType: 'image/jpeg' }
        );
      }

      logger.info(`Image generation delivered (${final.images} image(s) in ${final.durationMs ?? '?'} ms)`);
    } catch (error) {
      logger.error('Image generation failed', error);
      const text = `❌ Image generation failed: ${this.describeImgenError(error)}`;
      if (progressMessageId !== undefined) {
        await this.bot.editMessageText(text, { chat_id: chatId, message_id: progressMessageId }).catch(() => {});
      } else {
        await this.sendMessage(chatId, text, { reply_markup: this.getImageKeyboard() }).catch(() => {});
      }
    }
  }

  /**
   * Handle "📡 Image Server" button - detailed status
   */
  private async handleImageServerStatus(chatId: number): Promise<void> {
    if (!(await this.ensureImgen(chatId))) return;

    try {
      const status = await this.imgenMonitor!.getStatus(true);
      const lines = ['📡 Image Server', '', formatStatusLine(status)];

      if (status.online && status.gpu) {
        const used = (status.gpu.vramTotal - status.gpu.vramFree) / 1024 ** 3;
        lines.push(`VRAM: ${used.toFixed(1)} / ${(status.gpu.vramTotal / 1024 ** 3).toFixed(1)} GB`);
      }
      if (status.online) {
        lines.push('', 'Models:');
        for (const m of status.models) {
          lines.push(`${m.installed ? '✅' : '⚠️'} ${m.name}${m.installed ? '' : ' (missing files)'}`);
        }
      }

      const canWake = !status.online && status.wakeConfigured && status.pcState !== 'comfy-down';
      await this.sendMessage(chatId, lines.join('\n'), {
        reply_markup: canWake
          ? { inline_keyboard: [[{ text: '⚡ Wake PC', callback_data: JSON.stringify({ action: 'imgWake' }) }]] }
          : this.getImageKeyboard(),
      });
    } catch (error) {
      getLogger().error('Failed to fetch image server status', error);
      await this.sendMessage(chatId, `❌ ${this.describeImgenError(error)}`, { reply_markup: this.getImageKeyboard() });
    }
  }

  /**
   * Handle "⚡ Wake PC" button - send Wake-on-LAN via ImGen
   */
  private async handleWakePC(chatId: number): Promise<void> {
    if (!(await this.ensureImgen(chatId))) return;

    try {
      const result = await this.imgenMonitor!.wake();
      const text = result.alreadyOnline
        ? '🟢 The image server is already online.'
        : "⚡ Wake-on-LAN packet sent.\n\nThe PC should be ready in 1-2 minutes - I'll message you when the image server is online.";
      await this.sendMessage(chatId, text, { reply_markup: this.getImageKeyboard() });
    } catch (error) {
      getLogger().error('Wake PC failed', error);
      await this.sendMessage(chatId, `❌ Wake failed: ${this.describeImgenError(error)}`, {
        reply_markup: this.getImageKeyboard(),
      });
    }
  }

  /**
   * Show (or re-render) the inline settings picker
   *
   * @param editMessageId - Edit this message instead of sending a new one
   */
  private async handleImageSettings(chatId: number, editMessageId?: number): Promise<void> {
    if (!(await this.ensureImgen(chatId))) return;

    const imgen = this.imgenMonitor!;
    const status = await imgen.getStatus().catch(() => null);
    const settings = imgen.getSettings(chatId);
    const model = imgen.pickModel(settings, status);

    const button = (label: string, active: boolean, id: string): TelegramBot.InlineKeyboardButton => ({
      text: active ? `✅ ${label}` : label,
      callback_data: JSON.stringify({ action: 'imgSet', id }),
    });

    const rows: TelegramBot.InlineKeyboardButton[][] = [];
    const writer = Boolean(status?.promptWriter?.configured);
    if (writer) rows.push([button('✨ Auto (AI picks the model)', model?.id === AUTO_MODEL_ID, 'm-')]);
    (status?.models ?? []).forEach((m, i) => {
      rows.push([button(`${m.name}${m.installed || !status?.online ? '' : ' ⚠️'}`, m.id === model?.id, `m${i}`)]);
    });
    rows.push(...chunk(imgen.sizesFor(model).map((s, i) => button(s.label, s.label === settings.aspect, `a${i}`)), 4));
    const maxBatch = status?.limits.maxBatch ?? 4;
    rows.push(Array.from({ length: maxBatch }, (_, i) => button(`×${i + 1}`, settings.count === i + 1, `c${i + 1}`)));
    if (writer && model?.id !== AUTO_MODEL_ID) {
      rows.push([button(`✍️ AI prompt writer: ${settings.aiWrite !== false ? 'ON' : 'OFF'}`, false, 'w')]);
    }
    rows.push(
      ...chunk(
        [
          button('No style', !settings.style, 's-'),
          ...(status?.stylePresets ?? []).map((s, i) => button(s.name, s.id === settings.style, `s${i}`)),
        ],
        3
      )
    );

    const text = [
      '⚙️ Image Settings',
      '',
      imgen.describeSettings(settings, status),
      '',
      status ? 'Tap to change (model · aspect · count · style):' : '⚠️ ImGen app unreachable - showing defaults.',
    ].join('\n');

    if (editMessageId !== undefined) {
      await this.bot
        .editMessageText(text, { chat_id: chatId, message_id: editMessageId, reply_markup: { inline_keyboard: rows } })
        .catch(() => {});
    } else {
      await this.sendMessage(chatId, text, { reply_markup: { inline_keyboard: rows } });
    }
  }

  /**
   * Handle inline buttons of the image feature
   */
  private async handleImageCallback(query: TelegramBot.CallbackQuery, action: string, id?: string): Promise<void> {
    const chatId = query.message!.chat.id;
    const logger = getLogger();

    try {
      if (!this.imgenMonitor?.isEnabled()) {
        await this.bot.answerCallbackQuery(query.id, { text: 'Image generation is disabled' });
        return;
      }
      const imgen = this.imgenMonitor;

      switch (action) {
        case 'imgWake': {
          await this.bot.answerCallbackQuery(query.id, { text: '⚡ Sending wake packet…' });
          await this.handleWakePC(chatId);
          return;
        }

        case 'imgSet': {
          const status = await imgen.getStatus().catch(() => null);
          const settings = imgen.getSettings(chatId);
          const kind = id?.charAt(0);
          const rest = id?.slice(1) ?? '';
          let patch: Partial<ImgenChatSettings> | null = null;

          if (kind === 'm' && rest === '-') {
            patch = { model: AUTO_MODEL_ID };
          } else if (kind === 'w') {
            patch = { aiWrite: settings.aiWrite === false };
          } else if (kind === 'm') {
            const m = status?.models[Number(rest)];
            if (m) patch = { model: m.id };
          } else if (kind === 'a') {
            const s = imgen.sizesFor(imgen.pickModel(settings, status))[Number(rest)];
            if (s) patch = { aspect: s.label };
          } else if (kind === 'c') {
            const n = Number(rest);
            if (n >= 1 && n <= (status?.limits.maxBatch ?? 4)) patch = { count: n };
          } else if (kind === 's') {
            const style = status?.stylePresets[Number(rest)];
            if (rest === '-') patch = { style: undefined };
            else if (style) patch = { style: style.id };
          }

          if (!patch) {
            await this.bot.answerCallbackQuery(query.id, { text: '⚠️ Option no longer available' });
            return;
          }
          imgen.updateSettings(chatId, patch);
          await this.bot.answerCallbackQuery(query.id, { text: '✅ Saved' });
          await this.handleImageSettings(chatId, query.message!.message_id);
          return;
        }

        case 'imgCancel': {
          const entry = id ? this.imageRequests.get(id) : undefined;
          if (!entry) {
            await this.bot.answerCallbackQuery(query.id, { text: 'This job is no longer tracked' });
            return;
          }
          await imgen.cancelJob(entry.jobId);
          await this.bot.answerCallbackQuery(query.id, { text: '🚫 Cancelling…' });
          return;
        }

        case 'imgAgain': {
          const entry = id ? this.imageRequests.get(id) : undefined;
          if (!entry) {
            await this.bot.answerCallbackQuery(query.id, { text: 'Expired - send a new prompt', show_alert: true });
            return;
          }
          await this.bot.answerCallbackQuery(query.id, { text: '🔁 Generating again…' });
          await this.handleImageGenerate(chatId, entry.params.prompt, entry.params);
          return;
        }

        case 'imgPng': {
          const [token, index] = (id ?? '').split('.');
          const entry = token ? this.imageRequests.get(token) : undefined;
          if (!entry) {
            await this.bot.answerCallbackQuery(query.id, { text: 'Expired - generate again', show_alert: true });
            return;
          }
          await this.bot.answerCallbackQuery(query.id, { text: '📄 Preparing PNG…' });
          await this.bot.sendChatAction(chatId, 'upload_document').catch(() => {});
          const png = await imgen.fetchImage(entry.jobId, Number(index ?? 0), 'png');
          await this.sendDocument(chatId, png, {}, {
            filename: `imgen-${entry.seed ?? entry.jobId.slice(0, 8)}-${Number(index ?? 0) + 1}.png`,
            contentType: 'image/png',
          });
          return;
        }

        default:
          await this.bot.answerCallbackQuery(query.id);
      }
    } catch (error) {
      logger.error(`Image callback "${action}" failed`, error);
      await this.bot.answerCallbackQuery(query.id, { text: '❌ Failed' }).catch(() => {});
      await this.sendMessage(chatId, `❌ ${this.describeImgenError(error)}`).catch(() => {});
    }
  }

  /**
   * Send a photo with retry logic (same backoff as sendMessage)
   */
  private async sendPhoto(
    chatId: number,
    photo: Buffer,
    options: TelegramBot.SendPhotoOptions,
    fileOptions: TelegramBot.FileOptions
  ): Promise<void> {
    await this.withSendRetry('photo', () => this.bot.sendPhoto(chatId, photo, options, fileOptions));
  }

  /**
   * Send a document with retry logic (same backoff as sendMessage)
   */
  private async sendDocument(
    chatId: number,
    document: Buffer,
    options: TelegramBot.SendDocumentOptions,
    fileOptions: TelegramBot.FileOptions
  ): Promise<void> {
    await this.withSendRetry('document', () => this.bot.sendDocument(chatId, document, options, fileOptions));
  }

  private async withSendRetry(label: string, send: () => Promise<unknown>): Promise<void> {
    const maxRetries = 3;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        await send();
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        getLogger().warn(`Failed to send ${label} (attempt ${attempt}/${maxRetries})`, error);
        if (attempt < maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, Math.pow(2, attempt - 1) * 1000));
        }
      }
    }

    throw lastError;
  }

  /**
   * Send a message with retry logic
   */
  private async sendMessage(
    chatId: number,
    text: string,
    options?: TelegramBot.SendMessageOptions
  ): Promise<void> {
    const maxRetries = 3;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        await this.bot.sendMessage(chatId, text, options);
        getLogger().info(`Message sent successfully to chat ${chatId}`);
        return; // Success!
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        getLogger().warn(`Failed to send message (attempt ${attempt}/${maxRetries})`, error);

        // Exponential backoff: 1s, 2s, 4s
        if (attempt < maxRetries) {
          const delay = Math.pow(2, attempt - 1) * 1000;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }

    // All retries failed
    getLogger().error('Failed to send Telegram message after all retries', lastError);
    throw lastError;
  }

  /**
   * Get uptime as a human-readable string
   */
  private getUptime(): string {
    const now = new Date();
    const diff = now.getTime() - this.startTime.getTime();

    const days = Math.floor(diff / (1000 * 60 * 60 * 24));
    const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));

    if (days > 0) {
      return `${days}d ${hours}h ${minutes}m`;
    } else if (hours > 0) {
      return `${hours}h ${minutes}m`;
    } else {
      return `${minutes}m`;
    }
  }
}
