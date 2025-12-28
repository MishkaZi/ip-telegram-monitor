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

/**
 * Telegram Bot Manager Class
 */
export class TelegramService {
  private bot: TelegramBot;
  private chatId: number;
  private startTime: Date;

  constructor() {
    // Initialize the bot with your token
    // polling: false because we don't want to poll for messages yet
    this.bot = new TelegramBot(config.TELEGRAM_BOT_TOKEN, { polling: false });
    this.chatId = parseInt(config.TELEGRAM_CHAT_ID, 10);
    this.startTime = new Date();

    getLogger().info('Telegram service initialized');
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
   * Create a keyboard with buttons
   */
  private getKeyboard(): TelegramBot.ReplyKeyboardMarkup {
    return {
      keyboard: [
        [
          { text: '🌐 Current IP' },
          { text: '✅ Status' }
        ],
        [
          { text: '📊 History' },
          { text: '📋 Help' }
        ]
      ],
      resize_keyboard: true,
      is_persistent: true,
    };
  }

  /**
   * Register all command handlers
   */
  private registerCommandHandlers(): void {
    // Listen for ALL messages (buttons and commands)
    this.bot.on('message', (msg) => this.handleMessage(msg));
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
    if (text === '/start' || text === '📋 Help') {
      await this.handleStart(msg);
    } else if (text === '/ip' || text === '🌐 Current IP') {
      await this.handleGetIP(msg);
    } else if (text === '/status' || text === '✅ Status') {
      await this.handleStatus(msg);
    } else if (text.startsWith('/history') || text === '📊 History') {
      const regex = /\/history(\s+\d+)?/;
      const match = regex.exec(text);
      await this.handleHistory(msg, match);
    }
  }

  /**
   * Handle /start command
   */
  private async handleStart(msg: TelegramBot.Message): Promise<void> {
    const message = `
👋 Welcome to IP Monitor Bot!

I'll automatically notify you whenever your server's external IP address changes.

🔘 Use the buttons below to:
• 🌐 Current IP - Get your server's current IP
• ✅ Status - View monitoring status
• 📊 History - View IP change history
• 📋 Help - Show this message

The bot is actively monitoring your IP every ${config.CHECK_INTERVAL_MS / 60000} minutes.
    `.trim();

    await this.sendMessage(msg.chat.id, message, {
      reply_markup: this.getKeyboard()
    });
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
        reply_markup: this.getKeyboard()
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
      reply_markup: this.getKeyboard()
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
        { reply_markup: this.getKeyboard() }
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
      reply_markup: this.getKeyboard()
    });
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
