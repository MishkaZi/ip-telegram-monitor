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
          { text: '🔍 Search Torrents' }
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
    } else if (text === '🔍 Search Torrents') {
      await this.handleTorrentSearchButton(msg);
    } else if (text.startsWith('/torrent ') || text.startsWith('/t ')) {
      await this.handleTorrentSearch(msg);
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

    const message = `
✅ IP Monitor Status

Current IP: \`${currentIP || 'Not yet checked'}\`
Uptime: ${uptime}
Check interval: ${checkInterval} minutes
Total IP changes: ${totalChanges}
Monitoring: Active ✓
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

    try {
      // Parse callback data
      const data = JSON.parse(query.data || '{}') as { action: string; id?: string; query?: string; page?: number };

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
