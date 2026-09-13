/**
 * Weather Test Script
 *
 * Fetches live weather for the configured location and prints:
 *   1. The raw normalized WeatherData
 *   2. The evaluated extreme-weather alerts
 *   3. The exact Telegram briefing message that would be sent
 *
 * Run with: npm run test:weather
 */

import { initLogger } from '../src/utils/logger';
import { config } from '../src/config/env';
import { getWeather } from '../src/services/weather-checker';
import { evaluateAlerts, formatBriefing, msUntilNextHour } from '../src/services/weather-monitor';

async function main(): Promise<void> {
  initLogger({ logLevel: config.LOG_LEVEL, logFile: config.LOG_FILE });

  console.log('Testing weather service...\n');
  console.log(
    `Location: ${config.WEATHER_LOCATION_NAME} ` +
      `(${config.WEATHER_LATITUDE}, ${config.WEATHER_LONGITUDE}) ${config.WEATHER_TIMEZONE}\n`
  );

  const ms = msUntilNextHour(config.WEATHER_NOTIFY_HOUR, config.WEATHER_TIMEZONE);
  console.log(
    `Next scheduled briefing: in ${(ms / 3600000).toFixed(1)}h ` +
      `(${new Date(Date.now() + ms).toLocaleString('en-GB', { timeZone: config.WEATHER_TIMEZONE })})\n`
  );

  try {
    const data = await getWeather();
    console.log('--- Raw WeatherData ---');
    console.log(JSON.stringify(data, null, 2));

    const alerts = evaluateAlerts(data);
    console.log(`\n--- Alerts (${alerts.length}) ---`);
    if (alerts.length === 0) {
      console.log('(none - no extreme weather)');
    } else {
      for (const a of alerts) {
        console.log(`${a.emoji} ${a.title}: ${a.detail}`);
      }
    }

    console.log('\n--- Telegram briefing preview ---\n');
    console.log(formatBriefing(data, alerts));
    console.log('\n✓ Success');
  } catch (error) {
    console.error('\n✗ Failed:', error);
    process.exit(1);
  }
}

main();
