/**
 * Weather Monitor Service
 *
 * Sends a daily morning weather briefing (default 7:00 AM local time):
 * just today's highlights (sky, temps, likely rain) plus any
 * extreme-weather alerts:
 *   - Heat
 *   - Hamsin / Sharav (hot & dry)
 *   - Dust in the air / dust storm
 *   - Strong winds / hurricane-force gusts
 *   - Thunderstorms & heavy rain
 *   - Cold nights
 *
 * Key Concepts:
 * - Scheduled alarm: computes ms until the next WEATHER_NOTIFY_HOUR in the
 *   configured timezone, fires once, then reschedules for the next day (this is
 *   DST-safe because we recompute against the timezone every time)
 * - Threshold-based alerts: every condition is a tunable env threshold
 * - Reusable: the same briefing is used for the on-demand "Weather" button
 */

import { config } from '../config/env';
import { getLogger } from '../utils/logger';
import { getWeather, describeWeatherCode, type WeatherData } from './weather-checker';
import type { TelegramService } from './telegram';

/** A single extreme-weather highlight, e.g. "🌬️ Strong winds, gusts 70 km/h". */
export interface WeatherAlert {
  emoji: string;
  text: string;
}

/** Gust speed (km/h) considered hurricane force (Beaufort 12). */
const HURRICANE_GUST_KMH = 118;

/** WMO codes that represent thunderstorms. */
const THUNDERSTORM_CODES = [95, 96, 99];

export class WeatherMonitorService {
  private telegram: TelegramService;
  private timer: NodeJS.Timeout | null = null;

  constructor(telegram: TelegramService) {
    this.telegram = telegram;
    getLogger().info('Weather monitor service initialized');
  }

  /**
   * Start the daily briefing scheduler.
   * No-op if WEATHER_ENABLED is false.
   */
  start(): void {
    const logger = getLogger();

    if (!config.WEATHER_ENABLED) {
      logger.info('Weather monitoring is disabled (WEATHER_ENABLED=false)');
      return;
    }

    if (this.timer) {
      logger.warn('Weather monitor already running');
      return;
    }

    logger.info(
      `Weather monitor started for ${config.WEATHER_LOCATION_NAME} - ` +
        `daily briefing at ${String(config.WEATHER_NOTIFY_HOUR).padStart(2, '0')}:00 ${config.WEATHER_TIMEZONE}`
    );

    this.scheduleNext();
  }

  /** Stop the scheduler (called on shutdown). */
  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      getLogger().info('Weather monitor stopped');
    }
  }

  /**
   * Schedule the next briefing at WEATHER_NOTIFY_HOUR, then reschedule after
   * it fires. Uses setTimeout (not setInterval) so we can recompute against the
   * timezone each day and stay accurate across DST changes.
   */
  private scheduleNext(): void {
    const ms = msUntilNextHour(config.WEATHER_NOTIFY_HOUR, config.WEATHER_TIMEZONE);
    const nextAt = new Date(Date.now() + ms);

    getLogger().info(
      `Next weather briefing in ${(ms / 3600000).toFixed(1)}h ` +
        `(around ${nextAt.toLocaleString('en-GB', { timeZone: config.WEATHER_TIMEZONE })})`
    );

    this.timer = setTimeout(() => {
      void this.runDailyBriefing().finally(() => this.scheduleNext());
    }, ms);
  }

  /**
   * Fetch the forecast, evaluate alerts, and send the briefing.
   * If WEATHER_ALWAYS_NOTIFY is false, only sends when there is an alert.
   */
  async runDailyBriefing(): Promise<void> {
    const logger = getLogger();
    logger.info('--- Weather briefing started ---');

    try {
      const data = await getWeather();
      const alerts = evaluateAlerts(data);

      if (alerts.length === 0 && !config.WEATHER_ALWAYS_NOTIFY) {
        logger.info('No extreme weather and WEATHER_ALWAYS_NOTIFY=false - skipping message');
        return;
      }

      const message = formatBriefing(data, alerts);
      await this.telegram.sendWeatherBriefing(message);

      logger.info(`Weather briefing sent (${alerts.length} alert(s))`);
    } catch (error) {
      logger.error('Weather briefing failed', error);
    } finally {
      logger.info('--- Weather briefing completed ---');
    }
  }

  /**
   * Build the current briefing on demand (used by the "Weather" button).
   * Throws if the forecast cannot be fetched.
   */
  async getCurrentBriefing(): Promise<string> {
    const data = await getWeather();
    const alerts = evaluateAlerts(data);
    return formatBriefing(data, alerts);
  }
}

/**
 * Evaluate all extreme-weather conditions against the configured thresholds.
 * Returns short highlights only (no advice), most important first.
 */
export function evaluateAlerts(w: WeatherData): WeatherAlert[] {
  const alerts: WeatherAlert[] = [];
  const c = config;

  // --- Dust (severe storm checked before generic dusty) ---
  if (w.dustMax !== null) {
    if (w.dustMax >= c.WEATHER_DUST_STORM_THRESHOLD) {
      alerts.push({ emoji: '🌪️', text: 'Dust storm' });
    } else if (w.dustMax >= c.WEATHER_DUST_THRESHOLD) {
      alerts.push({ emoji: '💨', text: 'Dusty air' });
    }
  }

  // --- Heat: sharav/hamsin (hot & dry) takes priority over generic heat ---
  const isSharav =
    !isNaN(w.tempMax) &&
    w.tempMax >= c.WEATHER_SHARAV_TEMP_THRESHOLD &&
    w.humidityMin !== null &&
    w.humidityMin <= c.WEATHER_HUMIDITY_LOW_THRESHOLD;

  if (isSharav) {
    alerts.push({ emoji: '🥵', text: `Sharav, humidity ${Math.round(w.humidityMin as number)}%` });
  } else if (!isNaN(w.tempMax) && w.tempMax >= c.WEATHER_TEMP_MAX_THRESHOLD) {
    alerts.push({ emoji: '🔥', text: 'Hot day' });
  }

  // --- Cold night ---
  if (!isNaN(w.tempMin) && w.tempMin <= c.WEATHER_TEMP_MIN_THRESHOLD) {
    alerts.push({ emoji: '❄️', text: 'Cold night' });
  }

  // --- Wind / hurricane-force gusts ---
  if (!isNaN(w.windGustMax) && w.windGustMax >= c.WEATHER_WIND_GUST_THRESHOLD) {
    const hurricane = w.windGustMax >= HURRICANE_GUST_KMH;
    alerts.push({
      emoji: hurricane ? '🌀' : '🌬️',
      text: `${hurricane ? 'Hurricane-force winds' : 'Strong winds'}, gusts ${Math.round(w.windGustMax)} km/h`,
    });
  }

  // --- Thunderstorms ---
  if (THUNDERSTORM_CODES.includes(w.weatherCode)) {
    alerts.push({ emoji: '⛈️', text: 'Thunderstorms' });
  }

  // --- Heavy rain ---
  if (w.precipitationSum >= c.WEATHER_RAIN_THRESHOLD) {
    alerts.push({ emoji: '🌧️', text: `Heavy rain, ~${Math.round(w.precipitationSum)} mm` });
  }

  return alerts;
}

/** Rain chance (%) at which a normal rain line is worth showing. */
const RAIN_MENTION_PROB = 30;

/**
 * Format the short briefing (plain text): date, sky + temps, then only
 * the highlights that matter today.
 */
export function formatBriefing(w: WeatherData, alerts: WeatherAlert[]): string {
  const sky = describeWeatherCode(w.weatherCode);
  const feels =
    w.apparentMax - w.tempMax >= 3 ? ` (feels ${Math.round(w.apparentMax)}°)` : '';

  const lines = [
    `🌤️ Today, ${formatDate(w.date, w.timezone)}`,
    `${sky.emoji} ${sky.text}, ${Math.round(w.tempMin)}–${Math.round(w.tempMax)}°C${feels}`,
  ];

  // Mention ordinary rain only when it's likely and not already a heavy-rain alert
  const heavyRain = w.precipitationSum >= config.WEATHER_RAIN_THRESHOLD;
  if (!heavyRain && w.precipitationProbMax !== null && w.precipitationProbMax >= RAIN_MENTION_PROB) {
    lines.push(`☔ Rain ${Math.round(w.precipitationProbMax)}%`);
  }

  for (const a of alerts) lines.push(`${a.emoji} ${a.text}`);

  return lines.join('\n');
}

/** Short date, e.g. "Sat 18 Jul". */
function formatDate(isoDate: string, timeZone: string): string {
  try {
    return new Date(`${isoDate}T12:00:00Z`).toLocaleDateString('en-GB', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      timeZone,
    });
  } catch {
    return isoDate;
  }
}

/**
 * Milliseconds from now until the next occurrence of `hour`:00 in `timeZone`.
 * Recomputed each day so it stays correct across DST transitions.
 */
export function msUntilNextHour(hour: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date());

  const get = (type: string): number =>
    parseInt(parts.find((p) => p.type === type)?.value ?? '0', 10);

  let h = get('hour');
  if (h === 24) h = 0; // some environments render midnight as "24"
  const nowSec = h * 3600 + get('minute') * 60 + get('second');
  const targetSec = hour * 3600;

  let delta = targetSec - nowSec;
  if (delta <= 0) delta += 86400; // already passed today -> tomorrow

  return delta * 1000;
}
