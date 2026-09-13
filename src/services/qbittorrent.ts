/**
 * qBittorrent Service
 *
 * This module manages torrent downloads via qBittorrent Web API.
 * Connects to your TrueNAS qBittorrent instance.
 *
 * Key Concepts:
 * - Client wrapper: Using @ctrl/qbittorrent for type-safe API access
 * - Connection testing: Validate credentials on startup
 * - Torrent operations: Add, track, and monitor downloads
 * - Error handling: Gracefully handle connection failures
 */

import { QBittorrent } from '@ctrl/qbittorrent';
import type { NormalizedTorrent } from '@ctrl/shared-torrent';
import { hash as torrentFileHash } from '@ctrl/torrent-file';
import type { TorrentSource } from './torapi';
import { config } from '../config/env';
import { getLogger } from '../utils/logger';

/**
 * Pull the info hash out of a magnet link
 *
 * Handles both hex (40 char) and base32 (32 char) forms; base32 is converted
 * to hex so the hash always matches what qBittorrent reports back.
 */
function extractInfoHash(magnet: string): string | null {
  const match = magnet.match(/xt=urn:btih:([a-zA-Z0-9]+)/);

  if (!match || !match[1]) {
    return null;
  }

  const raw = match[1];

  if (/^[a-fA-F0-9]{40}$/.test(raw)) {
    return raw.toLowerCase();
  }

  if (/^[A-Z2-7]{32}$/i.test(raw)) {
    return base32ToHex(raw.toUpperCase());
  }

  return null;
}

/**
 * Convert a base32 info hash to its hex representation
 */
function base32ToHex(base32: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';

  for (const char of base32) {
    const index = alphabet.indexOf(char);
    if (index === -1) {
      continue;
    }
    bits += index.toString(2).padStart(5, '0');
  }

  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) {
    hex += parseInt(bits.substring(i, i + 4), 2).toString(16);
  }

  return hex;
}

/**
 * qBittorrent Service Class
 *
 * Manages all interactions with the qBittorrent Web API.
 * This follows the same pattern as TelegramService - class-based with instance methods.
 */
export class QBittorrentService {
  private client: QBittorrent;

  /**
   * Initialize the qBittorrent client
   * Credentials are loaded from environment configuration
   */
  constructor() {
    this.client = new QBittorrent({
      baseUrl: config.QBITTORRENT_BASE_URL,
      username: config.QBITTORRENT_USERNAME,
      password: config.QBITTORRENT_PASSWORD,
    });

    getLogger().info('qBittorrent service initialized');
  }

  /**
   * Test connection to qBittorrent
   * Called on startup to verify credentials and connectivity
   *
   * @returns true if connection successful, false otherwise
   */
  async testConnection(): Promise<boolean> {
    const logger = getLogger();

    try {
      // Try to get qBittorrent version - simple API call that requires authentication
      const version = await this.client.getAppVersion();

      logger.info(`Connected to qBittorrent v${version}`);
      return true;
    } catch (error) {
      logger.error('Failed to connect to qBittorrent', error);

      if (error instanceof Error) {
        if (error.message.includes('401') || error.message.includes('Unauthorized')) {
          logger.error('qBittorrent authentication failed - check username/password');
        } else if (error.message.includes('ECONNREFUSED')) {
          logger.error('qBittorrent connection refused - is it running?');
        }
      }

      return false;
    }
  }

  /**
   * Add a torrent to qBittorrent
   *
   * Accepts either a magnet link or a raw .torrent file, since trackers differ
   * in what they expose (see resolveTorrentSource in torapi.ts).
   *
   * @param source - Magnet link or .torrent file bytes
   * @returns Torrent info hash for tracking
   */
  async addTorrent(source: TorrentSource): Promise<string> {
    const logger = getLogger();

    // Options are the qBittorrent WebUI field names, not the normalized ones
    const options: Record<string, string> = {};
    if (config.QBITTORRENT_CATEGORY) {
      options.category = config.QBITTORRENT_CATEGORY;
    }
    // QBITTORRENT_DOWNLOAD_PATH is deliberately NOT sent as savepath: it holds a
    // host path (/mnt/storage/torrents) while qBittorrent runs in a container and
    // saves to /downloads. Let qBittorrent use its own configured default.

    try {
      if (source.kind === 'magnet') {
        const hash = extractInfoHash(source.magnet);

        if (!hash) {
          throw new Error('Magnet link does not contain a usable info hash');
        }

        logger.info(`Adding magnet: ${source.magnet.substring(0, 60)}...`);

        // addMagnet resolves once qBittorrent accepts the request. We deliberately
        // do not read the torrent back here - qBittorrent needs a moment to register
        // it, and a failed lookup would look like a failed add.
        await this.client.addMagnet(source.magnet, options);

        logger.info(`Torrent added successfully: ${hash}`);
        return hash;
      }

      logger.info(`Adding .torrent file (${source.file.length} bytes)`);

      const hash = torrentFileHash(source.file);

      await this.client.addTorrent(source.file, options);

      logger.info(`Torrent added successfully: ${hash}`);
      return hash;

    } catch (error) {
      logger.error('Failed to add torrent', error);
      throw error;
    }
  }

  /**
   * Get torrent status by hash
   * Used to check download progress and completion
   *
   * @param hash - Torrent info hash
   * @returns Torrent status or null if not found
   */
  async getTorrentStatus(hash: string): Promise<NormalizedTorrent | null> {
    const logger = getLogger();

    try {
      // Get specific torrent by hash using the dedicated method
      const torrent = await this.client.getTorrent(hash);

      if (!torrent) {
        logger.warn(`Torrent not found: ${hash}`);
        return null;
      }

      return torrent;
    } catch (error) {
      logger.error(`Failed to get torrent status for ${hash}`, error);
      return null;
    }
  }
}
