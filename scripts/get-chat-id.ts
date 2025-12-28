/**
 * Get Telegram Chat ID Helper Script
 *
 * This script helps you find your Telegram chat ID, which is needed
 * for the bot to send you messages.
 *
 * How to use:
 * 1. Run: npm run get-chat-id
 * 2. Send /start to your bot on Telegram
 * 3. The script will display your chat ID
 * 4. Copy the chat ID to your .env file
 */

import TelegramBot from 'node-telegram-bot-api';
import * as dotenv from 'dotenv';

// Load environment variables
dotenv.config();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

if (!BOT_TOKEN) {
  console.error('❌ Error: TELEGRAM_BOT_TOKEN not found in .env file');
  console.error('');
  console.error('Please add your bot token to .env:');
  console.error('TELEGRAM_BOT_TOKEN=your_bot_token_here');
  process.exit(1);
}

console.log('🤖 Starting Telegram bot to get your chat ID...');
console.log('');
console.log('📱 Instructions:');
console.log('  1. Open Telegram and find your bot: @ZinoNASBot');
console.log('  2. Send the /start command to your bot');
console.log('  3. Your chat ID will be displayed below');
console.log('');
console.log('⏳ Waiting for you to send /start...');
console.log('');

// Create bot instance
const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// Listen for any message
bot.on('message', (msg) => {
  const chatId = msg.chat.id;
  const username = msg.from?.username || 'Unknown';
  const firstName = msg.from?.first_name || '';
  const lastName = msg.from?.last_name || '';
  const fullName = `${firstName} ${lastName}`.trim();

  console.log('✅ Message received!');
  console.log('');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
  console.log(`  👤 User: ${fullName} (@${username})`);
  console.log(`  💬 Chat ID: ${chatId}`);
  console.log('');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
  console.log('📝 Next steps:');
  console.log('');
  console.log('  1. Copy the chat ID above');
  console.log('  2. Add it to your .env file:');
  console.log(`     TELEGRAM_CHAT_ID=${chatId}`);
  console.log('  3. Press Ctrl+C to stop this script');
  console.log('');

  // Send a confirmation message back to the user
  bot.sendMessage(
    chatId,
    `✅ Great! Your chat ID is: ${chatId}\n\n` +
    `Add this to your .env file and you're all set!`
  ).catch((err) => {
    console.error('Failed to send confirmation message:', err.message);
  });
});

// Handle errors
bot.on('polling_error', (error) => {
  console.error('❌ Polling error:', error.message);

  if (error.message.includes('401')) {
    console.error('');
    console.error('This usually means your bot token is invalid.');
    console.error('Please check your TELEGRAM_BOT_TOKEN in .env');
    process.exit(1);
  }
});

// Handle Ctrl+C gracefully
process.on('SIGINT', () => {
  console.log('');
  console.log('👋 Stopping...');
  bot.stopPolling();
  process.exit(0);
});
