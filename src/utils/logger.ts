/**
 * Logger Utility
 *
 * This module provides a simple logging system that writes to both console and a file.
 *
 * Key Concepts:
 * - Log Levels: Different severity levels (info, warn, error)
 * - Timestamps: Each log entry includes when it happened
 * - File I/O: Appending to a log file without blocking the application
 * - Formatting: Consistent log format for easy reading
 */

import * as fs from 'fs';
import * as path from 'path';

// Log levels define the severity of messages
export type LogLevel = 'info' | 'warn' | 'error';

// Configuration for the logger
interface LoggerConfig {
  logLevel: LogLevel;
  logFile?: string; // Optional file path for logging
}

class Logger {
  private config: LoggerConfig;

  constructor(config: LoggerConfig) {
    this.config = config;

    // If a log file is specified, ensure its directory exists
    if (this.config.logFile) {
      const logDir = path.dirname(this.config.logFile);
      if (!fs.existsSync(logDir)) {
        fs.mkdirSync(logDir, { recursive: true });
      }
    }
  }

  /**
   * Format a log message with timestamp and level
   */
  private format(level: LogLevel, message: string): string {
    const timestamp = new Date().toISOString();
    return `[${timestamp}] [${level.toUpperCase()}] ${message}`;
  }

  /**
   * Write a log message to file (if configured)
   */
  private writeToFile(formattedMessage: string): void {
    if (this.config.logFile) {
      try {
        // fs.appendFileSync adds to the end of the file without overwriting
        // We add '\n' to put each log entry on a new line
        fs.appendFileSync(this.config.logFile, formattedMessage + '\n', 'utf8');
      } catch (error) {
        // If file writing fails, at least show it in console
        console.error('Failed to write to log file:', error);
      }
    }
  }

  /**
   * Log an informational message
   * Use this for normal operation events (e.g., "IP check started")
   */
  info(message: string): void {
    const formatted = this.format('info', message);
    console.log(formatted);
    this.writeToFile(formatted);
  }

  /**
   * Log a warning message
   * Use this for unexpected but non-critical events (e.g., "API fallback used")
   */
  warn(message: string, error?: unknown): void {
    let warnMessage = message;

    // If an error object is provided, include its message
    if (error instanceof Error) {
      warnMessage += `: ${error.message}`;
    } else if (error) {
      warnMessage += `: ${String(error)}`;
    }

    const formatted = this.format('warn', warnMessage);
    console.warn(formatted);
    this.writeToFile(formatted);
  }

  /**
   * Log an error message
   * Use this for errors that need attention (e.g., "Failed to send Telegram message")
   */
  error(message: string, error?: unknown): void {
    let errorMessage = message;

    // If an error object is provided, include its message
    if (error instanceof Error) {
      errorMessage += `: ${error.message}`;
    } else if (error) {
      errorMessage += `: ${String(error)}`;
    }

    const formatted = this.format('error', errorMessage);
    console.error(formatted);
    this.writeToFile(formatted);
  }
}

// Create and export a singleton logger instance
// This will be imported and used throughout the application
let loggerInstance: Logger | null = null;

export function initLogger(config: LoggerConfig): Logger {
  loggerInstance = new Logger(config);
  return loggerInstance;
}

export function getLogger(): Logger {
  if (!loggerInstance) {
    throw new Error('Logger not initialized. Call initLogger() first.');
  }
  return loggerInstance;
}
