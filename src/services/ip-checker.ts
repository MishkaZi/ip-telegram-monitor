/**
 * IP Checker Service
 *
 * This module fetches your external IP address from public APIs.
 *
 * Key Concepts:
 * - HTTP Requests: Using axios to make GET requests to external APIs
 * - Fallback Strategy: If the primary service fails, try a backup
 * - Timeouts: Prevent hanging if a service is slow
 * - Error Handling: Gracefully handle network failures
 * - IP Validation: Ensure the response is actually an IP address
 */

import axios from 'axios';
import { config } from '../config/env';
import { getLogger } from '../utils/logger';

/**
 * List of IP checking services
 * These are free public APIs that return your external IP address
 */
const IP_SERVICES = [
  'https://api.ipify.org',      // Primary: ipify is reliable and fast
  'https://icanhazip.com',       // Fallback: Another reliable service
  'https://api.my-ip.io/ip',     // Second fallback
];

/**
 * Validate that a string looks like an IP address
 * This is a basic check, not perfect but good enough
 */
function isValidIP(ip: string): boolean {
  // IPv4 pattern: 4 groups of 1-3 digits separated by dots
  const ipv4Pattern = /^(\d{1,3}\.){3}\d{1,3}$/;

  // IPv6 pattern: Simplified check (full IPv6 validation is complex)
  const ipv6Pattern = /^([0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}$/;

  return ipv4Pattern.test(ip) || ipv6Pattern.test(ip);
}

/**
 * Fetch IP from a specific service
 */
async function fetchFromService(serviceUrl: string): Promise<string> {
  try {
    const response = await axios.get(serviceUrl, {
      timeout: config.IP_CHECK_TIMEOUT_MS,
      headers: {
        'User-Agent': 'IP-Monitor/1.0', // Identify ourselves
      },
    });

    // The response should be just the IP address (as text)
    const ip = response.data.trim();

    if (!isValidIP(ip)) {
      throw new Error(`Invalid IP address received: ${ip}`);
    }

    return ip;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      if (error.code === 'ECONNABORTED') {
        throw new Error(`Timeout after ${config.IP_CHECK_TIMEOUT_MS}ms`);
      }
      if (error.response) {
        throw new Error(`HTTP ${error.response.status}: ${error.response.statusText}`);
      }
      if (error.request) {
        throw new Error('No response received from server');
      }
    }
    throw error;
  }
}

/**
 * Get the current external IP address
 *
 * Tries each service in order until one succeeds.
 * Throws an error if all services fail.
 */
export async function getCurrentIP(): Promise<string> {
  const logger = getLogger();

  // Try each service in order
  for (let i = 0; i < IP_SERVICES.length; i++) {
    const service = IP_SERVICES[i];
    if (!service) continue; // Type guard for strictness

    const isPrimary = i === 0;

    try {
      logger.info(`Fetching IP from ${service}${isPrimary ? ' (primary)' : ' (fallback)'}`);

      const ip = await fetchFromService(service);

      logger.info(`Successfully fetched IP: ${ip}`);

      // If we used a fallback, log a warning
      if (!isPrimary) {
        logger.warn(`Primary IP service failed, used fallback: ${service}`);
      }

      return ip;
    } catch (error) {
      logger.error(`Failed to fetch IP from ${service}`, error);

      // If this was the last service, throw the error
      if (i === IP_SERVICES.length - 1) {
        throw new Error('All IP services failed. Check your internet connection.');
      }

      // Otherwise, continue to next service
      logger.info(`Trying next IP service...`);
    }
  }

  // This should never be reached due to the throw above, but TypeScript needs it
  throw new Error('Failed to get IP address');
}

/**
 * Helper function for testing
 * This can be run standalone to test IP fetching
 */
export async function testIPFetching(): Promise<void> {
  console.log('Testing IP fetching service...\n');

  for (const service of IP_SERVICES) {
    try {
      console.log(`Testing ${service}...`);
      const startTime = Date.now();
      const ip = await fetchFromService(service);
      const duration = Date.now() - startTime;
      console.log(`  ✓ Success: ${ip} (${duration}ms)\n`);
    } catch (error) {
      console.log(`  ✗ Failed: ${error}\n`);
    }
  }
}
