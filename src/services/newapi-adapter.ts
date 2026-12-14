import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { resolveBrandAddresses } from '../../gateway/brand-network.ts';
import {
  ProviderError,
  readCappedText,
  retryRead,
  streamMedia,
  type Fetcher,
} from '../../gateway/network.ts';
import type { Modality, Model } from '../../shared/gateway.ts';
import { generationOptions } from '../../shared/generation-options.ts';
import {
  GatewayError,
  buildGatewayPollError,
  normalizeGatewayErrorMessage,
  parseRetryAfterMs,
  type GatewayBillingSummary,
  type GatewayCallContext,
  type GatewayCompleteJsonInput,
  type GatewayCompleteJsonResult,
  type GatewaySubmitInput,
  type GatewayTaskOutput,
  type GatewayTaskPollResult,
  type LinkModelEntry,
  type PlatformModelGateway,
  type TranscriptSegment,
} from './model-gateway.ts';
import type { ModelCatalogCache } from './opendesign-adapter.ts';

const VALID_MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,179}$/;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_REF_IMAGE_BYTES = 20 * 1024 * 1024;
const MODEL_CACHE_TTL_SEC = 300;
const SYNC_TASK_PREFIX = 'newapi_sync_';
const REF_ASSET_PREFIX = 'newapi_ref_';
const MAX_CACHED_SYNC_RESULTS = 200;
const MAX_STAGED_REFERENCES = 200;
const STAGED_REFERENCE_TTL_MS = 30 * 60_000;

export interface NewApiModelOverride {
  /** Exact New API model ID (e.g. `doubao-seedance-1-0-pro`, `kling-v2-master`, `gpt-image-1`). */
  readonly id: string;
  readonly modality: Modality;
  readonly mode?: 'text-to-image' | 'text-to-video' | 'text-to-audio' | 'text-to-speech';
  readonly label?: string;
  readonly supportsImageReference?: boolean;
  readonly maxInputImages?: number;
  readonly defaults?: Record<string, unknown>;
  /** Optional provider capability metadata (sizes, profiles, ratios, resolutions, durations, output_formats, voices). */
  readonly nativeOptions?: Record<string, unknown>;
  /** Set `false` to exclude a model returned by `GET /v1/models` from media discovery. */
  readonly enabled?: boolean;
}

export interface NewApiGatewayOptions {
  /** Base URL of the self-hosted New API deployment (e.g. `http://127.0.0.1:3000` or `http://new-api:3000`). */
  baseUrl: string;
  /** Static New API Bearer token (`sk-...`), used for local dev/single-tenant mode or fallback. */
  apiKey?: string;
  /**
   * Dynamic per-workspace Bearer token resolver (e.g. backed by `NewApiProvisioner`).
   * Takes precedence over static `apiKey` for authenticated workspaces.
   */
  resolveApiKey?: (ctx: GatewayCallContext) => Promise<string>;
  /** Optional model metadata overrides merged with `GET /v1/models`. */
  catalogOverrides?: readonly NewApiModelOverride[];
  /** Optional JSON string parsed into `catalogOverrides` (from `NEW_API_MODEL_CATALOG_JSON`). */
  catalogOverridesJson?: string;
  /** Default ASR model for `/v1/audio/transcriptions` (defaults to `whisper-1`). */
  defaultAsrModel?: string;
  /** Default lightweight chat model for `completeJson` (e.g. `NEW_API_MEMORY_MODEL`). */
  defaultMemoryModel?: string;
  /** Maximum reference image byte size accepted by `uploadReference`. */
  maxRefImageBytes?: number;
  /**
   * Optional hook to resolve a staged reference image into a reachable URL
   * (for example, a short-lived S3/OSS presigned URL when upstream cloud video
   * vendors require public HTTP image URLs instead of multipart uploads).
   */
  resolveReferenceUrl?: (
    ctx: GatewayCallContext,
    input: { bytes: Buffer; mimeType: string; idempotencyKey: string },
  ) => Promise<string | null>;
  /** Custom HTTP fetcher (defaults to Node `fetch` for the explicitly trusted `baseUrl`). */
  fetcher?: Fetcher;
  /** Custom streaming media fetcher for external URLs (defaults to SSRF-checked `streamMedia`). */
  mediaStreamer?: (url: string, init: RequestInit) => Promise<Response>;
  /** Opt-in DoH public-IP fallback when OS DNS returns proxy Fake-IP (`198.18.0.0/15`). */
  allowDohFakeIpFallback?: boolean;
  /** Optional Redis/in-memory model catalog cache. */
  cache?: ModelCatalogCache;
}

interface StagedReference {
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly url?: string;
  readonly createdAt: number;
}

function bufferToStream(buf: Buffer): ReadableStream<Uint8Array> {
  return Readable.toWeb(Readable.from([buf])) as ReadableStream<Uint8Array>;
}

function normalizeNewApiBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
}

const INSUFFICIENT_BALANCE_CODE_RE =
  /insufficient_balance|insufficient_quota|quota_exceeded|trial_exhausted|balance_not_enough|payment_required/i;
const INSUFFICIENT_BALANCE_MSG_RE =
  /insufficient[_\s-]?balance|quota[_\s-]?exceeded|trial[_\s-]?exhausted|免费试用次数已用完|余额不足|额度已用完|欠费/i;
const GENERIC_OUTER_ERROR_CODES = new Set(['fail_to_fetch_task', 'new_api_error', 'upstream_error']);

function parseEmbeddedUpstreamError(rawMessage: string): {
  code?: string;
  type?: string;
  message?: string;
  httpCode?: number;
} | null {
  const trimmed = rawMessage.trim();
  if (!trimmed.startsWith('{')) return null;
  const jsonPart = trimmed.replace(/\s*\(request id:[^)]*\)\s*$/i, '').trim();
  try {
    const parsed = JSON.parse(jsonPart) as Record<string, unknown>;
    const inner =
      parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
        ? (parsed.error as Record<string, unknown>)
        : parsed;
    const code = typeof inner.code === 'string' && inner.code.trim() ? inner.code.trim() : undefined;
    const type = typeof inner.type === 'string' && inner.type.trim() ? inner.type.trim() : undefined;
    const message = typeof inner.message === 'string' && inner.message.trim() ? inner.message.trim() : undefined;
    const rawHttp = inner.http_code ?? inner.status ?? parsed.http_code ?? parsed.status;
    const parsedHttp = typeof rawHttp === 'number' ? rawHttp : typeof rawHttp === 'string' ? Number(rawHttp) : NaN;
    const httpCode = Number.isFinite(parsedHttp) && parsedHttp >= 100 && parsedHttp < 600 ? parsedHttp : undefined;
    if (!code && !type && !message && !httpCode) return null;
    return { code, type, message, httpCode };
  } catch {
    return null;
  }
}

function parseErrorBody(
  rawText: string,
  httpStatus?: number,
): { code?: string; message?: string; retryable?: boolean } {
  if (!rawText) return {};
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const errObj =
      parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
        ? (parsed.error as Record<string, unknown>)
        : undefined;
    const rawCode =
      (typeof errObj?.code === 'string' && errObj.code) ||
      (typeof errObj?.type === 'string' && errObj.type) ||
      (typeof parsed.code === 'string' && parsed.code) ||
      undefined;
    const outerCode = rawCode && /^[a-zA-Z0-9_-]{1,100}$/.test(rawCode) ? rawCode : undefined;
    const outerMessage =
      (typeof errObj?.message === 'string' && errObj.message.trim()) ||
      (typeof parsed.message === 'string' && parsed.message.trim()) ||
      undefined;
    const embedded = outerMessage ? parseEmbeddedUpstreamError(outerMessage) : null;
    const innerCode =
      embedded?.code && /^[a-zA-Z0-9_-]{1,100}$/.test(embedded.code)
        ? embedded.code
        : embedded?.type && /^[a-zA-Z0-9_-]{1,100}$/.test(embedded.type)
          ? embedded.type
          : undefined;
    const message = embedded?.message ?? outerMessage;

    const isBalanceError =
      httpStatus === 402 ||
      embedded?.httpCode === 402 ||
      [outerCode, embedded?.code, embedded?.type].some((v) => Boolean(v && INSUFFICIENT_BALANCE_CODE_RE.test(v))) ||
      Boolean(message && INSUFFICIENT_BALANCE_MSG_RE.test(message));
    if (isBalanceError) {
      return { code: 'insufficient_balance', message, retryable: false };
    }

    const code =
      embedded?.httpCode === 429 && innerCode !== 'tier_limit_exceeded'
        ? 'rate_limited'
        : outerCode && !GENERIC_OUTER_ERROR_CODES.has(outerCode)
          ? outerCode
          : (innerCode ?? (httpStatus === 429 ? 'rate_limited' : outerCode));
    const retryable =
      embedded?.httpCode === 429 || (embedded?.httpCode !== undefined && embedded.httpCode >= 500)
        ? true
        : embedded?.httpCode !== undefined && embedded.httpCode >= 400 && embedded.httpCode < 500
          ? false
          : undefined;
    return { code, message, retryable };
  } catch {
    return {};
  }
}

export function parseNewApiCatalogOverrides(rawJson?: string): NewApiModelOverride[] {
  if (!rawJson || !rawJson.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new GatewayError(
      'invalid_request',
      `Invalid NEW_API_MODEL_CATALOG_JSON: ${error instanceof Error ? error.message : String(error)}`,
      { status: 500 },
    );
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).models)
      ? ((parsed as Record<string, unknown>).models as unknown[])
      : null;
  if (!items) {
    throw new GatewayError(
      'invalid_request',
      'NEW_API_MODEL_CATALOG_JSON must be a JSON array or {"models": [...]}',
      { status: 500 },
    );
  }

  const overrides: NewApiModelOverride[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || !VALID_MODEL_ID_REGEX.test(row.id.trim())) continue;
    if (row.modality !== 'image' && row.modality !== 'video' && row.modality !== 'audio') continue;
    const mode =
      row.mode === 'text-to-image' ||
      row.mode === 'text-to-video' ||
      row.mode === 'text-to-audio' ||
      row.mode === 'text-to-speech'
        ? row.mode
        : undefined;
    overrides.push({
      id: row.id.trim(),
      modality: row.modality,
      ...(mode ? { mode } : {}),
      ...(typeof row.label === 'string' && row.label.trim() ? { label: row.label.trim() } : {}),
      ...(typeof row.supportsImageReference === 'boolean'
        ? { supportsImageReference: row.supportsImageReference }
        : {}),
      ...(typeof row.maxInputImages === 'number' &&
      Number.isInteger(row.maxInputImages) &&
      row.maxInputImages >= 0
        ? { maxInputImages: row.maxInputImages }
        : {}),
      ...(row.defaults && typeof row.defaults === 'object' && !Array.isArray(row.defaults)
        ? { defaults: row.defaults as Record<string, unknown> }
        : {}),
      ...(row.nativeOptions && typeof row.nativeOptions === 'object' && !Array.isArray(row.nativeOptions)
        ? { nativeOptions: row.nativeOptions as Record<string, unknown> }
        : {}),
      ...(typeof row.enabled === 'boolean' ? { enabled: row.enabled } : {}),
    });
  }
  return overrides;
}

const AUDIO_TRANSCRIPTION_PATTERN = /(?:^|[-_/])(whisper|transcribe|asr|stt)(?:$|[-_/.0-9])/i;
const AUDIO_MUSIC_PATTERN = /(?:^|[-_/])(suno|chirp|udio|music|mureka|seed-song)(?:$|[-_/.0-9])/i;
const AUDIO_TTS_PATTERN = /(?:^|[-_/])(tts|speech|cosyvoice|kokoro|elevenlabs|fish-speech|minimax-speech)(?:$|[-_/.0-9])/i;
const IMAGE_EXPLICIT_PATTERN =
  /(?:^|[-_/])(gpt-image|dall-e|flux|imagen|nano-banana|seedream|wanx|qwen-image|ideogram|recraft|midjourney|sdxl|stable-diffusion|kolors|t2i|i2i|image)(?:$|[-_/.0-9])/i;
const VIDEO_EXPLICIT_PATTERN =
  /(?:^|[-_/])(sora|kling|veo|vidu|seedance|hailuo|minimax-video|video-01|runway|luma|pika|cogvideo|wan|t2v|i2v|video)(?:$|[-_/.0-9])/i;
const JIMENG_PATTERN = /(?:^|[-_/])jimeng(?:$|[-_/.0-9])/i;

/**
 * Heuristic classifier for flat model IDs returned by New API's `GET /v1/models`.
 * Returns `null` for text/chat/embedding/ASR models so they stay out of media discovery
 * and remain available in `listLinkModels`.
 */
export function classifyNewApiModel(
  modelId: string,
  override?: NewApiModelOverride,
): Model | null {
  if (override) {
    if (override.enabled === false) return null;
    const mode =
      override.mode ??
      (override.modality === 'image'
        ? 'text-to-image'
        : override.modality === 'video'
          ? 'text-to-video'
          : 'text-to-speech');
    const model: Model = {
      id: `opendesign:${modelId}`,
      provider: 'opendesign',
      modelId,
      label: override.label ?? modelId,
      modality: override.modality,
      mode,
      source: 'live',
      ...(override.supportsImageReference !== undefined
        ? { supportsImageReference: override.supportsImageReference }
        : override.modality === 'image'
          ? { supportsImageReference: true }
          : {}),
      ...(override.maxInputImages !== undefined
        ? { maxInputImages: override.maxInputImages }
        : override.modality === 'image'
          ? { maxInputImages: 4 }
          : override.modality === 'video'
            ? { maxInputImages: 1 }
            : {}),
      ...(override.defaults ? { defaults: override.defaults } : {}),
      ...(override.nativeOptions ? { nativeOptions: override.nativeOptions } : {}),
    };
    const opts = generationOptions(model);
    if (opts) model.generationOptions = opts;
    return model;
  }

  // Exclude ASR/STT models from generation catalog (they are used by transcribeAudio).
  if (AUDIO_TRANSCRIPTION_PATTERN.test(modelId)) return null;

  let modality: Modality | null = null;
  let mode: 'text-to-image' | 'text-to-video' | 'text-to-audio' | 'text-to-speech' | null = null;

  if (AUDIO_MUSIC_PATTERN.test(modelId)) {
    modality = 'audio';
    mode = 'text-to-audio';
  } else if (AUDIO_TTS_PATTERN.test(modelId)) {
    modality = 'audio';
    mode = 'text-to-speech';
  } else if (JIMENG_PATTERN.test(modelId)) {
    const isVideo = /video|i2v|t2v/i.test(modelId);
    modality = isVideo ? 'video' : 'image';
    mode = isVideo ? 'text-to-video' : 'text-to-image';
  } else if (IMAGE_EXPLICIT_PATTERN.test(modelId) && !VIDEO_EXPLICIT_PATTERN.test(modelId)) {
    modality = 'image';
    mode = 'text-to-image';
  } else if (VIDEO_EXPLICIT_PATTERN.test(modelId)) {
    // Disambiguate Wan image variants (e.g. `wan2.6-t2i` / `wan-image`) vs Wan video models.
    const isExplicitImage = /(?:^|[-_/])(t2i|i2i|image)(?:$|[-_/.0-9])/i.test(modelId);
    modality = isExplicitImage ? 'image' : 'video';
    mode = isExplicitImage ? 'text-to-image' : 'text-to-video';
  }

  if (!modality || !mode) return null;

  const model: Model = {
    id: `opendesign:${modelId}`,
    provider: 'opendesign',
    modelId,
    label: modelId,
    modality,
    mode,
    source: 'live',
    ...(modality === 'image' ? { supportsImageReference: true, maxInputImages: 4 } : {}),
    ...(modality === 'video' ? { maxInputImages: 1 } : {}),
  };
  const opts = generationOptions(model);
  if (opts) model.generationOptions = opts;
  return model;
}

function fileExtensionForMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    default:
      return 'bin';
  }
}

function mimeForAudioFormat(format: unknown): string {
  switch (typeof format === 'string' ? format.toLowerCase() : '') {
    case 'wav':
      return 'audio/wav';
    case 'flac':
      return 'audio/flac';
    case 'opus':
      return 'audio/opus';
    case 'aac':
      return 'audio/aac';
    case 'pcm':
      return 'audio/pcm';
    default:
      return 'audio/mpeg';
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isAsyncAudioTaskModel(modelId: string, mode?: string): boolean {
  if (mode === 'text-to-audio') return true;
  return /^doubao-(?:seed-)?(?:tts|music|song|audio)\b/i.test(modelId.trim());
}

function extractAsyncTaskId(body: Record<string, unknown>): string {
  const data = asRecord(body.data);
  const resultUpper = asRecord(body.Result);
  const resultLower = asRecord(body.result);
  const candidates: unknown[] = [
    body.id,
    body.task_id,
    data?.task_id,
    data?.id,
    resultUpper?.TaskID,
    resultUpper?.TaskId,
    resultUpper?.task_id,
    resultLower?.TaskID,
    resultLower?.TaskId,
    resultLower?.task_id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return '';
}

function extractVideoDownloadUrl(body: Record<string, unknown>): string | undefined {
  const candidates: unknown[] = [
    body.video_url,
    body.url,
    body.output_url,
    asRecord(body.data)?.video_url,
    asRecord(body.data)?.url,
    asRecord(body.output)?.video_url,
    asRecord(body.output)?.url,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function extractAudioDownloadUrl(body: Record<string, unknown>): string | undefined {
  const data = asRecord(body.data);
  const resultUpper = asRecord(body.Result);
  const resultLower = asRecord(body.result);
  const songDetailUpper = asRecord(resultUpper?.SongDetail);
  const songDetailLower = asRecord(resultLower?.SongDetail);
  const output = asRecord(body.output);
  const candidates: unknown[] = [
    body.audio_url,
    body.audioUrl,
    body.url,
    body.output_url,
    data?.audio_url,
    data?.audioUrl,
    data?.url,
    songDetailUpper?.AudioUrl,
    songDetailUpper?.AudioURL,
    resultUpper?.AudioUrl,
    resultUpper?.AudioURL,
    songDetailLower?.AudioUrl,
    songDetailLower?.AudioURL,
    resultLower?.AudioUrl,
    resultLower?.AudioURL,
    output?.audio_url,
    output?.url,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function parseAsyncAudioStatus(
  body: Record<string, unknown>,
): { kind: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'; raw: string } {
  const data = asRecord(body.data);
  const resultUpper = asRecord(body.Result);
  const resultLower = asRecord(body.result);
  const rawVal =
    body.status ??
    data?.task_status ??
    data?.status ??
    resultUpper?.Status ??
    resultUpper?.status ??
    resultLower?.Status ??
    resultLower?.status;

  if (typeof rawVal === 'number' && Number.isInteger(rawVal)) {
    if (rawVal === 0) return { kind: 'pending', raw: '0' };
    if (rawVal === 1) return { kind: 'running', raw: '1' };
    if (rawVal === 2) return { kind: 'succeeded', raw: '2' };
    if (rawVal === 3) return { kind: 'failed', raw: '3' };
    return { kind: 'unknown', raw: String(rawVal) };
  }

  const raw = typeof rawVal === 'string' ? rawVal.trim() : '';
  const lower = raw.toLowerCase();
  if (lower === '0' || ['queued', 'pending', 'submitted', 'not_start', 'created'].includes(lower)) {
    return { kind: 'pending', raw };
  }
  if (lower === '1' || ['in_progress', 'running', 'processing'].includes(lower)) {
    return { kind: 'running', raw };
  }
  if (lower === '2' || ['completed', 'succeeded', 'success'].includes(lower)) {
    return { kind: 'succeeded', raw };
  }
  if (['cancelled', 'canceled'].includes(lower)) {
    return { kind: 'cancelled', raw };
  }
  if (lower === '3' || ['failed', 'failure', 'error', 'expired'].includes(lower)) {
    return { kind: 'failed', raw };
  }
  return { kind: 'unknown', raw };
}

function extractAsyncAudioErrorMessage(body: Record<string, unknown>): string | undefined {
  const errObj = asRecord(body.error);
  const data = asRecord(body.data);
  const resultUpper = asRecord(body.Result);
  const resultLower = asRecord(body.result);
  const candidates: unknown[] = [
    errObj?.message,
    body.fail_reason,
    data?.message,
    resultUpper?.ErrorMessage,
    resultUpper?.Message,
    resultLower?.ErrorMessage,
    resultLower?.Message,
    body.message,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() && candidate.trim().toUpperCase() !== 'OK') {
      return candidate.trim();
    }
  }
  return undefined;
}

function mimeForAudioUrl(url: string): string | undefined {
  const pathname = url.split('?')[0]?.split('#')[0]?.toLowerCase() ?? '';
  if (pathname.endsWith('.mp3')) return 'audio/mpeg';
  if (pathname.endsWith('.wav')) return 'audio/wav';
  if (pathname.endsWith('.ogg') || pathname.endsWith('.opus')) return 'audio/ogg';
  if (pathname.endsWith('.m4a') || pathname.endsWith('.mp4')) return 'audio/mp4';
  if (pathname.endsWith('.flac')) return 'audio/flac';
  if (pathname.endsWith('.aac')) return 'audio/aac';
  return undefined;
}

function isUnsupportedResponseFormatError(error: unknown): boolean {
  if (!(error instanceof GatewayError)) return false;
  if (error.status !== 400 && error.status !== 422) return false;
  const msg = error.message.toLowerCase();
  return (
    msg.includes('response_format') ||
    msg.includes('json_object') ||
    msg.includes('structured') ||
    msg.includes('not supported') ||
    msg.includes('unsupported') ||
    msg.includes('invalid parameter') ||
    msg.includes('unknown field')
  );
}

function extractChatMessageText(body: Record<string, unknown>): string {
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const first = asRecord(choices[0]);
  const message = asRecord(first?.message);
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
      } else {
        const rec = asRecord(part);
        if (typeof rec?.text === 'string') parts.push(rec.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

/**
 * Robustly extracts a top-level JSON object from an LLM text response,
 * tolerating `<think>` blocks, Markdown code fences, and surrounding prose.
 */
export function extractJsonObjectFromText(raw: string): Record<string, unknown> {
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!cleaned) {
    throw new GatewayError('provider_error', 'New API completeJson returned empty content.');
  }

  const tryParseObject = (candidate: string): Record<string, unknown> | null => {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to other extraction strategies
    }
    return null;
  };

  // 1. Direct JSON object
  const direct = tryParseObject(cleaned);
  if (direct) return direct;

  // 2. Markdown code fences (```json ... ``` or ``` ... ```)
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(cleaned)) !== null) {
    const fenced = tryParseObject(match[1] ?? '');
    if (fenced) return fenced;
  }

  // 3. Balanced top-level brace scan respecting JSON string literals and escapes
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          const candidate = tryParseObject(cleaned.slice(start, i + 1));
          if (candidate) return candidate;
          start = -1;
        }
      }
    }
  }

  throw new GatewayError('provider_error', 'New API completeJson returned non-JSON content.');
}

/**
 * Self-hosted New API `PlatformModelGateway` adapter (`MODEL_GATEWAY_MODE=newapi`).
 *
 * Targets New API's unified Bearer-authenticated endpoints:
 * - Discovery & LLM: `GET /v1/models`
 * - Images: `POST /v1/images/generations`, `POST /v1/images/edits`
 * - Videos (`openai_video` host protocol): `POST /v1/videos`, `GET /v1/videos/:task_id`, `GET /v1/videos/:task_id/content`
 * - Audio TTS / ASR: `POST /v1/audio/speech`, `POST /v1/audio/transcriptions`
 */
export class NewApiModelGateway implements PlatformModelGateway {
  readonly providerId = 'opendesign' as const;
  readonly mode = 'newapi' as const;

  private readonly baseUrl: string;
  private readonly baseOrigin: string;
  private readonly apiKey?: string;
  private readonly resolveApiKey?: (ctx: GatewayCallContext) => Promise<string>;
  private readonly defaultAsrModel: string;
  private readonly defaultMemoryModel?: string;
  private readonly maxRefImageBytes: number;
  private readonly overrideMap: Map<string, NewApiModelOverride>;
  private readonly resolveReferenceUrl?: NewApiGatewayOptions['resolveReferenceUrl'];
  private readonly fetcher: Fetcher;
  private readonly mediaStreamer: (url: string, init: RequestInit) => Promise<Response>;
  private readonly cache?: ModelCatalogCache;
  private readonly stagedRefs = new Map<string, StagedReference>();
  private readonly syncResults = new Map<string, GatewayTaskPollResult>();

  constructor(options: NewApiGatewayOptions) {
    this.baseUrl = normalizeNewApiBaseUrl(options.baseUrl);
    this.baseOrigin = new URL(this.baseUrl).origin;
    this.apiKey = options.apiKey?.trim() || undefined;
    this.resolveApiKey = options.resolveApiKey;
    if (!this.apiKey && !this.resolveApiKey) {
      throw new GatewayError(
        'unauthorized',
        'NewApiModelGateway requires either apiKey or resolveApiKey',
        { status: 500 },
      );
    }
    this.defaultAsrModel = options.defaultAsrModel?.trim() || 'whisper-1';
    this.defaultMemoryModel = options.defaultMemoryModel?.trim() || undefined;
    this.maxRefImageBytes = options.maxRefImageBytes ?? DEFAULT_MAX_REF_IMAGE_BYTES;
    this.resolveReferenceUrl = options.resolveReferenceUrl;
    this.fetcher = options.fetcher ?? fetch;
    this.mediaStreamer =
      options.mediaStreamer ??
      (options.fetcher
        ? (url, init) => options.fetcher!(url, { ...init, redirect: 'follow' })
        : (url, init) =>
            streamMedia(
              url,
              init,
              0,
              options.allowDohFakeIpFallback
                ? { resolveAddresses: resolveBrandAddresses }
                : undefined,
            ));
    this.cache = options.cache;

    this.overrideMap = new Map<string, NewApiModelOverride>();
    const parsedFromJson = parseNewApiCatalogOverrides(options.catalogOverridesJson);
    for (const entry of [...parsedFromJson, ...(options.catalogOverrides ?? [])]) {
      this.overrideMap.set(entry.id, entry);
    }
  }

  private async resolveBearerToken(ctx: GatewayCallContext): Promise<string> {
    const workspaceId = ctx.workspaceId?.trim();
    if (this.resolveApiKey && workspaceId && workspaceId !== 'public') {
      const dynamicKey = (await this.resolveApiKey(ctx)).trim();
      if (dynamicKey) return dynamicKey;
    }
    if (this.apiKey) {
      return this.apiKey;
    }
    throw new GatewayError(
      'unauthorized',
      'No New API credential available for this workspace.',
      { status: 401 },
    );
  }

  private async buildHeaders(
    ctx: GatewayCallContext,
    extra: Record<string, string> = {},
  ): Promise<Record<string, string>> {
    const token = await this.resolveBearerToken(ctx);
    return {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...extra,
    };
  }

  private cacheKey(kind: 'media' | 'link', ctx: GatewayCallContext): string {
    const tenantScope = ctx.workspaceId?.trim() || 'global';
    return `om:newapi:${kind}:${this.baseOrigin}:${tenantScope}`;
  }

  private pruneMaps(): void {
    const now = Date.now();
    for (const [id, entry] of this.stagedRefs) {
      if (now - entry.createdAt > STAGED_REFERENCE_TTL_MS || this.stagedRefs.size > MAX_STAGED_REFERENCES) {
        this.stagedRefs.delete(id);
      }
    }
    while (this.syncResults.size > MAX_CACHED_SYNC_RESULTS) {
      const oldestKey = this.syncResults.keys().next().value;
      if (!oldestKey) break;
      this.syncResults.delete(oldestKey);
    }
  }

  private async requestJson(
    url: string,
    init: RequestInit,
    timeoutMs = 120_000,
  ): Promise<Record<string, unknown>> {
    const signal = init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);

    const response = await this.fetcher(url, {
      ...init,
      redirect: 'error',
      signal,
    });

    const rawText = await readCappedText(response, MAX_JSON_BYTES);
    if (!response.ok) {
      const parsedErr = parseErrorBody(rawText, response.status);
      const code =
        parsedErr.code ??
        (response.status === 401
          ? 'unauthorized'
          : response.status === 402
            ? 'insufficient_balance'
            : response.status === 403
              ? 'forbidden_api_key'
              : response.status === 429
                ? 'rate_limited'
                : response.status >= 500
                  ? 'provider_error'
                  : 'invalid_request');
      throw new GatewayError(code, parsedErr.message ?? normalizeGatewayErrorMessage(code, response.status), {
        status: response.status,
        retryable: parsedErr.retryable ?? (response.status === 429 || response.status >= 500),
        retryAfterMs: response.status === 429 ? parseRetryAfterMs(response.headers.get('retry-after')) : undefined,
      });
    }

    if (!rawText.trim()) return {};
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Expected JSON object');
      }
      return parsed as Record<string, unknown>;
    } catch {
      throw new GatewayError('provider_error', 'New API gateway returned invalid JSON', {
        status: response.status,
      });
    }
  }

  private async fetchRawModels(
    ctx: GatewayCallContext,
    signal: AbortSignal,
  ): Promise<Array<{ id: string }>> {
    const headers = await this.buildHeaders(ctx);
    const body = await retryRead(
      () =>
        this.requestJson(
          `${this.baseUrl}/v1/models`,
          {
            method: 'GET',
            headers,
            signal,
          },
          30_000,
        ),
      signal,
      3,
    );
    if (!Array.isArray(body.data)) {
      throw new GatewayError('provider_error', 'New API /v1/models response is missing data array');
    }
    const rows: Array<{ id: string }> = [];
    const seen = new Set<string>();
    for (const raw of body.data) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const id = (raw as Record<string, unknown>).id;
      if (typeof id !== 'string') continue;
      const trimmed = id.trim();
      if (!VALID_MODEL_ID_REGEX.test(trimmed) || seen.has(trimmed)) continue;
      seen.add(trimmed);
      rows.push({ id: trimmed });
    }
    return rows;
  }

  private async fetchRichMediaModels(
    ctx: GatewayCallContext,
    signal: AbortSignal,
  ): Promise<Model[] | null> {
    const headers = await this.buildHeaders(ctx);
    let body: Record<string, unknown>;
    try {
      body = await retryRead(
        () =>
          this.requestJson(
            `${this.baseUrl}/v1/media/models`,
            {
              method: 'GET',
              headers,
              signal,
            },
            30_000,
          ),
        signal,
        3,
      );
    } catch (error) {
      // Older New API deployments without `/v1/media/models` return 404; fall back to `/v1/models`.
      if (error instanceof GatewayError && error.status === 404) {
        return null;
      }
      throw error;
    }

    if (!Array.isArray(body.models)) return null;

    const mediaModels: Model[] = [];
    const seen = new Set<string>();
    for (const raw of body.models) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const row = raw as Record<string, unknown>;
      const rawId = typeof row.id === 'string' ? row.id.trim() : '';
      if (!VALID_MODEL_ID_REGEX.test(rawId) || seen.has(rawId)) continue;

      const override = this.overrideMap.get(rawId);
      if (override?.enabled === false) continue;

      const modalityRaw = override?.modality ?? row.modality;
      if (modalityRaw !== 'image' && modalityRaw !== 'video' && modalityRaw !== 'audio') continue;

      const modeRaw = override?.mode ?? row.mode;
      const mode =
        modeRaw === 'text-to-image' ||
        modeRaw === 'text-to-video' ||
        modeRaw === 'text-to-audio' ||
        modeRaw === 'text-to-speech'
          ? modeRaw
          : modalityRaw === 'image'
            ? 'text-to-image'
            : modalityRaw === 'video'
              ? 'text-to-video'
              : 'text-to-speech';

      const rawCaps =
        row.capabilities && typeof row.capabilities === 'object' && !Array.isArray(row.capabilities)
          ? (row.capabilities as Record<string, unknown>)
          : undefined;
      const mergedNativeOptions =
        rawCaps || override?.nativeOptions
          ? { ...(rawCaps ?? {}), ...(override?.nativeOptions ?? {}) }
          : undefined;

      const supportsImageReference =
        override?.supportsImageReference ??
        (typeof row.supports_image_reference === 'boolean'
          ? row.supports_image_reference
          : typeof mergedNativeOptions?.edits === 'boolean'
            ? mergedNativeOptions.edits
            : undefined);

      const maxInputImages =
        override?.maxInputImages ??
        (typeof row.max_input_images === 'number' &&
        Number.isInteger(row.max_input_images) &&
        row.max_input_images > 0
          ? row.max_input_images
          : typeof mergedNativeOptions?.max_input_images === 'number' &&
              Number.isInteger(mergedNativeOptions.max_input_images) &&
              mergedNativeOptions.max_input_images > 0
            ? mergedNativeOptions.max_input_images
            : undefined);

      const label =
        override?.label ??
        (typeof row.label === 'string' && row.label.trim() ? row.label.trim() : rawId);

      const model: Model = {
        id: `opendesign:${rawId}`,
        provider: 'opendesign',
        modelId: rawId,
        label,
        modality: modalityRaw,
        mode,
        source: 'live',
        ...(supportsImageReference !== undefined ? { supportsImageReference } : {}),
        ...(maxInputImages !== undefined ? { maxInputImages } : {}),
        ...(override?.defaults ? { defaults: override.defaults } : {}),
        ...(mergedNativeOptions ? { nativeOptions: mergedNativeOptions } : {}),
      };
      const opts = generationOptions(model);
      if (opts) model.generationOptions = opts;

      seen.add(rawId);
      mediaModels.push(model);
    }

    return mediaModels;
  }

  async listMediaModels(
    ctx: GatewayCallContext,
    options: { refresh?: boolean } = {},
  ): Promise<Model[]> {
    const key = this.cacheKey('media', ctx);
    if (this.cache && !options.refresh) {
      const cached = await this.cache.get(key);
      if (cached) {
        try {
          const parsed = JSON.parse(cached) as Model[];
          if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        } catch {
          // Corrupt cache entry; fall through to live fetch.
        }
      }
    }

    const signal = ctx.signal ?? new AbortController().signal;
    let mediaModels = await this.fetchRichMediaModels(ctx, signal);
    if (mediaModels === null) {
      const rawModels = await this.fetchRawModels(ctx, signal);
      mediaModels = [];
      for (const row of rawModels) {
        const override = this.overrideMap.get(row.id);
        const classified = classifyNewApiModel(row.id, override);
        if (classified) mediaModels.push(classified);
      }
    }

    if (this.cache) {
      if (mediaModels.length > 0) {
        await this.cache.set(key, JSON.stringify(mediaModels), MODEL_CACHE_TTL_SEC);
      } else {
        await this.cache.del?.(key);
      }
    }
    return mediaModels;
  }

  async listLinkModels(ctx: GatewayCallContext): Promise<LinkModelEntry[]> {
    const signal = ctx.signal ?? new AbortController().signal;
    const [rawModels, richMedia] = await Promise.all([
      this.fetchRawModels(ctx, signal),
      this.fetchRichMediaModels(ctx, signal).catch(() => null),
    ]);
    const richMediaIds = new Set((richMedia ?? []).map((m) => m.modelId));
    const linkModels: LinkModelEntry[] = [];
    for (const row of rawModels) {
      if (richMediaIds.has(row.id)) continue;
      const override = this.overrideMap.get(row.id);
      if (classifyNewApiModel(row.id, override)) continue;
      linkModels.push({
        id: row.id,
        label: row.id,
        enabled: true,
      });
    }
    return linkModels;
  }

  /**
   * New API does not implement `/v1/files`, so references are staged locally in memory
   * (or optionally turned into a reachable URL via `resolveReferenceUrl`) and attached
   * directly when `submitTask` invokes `/v1/images/edits` or `/v1/videos`.
   */
  async uploadReference(
    ctx: GatewayCallContext,
    input: { bytes: Buffer; mimeType: string; idempotencyKey: string },
  ): Promise<{ remoteAssetId: string }> {
    if (input.bytes.byteLength === 0 || input.bytes.byteLength > this.maxRefImageBytes) {
      throw new GatewayError(
        'asset_too_large',
        `Reference upload must be between 1 and ${this.maxRefImageBytes} bytes`,
        { status: 400 },
      );
    }

    this.pruneMaps();
    const resolvedUrl = this.resolveReferenceUrl
      ? await this.resolveReferenceUrl(ctx, input)
      : null;
    const remoteAssetId = `${REF_ASSET_PREFIX}${randomUUID()}`;
    this.stagedRefs.set(remoteAssetId, {
      bytes: Buffer.from(input.bytes),
      mimeType: input.mimeType,
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
      createdAt: Date.now(),
    });
    return { remoteAssetId };
  }

  /**
   * Submit a generation task once. NEVER wrapped in automatic retry to prevent double-billing.
   */
  async submitTask(
    ctx: GatewayCallContext,
    input: GatewaySubmitInput,
  ): Promise<{ remoteTaskId: string }> {
    if (input.modality === 'image') {
      return this.submitImageTask(ctx, input);
    }
    if (input.modality === 'video') {
      return this.submitVideoTask(ctx, input);
    }
    return this.submitAudioTask(ctx, input);
  }

  private async submitImageTask(
    ctx: GatewayCallContext,
    input: GatewaySubmitInput,
  ): Promise<{ remoteTaskId: string }> {
    const stagedInputs = input.inputs
      .map((entry) => this.stagedRefs.get(entry.remoteAssetId))
      .filter((ref): ref is StagedReference => Boolean(ref));

    let body: Record<string, unknown>;
    if (stagedInputs.length > 0) {
      const form = new FormData();
      form.set('model', input.modelId);
      form.set('prompt', input.prompt);
      for (const [index, ref] of stagedInputs.entries()) {
        const ext = fileExtensionForMime(ref.mimeType);
        const field = stagedInputs.length > 1 ? 'image[]' : 'image';
        form.append(
          field,
          new Blob([new Uint8Array(ref.bytes)], { type: ref.mimeType }),
          `reference-${index}.${ext}`,
        );
      }
      for (const [key, value] of Object.entries(input.parameters)) {
        if (value === undefined || value === null || key === 'images') continue;
        form.set(key, typeof value === 'string' ? value : String(value));
      }
      body = await this.requestJson(
        `${this.baseUrl}/v1/images/edits`,
        {
          method: 'POST',
          headers: await this.buildHeaders(ctx),
          body: form,
          signal: ctx.signal,
        },
        180_000,
      );
    } else {
      const payload: Record<string, unknown> = {
        ...input.parameters,
        model: input.modelId,
        prompt: input.prompt,
      };
      body = await this.requestJson(
        `${this.baseUrl}/v1/images/generations`,
        {
          method: 'POST',
          headers: await this.buildHeaders(ctx, { 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
          signal: ctx.signal,
        },
        180_000,
      );
    }

    // Cleanup consumed reference buffers.
    for (const entry of input.inputs) {
      this.stagedRefs.delete(entry.remoteAssetId);
    }

    // If New API returned synchronous OpenAI image data, cache the settled result so pollTask completes immediately.
    if (Array.isArray(body.data) && body.data.length > 0) {
      const outputs: GatewayTaskOutput[] = [];
      for (const rawItem of body.data) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
          const bytes = Buffer.from(item.b64_json, 'base64');
          outputs.push({
            inlineBytes: bytes,
            mimeType: 'image/png',
            sizeBytes: bytes.byteLength,
          });
        } else if (typeof item.url === 'string' && /^https?:\/\//i.test(item.url)) {
          outputs.push({
            downloadUrl: item.url,
          });
        }
      }
      if (outputs.length > 0) {
        const remoteTaskId = `${SYNC_TASK_PREFIX}${randomUUID()}`;
        this.pruneMaps();
        this.syncResults.set(remoteTaskId, {
          remoteTaskId,
          status: 'succeeded',
          outputs,
        });
        return { remoteTaskId };
      }
    }

    const asyncTaskId =
      (typeof body.task_id === 'string' && body.task_id) ||
      (typeof body.id === 'string' && body.id) ||
      undefined;
    if (!asyncTaskId) {
      throw new GatewayError('provider_error', 'New API image endpoint returned neither image data nor task ID');
    }
    return { remoteTaskId: asyncTaskId };
  }

  private async submitVideoTask(
    ctx: GatewayCallContext,
    input: GatewaySubmitInput,
  ): Promise<{ remoteTaskId: string }> {
    const stagedInputs = input.inputs
      .map((entry) => ({
        role: entry.role ?? 'first_frame',
        ref: this.stagedRefs.get(entry.remoteAssetId),
      }))
      .filter((item): item is { role: 'first_frame' | 'last_frame' | 'reference'; ref: StagedReference } =>
        Boolean(item.ref),
      );

    // Map common OpenMotion duration/size parameters onto OpenAI video protocol while preserving extras.
    const params: Record<string, unknown> = { ...input.parameters };
    if (params.duration !== undefined && params.seconds === undefined) {
      params.seconds = String(params.duration);
      delete params.duration;
    }

    const hasLocalBytesWithoutUrl = stagedInputs.some((item) => !item.ref.url);
    let body: Record<string, unknown>;

    if (stagedInputs.length > 0 && hasLocalBytesWithoutUrl) {
      // New API `openai_video.create` (`POST /v1/videos`) accepts multipart/form-data with `input_reference`.
      const form = new FormData();
      form.set('model', input.modelId);
      form.set('prompt', input.prompt);
      const primaryRef = stagedInputs[0].ref;
      const ext = fileExtensionForMime(primaryRef.mimeType);
      form.set(
        'input_reference',
        new Blob([new Uint8Array(primaryRef.bytes)], { type: primaryRef.mimeType }),
        `first-frame.${ext}`,
      );
      for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue;
        form.set(key, typeof value === 'string' ? value : String(value));
      }
      body = await this.requestJson(
        `${this.baseUrl}/v1/videos`,
        {
          method: 'POST',
          headers: await this.buildHeaders(ctx),
          body: form,
          signal: ctx.signal,
        },
        120_000,
      );
    } else {
      const payload: Record<string, unknown> = {
        ...params,
        model: input.modelId,
        prompt: input.prompt,
      };
      if (stagedInputs.length > 0 && stagedInputs[0].ref.url) {
        payload.input_reference = stagedInputs[0].ref.url;
      }
      body = await this.requestJson(
        `${this.baseUrl}/v1/videos`,
        {
          method: 'POST',
          headers: await this.buildHeaders(ctx, { 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
          signal: ctx.signal,
        },
        120_000,
      );
    }

    for (const entry of input.inputs) {
      this.stagedRefs.delete(entry.remoteAssetId);
    }

    const dataObj =
      body.data && typeof body.data === 'object' && !Array.isArray(body.data)
        ? (body.data as Record<string, unknown>)
        : undefined;
    const remoteTaskId =
      (typeof body.id === 'string' && body.id.trim()) ||
      (typeof body.task_id === 'string' && body.task_id.trim()) ||
      (typeof dataObj?.id === 'string' && dataObj.id.trim()) ||
      (typeof dataObj?.task_id === 'string' && dataObj.task_id.trim()) ||
      '';

    if (!remoteTaskId) {
      throw new GatewayError('provider_error', 'New API /v1/videos did not return a valid task ID');
    }
    return { remoteTaskId };
  }

  private async submitAsyncAudioTask(
    ctx: GatewayCallContext,
    input: GatewaySubmitInput,
  ): Promise<{ remoteTaskId: string }> {
    const payload: Record<string, unknown> = {
      model: input.modelId,
      input: input.prompt,
    };

    if (input.mode === 'text-to-audio') {
      const { duration, duration_seconds, seconds, lyrics, ...rest } = input.parameters;
      Object.assign(payload, rest);
      payload.model = input.modelId;
      payload.input = input.prompt;
      payload.prompt = input.prompt;
      const normalizedModel = input.modelId.trim().toLowerCase();
      const isDoubaoBgm = /^doubao-(?:seed-)?music\b/.test(normalizedModel);
      const isDoubaoSong = /^doubao-(?:seed-)?song\b/.test(normalizedModel);
      const isMureka = /(?:^|[-_/])mureka(?:$|[-_/.0-9])/.test(normalizedModel);
      const rawDuration = duration ?? duration_seconds ?? seconds;
      if (rawDuration !== undefined && rawDuration !== null && rawDuration !== '') {
        const parsed = Number(rawDuration);
        if (Number.isFinite(parsed)) {
          let resolvedDuration = Math.round(parsed);
          if (isDoubaoBgm) {
            resolvedDuration = Math.min(120, Math.max(30, resolvedDuration));
          } else if (isDoubaoSong) {
            resolvedDuration = Math.min(240, Math.max(30, resolvedDuration));
          }
          payload.duration = resolvedDuration;
        }
      }
      if (isMureka && payload.n === undefined) {
        payload.n = 1;
      }
      if (typeof lyrics === 'string' && lyrics.trim()) {
        payload.lyrics = lyrics.trim();
      }
    } else {
      const { voice, speaker, response_format, output_format, speed, speech_rate, ...rest } = input.parameters;
      Object.assign(payload, rest);
      payload.model = input.modelId;
      payload.input = input.prompt;
      const resolvedVoice =
        (typeof voice === 'string' && voice.trim()) ||
        (typeof speaker === 'string' && speaker.trim()) ||
        '';
      if (resolvedVoice) {
        payload.voice = resolvedVoice;
      }
      const resolvedFormat =
        (typeof response_format === 'string' && response_format.trim()) ||
        (typeof output_format === 'string' && output_format.trim()) ||
        '';
      if (resolvedFormat) {
        payload.response_format = resolvedFormat;
      }
      if (speech_rate !== undefined && speech_rate !== null && speech_rate !== '') {
        const parsedRate = Number(speech_rate);
        if (Number.isFinite(parsedRate)) {
          payload.speech_rate = Math.round(parsedRate);
        }
      } else if (typeof speed === 'number' && Number.isFinite(speed)) {
        payload.speech_rate = Math.max(-50, Math.min(100, Math.round((speed - 1) * 100)));
      }
    }

    const body = await this.requestJson(
      `${this.baseUrl}/v1/audio/generations`,
      {
        method: 'POST',
        headers: await this.buildHeaders(ctx, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
        signal: ctx.signal,
      },
      120_000,
    );

    const remoteTaskId = extractAsyncTaskId(body);
    if (!remoteTaskId) {
      throw new GatewayError('provider_error', 'New API /v1/audio/generations did not return a valid task ID');
    }
    return { remoteTaskId };
  }

  private async submitAudioTask(
    ctx: GatewayCallContext,
    input: GatewaySubmitInput,
  ): Promise<{ remoteTaskId: string }> {
    if (isAsyncAudioTaskModel(input.modelId, input.mode)) {
      return this.submitAsyncAudioTask(ctx, input);
    }

    const { voice, response_format, output_format, speed, ...rest } = input.parameters;
    const resolvedFormat =
      (typeof response_format === 'string' && response_format.trim()) ||
      (typeof output_format === 'string' && output_format.trim()) ||
      'mp3';
    const payload: Record<string, unknown> = {
      ...rest,
      model: input.modelId,
      input: input.prompt,
      voice: typeof voice === 'string' && voice.trim() ? voice.trim() : 'alloy',
      response_format: resolvedFormat,
      ...(typeof speed === 'number' ? { speed } : {}),
    };

    const signal = ctx.signal
      ? AbortSignal.any([ctx.signal, AbortSignal.timeout(120_000)])
      : AbortSignal.timeout(120_000);

    const response = await this.fetcher(`${this.baseUrl}/v1/audio/speech`, {
      method: 'POST',
      headers: await this.buildHeaders(ctx, {
        'Content-Type': 'application/json',
        Accept: '*/*',
      }),
      body: JSON.stringify(payload),
      redirect: 'error',
      signal,
    });

    if (!response.ok) {
      const rawText = await readCappedText(response, MAX_JSON_BYTES);
      const parsedErr = parseErrorBody(rawText, response.status);
      const looksLikeNoSpeechChannel =
        response.status === 404 ||
        parsedErr.code === 'model_not_found' ||
        (response.status === 503 && /无可用渠道|no available channel/i.test(parsedErr.message ?? rawText));
      if (looksLikeNoSpeechChannel) {
        return this.submitAsyncAudioTask(ctx, input);
      }
      const code =
        parsedErr.code ??
        (response.status === 401
          ? 'unauthorized'
          : response.status === 402
            ? 'insufficient_balance'
            : response.status === 429
              ? 'rate_limited'
              : response.status >= 500
                ? 'provider_error'
                : 'invalid_request');
      throw new GatewayError(code, parsedErr.message ?? normalizeGatewayErrorMessage(code, response.status), {
        status: response.status,
        retryable: parsedErr.retryable ?? (response.status === 429 || response.status >= 500),
        retryAfterMs: response.status === 429 ? parseRetryAfterMs(response.headers.get('retry-after')) : undefined,
      });
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength === 0) {
      throw new GatewayError('provider_error', 'New API /v1/audio/speech returned empty audio body');
    }

    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim();
    const mimeType =
      contentType && contentType.startsWith('audio/')
        ? contentType
        : mimeForAudioFormat(payload.response_format);

    const remoteTaskId = `${SYNC_TASK_PREFIX}${randomUUID()}`;
    this.pruneMaps();
    this.syncResults.set(remoteTaskId, {
      remoteTaskId,
      status: 'succeeded',
      outputs: [
        {
          inlineBytes: bytes,
          mimeType,
          sizeBytes: bytes.byteLength,
        },
      ],
    });
    return { remoteTaskId };
  }

  private async pollAsyncAudioTask(
    ctx: GatewayCallContext,
    remoteTaskId: string,
    signal: AbortSignal,
  ): Promise<GatewayTaskPollResult> {
    const taskUrl = `${this.baseUrl}/v1/audio/generations/${encodeURIComponent(remoteTaskId)}`;
    const headers = await this.buildHeaders(ctx);
    const result = await retryRead(
      () =>
        this.requestJson(
          taskUrl,
          {
            method: 'GET',
            headers,
            signal,
          },
          30_000,
        ),
      signal,
      5,
    );

    const parsed = parseAsyncAudioStatus(result);
    if (parsed.kind === 'pending') {
      return { remoteTaskId, status: 'pending' };
    }
    if (parsed.kind === 'running') {
      return { remoteTaskId, status: 'running' };
    }
    if (parsed.kind === 'succeeded') {
      const directUrl = extractAudioDownloadUrl(result);
      const output: GatewayTaskOutput = directUrl
        ? { downloadUrl: directUrl, ...(mimeForAudioUrl(directUrl) ? { mimeType: mimeForAudioUrl(directUrl) } : {}) }
        : { contentPath: `/v1/tasks/${encodeURIComponent(remoteTaskId)}/artifacts/audio/content` };
      return {
        remoteTaskId,
        status: 'succeeded',
        outputs: [output],
      };
    }
    if (parsed.kind === 'failed' || parsed.kind === 'cancelled') {
      return {
        remoteTaskId,
        status: parsed.kind,
        error: buildGatewayPollError({
          modality: 'audio',
          code: parsed.kind === 'cancelled' ? 'cancelled' : 'provider_error',
          message: extractAsyncAudioErrorMessage(result),
          retryable: false,
        }),
      };
    }

    throw new GatewayError('provider_error', `Unknown New API audio task status: ${parsed.raw || '<empty>'}`);
  }

  async pollTask(
    ctx: GatewayCallContext,
    input: { modality: Modality; remoteTaskId: string },
  ): Promise<GatewayTaskPollResult> {
    if (input.remoteTaskId.startsWith(SYNC_TASK_PREFIX)) {
      const cached = this.syncResults.get(input.remoteTaskId);
      if (cached) return cached;
      return {
        remoteTaskId: input.remoteTaskId,
        status: 'failed',
        error: buildGatewayPollError({
          modality: input.modality,
          code: 'request_state_unknown',
          message: 'Synchronous New API generation result is no longer in worker memory; submit a new request.',
        }),
      };
    }

    const signal = ctx.signal ?? new AbortController().signal;
    if (input.modality === 'audio') {
      return this.pollAsyncAudioTask(ctx, input.remoteTaskId, signal);
    }

    const taskUrl = `${this.baseUrl}/v1/videos/${encodeURIComponent(input.remoteTaskId)}`;
    const headers = await this.buildHeaders(ctx);
    const result = await retryRead(
      () =>
        this.requestJson(
          taskUrl,
          {
            method: 'GET',
            headers,
            signal,
          },
          30_000,
        ),
      signal,
      5,
    );

    const statusRaw =
      (typeof result.status === 'string' && result.status) ||
      (result.data &&
      typeof result.data === 'object' &&
      !Array.isArray(result.data) &&
      typeof (result.data as Record<string, unknown>).status === 'string'
        ? ((result.data as Record<string, unknown>).status as string)
        : '');
    const status = statusRaw.trim().toLowerCase();

    if (['queued', 'pending', 'submitted', 'not_start', 'created'].includes(status)) {
      return { remoteTaskId: input.remoteTaskId, status: 'pending' };
    }
    if (['in_progress', 'running', 'processing'].includes(status)) {
      return { remoteTaskId: input.remoteTaskId, status: 'running' };
    }
    if (['completed', 'succeeded', 'success'].includes(status)) {
      const directUrl = extractVideoDownloadUrl(result);
      const output: GatewayTaskOutput = directUrl
        ? { downloadUrl: directUrl }
        : { contentPath: `/v1/videos/${encodeURIComponent(input.remoteTaskId)}/content` };
      return {
        remoteTaskId: input.remoteTaskId,
        status: 'succeeded',
        outputs: [output],
      };
    }
    if (['failed', 'failure', 'error', 'cancelled', 'canceled'].includes(status)) {
      const errObj =
        result.error && typeof result.error === 'object' && !Array.isArray(result.error)
          ? (result.error as Record<string, unknown>)
          : undefined;
      const code =
        typeof errObj?.code === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(errObj.code)
          ? errObj.code
          : status.startsWith('cancel')
            ? 'cancelled'
            : 'provider_error';
      const message =
        (typeof errObj?.message === 'string' && errObj.message.trim()) ||
        (typeof result.fail_reason === 'string' && result.fail_reason.trim()) ||
        undefined;
      return {
        remoteTaskId: input.remoteTaskId,
        status: status.startsWith('cancel') ? 'cancelled' : 'failed',
        error: buildGatewayPollError({
          modality: input.modality,
          code,
          message,
          retryable: false,
        }),
      };
    }

    throw new GatewayError('provider_error', `Unknown New API task status: ${statusRaw || '<empty>'}`);
  }

  /**
   * Streams generated media bytes from New API (`/v1/videos/:task_id/content`) or an external URL.
   * Never forwards `Authorization` across redirects or to external storage URLs.
   */
  async downloadOutput(
    ctx: GatewayCallContext,
    output: GatewayTaskOutput,
  ): Promise<ReadableStream<Uint8Array>> {
    if (output.inlineBytes) {
      return bufferToStream(output.inlineBytes);
    }

    const signal = ctx.signal ?? new AbortController().signal;

    if (output.contentPath) {
      const contentUrl = `${this.baseUrl}${output.contentPath}`;
      const headers = await this.buildHeaders(ctx, { Accept: '*/*' });
      const responseOrRedirect = await retryRead<
        { redirectUrl: string } | { stream: ReadableStream<Uint8Array> }
      >(async () => {
        const res = await this.fetcher(contentUrl, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal,
        });
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const location = res.headers.get('location');
          if (!location) {
            throw new ProviderError('New API content redirect missing Location header', res.status);
          }
          return { redirectUrl: new URL(location, contentUrl).href };
        }
        if (!res.ok) {
          throw new ProviderError(`New API content HTTP ${res.status}`, res.status);
        }
        if (res.body) return { stream: res.body };
        return { stream: bufferToStream(Buffer.from(await res.arrayBuffer())) };
      }, signal, 5);

      if ('stream' in responseOrRedirect) {
        return responseOrRedirect.stream;
      }
      return this.streamFromUrl(responseOrRedirect.redirectUrl, signal);
    }

    if (output.downloadUrl) {
      return this.streamFromUrl(output.downloadUrl, signal);
    }

    throw new GatewayError('provider_error', 'Output contains no downloadable source');
  }

  private async streamFromUrl(url: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const parsed = new URL(url);
    // Trusted self-hosted New API origin uses the configured fetcher (no auth header);
    // all third-party external URLs go through SSRF-checked `streamMedia`.
    const res =
      parsed.origin === this.baseOrigin
        ? await this.fetcher(url, { method: 'GET', redirect: 'error', signal })
        : await this.mediaStreamer(url, { method: 'GET', signal });

    if (!res.ok) {
      throw new GatewayError('provider_error', `New API media download HTTP ${res.status}`, {
        status: res.status,
      });
    }
    if (res.body) return res.body;
    return bufferToStream(Buffer.from(await res.arrayBuffer()));
  }

  async getBillingSummary(): Promise<GatewayBillingSummary> {
    return {
      plan: 'self-hosted',
      mediaEntitlement: 'included',
      hasBalance: true,
    };
  }

  async transcribeAudio(
    ctx: GatewayCallContext,
    input: {
      audioWav: Buffer;
      modelId?: string;
      language?: string;
      parameters?: Record<string, unknown>;
    },
  ): Promise<TranscriptSegment[]> {
    const form = new FormData();
    form.set(
      'file',
      new Blob([new Uint8Array(input.audioWav)], { type: 'audio/wav' }),
      'audio.wav',
    );
    form.set('model', input.modelId?.trim() || this.defaultAsrModel);
    if (input.language) form.set('language', input.language);
    form.set('response_format', 'verbose_json');

    const response = await this.fetcher(`${this.baseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: await this.buildHeaders(ctx),
      body: form,
      redirect: 'error',
      signal: ctx.signal,
    });
    if (!response.ok) {
      throw new GatewayError('provider_error', `New API ASR HTTP ${response.status}`, {
        status: response.status,
      });
    }
    const json = (await response.json()) as {
      segments?: Array<{ start?: number; end?: number; text?: string }>;
      text?: string;
    };
    if (Array.isArray(json.segments)) {
      return json.segments
        .filter((s) => typeof s.text === 'string')
        .map((s) => ({
          start: Number(s.start ?? 0),
          end: Number(s.end ?? 0),
          text: String(s.text ?? '').trim(),
        }));
    }
    return json.text ? [{ start: 0, end: 0, text: json.text.trim() }] : [];
  }

  async completeJson<T = Record<string, unknown>>(
    ctx: GatewayCallContext,
    input: GatewayCompleteJsonInput,
  ): Promise<GatewayCompleteJsonResult<T>> {
    const model = input.modelId?.trim() || this.defaultMemoryModel;
    if (!model) {
      throw new GatewayError(
        'invalid_request',
        'completeJson requires modelId or NEW_API_MEMORY_MODEL to be configured.',
        { status: 400 },
      );
    }

    const headers = await this.buildHeaders(ctx, { 'Content-Type': 'application/json' });
    const maxTokens =
      typeof input.maxTokens === 'number' && Number.isFinite(input.maxTokens) && input.maxTokens > 0
        ? Math.floor(input.maxTokens)
        : 1500;
    const basePayload = {
      model,
      messages: [
        { role: 'system', content: input.systemPrompt },
        { role: 'user', content: input.userPrompt },
      ],
      temperature:
        typeof input.temperature === 'number' && Number.isFinite(input.temperature)
          ? input.temperature
          : 0.1,
      max_tokens: maxTokens,
    };

    const callCompletions = (withJsonFormat: boolean) =>
      this.requestJson(
        `${this.baseUrl}/v1/chat/completions`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(
            withJsonFormat
              ? { ...basePayload, response_format: { type: 'json_object' } }
              : basePayload,
          ),
          signal: ctx.signal,
        },
        45_000,
      );

    let responseBody: Record<string, unknown>;
    try {
      responseBody = await callCompletions(true);
    } catch (error) {
      if (!isUnsupportedResponseFormatError(error)) {
        throw error;
      }
      responseBody = await callCompletions(false);
    }

    const rawText = extractChatMessageText(responseBody);
    const parsed = extractJsonObjectFromText(rawText);
    const responseModel =
      typeof responseBody.model === 'string' && responseBody.model.trim()
        ? responseBody.model.trim()
        : model;

    return {
      data: parsed as T,
      model: responseModel,
    };
  }
}
