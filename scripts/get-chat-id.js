"use strict";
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
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_telegram_bot_api_1 = __importDefault(require("node-telegram-bot-api"));
const dotenv = __importStar(require("dotenv"));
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
const bot = new node_telegram_bot_api_1.default(BOT_TOKEN, { polling: true });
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
    bot.sendMessage(chatId, `✅ Great! Your chat ID is: ${chatId}\n\n` +
        `Add this to your .env file and you're all set!`).catch((err) => {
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
