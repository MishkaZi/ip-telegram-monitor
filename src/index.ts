/**
 * IP Monitor - Main Application
 *
 * This is the main entry point of the application.
 *
 * Application Lifecycle:
 * 1. Load and validate configuration
 * 2. Initialize logger and services
 * 3. Check IP immediately on startup
 * 4. Set up periodic monitoring
 * 5. Listen for Telegram commands
 * 6. Handle graceful shutdown
 *
 * Key Concepts:
 * - Application lifecycle: startup → running → shutdown
 * - Periodic tasks: Using setInterval for regular IP checks
 * - Event handlers: Responding to system signals (SIGTERM, SIGINT)
 * - Service coordination: Managing multiple services together
 * - Error handling: Keep running even if individual checks fail
 */

import { config } from './config/env';
import { initLogger, getLogger } from './utils/logger';
import { TelegramService } from './services/telegram';
import { getCurrentIP as fetchCurrentIP } from './services/ip-checker';
import { getCurrentIP, saveCurrentIP, saveIPChange } from './services/storage';
import { QBittorrentService } from './services/qbittorrent';
import { TorrentMonitorService } from './services/torrent-monitor';
import { WeatherMonitorService } from './services/weather-monitor';
import { ImgenMonitorService } from './services/imgen-monitor';

/**
 * Main application class
 */
class IPMonitor {
  private telegram: TelegramService;
  private qbittorrent: QBittorrentService;
  private torrentMonitor: TorrentMonitorService;
  private weatherMonitor: WeatherMonitorService;
  private imgenMonitor: ImgenMonitorService;
  private monitoringInterval: NodeJS.Timeout | null = null;

  constructor() {
    // Initialize logger first (needed for all other services)
    initLogger({
      logLevel: config.LOG_LEVEL,
      logFile: config.LOG_FILE,
    });

    const logger = getLogger();
    logger.info('='.repeat(50));
    logger.info('IP Monitor Starting...');
    logger.info('='.repeat(50));

    // Initialize Telegram service
    this.telegram = new TelegramService();

    // Initialize torrent services
    this.qbittorrent = new QBittorrentService();
    this.torrentMonitor = new TorrentMonitorService(this.qbittorrent, this.telegram);

    // Inject torrent services into Telegram service
    this.telegram.setTorrentServices(this.qbittorrent, this.torrentMonitor);

    // Initialize weather service and inject into Telegram service
    this.weatherMonitor = new WeatherMonitorService(this.telegram);
    this.telegram.setWeatherService(this.weatherMonitor);

    // Initialize image generation service and inject into Telegram service
    this.imgenMonitor = new ImgenMonitorService(this.telegram);
    this.telegram.setImgenService(this.imgenMonitor);

    // Set up graceful shutdown handlers
    this.setupShutdownHandlers();
  }

  /**
   * Start the monitoring application
   */
  async start(): Promise<void> {
    const logger = getLogger();

    try {
      logger.info(`Check interval: ${config.CHECK_INTERVAL_MS / 60000} minutes`);
      logger.info(`Telegram chat ID: ${config.TELEGRAM_CHAT_ID}`);
      logger.info('');

      // Test qBittorrent connection
      logger.info('Testing qBittorrent connection...');
      const qbConnected = await this.qbittorrent.testConnection();
      if (!qbConnected) {
        logger.warn('⚠️  qBittorrent connection failed - torrent features disabled');
        logger.warn('   IP monitoring will still work');
      } else {
        logger.info('✓ qBittorrent connected');
      }
      logger.info('');

      // Start Telegram bot (listen for commands)
      this.telegram.startListening();

      // Start torrent monitor (if qBittorrent connected)
      if (qbConnected) {
        this.torrentMonitor.start();
      }

      // Start weather monitor (daily briefing scheduler)
      this.weatherMonitor.start();

      // Start image server status monitor (gaming PC via ImGen)
      this.imgenMonitor.start();

      // Check IP immediately on startup
      logger.info('Performing initial IP check...');
      await this.checkAndNotify();

      // Set up periodic monitoring
      // setInterval calls the function repeatedly at the specified interval
      this.monitoringInterval = setInterval(
        () => this.checkAndNotify(),
        config.CHECK_INTERVAL_MS
      );

      logger.info('');
      logger.info('✅ IP Monitor is now running');
      logger.info(`   Checking every ${config.CHECK_INTERVAL_MS / 60000} minutes`);
      logger.info('   Press Ctrl+C to stop');
      logger.info('');
    } catch (error) {
      logger.error('Failed to start application', error);
      process.exit(1);
    }
  }

  /**
   * Check the current IP and send notification if it changed
   *
   * This is the core logic of the application:
   * 1. Fetch current external IP
   * 2. Compare with stored IP
   * 3. If different, save and notify
   */
  private async checkAndNotify(): Promise<void> {
    const logger = getLogger();

    try {
      logger.info('--- IP Check Started ---');

      // Fetch the current IP from external API
      const currentIP = await fetchCurrentIP();

      // Get the last known IP from storage
      const storedIP = getCurrentIP();

      // Check if IP has changed
      if (storedIP === null) {
        // First run - no previous IP
        logger.info('First run: Storing initial IP');
        saveCurrentIP(currentIP);
        saveIPChange(currentIP, null);

        // Optionally notify on first run
        await this.telegram.sendIPChange(null, currentIP);
      } else if (currentIP !== storedIP) {
        // IP has changed!
        logger.info(`IP CHANGED: ${storedIP} -> ${currentIP}`);

        // Save the new IP
        saveCurrentIP(currentIP);
        saveIPChange(currentIP, storedIP);

        // Send Telegram notification
        await this.telegram.sendIPChange(storedIP, currentIP);

        logger.info('IP change notification sent successfully');
      } else {
        // IP hasn't changed
        logger.info(`IP unchanged: ${currentIP}`);
      }

      logger.info('--- IP Check Completed ---');
      logger.info('');
    } catch (error) {
      // Log the error but don't crash
      // The next check will happen at the next interval
      logger.error('IP check failed', error);
      logger.info('Will retry at next interval');
      logger.info('');
    }
  }

  /**
   * Set up handlers for graceful shutdown
   *
   * When the system wants to stop the application (e.g., systemd restart),
   * it sends a signal. We catch these signals and shut down cleanly.
   *
   * SIGTERM: Standard termination signal (systemd uses this)
   * SIGINT: Interrupt signal (Ctrl+C)
   */
  private setupShutdownHandlers(): void {
    const shutdown = async (signal: string) => {
      const logger = getLogger();

      logger.info('');
      logger.info('='.repeat(50));
      logger.info(`Received ${signal}, shutting down gracefully...`);
      logger.info('='.repeat(50));

      // Stop the monitoring interval
      if (this.monitoringInterval) {
        clearInterval(this.monitoringInterval);
        logger.info('Stopped IP monitoring interval');
      }

      // Stop torrent monitor
      try {
        this.torrentMonitor.stop();
        logger.info('Torrent monitor stopped');
      } catch (error) {
        logger.error('Error stopping torrent monitor', error);
      }

      // Stop weather monitor
      try {
        this.weatherMonitor.stop();
        logger.info('Weather monitor stopped');
      } catch (error) {
        logger.error('Error stopping weather monitor', error);
      }

      // Stop image server status monitor
      try {
        this.imgenMonitor.stop();
        logger.info('Image generation monitor stopped');
      } catch (error) {
        logger.error('Error stopping image generation monitor', error);
      }

      // Stop Telegram bot
      try {
        await this.telegram.stop();
        logger.info('Telegram bot stopped');
      } catch (error) {
        logger.error('Error stopping Telegram bot', error);
      }

      logger.info('Shutdown complete');
      process.exit(0);
    };

    // Register signal handlers
    // We wrap shutdown in an arrow function to avoid issues with 'this'
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

    // Handle uncaught exceptions (last resort error handling)
    process.on('uncaughtException', (error) => {
      getLogger().error('Uncaught exception', error);
      process.exit(1);
    });

    // Handle unhandled promise rejections
    process.on('unhandledRejection', (reason) => {
      getLogger().error('Unhandled promise rejection', reason);
      process.exit(1);
    });
  }
}

/**
 * Application entry point
 *
 * This is what runs when you execute: node dist/index.js
 * or when you run: npm run dev
 */
async function main() {
  const monitor = new IPMonitor();
  await monitor.start();
}

// Start the application
main().catch((error) => {
  console.error('Fatal error during startup:', error);
  process.exit(1);
});
