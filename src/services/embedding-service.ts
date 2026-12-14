import { readCappedText, type Fetcher } from '../../gateway/network.ts';
import type { AppConfig } from '../infra/config.ts';

export const DEFAULT_EMBEDDING_DIMENSIONS = 1024;
export const DEFAULT_EMBEDDING_BATCH_SIZE = 16;
export const MAX_EMBEDDING_BATCH_SIZE = 32;
export const DEFAULT_EMBEDDING_REQUEST_TIMEOUT_MS = 10_000;
const MAX_EMBEDDING_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface TextEmbeddingService {
  readonly enabled: boolean;
  readonly model: string;
  readonly dimensions: number;
  embedTexts(
    texts: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly embeddings: readonly number[][]; readonly model: string }>;
}

export interface HttpTextEmbeddingOptions {
  /** Explicitly trusted base URL (e.g. `http://embedding:8080` or `http://127.0.0.1:8080/v1/embeddings`). */
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly dimensions?: number;
  readonly batchSize?: number;
  readonly requestTimeoutMs?: number;
  readonly fetcher?: Fetcher;
}

export interface MockTextEmbeddingOptions {
  readonly model?: string;
  readonly dimensions?: number;
}

/**
 * Normalizes a vector to unit L2 length for consistent pgvector cosine distance (`<=>`) scoring.
 */
export function normalizeL2(vector: readonly number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const value = vector[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Embedding vector contains non-finite value at index ${i}.`);
    }
    sumSq += value * value;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 0) {
    throw new Error('Embedding vector has zero norm and cannot be L2-normalized.');
  }
  const out = new Array<number>(vector.length);
  for (let i = 0; i < vector.length; i += 1) {
    out[i] = vector[i] / norm;
  }
  return out;
}

/**
 * Formats a numeric vector as a pgvector literal (`[v1,v2,...]`).
 */
export function formatPgVector(vector: readonly number[]): string {
  for (let i = 0; i < vector.length; i += 1) {
    if (typeof vector[i] !== 'number' || !Number.isFinite(vector[i])) {
      throw new Error(`Invalid vector component at index ${i}.`);
    }
  }
  return `[${vector.join(',')}]`;
}

/**
 * Validates and resolves an explicitly operator-configured embedding origin to its `/v1/embeddings` URL.
 * Intentionally allows trusted private/internal origins (such as Docker Compose `http://embedding:8080`)
 * without relaxing SSRF protections in `gateway/network.ts` for untrusted user-supplied URLs.
 */
export function resolveEmbeddingsEndpoint(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error('EMBEDDING_BASE_URL must be a valid HTTP or HTTPS URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('EMBEDDING_BASE_URL must be a valid HTTP or HTTPS URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('EMBEDDING_BASE_URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('EMBEDDING_BASE_URL must not contain credentials, query parameters, or fragments.');
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/v1/embeddings')) {
    parsed.pathname = cleanPath;
  } else if (cleanPath.endsWith('/v1')) {
    parsed.pathname = `${cleanPath}/embeddings`;
  } else {
    parsed.pathname = `${cleanPath}/v1/embeddings`;
  }
  return parsed.toString();
}

function validateAndNormalizeVectors(
  rawVectors: readonly unknown[],
  expectedCount: number,
  expectedDimensions: number,
): number[][] {
  if (rawVectors.length !== expectedCount) {
    throw new Error(
      `Embedding provider returned ${rawVectors.length} vectors for ${expectedCount} input texts.`,
    );
  }
  return rawVectors.map((candidate, rowIndex) => {
    // Support llama.cpp returning nested [[...]] in some embedding endpoints as well as standard [...].
    const vector =
      Array.isArray(candidate) && candidate.length === 1 && Array.isArray(candidate[0])
        ? candidate[0]
        : candidate;
    if (!Array.isArray(vector)) {
      throw new Error(`Embedding provider returned a non-array vector at index ${rowIndex}.`);
    }
    if (vector.length !== expectedDimensions) {
      throw new Error(
        `Embedding dimension mismatch at index ${rowIndex}: expected ${expectedDimensions}, received ${vector.length}.`,
      );
    }
    return normalizeL2(vector as number[]);
  });
}

function parseEmbeddingsResponse(
  payload: unknown,
  expectedCount: number,
  expectedDimensions: number,
  fallbackModel: string,
): { readonly embeddings: number[][]; readonly model: string } {
  if (Array.isArray(payload)) {
    const entries = [...payload].sort((a, b) => {
      const ia = typeof (a as { index?: unknown })?.index === 'number' ? (a as { index: number }).index : 0;
      const ib = typeof (b as { index?: unknown })?.index === 'number' ? (b as { index: number }).index : 0;
      return ia - ib;
    });
    const rawVectors = entries.map((item) => (item as { embedding?: unknown })?.embedding);
    return {
      embeddings: validateAndNormalizeVectors(rawVectors, expectedCount, expectedDimensions),
      model: fallbackModel,
    };
  }

  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    const responseModel =
      typeof record.model === 'string' && record.model.trim() ? record.model.trim() : fallbackModel;
    if (Array.isArray(record.data)) {
      const entries = [...record.data].sort((a, b) => {
        const ia = typeof (a as { index?: unknown })?.index === 'number' ? (a as { index: number }).index : 0;
        const ib = typeof (b as { index?: unknown })?.index === 'number' ? (b as { index: number }).index : 0;
        return ia - ib;
      });
      const rawVectors = entries.map((item) => (item as { embedding?: unknown })?.embedding);
      return {
        embeddings: validateAndNormalizeVectors(rawVectors, expectedCount, expectedDimensions),
        model: responseModel,
      };
    }
    if (Array.isArray(record.embedding) && expectedCount === 1) {
      return {
        embeddings: validateAndNormalizeVectors([record.embedding], 1, expectedDimensions),
        model: responseModel,
      };
    }
  }

  throw new Error('Embedding provider returned an unrecognized JSON response format.');
}

export class HttpTextEmbeddingService implements TextEmbeddingService {
  readonly enabled = true;
  readonly model: string;
  readonly dimensions: number;
  private readonly endpoint: string;
  private readonly apiKey?: string;
  private readonly batchSize: number;
  private readonly requestTimeoutMs: number;
  private readonly fetcher: Fetcher;

  constructor(options: HttpTextEmbeddingOptions) {
    this.endpoint = resolveEmbeddingsEndpoint(options.baseUrl);
    this.apiKey = options.apiKey?.trim() || undefined;
    this.model = options.model?.trim() || 'local-embedding';
    this.dimensions = Math.max(
      1,
      Math.floor(options.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS),
    );
    this.batchSize = Math.min(
      MAX_EMBEDDING_BATCH_SIZE,
      Math.max(1, Math.floor(options.batchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE)),
    );
    this.requestTimeoutMs = Math.max(
      200,
      Math.floor(options.requestTimeoutMs ?? DEFAULT_EMBEDDING_REQUEST_TIMEOUT_MS),
    );
    this.fetcher = options.fetcher ?? fetch;
  }

  async embedTexts(
    texts: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly embeddings: readonly number[][]; readonly model: string }> {
    if (texts.length === 0) {
      return { embeddings: [], model: this.model };
    }

    const allEmbeddings: number[][] = [];
    let resolvedModel = this.model;

    for (let offset = 0; offset < texts.length; offset += this.batchSize) {
      options?.signal?.throwIfAborted();
      const batch = texts.slice(offset, offset + this.batchSize).map((text) => text.trim() || ' ');
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
      const signal = options?.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;

      const response = await this.fetcher(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.model,
          input: batch,
          dimensions: this.dimensions,
        }),
        redirect: 'error',
        signal,
      });

      if (!response.ok) {
        throw new Error(`Embedding service HTTP ${response.status}`);
      }

      const rawText = await readCappedText(response, MAX_EMBEDDING_RESPONSE_BYTES);
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error('Embedding service returned invalid JSON.');
      }

      const batchResult = parseEmbeddingsResponse(parsed, batch.length, this.dimensions, this.model);
      resolvedModel = batchResult.model;
      allEmbeddings.push(...batchResult.embeddings);
    }

    return { embeddings: allEmbeddings, model: resolvedModel };
  }
}

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function extractDeterministicFeatures(text: string): Array<{ readonly token: string; readonly weight: number }> {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normalized) return [{ token: '__empty__', weight: 1 }];

  const features: Array<{ token: string; weight: number }> = [];

  // Latin / alphanumeric word unigrams and bigrams.
  const latinWords = normalized.match(/[a-z0-9_]{2,}/g) ?? [];
  for (let i = 0; i < latinWords.length; i += 1) {
    const word = latinWords[i];
    features.push({ token: `w:${word}`, weight: 2.2 });
    if (word.length >= 4) {
      for (let j = 0; j <= word.length - 3; j += 1) {
        features.push({ token: `g3:${word.slice(j, j + 3)}`, weight: 0.45 });
      }
    }
    if (i + 1 < latinWords.length) {
      features.push({ token: `wb:${word}_${latinWords[i + 1]}`, weight: 1.5 });
    }
  }

  // CJK characters, bigrams, and trigrams for Chinese/Japanese/Korean similarity.
  const cjkRuns = normalized.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length; i += 1) {
      features.push({ token: `c1:${run[i]}`, weight: 1.0 });
      if (i + 1 < run.length) {
        features.push({ token: `c2:${run.slice(i, i + 2)}`, weight: 2.4 });
      }
      if (i + 2 < run.length) {
        features.push({ token: `c3:${run.slice(i, i + 3)}`, weight: 1.8 });
      }
    }
  }

  if (features.length === 0) {
    for (let i = 0; i < normalized.length; i += 1) {
      features.push({ token: `raw:${normalized[i]}`, weight: 1.0 });
    }
  }

  return features;
}

/**
 * Computes a deterministic, L2-normalized local embedding vector using signed feature hashing.
 * Used in `MODEL_GATEWAY_MODE=mock` when no live `EMBEDDING_BASE_URL` is configured.
 */
export function computeDeterministicMockEmbedding(
  text: string,
  dimensions = DEFAULT_EMBEDDING_DIMENSIONS,
): number[] {
  const dims = Math.max(1, Math.floor(dimensions));
  const vector = new Array<number>(dims).fill(0);
  const features = extractDeterministicFeatures(text);

  for (const feature of features) {
    const h1 = fnv1a32(feature.token, 0x811c9dc5);
    const h2 = fnv1a32(feature.token, 0x9e3779b1);
    const index = h1 % dims;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    vector[index] += sign * feature.weight;
  }

  let hasNonZero = false;
  for (let i = 0; i < dims; i += 1) {
    if (vector[i] !== 0) {
      hasNonZero = true;
      break;
    }
  }
  if (!hasNonZero) {
    vector[0] = 1;
  }

  return normalizeL2(vector);
}

export class MockTextEmbeddingService implements TextEmbeddingService {
  readonly enabled = true;
  readonly model: string;
  readonly dimensions: number;

  constructor(options: MockTextEmbeddingOptions = {}) {
    this.model = options.model?.trim() || 'mock-embedding-1024';
    this.dimensions = Math.max(
      1,
      Math.floor(options.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS),
    );
  }

  async embedTexts(
    texts: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly embeddings: readonly number[][]; readonly model: string }> {
    options?.signal?.throwIfAborted();
    if (texts.length === 0) {
      return { embeddings: [], model: this.model };
    }
    const embeddings = texts.map((text) => computeDeterministicMockEmbedding(text, this.dimensions));
    return { embeddings, model: this.model };
  }
}

export class DisabledTextEmbeddingService implements TextEmbeddingService {
  readonly enabled = false;
  readonly model = '';
  readonly dimensions: number;

  constructor(dimensions = DEFAULT_EMBEDDING_DIMENSIONS) {
    this.dimensions = Math.max(1, Math.floor(dimensions));
  }

  async embedTexts(
    texts: readonly string[],
  ): Promise<{ readonly embeddings: readonly number[][]; readonly model: string }> {
    if (texts.length === 0) {
      return { embeddings: [], model: '' };
    }
    throw new Error('Text embedding service is disabled (EMBEDDING_BASE_URL is not configured).');
  }
}

export type EmbeddingServiceConfig = Pick<
  AppConfig,
  | 'MODEL_GATEWAY_MODE'
  | 'EMBEDDING_BASE_URL'
  | 'EMBEDDING_API_KEY'
  | 'EMBEDDING_MODEL'
  | 'EMBEDDING_DIMENSIONS'
>;

export function createTextEmbeddingService(
  config: EmbeddingServiceConfig,
  options?: { readonly fetcher?: Fetcher; readonly batchSize?: number; readonly requestTimeoutMs?: number },
): TextEmbeddingService {
  const dimensions = config.EMBEDDING_DIMENSIONS ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const baseUrl = config.EMBEDDING_BASE_URL?.trim();
  if (baseUrl) {
    return new HttpTextEmbeddingService({
      baseUrl,
      apiKey: config.EMBEDDING_API_KEY,
      model: config.EMBEDDING_MODEL,
      dimensions,
      batchSize: options?.batchSize,
      requestTimeoutMs: options?.requestTimeoutMs,
      fetcher: options?.fetcher,
    });
  }
  if (config.MODEL_GATEWAY_MODE === 'mock') {
    return new MockTextEmbeddingService({
      model: config.EMBEDDING_MODEL,
      dimensions,
    });
  }
  return new DisabledTextEmbeddingService(dimensions);
}
