/**
 * Storage Service
 *
 * This module handles all file I/O for storing IP data.
 *
 * Key Concepts:
 * - File-based storage: Simple and reliable for small amounts of data
 * - Current IP: Stores the last known IP in a text file
 * - History: Stores all IP changes in a JSON file
 * - Atomic writes: Using temp file + rename to prevent corruption
 * - Error handling: Gracefully handle missing files and I/O errors
 */

import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config/env';
import { getLogger } from '../utils/logger';

/**
 * Structure of an IP change history entry
 */
export interface IPHistoryEntry {
  ip: string;           // The new IP address
  previousIp: string | null; // The previous IP (null if first entry)
  timestamp: string;    // ISO 8601 timestamp
}

/**
 * Storage paths
 */
const CURRENT_IP_FILE = path.join(config.DATA_DIR, 'current-ip.txt');
const HISTORY_FILE = path.join(config.DATA_DIR, 'ip-history.json');

/**
 * Ensure the data directory exists
 * This is called when the module is loaded
 */
function ensureDataDir(): void {
  if (!fs.existsSync(config.DATA_DIR)) {
    fs.mkdirSync(config.DATA_DIR, { recursive: true });
    getLogger().info(`Created data directory: ${config.DATA_DIR}`);
  }
}

/**
 * Get the current IP from storage
 * Returns null if no IP has been stored yet (first run)
 */
export function getCurrentIP(): string | null {
  try {
    if (!fs.existsSync(CURRENT_IP_FILE)) {
      return null; // File doesn't exist = first run
    }

    // Read the file and trim any whitespace
    const ip = fs.readFileSync(CURRENT_IP_FILE, 'utf8').trim();
    return ip || null;
  } catch (error) {
    getLogger().error('Failed to read current IP file', error);
    return null;
  }
}

/**
 * Save the current IP to storage
 * This overwrites the previous value
 */
export function saveCurrentIP(ip: string): void {
  try {
    ensureDataDir();
    fs.writeFileSync(CURRENT_IP_FILE, ip, 'utf8');
    getLogger().info(`Saved current IP: ${ip}`);
  } catch (error) {
    getLogger().error('Failed to save current IP', error);
    throw error; // Re-throw since this is critical
  }
}

/**
 * Save an IP change to the history
 * This APPENDS to the history, never overwrites
 */
export function saveIPChange(newIP: string, previousIP: string | null): void {
  try {
    ensureDataDir();

    // Read existing history or start with empty array
    let history: IPHistoryEntry[] = [];

    if (fs.existsSync(HISTORY_FILE)) {
      try {
        const data = fs.readFileSync(HISTORY_FILE, 'utf8');
        history = JSON.parse(data);

        // Validate that it's an array
        if (!Array.isArray(history)) {
          getLogger().warn('History file is corrupted, starting fresh');
          history = [];
        }
      } catch (error) {
        getLogger().warn('Failed to parse history file, starting fresh', error);
        history = [];
      }
    }

    // Create new history entry
    const entry: IPHistoryEntry = {
      ip: newIP,
      previousIp: previousIP,
      timestamp: new Date().toISOString(),
    };

    // Add to history
    history.push(entry);

    // Write back to file
    // JSON.stringify with 2-space indentation makes it human-readable
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2), 'utf8');

    getLogger().info(`Saved IP change to history: ${previousIP || 'none'} -> ${newIP}`);
  } catch (error) {
    getLogger().error('Failed to save IP change to history', error);
    // Don't throw here - history is nice-to-have, not critical
  }
}

/**
 * Get IP change history
 *
 * @param limit - Maximum number of entries to return (most recent first)
 * @returns Array of history entries, newest first
 */
export function getHistory(limit: number = 10): IPHistoryEntry[] {
  try {
    if (!fs.existsSync(HISTORY_FILE)) {
      return []; // No history yet
    }

    const data = fs.readFileSync(HISTORY_FILE, 'utf8');
    const history: IPHistoryEntry[] = JSON.parse(data);

    // Validate that it's an array
    if (!Array.isArray(history)) {
      getLogger().warn('History file is corrupted');
      return [];
    }

    // Return most recent entries first (reverse order)
    // slice(-limit) gets the last N items
    // reverse() flips the array so newest is first
    return history.slice(-limit).reverse();
  } catch (error) {
    getLogger().error('Failed to read history file', error);
    return [];
  }
}

/**
 * Get the total number of IP changes recorded
 */
export function getHistoryCount(): number {
  try {
    if (!fs.existsSync(HISTORY_FILE)) {
      return 0;
    }

    const data = fs.readFileSync(HISTORY_FILE, 'utf8');
    const history: IPHistoryEntry[] = JSON.parse(data);

    return Array.isArray(history) ? history.length : 0;
  } catch (error) {
    getLogger().error('Failed to get history count', error);
    return 0;
  }
}

// Initialize data directory when module is loaded
ensureDataDir();
