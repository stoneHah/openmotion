import { and, desc, eq, ilike, isNotNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import {
  isMemoryCategory,
  isMemoryScope,
  type MemoryCategory,
  type MemoryRecord,
  type MemoryScope,
  type RecalledMemorySummary,
} from '../../shared/memory.ts';
import { isUuid } from '../../shared/project-validation.ts';
import { hasScope, type AuthContext } from '../contracts/auth.ts';
import { CloudError } from '../contracts/errors.ts';
import type { Database } from '../db/client.ts';
import { agentMemories, type AgentMemoryRow } from '../db/schema/memories.ts';
import type { AppConfig } from '../infra/config.ts';
import type { Logger } from '../infra/logger.ts';
import { formatPgVector, type TextEmbeddingService } from './embedding-service.ts';
import { formatMemoryBullet, hydrateMemoryLinkedAssets } from './memory-service.ts';
import { loadProjectOrThrow } from './project-files-service.ts';

export const DEFAULT_RRF_K = 60;
export const DEFAULT_MEMORY_SEARCH_LIMIT = 10;
export const MAX_MEMORY_SEARCH_LIMIT = 30;
export const DEFAULT_RECALL_TIMEOUT_MS = 1500;
export const DEFAULT_INCREMENTAL_MAX_CHARS = 1800;
export const DEFAULT_INCREMENTAL_LIMIT = 5;
const CANDIDATE_POOL_LIMIT = 30;
const MIN_VECTOR_ONLY_COSINE_SIMILARITY = 0.18;
const MIN_FINAL_RRF_SCORE = 0.008;

const SCOPE_BOOSTS: Readonly<Record<MemoryScope, number>> = {
  project: 1.25,
  user: 1.1,
  workspace: 1.0,
};

export interface MemorySearchServiceDeps {
  readonly db: Database;
  readonly config?: Pick<AppConfig, 'MEMORY_ENABLED' | 'MEMORY_RECALL_TIMEOUT_MS'>;
  readonly embedding?: TextEmbeddingService;
  readonly logger?: Logger;
}

export interface SearchMemoriesInput {
  readonly query: string;
  readonly scope?: MemoryScope | 'all';
  readonly projectId?: string;
  readonly category?: MemoryCategory;
  readonly excludeIds?: readonly string[];
  readonly limit?: number;
  readonly minScore?: number;
  readonly minCosineSimilarity?: number;
  readonly timeoutMs?: number;
}

export interface RankedMemoryHit {
  readonly memory: MemoryRecord;
  readonly score: number;
  readonly vectorRank?: number;
  readonly textRank?: number;
  readonly cosineSimilarity?: number;
  readonly reason: 'semantic_match';
}

export type MemorySearchDegradedReason =
  | 'embedding_disabled'
  | 'embedding_timeout'
  | 'embedding_error';

export interface SearchMemoriesResult {
  readonly items: readonly RankedMemoryHit[];
  readonly mode: 'hybrid' | 'text_only';
  readonly degradedReason?: MemorySearchDegradedReason;
}

export interface RelevantMemoriesContextResult {
  readonly promptBlock: string;
  readonly recalled: readonly RecalledMemorySummary[];
  readonly memoryIds: readonly string[];
  readonly mode: 'hybrid' | 'text_only';
  readonly degradedReason?: MemorySearchDegradedReason;
}

export interface VectorCandidateRow {
  readonly row: AgentMemoryRow;
  readonly cosineSimilarity: number;
}

export interface TextCandidateRow {
  readonly row: AgentMemoryRow;
  readonly textScore: number;
}

export interface FusedCandidate {
  readonly row: AgentMemoryRow;
  readonly score: number;
  readonly vectorRank?: number;
  readonly textRank?: number;
  readonly cosineSimilarity?: number;
}

function escapeIlikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/**
 * Extracts up to 6 distinctive tokens (Latin words or CJK chunks) so natural-language
 * user prompts still match shorter memory entries via `ILIKE` alongside `pg_trgm` / `tsvector`.
 */
export function extractSearchTerms(query: string): string[] {
  const normalized = query.trim();
  if (!normalized) return [];
  const rawTokens = normalized.match(/[a-zA-Z0-9_-]{2,}|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]{2,}/g) ?? [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const token of rawTokens) {
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(token);
  }
  terms.sort((a, b) => b.length - a.length);
  return terms.slice(0, 6);
}

export function importanceWeightFor(importance: number): number {
  const clamped = Math.min(5, Math.max(1, Math.round(importance || 3)));
  return 0.8 + 0.1 * clamped;
}

export function scopeBoostFor(scope: MemoryScope): number {
  return SCOPE_BOOSTS[scope] ?? 1.0;
}

/**
 * Pure RRF fusion (`k = 60`) with importance weight, scope boost (`project > user > workspace`),
 * and noise threshold filtering.
 */
export function fuseHybridMemoryCandidates(input: {
  readonly vectorCandidates: readonly VectorCandidateRow[];
  readonly textCandidates: readonly TextCandidateRow[];
  readonly k?: number;
  readonly minCosineSimilarity?: number;
  readonly minScore?: number;
  readonly limit?: number;
}): FusedCandidate[] {
  const k = Math.max(1, Math.floor(input.k ?? DEFAULT_RRF_K));
  const minCosineSimilarity = input.minCosineSimilarity ?? MIN_VECTOR_ONLY_COSINE_SIMILARITY;
  const minScore = input.minScore ?? MIN_FINAL_RRF_SCORE;
  const limit = Math.min(
    MAX_MEMORY_SEARCH_LIMIT,
    Math.max(1, Math.floor(input.limit ?? DEFAULT_MEMORY_SEARCH_LIMIT)),
  );

  const merged = new Map<
    string,
    {
      row: AgentMemoryRow;
      vectorRank?: number;
      textRank?: number;
      cosineSimilarity?: number;
      textScore?: number;
    }
  >();

  input.vectorCandidates.forEach((candidate, idx) => {
    const rank = idx + 1;
    const existing = merged.get(candidate.row.id);
    if (existing) {
      existing.vectorRank = rank;
      existing.cosineSimilarity = candidate.cosineSimilarity;
    } else {
      merged.set(candidate.row.id, {
        row: candidate.row,
        vectorRank: rank,
        cosineSimilarity: candidate.cosineSimilarity,
      });
    }
  });

  input.textCandidates.forEach((candidate, idx) => {
    const rank = idx + 1;
    const existing = merged.get(candidate.row.id);
    if (existing) {
      existing.textRank = rank;
      existing.textScore = candidate.textScore;
    } else {
      merged.set(candidate.row.id, {
        row: candidate.row,
        textRank: rank,
        textScore: candidate.textScore,
      });
    }
  });

  const ranked: FusedCandidate[] = [];
  for (const entry of merged.values()) {
    const hasTextMatch = entry.textRank !== undefined && (entry.textScore ?? 0) > 0;
    const hasStrongVectorMatch =
      entry.vectorRank !== undefined &&
      typeof entry.cosineSimilarity === 'number' &&
      Number.isFinite(entry.cosineSimilarity) &&
      entry.cosineSimilarity >= minCosineSimilarity;

    if (!hasTextMatch && !hasStrongVectorMatch) {
      continue;
    }

    const rrfVector = entry.vectorRank !== undefined ? 1 / (k + entry.vectorRank) : 0;
    const rrfText = entry.textRank !== undefined ? 1 / (k + entry.textRank) : 0;
    const rrfScore = rrfVector + rrfText;
    const score =
      rrfScore * importanceWeightFor(entry.row.importance) * scopeBoostFor(entry.row.scope);

    if (score < minScore) {
      continue;
    }

    ranked.push({
      row: entry.row,
      score,
      ...(entry.vectorRank !== undefined ? { vectorRank: entry.vectorRank } : {}),
      ...(entry.textRank !== undefined ? { textRank: entry.textRank } : {}),
      ...(entry.cosineSimilarity !== undefined ? { cosineSimilarity: entry.cosineSimilarity } : {}),
    });
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.row.pinned !== a.row.pinned) return Number(b.row.pinned) - Number(a.row.pinned);
    if (b.row.importance !== a.row.importance) return b.row.importance - a.row.importance;
    return b.row.updatedAt.getTime() - a.row.updatedAt.getTime();
  });

  return ranked.slice(0, limit);
}

class RecallTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Memory recall timed out after ${timeoutMs}ms`);
    this.name = 'RecallTimeoutError';
  }
}

async function runWithTimeout<T>(
  timeoutMs: number,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new RecallTimeoutError(timeoutMs);
          controller.abort(timeoutErr);
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class MemorySearchService {
  private readonly db: Database;
  private readonly config?: Pick<AppConfig, 'MEMORY_ENABLED' | 'MEMORY_RECALL_TIMEOUT_MS'>;
  private readonly embedding?: TextEmbeddingService;
  private readonly logger?: Logger;

  constructor(deps: MemorySearchServiceDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.embedding = deps.embedding;
    this.logger = deps.logger;
  }

  isEnabled(): boolean {
    return this.config?.MEMORY_ENABLED !== false;
  }

  private async assertProjectRead(auth: AuthContext, projectId: string): Promise<void> {
    if (!hasScope(auth, 'projects:read')) {
      throw new CloudError('INSUFFICIENT_SCOPE', "Missing required scope 'projects:read'", {
        status: 403,
        applied: false,
      });
    }
    await loadProjectOrThrow(this.db, auth.workspaceId, projectId, { allowTrashed: true, auth });
  }

  private buildBaseConditions(
    auth: AuthContext,
    params: {
      readonly scope: MemoryScope | 'all';
      readonly projectId?: string;
      readonly category?: MemoryCategory;
      readonly excludeIds?: readonly string[];
    },
  ): SQL[] {
    const conditions: SQL[] = [
      eq(agentMemories.workspaceId, auth.workspaceId),
      eq(agentMemories.status, 'active'),
    ];

    if (params.scope === 'workspace') {
      conditions.push(eq(agentMemories.scope, 'workspace'));
    } else if (params.scope === 'user') {
      conditions.push(eq(agentMemories.scope, 'user'), eq(agentMemories.ownerUserId, auth.userId));
    } else if (params.scope === 'project') {
      conditions.push(
        eq(agentMemories.scope, 'project'),
        eq(agentMemories.projectId, params.projectId!),
      );
    } else {
      const visibilityBranches: SQL[] = [
        eq(agentMemories.scope, 'workspace'),
        and(eq(agentMemories.scope, 'user'), eq(agentMemories.ownerUserId, auth.userId))!,
      ];
      if (params.projectId) {
        visibilityBranches.push(
          and(eq(agentMemories.scope, 'project'), eq(agentMemories.projectId, params.projectId))!,
        );
      }
      conditions.push(or(...visibilityBranches)!);
    }

    if (params.category) {
      conditions.push(eq(agentMemories.category, params.category));
    }

    const validExcludeIds = (params.excludeIds ?? []).filter((id) => isUuid(id));
    if (validExcludeIds.length > 0) {
      conditions.push(notInArray(agentMemories.id, [...new Set(validExcludeIds)]));
    }

    return conditions;
  }

  private async runTextSearch(
    baseConditions: readonly SQL[],
    query: string,
  ): Promise<TextCandidateRow[]> {
    const fullPattern = `%${escapeIlikePattern(query)}%`;
    const terms = extractSearchTerms(query);
    const matchClauses: SQL[] = [
      ilike(agentMemories.searchText, fullPattern),
      sql`word_similarity(${query}, ${agentMemories.searchText}) >= 0.12`,
      sql`to_tsvector('simple', ${agentMemories.searchText}) @@ plainto_tsquery('simple', ${query})`,
    ];
    for (const term of terms) {
      matchClauses.push(ilike(agentMemories.searchText, `%${escapeIlikePattern(term)}%`));
    }

    const termScoreExprs = terms.map(
      (term) =>
        sql<number>`CASE WHEN ${agentMemories.searchText} ILIKE ${`%${escapeIlikePattern(term)}%`} THEN 0.35 ELSE 0 END`,
    );
    const termScoreSum =
      termScoreExprs.length > 0
        ? sql<number>`LEAST(0.6, (${sql.join(termScoreExprs, sql` + `)}) / ${termScoreExprs.length})`
        : sql<number>`0`;

    const textScoreSql = sql<number>`GREATEST(
      COALESCE(word_similarity(${query}, ${agentMemories.searchText}), 0),
      CASE WHEN ${agentMemories.searchText} ILIKE ${fullPattern} THEN 0.7 ELSE 0 END,
      ${termScoreSum},
      LEAST(1.0, COALESCE(ts_rank_cd(to_tsvector('simple', ${agentMemories.searchText}), plainto_tsquery('simple', ${query})), 0))
    )::double precision`;

    const rows = await this.db
      .select({
        row: agentMemories,
        textScore: textScoreSql,
      })
      .from(agentMemories)
      .where(and(...baseConditions, or(...matchClauses)!))
      .orderBy(
        desc(textScoreSql),
        desc(agentMemories.pinned),
        desc(agentMemories.importance),
        desc(agentMemories.updatedAt),
      )
      .limit(CANDIDATE_POOL_LIMIT);

    return rows.map((entry) => ({
      row: entry.row,
      textScore: Number(entry.textScore ?? 0),
    }));
  }

  private async runVectorSearch(
    baseConditions: readonly SQL[],
    query: string,
    timeoutMs: number,
  ): Promise<{
    readonly candidates: readonly VectorCandidateRow[];
    readonly ok: boolean;
    readonly degradedReason?: MemorySearchDegradedReason;
  }> {
    if (!this.embedding?.enabled) {
      return { candidates: [], ok: false, degradedReason: 'embedding_disabled' };
    }

    try {
      const candidates = await runWithTimeout(timeoutMs, async (signal) => {
        const embedded = await this.embedding!.embedTexts([query], { signal });
        signal.throwIfAborted();
        const queryVector = embedded.embeddings[0];
        if (!queryVector || queryVector.length !== this.embedding!.dimensions) {
          throw new Error('Embedding service returned an empty or mismatched query vector.');
        }

        const vecLiteral = formatPgVector(queryVector);
        const distanceExpr = sql`${agentMemories.embedding} <=> ${vecLiteral}::vector`;
        const similarityExpr = sql<number>`(1 - (${distanceExpr}))::double precision`;

        const rows = await this.db
          .select({
            row: agentMemories,
            cosineSimilarity: similarityExpr,
          })
          .from(agentMemories)
          .where(and(...baseConditions, isNotNull(agentMemories.embedding)))
          .orderBy(distanceExpr)
          .limit(CANDIDATE_POOL_LIMIT);

        return rows.map((entry) => ({
          row: entry.row,
          cosineSimilarity: Number(entry.cosineSimilarity ?? 0),
        }));
      });

      return { candidates, ok: true };
    } catch (error) {
      const isTimeout =
        error instanceof RecallTimeoutError ||
        (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
      const degradedReason: MemorySearchDegradedReason = isTimeout
        ? 'embedding_timeout'
        : 'embedding_error';
      this.logger?.warn('Vector memory search degraded to full-text search', {
        degradedReason,
        timeoutMs,
        error: error instanceof Error ? error.message : String(error),
      });
      return { candidates: [], ok: false, degradedReason };
    }
  }

  async searchMemories(
    auth: AuthContext,
    input: SearchMemoriesInput,
  ): Promise<SearchMemoriesResult> {
    if (!this.isEnabled()) {
      return { items: [], mode: 'text_only', degradedReason: 'embedding_disabled' };
    }

    const query = input.query.trim();
    if (!query) {
      return {
        items: [],
        mode: this.embedding?.enabled ? 'hybrid' : 'text_only',
        ...(!this.embedding?.enabled ? { degradedReason: 'embedding_disabled' as const } : {}),
      };
    }

    const scope = input.scope ?? 'all';
    if (scope !== 'all' && !isMemoryScope(scope)) {
      throw new CloudError('INVALID_ARGUMENT', `Invalid scope: ${String(scope)}`, {
        status: 400,
        applied: false,
      });
    }
    if (input.category !== undefined && !isMemoryCategory(input.category)) {
      throw new CloudError('INVALID_ARGUMENT', `Invalid category: ${String(input.category)}`, {
        status: 400,
        applied: false,
      });
    }

    let validatedProjectId: string | undefined;
    if (input.projectId !== undefined && input.projectId !== '') {
      if (!isUuid(input.projectId)) {
        throw new CloudError('INVALID_ARGUMENT', 'projectId must be a valid UUID.', {
          status: 400,
          applied: false,
        });
      }
      await this.assertProjectRead(auth, input.projectId);
      validatedProjectId = input.projectId;
    }

    if (scope === 'project' && !validatedProjectId) {
      throw new CloudError('INVALID_ARGUMENT', 'projectId is required when scope is "project".', {
        status: 400,
        applied: false,
      });
    }

    const limit = Math.min(
      MAX_MEMORY_SEARCH_LIMIT,
      Math.max(1, Math.floor(input.limit ?? DEFAULT_MEMORY_SEARCH_LIMIT)),
    );
    const timeoutMs = Math.max(
      50,
      Math.floor(input.timeoutMs ?? this.config?.MEMORY_RECALL_TIMEOUT_MS ?? DEFAULT_RECALL_TIMEOUT_MS),
    );

    const baseConditions = this.buildBaseConditions(auth, {
      scope,
      projectId: validatedProjectId,
      category: input.category,
      excludeIds: input.excludeIds,
    });

    const [textCandidates, vectorOutcome] = await Promise.all([
      this.runTextSearch(baseConditions, query).catch((error) => {
        this.logger?.warn('Text memory search failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        return [] as TextCandidateRow[];
      }),
      this.runVectorSearch(baseConditions, query, timeoutMs),
    ]);

    const fused = fuseHybridMemoryCandidates({
      vectorCandidates: vectorOutcome.candidates,
      textCandidates,
      minCosineSimilarity: input.minCosineSimilarity,
      minScore: input.minScore,
      limit,
    });

    if (fused.length === 0) {
      return {
        items: [],
        mode: vectorOutcome.ok ? 'hybrid' : 'text_only',
        ...(vectorOutcome.degradedReason ? { degradedReason: vectorOutcome.degradedReason } : {}),
      };
    }

    const hydrated = await hydrateMemoryLinkedAssets(
      this.db,
      auth.workspaceId,
      fused.map((entry) => entry.row),
    );

    const items: RankedMemoryHit[] = fused.map((entry, index) => ({
      memory: hydrated[index],
      score: entry.score,
      ...(entry.vectorRank !== undefined ? { vectorRank: entry.vectorRank } : {}),
      ...(entry.textRank !== undefined ? { textRank: entry.textRank } : {}),
      ...(entry.cosineSimilarity !== undefined ? { cosineSimilarity: entry.cosineSimilarity } : {}),
      reason: 'semantic_match',
    }));

    return {
      items,
      mode: vectorOutcome.ok ? 'hybrid' : 'text_only',
      ...(vectorOutcome.degradedReason ? { degradedReason: vectorOutcome.degradedReason } : {}),
    };
  }

  async buildRelevantMemoriesContext(
    auth: AuthContext,
    input: {
      readonly query: string;
      readonly projectId?: string;
      readonly excludeIds?: readonly string[];
      readonly limit?: number;
      readonly maxChars?: number;
      readonly timeoutMs?: number;
    },
  ): Promise<RelevantMemoriesContextResult> {
    const limit = Math.min(
      MAX_MEMORY_SEARCH_LIMIT,
      Math.max(1, Math.floor(input.limit ?? DEFAULT_INCREMENTAL_LIMIT)),
    );
    const maxChars = Math.max(200, Math.floor(input.maxChars ?? DEFAULT_INCREMENTAL_MAX_CHARS));

    const searchResult = await this.searchMemories(auth, {
      query: input.query,
      scope: 'all',
      projectId: input.projectId,
      excludeIds: input.excludeIds,
      limit,
      timeoutMs: input.timeoutMs,
    });

    if (searchResult.items.length === 0) {
      return {
        promptBlock: '',
        recalled: [],
        memoryIds: [],
        mode: searchResult.mode,
        ...(searchResult.degradedReason ? { degradedReason: searchResult.degradedReason } : {}),
      };
    }

    const bullets: string[] = [];
    const recalled: RecalledMemorySummary[] = [];
    const memoryIds: string[] = [];

    for (const hit of searchResult.items) {
      const scopeTag =
        hit.memory.scope === 'project'
          ? '[project]'
          : hit.memory.scope === 'user'
            ? '[personal]'
            : '[workspace]';
      const bullet = `${scopeTag} ${formatMemoryBullet(hit.memory).replace(/^- /, '')}`;
      const candidateBlock = [...bullets, `- ${bullet}`].join('\n');
      if (candidateBlock.length <= maxChars) {
        bullets.push(`- ${bullet}`);
        recalled.push({
          id: hit.memory.id,
          scope: hit.memory.scope,
          category: hit.memory.category,
          title: hit.memory.title,
          pinned: hit.memory.pinned,
          reason: 'semantic_match',
        });
        memoryIds.push(hit.memory.id);
      } else if (recalled.length === 0) {
        const truncated = `- ${bullet.slice(0, Math.max(40, maxChars - 3))}…`;
        bullets.push(truncated);
        recalled.push({
          id: hit.memory.id,
          scope: hit.memory.scope,
          category: hit.memory.category,
          title: hit.memory.title,
          pinned: hit.memory.pinned,
          reason: 'semantic_match',
        });
        memoryIds.push(hit.memory.id);
        break;
      } else {
        break;
      }
    }

    return {
      promptBlock: bullets.join('\n'),
      recalled,
      memoryIds,
      mode: searchResult.mode,
      ...(searchResult.degradedReason ? { degradedReason: searchResult.degradedReason } : {}),
    };
  }
}
