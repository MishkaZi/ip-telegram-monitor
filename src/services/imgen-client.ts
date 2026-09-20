/**
 * ImGen API Client
 *
 * Talks to the ImGen web app (/srv/apps/imgen), which fronts ComfyUI on the
 * gaming PC. Authenticates with a static Bearer key (IMGEN_API_KEY).
 */

import axios from 'axios';
import { config } from '../config/env';

export interface ImgenSize {
  label: string;
  w: number;
  h: number;
}

export interface ImgenModel {
  id: string;
  name: string;
  installed: boolean;
  missing: string[];
  supportsLora: boolean;
  sizes: ImgenSize[];
  maxPixels: number;
  sizeStep: number;
  presets: Array<{ id: string; name: string }>;
  /** Offered to the prompt writer in Auto mode. */
  autoEligible?: boolean;
  /** Needs an uploaded reference image (ControlNet) — not usable from the bot. */
  supportsReference?: boolean;
}

export interface ImgenStylePreset {
  id: string;
  name: string;
  suffix: string;
}

export interface ImgenStatus {
  online: boolean;
  configured?: boolean;
  pcState: 'online' | 'comfy-down' | 'off' | 'unknown';
  gpu?: { name: string; vramTotal: number; vramFree: number };
  queue: { running: number; pending: number };
  waking: boolean;
  wakeConfigured: boolean;
  /** Gaming watcher on the PC; null when unknown. New jobs are held while active. */
  gaming?: { active: boolean; reason?: string; since?: string } | null;
  /** LLM on the PC that turns ideas into detailed prompts. */
  promptWriter?: { configured: boolean; online: boolean };
  models: ImgenModel[];
  stylePresets: ImgenStylePreset[];
  limits: { maxBatch: number; maxPixels: number };
}

/** `expired`: held for a game longer than ImGen's HOLD_MAX_MS — the job has to be sent again. */
export type ImgenJobStatus = 'held' | 'writing' | 'queued' | 'running' | 'checking' | 'done' | 'error' | 'cancelled' | 'expired';
export const IMGEN_SETTLED: readonly ImgenJobStatus[] = ['done', 'error', 'cancelled', 'expired'];

export interface ImgenJob {
  id: string;
  status: ImgenJobStatus;
  progress: { value: number; max: number; percent: number } | null;
  queuePosition: number | null;
  params: {
    model: string;
    prompt: string;
    width: number;
    height: number;
    batch: number;
    seed: number;
    steps: number;
    cfg: number;
  };
  images: number;
  error?: string;
  durationMs?: number;
  /** What the user typed, when the AI prompt writer rewrote it into params.prompt. */
  originalPrompt?: string;
  aiWritten?: boolean;
  /** AI check-and-redraw loop (only for AI-written jobs). */
  review?: { round: number; maxRounds: number; notes: string[]; verdict?: 'passed' | 'best-effort'; score?: number };
}

export interface ImgenGenerateParams {
  /** Model id, or "auto" to let the prompt writer choose. */
  model: string;
  prompt: string;
  width: number;
  height: number;
  batch: number;
  seed?: number;
  /** Style preset id. */
  style?: string;
  /** Run the AI prompt writer first. */
  enhance?: boolean;
}

export class ImgenApiError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'ImgenApiError';
  }
}

const http = axios.create({
  baseURL: config.IMGEN_BASE_URL,
  timeout: 15000,
  headers: {
    Authorization: `Bearer ${config.IMGEN_API_KEY}`,
    'User-Agent': 'IP-Monitor-Imgen/1.0',
  },
});

/** Extracts the `{ error }` message ImGen returns, including from binary responses. */
function toApiError(error: unknown): ImgenApiError {
  if (!axios.isAxiosError(error)) {
    return new ImgenApiError(error instanceof Error ? error.message : String(error));
  }
  const status = error.response?.status;
  if (!status) {
    return new ImgenApiError(`ImGen app unreachable (${error.code ?? error.message})`);
  }
  let data: unknown = error.response?.data;
  if (Buffer.isBuffer(data) || data instanceof ArrayBuffer) {
    try {
      data = JSON.parse(Buffer.from(data as ArrayBuffer).toString('utf8'));
    } catch {
      data = undefined;
    }
  }
  const message = data && typeof data === 'object' && 'error' in data ? String((data as { error: unknown }).error) : undefined;
  return new ImgenApiError(message ?? `ImGen request failed (HTTP ${status})`, status);
}

async function call<T>(fn: () => Promise<{ data: T }>): Promise<T> {
  try {
    return (await fn()).data;
  } catch (error) {
    throw toApiError(error);
  }
}

export const imgenClient = {
  getStatus: async (refresh = false) => {
    const status = await call<ImgenStatus>(() => http.get('/api/status', { params: refresh ? { refresh: 1 } : undefined }));
    // Reference-image models need an upload the bot doesn't offer; hide them so the buttons stay usable.
    return { ...status, models: status.models.filter((m) => !m.supportsReference) };
  },

  generate: async (params: ImgenGenerateParams) =>
    (await call<{ job: ImgenJob }>(() => http.post('/api/generate', params))).job,

  getJob: async (id: string) =>
    (await call<{ job: ImgenJob }>(() => http.get(`/api/jobs/${encodeURIComponent(id)}`))).job,

  cancelJob: async (id: string) =>
    (await call<{ job: ImgenJob }>(() => http.delete(`/api/jobs/${encodeURIComponent(id)}`))).job,

  fetchImage: async (jobId: string, index: number, format: 'jpg' | 'png'): Promise<Buffer> => {
    const data = await call<ArrayBuffer>(() =>
      http.get('/api/image', {
        params: { job: jobId, i: index, format, q: 92 },
        responseType: 'arraybuffer',
        timeout: 60000,
      })
    );
    return Buffer.from(data);
  },

  wake: () => call<{ ok?: boolean; alreadyOnline?: boolean }>(() => http.post('/api/wake')),
};
