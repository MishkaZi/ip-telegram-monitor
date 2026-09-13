/**
 * Weather Checker Service
 *
 * Fetches today's weather forecast and air-quality (dust) data from Open-Meteo.
 *
 * Why Open-Meteo?
 * - Completely free, NO API key or signup required
 * - Separate Air Quality API returns airborne DUST (µg/m³), which is what lets
 *   us detect hamsin / sharav / dust storms - not available in most free APIs
 * - Returns temperature, feels-like, wind gusts, humidity, rain and WMO codes
 *
 * Key Concepts:
 * - Two endpoints: forecast + air-quality, merged into one WeatherData object
 * - Timezone-aware: we ask the API to align "today" to WEATHER_TIMEZONE
 * - Resilient: if air-quality fails, we still return the forecast (dust = null)
 */

import axios from 'axios';
import { config } from '../config/env';
import { getLogger } from '../utils/logger';

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const AIR_QUALITY_URL = 'https://air-quality-api.open-meteo.com/v1/air-quality';

/**
 * Normalized weather data for a single day (today).
 * Air-quality fields are nullable because that endpoint can fail independently.
 */
export interface WeatherData {
  locationName: string;
  timezone: string;
  date: string; // YYYY-MM-DD, local to WEATHER_TIMEZONE

  tempMax: number; // °C
  tempMin: number; // °C
  apparentMax: number; // °C, "feels like" high
  humidityMin: number | null; // %, daytime minimum (for sharav detection)
  windSpeedMax: number; // km/h
  windGustMax: number; // km/h
  precipitationSum: number; // mm
  precipitationProbMax: number | null; // %
  weatherCode: number; // WMO weather interpretation code
  uvIndexMax: number | null;

  dustMax: number | null; // µg/m³, peak airborne dust today
  pm10Max: number | null; // µg/m³, peak PM10 today
}

/** Raw shape of the fields we request from the forecast endpoint. */
interface ForecastResponse {
  daily: {
    time: string[];
    temperature_2m_max: number[];
    temperature_2m_min: number[];
    apparent_temperature_max: number[];
    wind_speed_10m_max: number[];
    wind_gusts_10m_max: number[];
    precipitation_sum: number[];
    precipitation_probability_max: (number | null)[];
    weather_code: number[];
    uv_index_max: (number | null)[];
  };
  hourly: {
    time: string[];
    relative_humidity_2m: (number | null)[];
  };
}

interface AirQualityResponse {
  hourly: {
    time: string[];
    dust: (number | null)[];
    pm10: (number | null)[];
  };
}

/**
 * Retry an async request on transient failures (5xx, 429, timeouts, network
 * errors). Open-Meteo intermittently returns 503 at the top of the hour — which
 * is exactly when the 07:00 briefing fires — so a single unretried request was
 * enough to silently drop the whole morning notification.
 */
async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  retries = 3,
  baseDelayMs = 2000
): Promise<T> {
  const logger = getLogger();
  let lastError: unknown;

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      // No status = network/timeout error (retry). 5xx and 429 are transient.
      const transient = status === undefined || status >= 500 || status === 429;

      logger.warn(
        `${label} failed (attempt ${attempt}/${retries}` +
          `${status ? `, HTTP ${status}` : ''})${transient ? '' : ' - non-retryable'}`
      );

      if (!transient || attempt === retries) break;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt));
    }
  }

  throw lastError;
}

/** Max of an array of possibly-null numbers, or null if none are present. */
function maxOrNull(values: (number | null)[]): number | null {
  const nums = values.filter((v): v is number => typeof v === 'number' && !isNaN(v));
  return nums.length > 0 ? Math.max(...nums) : null;
}

/** Min of an array of possibly-null numbers, or null if none are present. */
function minOrNull(values: (number | null)[]): number | null {
  const nums = values.filter((v): v is number => typeof v === 'number' && !isNaN(v));
  return nums.length > 0 ? Math.min(...nums) : null;
}

/**
 * Fetch today's forecast from Open-Meteo.
 */
async function fetchForecast(): Promise<ForecastResponse> {
  return withRetry('Forecast fetch', async () => {
    const response = await axios.get<ForecastResponse>(FORECAST_URL, {
      timeout: config.WEATHER_TIMEOUT_MS,
      headers: { 'User-Agent': 'IP-Monitor-Weather/1.0' },
      params: {
        latitude: config.WEATHER_LATITUDE,
        longitude: config.WEATHER_LONGITUDE,
        timezone: config.WEATHER_TIMEZONE,
        forecast_days: 1,
        daily: [
          'temperature_2m_max',
          'temperature_2m_min',
          'apparent_temperature_max',
          'wind_speed_10m_max',
          'wind_gusts_10m_max',
          'precipitation_sum',
          'precipitation_probability_max',
          'weather_code',
          'uv_index_max',
        ].join(','),
        hourly: 'relative_humidity_2m',
        wind_speed_unit: 'kmh',
      },
    });
    return response.data;
  });
}

/**
 * Fetch today's airborne dust / PM10 from Open-Meteo's air-quality API.
 * Returns null on failure so a briefing can still be sent without dust data.
 */
async function fetchAirQuality(): Promise<AirQualityResponse | null> {
  try {
    return await withRetry('Air-quality fetch', async () => {
      const response = await axios.get<AirQualityResponse>(AIR_QUALITY_URL, {
        timeout: config.WEATHER_TIMEOUT_MS,
        headers: { 'User-Agent': 'IP-Monitor-Weather/1.0' },
        params: {
          latitude: config.WEATHER_LATITUDE,
          longitude: config.WEATHER_LONGITUDE,
          timezone: config.WEATHER_TIMEZONE,
          forecast_days: 1,
          hourly: 'dust,pm10',
        },
      });
      return response.data;
    });
  } catch (error) {
    getLogger().warn('Air-quality (dust) fetch failed - continuing without dust data', error);
    return null;
  }
}

/**
 * Get today's weather + air-quality for the configured location.
 * Throws only if the core forecast cannot be fetched.
 */
export async function getWeather(): Promise<WeatherData> {
  const logger = getLogger();
  logger.info(
    `Fetching weather for ${config.WEATHER_LOCATION_NAME} ` +
      `(${config.WEATHER_LATITUDE}, ${config.WEATHER_LONGITUDE})`
  );

  // Forecast is required; air-quality is best-effort. Fetch in parallel.
  const [forecast, airQuality] = await Promise.all([fetchForecast(), fetchAirQuality()]);

  const daily = forecast.daily;
  if (!daily || !daily.time || daily.time.length === 0) {
    throw new Error('Open-Meteo returned no daily forecast data');
  }

  const dustMax = airQuality ? maxOrNull(airQuality.hourly.dust) : null;
  const pm10Max = airQuality ? maxOrNull(airQuality.hourly.pm10) : null;

  const data: WeatherData = {
    locationName: config.WEATHER_LOCATION_NAME,
    timezone: config.WEATHER_TIMEZONE,
    date: daily.time[0] ?? '',
    tempMax: daily.temperature_2m_max[0] ?? NaN,
    tempMin: daily.temperature_2m_min[0] ?? NaN,
    apparentMax: daily.apparent_temperature_max[0] ?? NaN,
    humidityMin: minOrNull(forecast.hourly?.relative_humidity_2m ?? []),
    windSpeedMax: daily.wind_speed_10m_max[0] ?? NaN,
    windGustMax: daily.wind_gusts_10m_max[0] ?? NaN,
    precipitationSum: daily.precipitation_sum[0] ?? 0,
    precipitationProbMax: daily.precipitation_probability_max?.[0] ?? null,
    weatherCode: daily.weather_code[0] ?? 0,
    uvIndexMax: daily.uv_index_max?.[0] ?? null,
    dustMax,
    pm10Max,
  };

  logger.info(
    `Weather fetched: max ${data.tempMax}°C, gusts ${data.windGustMax}km/h, ` +
      `dust ${data.dustMax ?? 'n/a'}µg/m³, code ${data.weatherCode}`
  );

  return data;
}

/**
 * WMO weather interpretation code -> { emoji, text }.
 * See https://open-meteo.com/en/docs (WMO Weather interpretation codes).
 */
export function describeWeatherCode(code: number): { emoji: string; text: string } {
  const map: Record<number, { emoji: string; text: string }> = {
    0: { emoji: '☀️', text: 'Clear sky' },
    1: { emoji: '🌤️', text: 'Mainly clear' },
    2: { emoji: '⛅', text: 'Partly cloudy' },
    3: { emoji: '☁️', text: 'Overcast' },
    45: { emoji: '🌫️', text: 'Fog' },
    48: { emoji: '🌫️', text: 'Freezing fog' },
    51: { emoji: '🌦️', text: 'Light drizzle' },
    53: { emoji: '🌦️', text: 'Drizzle' },
    55: { emoji: '🌦️', text: 'Heavy drizzle' },
    56: { emoji: '🌧️', text: 'Freezing drizzle' },
    57: { emoji: '🌧️', text: 'Freezing drizzle' },
    61: { emoji: '🌧️', text: 'Light rain' },
    63: { emoji: '🌧️', text: 'Rain' },
    65: { emoji: '🌧️', text: 'Heavy rain' },
    66: { emoji: '🌧️', text: 'Freezing rain' },
    67: { emoji: '🌧️', text: 'Freezing rain' },
    71: { emoji: '🌨️', text: 'Light snow' },
    73: { emoji: '🌨️', text: 'Snow' },
    75: { emoji: '🌨️', text: 'Heavy snow' },
    77: { emoji: '🌨️', text: 'Snow grains' },
    80: { emoji: '🌦️', text: 'Rain showers' },
    81: { emoji: '🌦️', text: 'Rain showers' },
    82: { emoji: '⛈️', text: 'Violent rain showers' },
    85: { emoji: '🌨️', text: 'Snow showers' },
    86: { emoji: '🌨️', text: 'Heavy snow showers' },
    95: { emoji: '⛈️', text: 'Thunderstorm' },
    96: { emoji: '⛈️', text: 'Thunderstorm with hail' },
    99: { emoji: '⛈️', text: 'Thunderstorm with heavy hail' },
  };
  return map[code] ?? { emoji: '🌡️', text: `Code ${code}` };
}
