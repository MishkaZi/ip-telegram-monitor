/**
 * Image Generation (ImGen) Monitor Service
 *
 * - Polls the ImGen web app for the gaming PC's image-server status and
 *   notifies on online/offline transitions (debounced)
 * - Keeps per-chat generation settings (model, aspect, count, style) in
 *   data/imgen-settings.json
 * - Builds generation requests and waits for jobs to finish
 *
 * Telegram UI lives in TelegramService; this class holds the logic.
 */

import fs from 'fs';
import path from 'path';
import { config } from '../config/env';
import { getLogger } from '../utils/logger';
import {
  imgenClient,
  ImgenApiError,
  type ImgenGenerateParams,
  type ImgenJob,
  type ImgenModel,
  type ImgenSize,
  type ImgenStatus,
} from './imgen-client';
import type { TelegramService } from './telegram';

export interface ImgenChatSettings {
  model?: string;
  aspect: string;
  count: number;
  style?: string;
  /** AI prompt writer on/off (default on when the server has one). */
  aiWrite?: boolean;
}

const DEFAULT_SETTINGS: ImgenChatSettings = { aspect: '1:1', count: 1 };

export const DEFAULT_ASPECTS: ImgenSize[] = [
  { label: '1:1', w: 1024, h: 1024 },
  { label: '3:2', w: 1216, h: 832 },
  { label: '2:3', w: 832, h: 1216 },
  { label: '4:3', w: 1152, h: 896 },
  { label: '3:4', w: 896, h: 1152 },
  { label: '16:9', w: 1344, h: 768 },
  { label: '9:16', w: 768, h: 1344 },
  { label: '21:9', w: 1536, h: 640 },
];

export const AUTO_MODEL_ID = 'auto';

/** Pseudo model for "let the AI pick"; sizes are mapped to the chosen model by ImGen. */
const AUTO_MODEL: ImgenModel = {
  id: AUTO_MODEL_ID,
  name: '✨ Auto',
  installed: true,
  missing: [],
  supportsLora: false,
  sizes: DEFAULT_ASPECTS,
  maxPixels: 2_359_296,
  sizeStep: 16,
  presets: [],
};

/** Consecutive identical readings required before announcing a change. */
const DEBOUNCE_READINGS = 2;
const STATUS_CACHE_MS = 15_000;
/** After "Wake PC", announce the server coming online even if notifications are off. */
const WAKE_NOTIFY_WINDOW_MS = 10 * 60_000;
const JOB_POLL_MS = 2_000;

/** One-line human status, e.g. "🟢 Online — RTX 5070 Ti · idle". */
export function formatStatusLine(status: ImgenStatus | null | undefined): string {
  if (!status) return '⚪ ImGen app unreachable';
  if (status.configured === false) return '⚙️ Image server not configured (COMFY_URL)';
  if (status.online) {
    if (status.gaming?.active) return '🎮 PC busy (gaming) - new images start when the game closes';
    const gpu = status.gpu ? status.gpu.name.replace('NVIDIA GeForce ', '') : 'GPU';
    const busy = status.queue.running + status.queue.pending;
    return `🟢 Online — ${gpu} · ${busy ? `queue ${busy}` : 'idle'}`;
  }
  if (status.pcState === 'comfy-down') return '🟠 PC is on, ComfyUI not running';
  if (status.waking) return '🟡 Waking up the PC…';
  if (status.pcState === 'off') return '🔴 PC is off';
  return '🔴 Offline';
}

export class ImgenMonitorService {
  private telegram: TelegramService;
  private timer: NodeJS.Timeout | null = null;
  private lastStatus: ImgenStatus | null = null;
  private lastCheckedAt = 0;
  private appReachable = true;
  private announcedOnline: boolean | null = null;
  private changeReadings = 0;
  private wakeRequestedAt = 0;
  private readonly settingsFile = path.join(config.DATA_DIR, 'imgen-settings.json');
  private settings: Record<string, ImgenChatSettings>;

  constructor(telegram: TelegramService) {
    this.telegram = telegram;
    this.settings = this.loadSettings();
    getLogger().info('Image generation service initialized');
  }

  isEnabled(): boolean {
    return config.IMGEN_ENABLED && config.IMGEN_API_KEY.length > 0;
  }

  /**
   * Start status polling. No-op if the feature is disabled.
   */
  start(): void {
    const logger = getLogger();

    if (!config.IMGEN_ENABLED) {
      logger.info('Image generation is disabled (IMGEN_ENABLED=false)');
      return;
    }
    if (!config.IMGEN_API_KEY) {
      logger.warn('Image generation is disabled: IMGEN_API_KEY is not set');
      return;
    }
    if (this.timer) return;

    logger.info(`Image server status check every ${config.IMGEN_STATUS_INTERVAL_MS / 1000}s via ${config.IMGEN_BASE_URL}`);
    void this.poll();
    this.timer = setInterval(() => void this.poll(), config.IMGEN_STATUS_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // ---------- status ----------

  private async poll(): Promise<void> {
    const logger = getLogger();
    try {
      const status = await imgenClient.getStatus();
      this.remember(status);
      if (!this.appReachable) {
        logger.info('ImGen app reachable again');
        this.appReachable = true;
      }
      await this.handleReading(status.online, status);
    } catch (error) {
      this.lastStatus = null;
      this.lastCheckedAt = Date.now();
      if (this.appReachable) {
        logger.warn('ImGen status check failed', error);
        this.appReachable = false;
      }
      await this.handleReading(false, null);
    }
  }

  private async handleReading(online: boolean, status: ImgenStatus | null): Promise<void> {
    // First reading is the baseline - no message on bot startup.
    if (this.announcedOnline === null) {
      this.announcedOnline = online;
      return;
    }
    if (online === this.announcedOnline) {
      this.changeReadings = 0;
      return;
    }
    if (++this.changeReadings < DEBOUNCE_READINGS) return;

    this.changeReadings = 0;
    this.announcedOnline = online;
    getLogger().info(`Image server is now ${online ? 'ONLINE' : 'OFFLINE'}`);

    const wokeByUs = online && Date.now() - this.wakeRequestedAt < WAKE_NOTIFY_WINDOW_MS;
    if (online) this.wakeRequestedAt = 0;
    if (!config.IMGEN_NOTIFY_STATUS && !wokeByUs) return;

    const message = online
      ? `🟢 Image server is ONLINE\n${formatStatusLine(status)}\n\nTap 🎨 Image or send /img <prompt>.`
      : `🔴 Image server went OFFLINE\n${formatStatusLine(status)}`;
    try {
      await this.telegram.sendImgenStatus(message);
    } catch (error) {
      getLogger().error('Failed to send image server status notification', error);
    }
  }

  private remember(status: ImgenStatus): void {
    this.lastStatus = status;
    this.lastCheckedAt = Date.now();
  }

  /** Last polled status (null if the ImGen app was unreachable). */
  getCachedStatus(): ImgenStatus | null {
    return this.lastStatus;
  }

  async getStatus(refresh = false): Promise<ImgenStatus> {
    if (!refresh && this.lastStatus && Date.now() - this.lastCheckedAt < STATUS_CACHE_MS) {
      return this.lastStatus;
    }
    const status = await imgenClient.getStatus(refresh);
    this.remember(status);
    return status;
  }

  async wake(): Promise<{ alreadyOnline: boolean }> {
    const result = await imgenClient.wake();
    if (!result.alreadyOnline) this.wakeRequestedAt = Date.now();
    return { alreadyOnline: Boolean(result.alreadyOnline) };
  }

  // ---------- jobs ----------

  generate(params: ImgenGenerateParams): Promise<ImgenJob> {
    return imgenClient.generate(params);
  }

  cancelJob(id: string): Promise<ImgenJob> {
    return imgenClient.cancelJob(id);
  }

  fetchImage(jobId: string, index: number, format: 'jpg' | 'png'): Promise<Buffer> {
    return imgenClient.fetchImage(jobId, index, format);
  }

  /**
   * Poll a job until it finishes. `onUpdate` is called for every in-progress
   * snapshot. Cancels the job and throws after IMGEN_TIMEOUT_MS.
   */
  async waitForJob(jobId: string, onUpdate: (job: ImgenJob) => Promise<void>): Promise<ImgenJob> {
    let deadline = Date.now() + config.IMGEN_TIMEOUT_MS;
    let failures = 0;

    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS));

      let job: ImgenJob;
      try {
        job = await imgenClient.getJob(jobId);
        failures = 0;
      } catch (error) {
        if (error instanceof ImgenApiError && error.status === 404) throw error;
        if (++failures >= 5) throw error;
        continue;
      }

      if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') return job;
      await onUpdate(job);
      // Waiting for a game to close or for the prompt writer doesn't count toward the timeout
      // (ImGen expires held jobs and times out the writer itself)
      if (job.status === 'held' || job.status === 'writing' || job.status === 'checking') deadline = Date.now() + config.IMGEN_TIMEOUT_MS;

      if (Date.now() > deadline) {
        await imgenClient.cancelJob(jobId).catch(() => undefined);
        throw new ImgenApiError(`Timed out after ${Math.round(config.IMGEN_TIMEOUT_MS / 1000)}s waiting for the image`);
      }
    }
  }

  // ---------- per-chat settings ----------

  getSettings(chatId: number): ImgenChatSettings {
    return { ...DEFAULT_SETTINGS, ...this.settings[String(chatId)] };
  }

  updateSettings(chatId: number, patch: Partial<ImgenChatSettings>): ImgenChatSettings {
    const next = { ...this.getSettings(chatId), ...patch };
    this.settings[String(chatId)] = next;
    this.saveSettings();
    return next;
  }

  /** The chosen model if usable, otherwise the first installed one. */
  pickModel(settings: ImgenChatSettings, status: ImgenStatus | null): ImgenModel | undefined {
    if (status?.promptWriter?.configured && (!settings.model || settings.model === AUTO_MODEL_ID)) return AUTO_MODEL;
    const models = status?.models ?? [];
    const chosen = models.find((m) => m.id === settings.model);
    if (chosen && (chosen.installed || !status?.online)) return chosen;
    return models.find((m) => m.installed) ?? chosen ?? models[0];
  }

  sizesFor(model: ImgenModel | undefined): ImgenSize[] {
    return model?.sizes?.length ? model.sizes : DEFAULT_ASPECTS;
  }

  describeSettings(settings: ImgenChatSettings, status: ImgenStatus | null): string {
    const model = this.pickModel(settings, status);
    const style = status?.stylePresets.find((s) => s.id === settings.style);
    const writer = status?.promptWriter?.configured
      ? ` · AI writer: ${model?.id === AUTO_MODEL_ID || settings.aiWrite !== false ? 'on' : 'off'}`
      : '';
    return `${model?.name ?? 'default model'} · ${settings.aspect} · ×${settings.count} · style: ${style?.name ?? 'none'}${writer}`;
  }

  /** Turn a prompt + this chat's settings into an ImGen request. */
  buildRequest(chatId: number, prompt: string, status: ImgenStatus): ImgenGenerateParams {
    const settings = this.getSettings(chatId);
    const model = this.pickModel(settings, status);
    if (!model) {
      throw new ImgenApiError('No models configured on the image server (workflows/models.json)');
    }
    if (!model.installed) {
      throw new ImgenApiError(`"${model.name}" is missing files on the PC: ${model.missing.join(', ')}`);
    }

    const sizes = this.sizesFor(model);
    const size = sizes.find((s) => s.label === settings.aspect) ?? sizes[0] ?? DEFAULT_ASPECTS[0]!;
    const style = status.stylePresets.find((s) => s.id === settings.style);
    const batch = Math.min(Math.max(1, settings.count), status.limits.maxBatch);
    const enhance = model.id === AUTO_MODEL_ID || (Boolean(status.promptWriter?.configured) && settings.aiWrite !== false);

    // ImGen applies the style itself (as a hint for the prompt writer, or as a prompt suffix)
    return {
      model: model.id,
      prompt,
      style: style?.id,
      enhance: enhance || undefined,
      width: size.w,
      height: size.h,
      batch,
    };
  }

  private loadSettings(): Record<string, ImgenChatSettings> {
    try {
      if (!fs.existsSync(this.settingsFile)) return {};
      return JSON.parse(fs.readFileSync(this.settingsFile, 'utf8')) as Record<string, ImgenChatSettings>;
    } catch (error) {
      getLogger().warn('Failed to read image settings, using defaults', error);
      return {};
    }
  }

  private saveSettings(): void {
    try {
      fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true });
      fs.writeFileSync(this.settingsFile, JSON.stringify(this.settings, null, 2));
    } catch (error) {
      // Nice-to-have: settings still apply in memory until restart
      getLogger().error('Failed to save image settings', error);
    }
  }
}
