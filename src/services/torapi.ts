/**
 * TorAPI Service
 *
 * This module searches torrents via TorAPI Docker container.
 * TorAPI provides API access to RuTracker, Kinozal, RuTor, and NoNameClub without scraping.
 *
 * Key Concepts:
 * - HTTP Requests: Using axios to call TorAPI endpoints
 * - Multi-provider results: Combines results from multiple trackers
 * - Timeout handling: Prevents hanging if TorAPI is slow
 * - Result filtering: Removes invalid or "No matches" entries
 */

import axios from 'axios';
import { config } from '../config/env';
import { getLogger } from '../utils/logger';

/**
 * Supported torrent providers
 */
export type TorrentProvider = 'RuTracker' | 'Kinozal' | 'RuTor' | 'NoNameClub';

/**
 * Structure of a torrent search result
 * This represents a single torrent from any provider
 */
export interface TorrentSearchResult {
  name: string;        // Torrent title
  id: string;          // Provider-specific ID
  url: string;         // Web page URL on tracker site
  torrent: string;     // Download link for .torrent file
  hash?: string;       // Info hash, when the tracker exposes it (RuTor does)
  size: string;        // File size (e.g., "4.5 GB")
  seeds: string;       // Number of seeders
  peers: string;       // Number of peers/leechers
  date: string;        // Upload/publish date
  provider: TorrentProvider;
}

/**
 * Raw response from TorAPI for a single torrent
 */
interface TorAPIRawResult {
  Name: string;
  Id: string;
  Url: string;
  Torrent: string;
  Hash?: string;
  Size: string;
  Seeds: string;
  Peers: string;
  Date: string;
}

/**
 * TorAPI response structure
 * Each provider returns an array of results
 */
interface TorAPIResponse {
  RuTracker?: TorAPIRawResult[] | { Result: string };
  Kinozal?: TorAPIRawResult[] | { Result: string };
  RuTor?: TorAPIRawResult[] | { Result: string };
  NoNameClub?: TorAPIRawResult[] | { Result: string };
}

/**
 * Check if provider name is valid
 */
function isValidProvider(provider: string): provider is TorrentProvider {
  return ['RuTracker', 'Kinozal', 'RuTor', 'NoNameClub'].includes(provider);
}

/**
 * Get magnet link for a specific torrent by ID
 * This is used when user clicks a search result to download
 *
 * @param provider - Provider name (RuTracker, Kinozal, RuTor, NoNameClub)
 * @param id - Torrent ID from search results
 * @returns Magnet link or null if not found
 */
export async function getMagnetLink(provider: TorrentProvider, id: string): Promise<string | null> {
  const logger = getLogger();

  logger.info(`Getting magnet link for ${provider} ID: ${id}`);

  try {
    // Convert provider name to lowercase for ID endpoint
    // API requires: rutracker, kinozal, rutor, nonameclub (all lowercase)
    const providerLower = provider.toLowerCase();

    // Call TorAPI ID search endpoint
    // Response is an ARRAY of results
    const response = await axios.get<TorAPIRawResult[]>(
      `${config.TORAPI_BASE_URL}/api/search/id/${providerLower}`,
      {
        params: { query: id },
        timeout: config.TORAPI_TIMEOUT_MS,
        headers: {
          'User-Agent': 'IP-Monitor-Bot/1.0',
        },
      }
    );

    // Check if we got a valid response with data
    if (!response.data || !Array.isArray(response.data) || response.data.length === 0) {
      logger.warn(`No data returned for ${provider} ID: ${id}`);
      return null;
    }

    // Get the first result (ID search returns array with single item)
    const result = response.data[0];

    // Check for Magnet field (primary method)
    const magnetLink = (result as any).Magnet;

    if (!magnetLink || !magnetLink.startsWith('magnet:')) {
      logger.warn(`No magnet link found for ${provider} ID: ${id}`);
      return null;
    }

    logger.info(`Got magnet link for ${provider} ID: ${id}`);
    return magnetLink;

  } catch (error) {
    if (axios.isAxiosError(error)) {
      if (error.code === 'ECONNABORTED') {
        logger.error(`TorAPI timeout getting magnet link for ${provider} ID: ${id}`);
      } else if (error.response) {
        logger.error(`TorAPI HTTP ${error.response.status} for ${provider} ID: ${id}`);
      } else {
        logger.error(`TorAPI error getting magnet link for ${provider} ID: ${id}`, error);
      }
    } else {
      logger.error(`Unexpected error getting magnet link for ${provider} ID: ${id}`, error);
    }

    return null;
  }
}

/**
 * A torrent ready to hand to qBittorrent
 *
 * Trackers differ in what they expose: RuTor publishes an info hash we can turn
 * into a magnet locally, while NoNameClub only offers a .torrent file. Both are
 * valid inputs for qBittorrent, so we normalize to one of two shapes.
 */
export type TorrentSource =
  | { kind: 'magnet'; magnet: string }
  | { kind: 'file'; file: Uint8Array<ArrayBuffer> };

/**
 * Build a magnet link from a bare info hash
 * Public trackers are appended so peers can be found without tracker metadata
 */
function buildMagnetFromHash(hash: string, name: string): string {
  const trackers = [
    'udp://tracker.opentrackr.org:1337/announce',
    'udp://open.stealth.si:80/announce',
    'udp://tracker.torrent.eu.org:451/announce',
    'udp://opentracker.i2p.rocks:6969/announce',
    'http://retracker.local/announce',
  ];

  const params = trackers.map((t) => `tr=${encodeURIComponent(t)}`).join('&');

  return `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(name)}&${params}`;
}

/**
 * Download the raw .torrent file from a tracker
 *
 * @param url - Direct .torrent download link from search results
 * @returns File bytes, or null if the download failed or returned non-torrent data
 */
async function fetchTorrentFile(url: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const logger = getLogger();

  try {
    const response = await axios.get<ArrayBuffer>(url, {
      responseType: 'arraybuffer',
      timeout: config.TORAPI_TIMEOUT_MS,
      maxRedirects: 5,
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) IP-Monitor-Bot/1.0',
      },
    });

    const bytes = new Uint8Array(response.data);

    // Bencoded torrent files always start with "d" (a dictionary).
    // Trackers return an HTML login page instead when auth is required.
    if (bytes.length === 0 || bytes[0] !== 0x64) {
      logger.warn(`Not a .torrent file (tracker may require login): ${url}`);
      return null;
    }

    logger.info(`Downloaded .torrent file (${bytes.length} bytes) from ${url}`);
    return bytes;

  } catch (error) {
    logger.error(`Failed to download .torrent file from ${url}`, error);
    return null;
  }
}

/**
 * Resolve a search result into something qBittorrent can accept
 *
 * Tries three strategies in order of reliability:
 *   1. Info hash from the search result itself (no extra request)
 *   2. TorAPI's ID endpoint, which returns a full magnet (works for RuTor)
 *   3. Downloading the .torrent file directly from the tracker
 *
 * @param result - Cached search result the user clicked
 * @returns A magnet or .torrent file, or null if every strategy failed
 */
export async function resolveTorrentSource(result: TorrentSearchResult): Promise<TorrentSource | null> {
  const logger = getLogger();

  // Strategy 1: the search result already carries the info hash
  if (result.hash && /^[a-fA-F0-9]{40}$/.test(result.hash)) {
    logger.info(`Using info hash from search result for ${result.provider} ID: ${result.id}`);
    return { kind: 'magnet', magnet: buildMagnetFromHash(result.hash, result.name) };
  }

  // Strategy 2: ask TorAPI for the magnet
  const magnet = await getMagnetLink(result.provider, result.id);
  if (magnet) {
    return { kind: 'magnet', magnet };
  }

  // Strategy 3: fetch the .torrent file from the tracker
  if (result.torrent) {
    logger.info(`Falling back to .torrent download for ${result.provider} ID: ${result.id}`);
    const file = await fetchTorrentFile(result.torrent);
    if (file) {
      return { kind: 'file', file };
    }
  }

  logger.error(`Could not resolve a download source for ${result.provider} ID: ${result.id}`);
  return null;
}

/**
 * Validate search query
 * Returns cleaned query or null if invalid
 */
function validateSearchQuery(query: string): string | null {
  if (!query || query.length < 2) {
    return null; // Too short
  }

  if (query.length > 100) {
    query = query.substring(0, 100); // Truncate
  }

  // Remove potentially dangerous characters
  query = query.replace(/[<>{}[\]|]/g, '');

  return query.trim();
}

/**
 * Search for torrents across all providers
 *
 * This is the main function that queries TorAPI and returns combined results
 * from RuTracker, Kinozal, and RuTor.
 *
 * @param query - Search query (movie/series title)
 * @returns Array of torrent results, sorted by seeds (most first)
 */
export async function searchTorrents(query: string): Promise<TorrentSearchResult[]> {
  const logger = getLogger();

  // Step 1: Validate query
  const cleanQuery = validateSearchQuery(query);
  if (!cleanQuery) {
    logger.warn('Invalid search query provided');
    return [];
  }

  logger.info(`Searching TorAPI for query: ${cleanQuery}`);

  try {
    // Step 2: Fetch multiple pages to get more results (pages 0, 1, 2)
    const allResults: TorrentSearchResult[] = [];

    // Fetch 3 pages to get ~30-50 results total
    for (let page = 0; page < 3; page++) {
      const response = await axios.get<TorAPIResponse>(
        `${config.TORAPI_BASE_URL}/api/search/title/all`,
        {
          params: {
            query: cleanQuery,
            page: page,
          },
          timeout: config.TORAPI_TIMEOUT_MS,
          headers: {
            'User-Agent': 'IP-Monitor-Bot/1.0',
          },
        }
      );

      // Parse results from this page
      for (const [providerName, providerResults] of Object.entries(response.data)) {
      // Validate provider name
      if (!isValidProvider(providerName)) {
        logger.warn(`Unknown provider: ${providerName}`);
        continue;
      }

      // Skip if not an array (sometimes returns { Result: "No matches found" })
      if (!Array.isArray(providerResults)) {
        continue;
      }

      // Process each result from this provider
      for (const result of providerResults) {
        // Skip invalid entries or "No matches found" messages
        if (!result.Name || result.Name.includes('No matches')) {
          continue;
        }

        // Add to our results array
        allResults.push({
          name: result.Name,
          id: result.Id,
          url: result.Url,
          torrent: result.Torrent,
          hash: result.Hash,
          size: result.Size || 'Unknown',
          seeds: result.Seeds || '0',
          peers: result.Peers || '0',
          date: result.Date || '',
          provider: providerName,  // Type-safe now!
        });
      }
     }
    }

    // Step 4: Sort by number of seeds (descending - best results first)
    // Filter and sort to get the BEST results (most seeds)
    allResults.sort((a, b) => {
      const seedsA = parseInt(a.seeds) || 0;
      const seedsB = parseInt(b.seeds) || 0;
      return seedsB - seedsA;  // Descending order (highest seeds first)
    });

    logger.info(`Found ${allResults.length} results from TorAPI`);

    return allResults;

  } catch (error) {
    // Error handling: log but don't crash
    if (axios.isAxiosError(error)) {
      if (error.code === 'ECONNABORTED') {
        logger.error(`TorAPI timeout after ${config.TORAPI_TIMEOUT_MS}ms`);
      } else if (error.response) {
        logger.error(`TorAPI HTTP ${error.response.status}: ${error.response.statusText}`);
      } else if (error.request) {
        logger.error('TorAPI: No response received (is TorAPI Docker running?)');
      } else {
        logger.error('TorAPI request failed', error);
      }
    } else {
      logger.error('Unexpected error in searchTorrents', error);
    }

    // Return empty array on error - let user know search failed
    return [];
  }
}
