/**
 * Weather Monitor Service
 *
 * Sends a daily morning weather briefing (default 7:00 AM local time) that
 * LEADS with any extreme-weather alerts you'd want to act on:
 *   - Heat (close windows / turn on AC)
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

/** A single extreme-weather alert line. */
export interface WeatherAlert {
  emoji: string;
  title: string;
  detail: string;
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
 * Returns an ordered list of alerts (most "act now" first).
 */
export function evaluateAlerts(w: WeatherData): WeatherAlert[] {
  const alerts: WeatherAlert[] = [];
  const c = config;

  // --- Dust (severe storm checked before generic dusty) ---
  if (w.dustMax !== null) {
    if (w.dustMax >= c.WEATHER_DUST_STORM_THRESHOLD) {
      alerts.push({
        emoji: '🌪️',
        title: 'DUST STORM',
        detail: `Airborne dust up to ${Math.round(w.dustMax)} µg/m³. Keep all windows shut and run AC on recirculate.`,
      });
    } else if (w.dustMax >= c.WEATHER_DUST_THRESHOLD) {
      alerts.push({
        emoji: '💨',
        title: 'Dusty air',
        detail: `Dust up to ${Math.round(w.dustMax)} µg/m³. Close windows to keep dust out.`,
      });
    }
  }

  // --- Heat: sharav/hamsin (hot & dry) takes priority over generic heat ---
  const isSharav =
    !isNaN(w.tempMax) &&
    w.tempMax >= c.WEATHER_SHARAV_TEMP_THRESHOLD &&
    w.humidityMin !== null &&
    w.humidityMin <= c.WEATHER_HUMIDITY_LOW_THRESHOLD;

  if (isSharav) {
    alerts.push({
      emoji: '🥵',
      title: 'Sharav / Hamsin (hot & dry)',
      detail:
        `High ${Math.round(w.tempMax)}°C with humidity down to ${Math.round(w.humidityMin as number)}%. ` +
        `Stay hydrated, AC on, keep windows closed through midday.`,
    });
  } else if (!isNaN(w.tempMax) && w.tempMax >= c.WEATHER_TEMP_MAX_THRESHOLD) {
    alerts.push({
      emoji: '🔥',
      title: 'Hot day',
      detail: `High of ${Math.round(w.tempMax)}°C (feels like ${Math.round(w.apparentMax)}°C). Close windows midday and run the AC.`,
    });
  }

  // --- Cold night ---
  if (!isNaN(w.tempMin) && w.tempMin <= c.WEATHER_TEMP_MIN_THRESHOLD) {
    alerts.push({
      emoji: '❄️',
      title: 'Cold night',
      detail: `Low of ${Math.round(w.tempMin)}°C. Dress warm / turn on heating.`,
    });
  }

  // --- Wind / hurricane-force gusts ---
  if (!isNaN(w.windGustMax) && w.windGustMax >= c.WEATHER_WIND_GUST_THRESHOLD) {
    const hurricane = w.windGustMax >= HURRICANE_GUST_KMH;
    alerts.push({
      emoji: hurricane ? '🌀' : '🌬️',
      title: hurricane ? 'Hurricane-force winds' : 'Strong winds',
      detail: `Gusts up to ${Math.round(w.windGustMax)} km/h. Secure loose items outside and shut windows/shutters.`,
    });
  }

  // --- Thunderstorms ---
  if (THUNDERSTORM_CODES.includes(w.weatherCode)) {
    const d = describeWeatherCode(w.weatherCode);
    alerts.push({
      emoji: '⛈️',
      title: d.text,
      detail: `Thunderstorms expected. Close windows and unplug sensitive electronics if it turns severe.`,
    });
  }

  // --- Heavy rain ---
  if (w.precipitationSum >= c.WEATHER_RAIN_THRESHOLD) {
    alerts.push({
      emoji: '🌧️',
      title: 'Heavy rain',
      detail: `About ${Math.round(w.precipitationSum)} mm expected today. Close windows and watch for flooding.`,
    });
  }

  return alerts;
}

/**
 * Format the full briefing message (plain text, no Markdown).
 */
export function formatBriefing(w: WeatherData, alerts: WeatherAlert[]): string {
  const sky = describeWeatherCode(w.weatherCode);
  const header = `🌤️ Weather Briefing — ${w.locationName}\n${formatDate(w.date, w.timezone)}`;

  let alertBlock: string;
  if (alerts.length > 0) {
    const heading = `⚠️ EXTREME WEATHER ALERT${alerts.length > 1 ? 'S' : ''}:`;
    const lines = alerts.map((a) => `${a.emoji} ${a.title}\n   ${a.detail}`).join('\n\n');
    alertBlock = `${heading}\n\n${lines}`;
  } else {
    alertBlock = `✅ No extreme weather expected today.`;
  }

  const forecastLines = [
    `${sky.emoji} ${sky.text}`,
    `🌡️ ${Math.round(w.tempMin)}–${Math.round(w.tempMax)}°C (feels like ${Math.round(w.apparentMax)}°C)`,
    w.humidityMin !== null ? `💧 Humidity low ${Math.round(w.humidityMin)}%` : null,
    `🌬️ Wind gusts up to ${Math.round(w.windGustMax)} km/h`,
    w.precipitationProbMax !== null
      ? `🌧️ Rain chance ${Math.round(w.precipitationProbMax)}% (${w.precipitationSum.toFixed(1)} mm)`
      : `🌧️ Rain ${w.precipitationSum.toFixed(1)} mm`,
    w.dustMax !== null ? `💨 Dust peak ${Math.round(w.dustMax)} µg/m³` : null,
    w.uvIndexMax !== null ? `☀️ UV index ${Math.round(w.uvIndexMax)}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');

  return `${header}\n\n${alertBlock}\n\n📋 Today's forecast:\n${forecastLines}`;
}

/** Human-friendly date, e.g. "Saturday, 18 Jul 2026". */
function formatDate(isoDate: string, timeZone: string): string {
  try {
    return new Date(`${isoDate}T12:00:00Z`).toLocaleDateString('en-GB', {
      weekday: 'long',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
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
