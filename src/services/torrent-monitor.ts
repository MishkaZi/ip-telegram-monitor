/**
 * Torrent Monitor Service
 *
 * This module monitors torrent downloads and sends completion notifications.
 * Runs in the background checking torrent status periodically.
 *
 * Key Concepts:
 * - Background polling: Using setInterval to check status every minute
 * - Tracked torrents: Map of torrents added via the bot
 * - Completion detection: Check if torrent state is 'seeding' or progress is 100%
 * - Cleanup: Remove old torrents from tracking after 7 days
 */

import type { NormalizedTorrent } from '@ctrl/shared-torrent';
import { config } from '../config/env';
import { getLogger } from '../utils/logger';
import type { QBittorrentService } from './qbittorrent';
import type { TelegramService } from './telegram';

/**
 * Information about a tracked torrent
 */
interface TrackedTorrent {
  name: string;      // Torrent display name
  size: string;      // File size for display
  addedAt: Date;     // When we started tracking it
}

/**
 * Torrent Monitor Service Class
 *
 * Monitors torrents added via the bot and sends notifications when complete.
 * Follows the same pattern as the IP monitoring in index.ts
 */
export class TorrentMonitorService {
  private qbittorrent: QBittorrentService;
  private telegram: TelegramService;
  private monitoringInterval: NodeJS.Timeout | null = null;
  private trackedTorrents: Map<string, TrackedTorrent>;

  /**
   * Initialize the monitor service
   *
   * @param qbittorrent - qBittorrent service instance
   * @param telegram - Telegram service instance
   */
  constructor(qbittorrent: QBittorrentService, telegram: TelegramService) {
    this.qbittorrent = qbittorrent;
    this.telegram = telegram;
    this.trackedTorrents = new Map();

    getLogger().info('Torrent monitor service initialized');
  }

  /**
   * Start monitoring for torrent completions
   * Sets up periodic checks every TORRENT_CHECK_INTERVAL_MS (default: 1 minute)
   */
  start(): void {
    const logger = getLogger();

    if (this.monitoringInterval) {
      logger.warn('Torrent monitor already running');
      return;
    }

    logger.info(`Starting torrent monitor (check interval: ${config.TORRENT_CHECK_INTERVAL_MS / 1000}s)`);

    // Start periodic checking
    this.monitoringInterval = setInterval(
      () => this.checkCompletions(),
      config.TORRENT_CHECK_INTERVAL_MS
    );

    logger.info('Torrent monitor started');
  }

  /**
   * Stop monitoring
   * Called during application shutdown
   */
  stop(): void {
    const logger = getLogger();

    if (!this.monitoringInterval) {
      logger.warn('Torrent monitor not running');
      return;
    }

    clearInterval(this.monitoringInterval);
    this.monitoringInterval = null;

    logger.info('Torrent monitor stopped');
  }

  /**
   * Add a torrent to the tracking list
   * Called when user downloads a torrent via the bot
   *
   * @param hash - Torrent info hash
   * @param name - Torrent display name
   * @param size - File size string (e.g., "4.5 GB")
   */
  trackTorrent(hash: string, name: string, size: string): void {
    const logger = getLogger();

    this.trackedTorrents.set(hash, {
      name,
      size,
      addedAt: new Date(),
    });

    logger.info(`Now tracking torrent: ${name} (${hash})`);
    logger.info(`Total tracked torrents: ${this.trackedTorrents.size}`);
  }

  /**
   * Check all tracked torrents for completion
   * This is called periodically by the interval timer
   */
  private async checkCompletions(): Promise<void> {
    const logger = getLogger();

    // Skip if no torrents to track
    if (this.trackedTorrents.size === 0) {
      return;
    }

    logger.info(`Checking ${this.trackedTorrents.size} tracked torrents...`);

    // Check each tracked torrent
    for (const [hash, info] of this.trackedTorrents.entries()) {
      try {
        // Get current status from qBittorrent
        const status = await this.qbittorrent.getTorrentStatus(hash);

        if (!status) {
          // Torrent was removed from qBittorrent
          logger.warn(`Torrent removed from qBittorrent: ${info.name}`);
          this.trackedTorrents.delete(hash);
          continue;
        }

        // Check if torrent is complete
        if (this.isComplete(status)) {
          logger.info(`Torrent completed: ${info.name}`);

          // Send notification to user
          await this.telegram.sendTorrentComplete(
            info.name,
            info.size,
            status.savePath || config.QBITTORRENT_DOWNLOAD_PATH
          );

          // Remove from tracking - job done!
          this.trackedTorrents.delete(hash);

          logger.info(`Removed from tracking: ${info.name}`);
        }

        // Cleanup old torrents (tracking for more than 7 days)
        const ageMs = Date.now() - info.addedAt.getTime();
        const maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days in milliseconds

        if (ageMs > maxAge) {
          logger.info(`Removing old torrent from tracking (>7 days): ${info.name}`);
          this.trackedTorrents.delete(hash);
        }

      } catch (error) {
        logger.error(`Failed to check torrent ${hash}`, error);
        // Don't remove from tracking - might be temporary error
      }
    }
  }

  /**
   * Check if a torrent is complete
   *
   * A torrent is considered complete when:
   * - State is 'seeding' (uploading to others)
   * - Progress is 100% (1.0)
   *
   * @param torrent - Torrent status from qBittorrent
   * @returns true if complete, false otherwise
   */
  private isComplete(torrent: NormalizedTorrent): boolean {
    // Check state - 'seeding' means download is complete
    if (torrent.state === 'seeding') {
      return true;
    }

    // Check progress - 1.0 = 100%
    if (torrent.progress >= 1.0) {
      return true;
    }

    return false;
  }
}
