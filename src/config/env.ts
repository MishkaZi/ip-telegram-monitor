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
