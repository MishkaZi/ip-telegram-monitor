/**
 * Environment Configuration with Zod Validation
 *
 * This module loads environment variables and validates them at runtime.
 *
 * Key Concepts:
 * - Runtime Validation: TypeScript only checks types at compile time, but Zod validates
 *   actual values at runtime, catching configuration errors before they cause problems
 * - Fail Fast: If config is invalid, the app stops immediately with a clear error message
 * - Type Safety: Once validated, TypeScript knows the exact types of all config values
 * - Centralization: All configuration in one place
 */

import { z } from 'zod';
import * as dotenv from 'dotenv';
import * as path from 'path';

// Load .env file
// This reads the .env file and adds its values to process.env
dotenv.config();

/**
 * Zod Schema: Defines the structure and validation rules for our configuration
 *
 * z.string() - Must be a string
 * .min(1) - Must have at least 1 character (not empty)
 * .optional() - The field is optional
 * .default() - If not provided, use this default value
 * .transform() - Convert the string to a number
 */
const envSchema = z.object({
  // Telegram Configuration (REQUIRED)
  TELEGRAM_BOT_TOKEN: z
    .string()
    .min(1, 'TELEGRAM_BOT_TOKEN is required'),

  TELEGRAM_CHAT_ID: z
    .string()
    .min(1, 'TELEGRAM_CHAT_ID is required')
    .refine(
      (val) => !isNaN(Number(val)),
      'TELEGRAM_CHAT_ID must be a valid number'
    ),

  // Monitoring Configuration (OPTIONAL with defaults)
  CHECK_INTERVAL_MS: z
    .string()
    .optional()
    .default('300000') // 5 minutes by default
    .transform((val) => parseInt(val, 10)),

  IP_CHECK_TIMEOUT_MS: z
    .string()
    .optional()
    .default('10000') // 10 seconds by default
    .transform((val) => parseInt(val, 10)),

  // Logging Configuration
  LOG_LEVEL: z
    .enum(['info', 'warn', 'error'])
    .optional()
    .default('info'),

  LOG_FILE: z
    .string()
    .optional()
    .default(path.join(process.cwd(), 'logs', 'ip-monitor.log')),

  // Storage Configuration
  DATA_DIR: z
    .string()
    .optional()
    .default(path.join(process.cwd(), 'data')),

  // Environment
  NODE_ENV: z
    .enum(['development', 'production'])
    .optional()
    .default('production'),

  // Torrent Configuration
  TORAPI_BASE_URL: z
    .string()
    .url('TORAPI_BASE_URL must be a valid URL')
    .optional()
    .default('http://localhost:8443'),

  TORAPI_TIMEOUT_MS: z
    .string()
    .optional()
    .default('15000')
    .transform((val) => parseInt(val, 10)),

  QBITTORRENT_BASE_URL: z
    .string()
    .url('QBITTORRENT_BASE_URL must be a valid URL')
    .min(1, 'QBITTORRENT_BASE_URL is required for torrent features'),

  QBITTORRENT_USERNAME: z
    .string()
    .min(1, 'QBITTORRENT_USERNAME is required for torrent features'),

  QBITTORRENT_PASSWORD: z
    .string()
    .min(1, 'QBITTORRENT_PASSWORD is required for torrent features'),

  QBITTORRENT_CATEGORY: z
    .string()
    .optional()
    .default(''),

  QBITTORRENT_DOWNLOAD_PATH: z
    .string()
    .optional()
    .default(''),

  TORRENT_CHECK_INTERVAL_MS: z
    .string()
    .optional()
    .default('60000')
    .transform((val) => parseInt(val, 10)),

  TORRENT_MAX_RESULTS: z
    .string()
    .optional()
    .default('10')
    .transform((val) => parseInt(val, 10)),

  // ==================================
  // WEATHER CONFIGURATION
  // ==================================
  // Uses Open-Meteo (https://open-meteo.com) - free, no API key required.

  // Master switch for the weather feature
  WEATHER_ENABLED: z
    .string()
    .optional()
    .default('true')
    .transform((val) => val.toLowerCase() === 'true'),

  // Location to monitor (decimal degrees). Defaults to Tirat Carmel, Israel.
  WEATHER_LATITUDE: z
    .string()
    .optional()
    .default('32.7597')
    .transform((val) => parseFloat(val)),

  WEATHER_LONGITUDE: z
    .string()
    .optional()
    .default('34.9714')
    .transform((val) => parseFloat(val)),

  // Human-readable name used in messages
  WEATHER_LOCATION_NAME: z
    .string()
    .optional()
    .default('Tirat Carmel'),

  // IANA timezone used for scheduling and forecast alignment
  WEATHER_TIMEZONE: z
    .string()
    .optional()
    .default('Asia/Jerusalem'),

  // Hour of day (0-23, local to WEATHER_TIMEZONE) to send the daily briefing
  WEATHER_NOTIFY_HOUR: z
    .string()
    .optional()
    .default('7')
    .transform((val) => parseInt(val, 10))
    .refine((val) => val >= 0 && val <= 23, 'WEATHER_NOTIFY_HOUR must be 0-23'),

  // Request timeout for weather API calls (ms)
  WEATHER_TIMEOUT_MS: z
    .string()
    .optional()
    .default('10000')
    .transform((val) => parseInt(val, 10)),

  // If true, send a briefing even when no extreme conditions are found.
  // If false, only message you when there is something worth acting on.
  WEATHER_ALWAYS_NOTIFY: z
    .string()
    .optional()
    .default('true')
    .transform((val) => val.toLowerCase() === 'true'),

  // --- Alert thresholds (tune to taste) ---

  // Daytime high at/above this (°C) => heat alert (close windows / AC)
  WEATHER_TEMP_MAX_THRESHOLD: z
    .string()
    .optional()
    .default('30')
    .transform((val) => parseFloat(val)),

  // Overnight low at/below this (°C) => cold alert
  WEATHER_TEMP_MIN_THRESHOLD: z
    .string()
    .optional()
    .default('5')
    .transform((val) => parseFloat(val)),

  // Hamsin / Sharav = hot AND dry: high at/above this temp (°C) ...
  WEATHER_SHARAV_TEMP_THRESHOLD: z
    .string()
    .optional()
    .default('32')
    .transform((val) => parseFloat(val)),

  // ... AND daytime minimum humidity at/below this (%)
  WEATHER_HUMIDITY_LOW_THRESHOLD: z
    .string()
    .optional()
    .default('30')
    .transform((val) => parseFloat(val)),

  // Wind gusts at/above this (km/h) => strong wind alert
  WEATHER_WIND_GUST_THRESHOLD: z
    .string()
    .optional()
    .default('50')
    .transform((val) => parseFloat(val)),

  // Dust concentration at/above this (µg/m³) => dusty air (close windows)
  WEATHER_DUST_THRESHOLD: z
    .string()
    .optional()
    .default('100')
    .transform((val) => parseFloat(val)),

  // Dust at/above this (µg/m³) => severe dust storm
  WEATHER_DUST_STORM_THRESHOLD: z
    .string()
    .optional()
    .default('500')
    .transform((val) => parseFloat(val)),

  // Total daily precipitation at/above this (mm) => heavy rain alert
  WEATHER_RAIN_THRESHOLD: z
    .string()
    .optional()
    .default('20')
    .transform((val) => parseFloat(val)),
  // ==================================
  // IMAGE GENERATION (ImGen)
  // ==================================
  // Talks to the ImGen web app (/srv/apps/imgen), which runs ComfyUI jobs on
  // the gaming PC. The feature stays off while IMGEN_API_KEY is empty.

  // Master switch for the image generation feature
  IMGEN_ENABLED: z
    .string()
    .optional()
    .default('true')
    .transform((val) => val.toLowerCase() === 'true'),

  // Base URL of the ImGen web app (loopback on this server)
  IMGEN_BASE_URL: z
    .string()
    .url('IMGEN_BASE_URL must be a valid URL')
    .optional()
    .default('http://127.0.0.1:3002'),

  // Static API key (same value as IMGEN_API_KEY in /srv/apps/imgen/.env)
  IMGEN_API_KEY: z
    .string()
    .optional()
    .default(''),

  // Max time to wait for a generation incl. queue time (ms)
  IMGEN_TIMEOUT_MS: z
    .string()
    .optional()
    .default('300000')
    .transform((val) => parseInt(val, 10)),

  // How often to check whether the image server is online (ms)
  IMGEN_STATUS_INTERVAL_MS: z
    .string()
    .optional()
    .default('30000')
    .transform((val) => parseInt(val, 10)),

  // Send a message when the image server goes online/offline
  IMGEN_NOTIFY_STATUS: z
    .string()
    .optional()
    .default('true')
    .transform((val) => val.toLowerCase() === 'true'),
});

/**
 * Parse and validate the environment variables
 *
 * If validation fails, Zod throws an error with detailed information about
 * what's wrong, and the application stops (fail fast principle)
 */
function validateEnv() {
  try {
    // safeParse returns an object with success/error instead of throwing
    const result = envSchema.safeParse(process.env);

    if (!result.success) {
      // Format the error messages nicely
      console.error('❌ Environment validation failed:');
      console.error('');

      result.error.issues.forEach((err) => {
        console.error(`  - ${err.path.join('.')}: ${err.message}`);
      });

      console.error('');
      console.error('Please check your .env file and ensure all required variables are set.');
      console.error('See .env.example for reference.');

      process.exit(1); // Exit with error code
    }

    return result.data;
  } catch (error) {
    console.error('❌ Failed to load environment configuration:', error);
    process.exit(1);
  }
}

// Validate and export the configuration
// This happens when the module is imported, so errors are caught at startup
export const config = validateEnv();

// Export types for use in other files
export type Config = z.infer<typeof envSchema>;
