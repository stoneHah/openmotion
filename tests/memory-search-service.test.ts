import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { PAT_SCOPES, type AuthContext } from '../src/contracts/auth.ts';
import type { Database } from '../src/db/client.ts';
import { assets, assetVersions } from '../src/db/schema/blobs-assets.ts';
import { agentMemories, type AgentMemoryRow } from '../src/db/schema/memories.ts';
import { projects } from '../src/db/schema/projects.ts';
import {
  computeDeterministicMockEmbedding,
  createTextEmbeddingService,
  DisabledTextEmbeddingService,
  HttpTextEmbeddingService,
  MockTextEmbeddingService,
  normalizeL2,
  resolveEmbeddingsEndpoint,
  type TextEmbeddingService,
} from '../src/services/embedding-service.ts';
import {
  fuseHybridMemoryCandidates,
  MemorySearchService,
} from '../src/services/memory-search-service.ts';
import { MemoryService } from '../src/services/memory-service.ts';
import { backfillMemoryEmbeddings } from '../scripts/backfill-memory-embeddings.ts';

const dialect = new PgDialect();

const WID_A = '11111111-1111-4111-8111-111111111111';
const WID_B = '22222222-2222-4222-8222-222222222222';
const UID_A = '33333333-3333-4333-8333-333333333331';
const UID_B = '33333333-3333-4333-8333-333333333332';
const PID_A = '44444444-4444-4444-8444-444444444441';
const AID_LOGO = '55555555-5555-4555-8555-555555555551';
const VID_LOGO = '66666666-6666-4666-8666-666666666661';

function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    workspaceId: WID_A,
    userId: UID_A,
    role: 'owner',
    scopes: [...PAT_SCOPES],
    authMode: 'dev',
    authMethod: 'session_cookie',
    ...overrides,
  };
}

function dot(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    sum += a[i] * b[i];
  }
  return sum;
}

function makeMemoryRow(overrides: Partial<AgentMemoryRow> & { id: string; title: string; content: string }): AgentMemoryRow {
  const scope = overrides.scope ?? 'user';
  const tags = overrides.tags ?? [];
  const category = overrides.category ?? 'preference';
  const searchText =
    overrides.searchText ?? [overrides.title, overrides.content, tags.join(' '), category].filter(Boolean).join('\n');
  const now = new Date('2026-12-14T00:00:00.000Z');
  return {
    id: overrides.id,
    workspaceId: overrides.workspaceId ?? WID_A,
    scope,
    ownerUserId: scope === 'user' ? (overrides.ownerUserId ?? UID_A) : null,
    projectId: scope === 'project' ? (overrides.projectId ?? PID_A) : null,
    category,
    title: overrides.title,
    content: overrides.content,
    tags,
    linkedAssetIds: overrides.linkedAssetIds ?? [],
    pinned: overrides.pinned ?? false,
    importance: overrides.importance ?? 3,
    status: overrides.status ?? 'active',
    source: overrides.source ?? 'manual',
    sourceRunId: overrides.sourceRunId ?? null,
    confidence: overrides.confidence ?? null,
    supersededById: overrides.supersededById ?? null,
    searchText,
    embedding: overrides.embedding ?? computeDeterministicMockEmbedding(searchText),
    embeddingModel: overrides.embeddingModel ?? 'mock-embedding-1024',
    createdByUserId: overrides.createdByUserId ?? UID_A,
    approvedByUserId: overrides.approvedByUserId ?? null,
    approvedAt: overrides.approvedAt ?? null,
    lastUsedAt: overrides.lastUsedAt ?? null,
    useCount: overrides.useCount ?? 0,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

/**
 * In-memory Drizzle PG emulator tailored for `MemorySearchService`, `MemoryService`,
 * and `backfillMemoryEmbeddings` queries (evaluates cosine similarity, text match,
 * tenant/scope isolation, excludeIds, and asset hydration).
 */
function createSearchTestDb(initialRows: AgentMemoryRow[]) {
  const rows = [...initialRows];
  const events: Array<Record<string, unknown>> = [];
  const projectRows = [
    {
      id: PID_A,
      workspaceId: WID_A,
      ownerUserId: UID_A,
      sessionId: '77777777-7777-4777-8777-777777777771',
      title: 'Launch Film',
      trashed: false,
      sourceMeta: null,
    },
  ];
  const assetRows = [
    {
      id: AID_LOGO,
      workspaceId: WID_A,
      name: 'Brand Logo.png',
      modality: 'image' as const,
      currentVersionId: VID_LOGO,
      trashed: false,
    },
  ];

  const evaluateSearchWhere = (
    sqlText: string,
    params: unknown[],
    row: AgentMemoryRow,
  ): boolean => {
    // Enforce workspace isolation from first UUID param in WHERE.
    const workspaceIdParam = params[0];
    if (typeof workspaceIdParam === 'string' && row.workspaceId !== workspaceIdParam) {
      return false;
    }
    if (sqlText.includes('"status" = ') && row.status !== 'active') {
      return false;
    }
    // Enforce visibility scopes strictly.
    const isWorkspaceAllowed = sqlText.includes(`"scope" = $`) && params.includes('workspace');
    const isUserAllowed = params.includes('user');
    const isProjectAllowed = params.includes('project');

    const matchesScope =
      (row.scope === 'workspace' && isWorkspaceAllowed) ||
      (row.scope === 'user' && isUserAllowed && row.ownerUserId !== null && params.includes(row.ownerUserId)) ||
      (row.scope === 'project' && isProjectAllowed && row.projectId !== null && params.includes(row.projectId));

    if (!matchesScope) return false;

    // Respect NOT IN excludeIds.
    const notInMatch = sqlText.match(/"id" not in \(([^)]+)\)/i);
    if (notInMatch) {
      const placeholders = [...notInMatch[1].matchAll(/\$(\d+)/g)].map((m) => Number(m[1]) - 1);
      const excluded = new Set(placeholders.map((idx) => String(params[idx])));
      if (excluded.has(row.id)) return false;
    }

    return true;
  };

  const db = {
    select(selection?: Record<string, unknown>) {
      return {
        from(table: unknown) {
          let whereClause: SQL | undefined;
          let limitCount: number | undefined;
          const builder = {
            leftJoin() {
              return builder;
            },
            where(clause: SQL | undefined) {
              whereClause = clause;
              return builder;
            },
            orderBy() {
              return builder;
            },
            limit(n: number) {
              limitCount = n;
              return builder;
            },
            then(resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) {
              return Promise.resolve().then(() => {
                if (table === projects) {
                  return projectRows;
                }
                if (table === assets || table === assetVersions) {
                  return assetRows.map((a) => ({
                    id: a.id,
                    name: a.name,
                    modality: a.modality,
                    trashed: a.trashed,
                    currentVersionId: a.currentVersionId,
                    resolvedVersionId: a.currentVersionId,
                  }));
                }

                // agentMemories queries:
                const compiled = whereClause ? dialect.sqlToQuery(whereClause) : { sql: '', params: [] };

                // Backfill select ({ id, workspaceId, searchText }).
                if (selection && 'searchText' in selection && !('row' in selection)) {
                  const needsNull = compiled.sql.includes('is null');
                  return rows
                    .filter((r) => r.status === 'active' && (!needsNull || r.embedding === null))
                    .map((r) => ({ id: r.id, workspaceId: r.workspaceId, searchText: r.searchText }));
                }

                // Count query for soft limits.
                if (selection && 'count' in selection) {
                  return [{ count: rows.filter((r) => r.status === 'active').length }];
                }

                // Vector search path.
                if (selection && 'cosineSimilarity' in selection) {
                  const simCompiled = dialect.sqlToQuery(selection.cosineSimilarity as SQL);
                  const vecStr = String(simCompiled.params[0] ?? '[]');
                  const queryVec = vecStr
                    .slice(1, -1)
                    .split(',')
                    .map((v) => Number.parseFloat(v));

                  const matched = rows
                    .filter((row) => row.embedding !== null && evaluateSearchWhere(compiled.sql, compiled.params, row))
                    .map((row) => ({
                      row,
                      cosineSimilarity: dot(row.embedding!, queryVec),
                    }))
                    .sort((a, b) => b.cosineSimilarity - a.cosineSimilarity);
                  return limitCount ? matched.slice(0, limitCount) : matched;
                }

                // Text search path.
                if (selection && 'textScore' in selection) {
                  const scoreCompiled = dialect.sqlToQuery(selection.textScore as SQL);
                  const rawQuery = String(scoreCompiled.params[0] ?? '').toLowerCase();
                  const tokens = rawQuery
                    .match(/[a-z0-9_-]{2,}|[\u4e00-\u9fff]{2,}/g) ?? [];

                  const matched = rows
                    .filter((row) => evaluateSearchWhere(compiled.sql, compiled.params, row))
                    .map((row) => {
                      const hay = row.searchText.toLowerCase();
                      let textScore = 0;
                      if (rawQuery && hay.includes(rawQuery)) {
                        textScore = 0.85;
                      } else if (tokens.length > 0) {
                        const hitCount = tokens.filter((tok) => hay.includes(tok)).length;
                        if (hitCount > 0) {
                          textScore = 0.25 + 0.5 * (hitCount / tokens.length);
                        }
                      }
                      return { row, textScore };
                    })
                    .filter((entry) => entry.textScore > 0)
                    .sort((a, b) => b.textScore - a.textScore);
                  return limitCount ? matched.slice(0, limitCount) : matched;
                }

                return rows;
              }).then(resolve, reject);
            },
          };
          return builder;
        },
      };
    },
    insert(table: unknown) {
      return {
        values(payload: Record<string, unknown> | Array<Record<string, unknown>>) {
          const batch = Array.isArray(payload) ? payload : [payload];
          if (table === agentMemories) {
            const inserted = batch.map((item) => {
              const row = {
                ...makeMemoryRow({
                  id: String(item.id),
                  title: String(item.title),
                  content: String(item.content),
                  scope: item.scope as AgentMemoryRow['scope'],
                  category: item.category as AgentMemoryRow['category'],
                  searchText: String(item.searchText),
                  embedding: null,
                  embeddingModel: null,
                }),
                ...item,
                embedding: (item.embedding as number[] | null | undefined) ?? null,
                embeddingModel: (item.embeddingModel as string | null | undefined) ?? null,
              } as AgentMemoryRow;
              rows.push(row);
              return row;
            });
            return {
              returning: () => Promise.resolve(inserted),
            };
          }
          events.push(...batch);
          return Promise.resolve([]);
        },
      };
    },
    update(table: unknown) {
      return {
        set(patch: Record<string, unknown>) {
          return {
            where(clause: SQL) {
              const compiled = dialect.sqlToQuery(clause);
              const targetId = compiled.params.find(
                (p) => typeof p === 'string' && rows.some((r) => r.id === p),
              );
              const updated: AgentMemoryRow[] = [];
              if (table === agentMemories && typeof targetId === 'string') {
                const idx = rows.findIndex((r) => r.id === targetId);
                if (idx >= 0) {
                  rows[idx] = { ...rows[idx], ...patch } as AgentMemoryRow;
                  updated.push(rows[idx]);
                }
              }
              const res = Promise.resolve(updated);
              return Object.assign(res, { returning: () => res });
            },
          };
        },
      };
    },
  };

  return { db: db as unknown as Database, rows, events };
}

describe('TextEmbeddingService', () => {
  it('resolves trusted private embedding endpoints without altering external SSRF rules', () => {
    assert.equal(resolveEmbeddingsEndpoint('http://embedding:8080'), 'http://embedding:8080/v1/embeddings');
    assert.equal(resolveEmbeddingsEndpoint('http://embedding:8080/v1/'), 'http://embedding:8080/v1/embeddings');
    assert.equal(
      resolveEmbeddingsEndpoint('http://127.0.0.1:8080/v1/embeddings'),
      'http://127.0.0.1:8080/v1/embeddings',
    );
    assert.throws(() => resolveEmbeddingsEndpoint('http://user:pass@embedding:8080'));
    assert.throws(() => resolveEmbeddingsEndpoint('ftp://embedding:8080'));
  });

  it('produces deterministic 1024-dim unit-normalized vectors in mock mode', async () => {
    const service = createTextEmbeddingService({
      MODEL_GATEWAY_MODE: 'mock',
      EMBEDDING_BASE_URL: undefined,
      EMBEDDING_API_KEY: undefined,
      EMBEDDING_MODEL: undefined,
      EMBEDDING_DIMENSIONS: 1024,
    });
    assert.equal(service.enabled, true);
    assert.equal(service.dimensions, 1024);

    const r1 = await service.embedTexts([
      '视频配乐在人声旁白下方压低音量到 0.22',
      '旁白时背景音乐音量压低 ducking',
      '公司法务禁止在广告中出现第一或绝对化用词',
    ]);
    const r2 = await service.embedTexts(['视频配乐在人声旁白下方压低音量到 0.22']);

    assert.equal(r1.embeddings.length, 3);
    assert.equal(r1.embeddings[0].length, 1024);
    assert.deepEqual(r1.embeddings[0], r2.embeddings[0]);

    const norm = Math.sqrt(dot(r1.embeddings[0], r1.embeddings[0]));
    assert.ok(Math.abs(norm - 1) < 1e-6, `Expected unit L2 norm, got ${norm}`);

    const simRelated = dot(r1.embeddings[0], r1.embeddings[1]);
    const simUnrelated = dot(r1.embeddings[0], r1.embeddings[2]);
    assert.ok(
      simRelated > simUnrelated + 0.15,
      `Expected related similarity (${simRelated}) > unrelated (${simUnrelated})`,
    );
  });

  it('batches HTTP requests, validates dimensions, and L2-normalizes responses', async () => {
    const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const rawVec = Array.from({ length: 1024 }, (_, idx) => (idx === 0 ? 3 : idx === 1 ? 4 : 0));

    const httpService = new HttpTextEmbeddingService({
      baseUrl: 'http://embedding:8080',
      apiKey: 'secret-token',
      model: 'Qwen3-Embedding-0.6B',
      dimensions: 1024,
      batchSize: 2,
      fetcher: async (input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
        requests.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body,
        });
        return new Response(
          JSON.stringify({
            model: 'Qwen3-Embedding-0.6B',
            data: body.input.map((_text, index) => ({ index, embedding: rawVec })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const result = await httpService.embedTexts(['first', 'second', 'third']);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, 'http://embedding:8080/v1/embeddings');
    assert.equal(requests[0].headers.get('authorization'), 'Bearer secret-token');
    assert.equal(result.embeddings.length, 3);
    assert.ok(Math.abs(result.embeddings[0][0] - 0.6) < 1e-6);
    assert.ok(Math.abs(result.embeddings[0][1] - 0.8) < 1e-6);

    const badDimService = new HttpTextEmbeddingService({
      baseUrl: 'http://embedding:8080',
      dimensions: 1024,
      fetcher: async () =>
        new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2, 3] }] }), { status: 200 }),
    });
    await assert.rejects(() => badDimService.embedTexts(['oops']), /dimension mismatch/i);
  });

  it('returns disabled service when EMBEDDING_BASE_URL is unset outside mock mode', async () => {
    const disabled = createTextEmbeddingService({
      MODEL_GATEWAY_MODE: 'newapi',
      EMBEDDING_BASE_URL: undefined,
      EMBEDDING_API_KEY: undefined,
      EMBEDDING_MODEL: undefined,
      EMBEDDING_DIMENSIONS: 1024,
    });
    assert.equal(disabled.enabled, false);
    assert.deepEqual(await disabled.embedTexts([]), { embeddings: [], model: '' });
    await assert.rejects(() => disabled.embedTexts(['hello']), /disabled/i);
  });
});

describe('MemorySearchService hybrid RRF ranking, degradation, and timeout fallback', () => {
  it('ranks candidates with mock vector + full-text RRF fusion, scope boost, and importance weight', async () => {
    const rowProject = makeMemoryRow({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      scope: 'project',
      projectId: PID_A,
      category: 'project_decision',
      title: 'Voiceover audio ducking rule',
      content: 'Duck background soundtrack to 0.22 volume whenever voiceover narration speaks.',
      tags: ['audio', 'ducking', 'voiceover'],
      linkedAssetIds: [AID_LOGO],
      importance: 5,
    });
    const rowWorkspace = makeMemoryRow({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      scope: 'workspace',
      category: 'brand',
      title: 'General soundtrack guideline',
      content: 'Keep background soundtrack energetic and royalty-free.',
      tags: ['audio', 'music'],
      importance: 3,
    });
    const rowOtherUser = makeMemoryRow({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      scope: 'user',
      ownerUserId: UID_B,
      category: 'preference',
      title: 'Private audio ducking secret',
      content: 'Duck background soundtrack to 0.15 for user B.',
      importance: 5,
    });
    const rowUnrelated = makeMemoryRow({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
      scope: 'workspace',
      category: 'pitfall',
      title: 'Legal disclaimer font size',
      content: 'Use minimum 14px crisp sans-serif for legal disclaimers.',
      importance: 4,
    });

    const { db } = createSearchTestDb([rowProject, rowWorkspace, rowOtherUser, rowUnrelated]);
    const searchService = new MemorySearchService({
      db,
      embedding: new MockTextEmbeddingService(),
    });

    const result = await searchService.searchMemories(makeAuth(), {
      query: 'How should I adjust background soundtrack volume under voiceover?',
      projectId: PID_A,
      limit: 5,
    });

    assert.equal(result.mode, 'hybrid');
    assert.equal(result.degradedReason, undefined);
    assert.ok(result.items.length >= 1);
    assert.equal(result.items[0].memory.id, rowProject.id);
    assert.equal(result.items[0].memory.linkedAssets?.[0]?.name, 'Brand Logo.png');
    // User B's private memory must never leak.
    assert.equal(result.items.some((hit) => hit.memory.id === rowOtherUser.id), false);

    // Excluding already-injected ID filters out rowProject.
    const excludedRes = await searchService.searchMemories(makeAuth(), {
      query: 'soundtrack music',
      projectId: PID_A,
      excludeIds: [rowProject.id],
    });
    assert.equal(excludedRes.items.some((hit) => hit.memory.id === rowProject.id), false);
    assert.equal(excludedRes.items[0]?.memory.id, rowWorkspace.id);
  });

  it('gracefully degrades to full-text search when embedding service is disabled', async () => {
    const row = makeMemoryRow({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      scope: 'user',
      title: 'Fast 1.5s cuts',
      content: 'Avoid centered captions and use fast 1.5s kinetic cuts.',
      embedding: null,
      embeddingModel: null,
    });
    const { db } = createSearchTestDb([row]);
    const searchService = new MemorySearchService({
      db,
      embedding: new DisabledTextEmbeddingService(),
    });

    const result = await searchService.searchMemories(makeAuth(), {
      query: 'kinetic cuts captions',
    });

    assert.equal(result.mode, 'text_only');
    assert.equal(result.degradedReason, 'embedding_disabled');
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].memory.id, row.id);
  });

  it('enforces MEMORY_RECALL_TIMEOUT_MS and falls back to full-text without blocking', async () => {
    const row = makeMemoryRow({
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      scope: 'workspace',
      category: 'brand',
      title: 'Brand Color Palette',
      content: 'Primary brand color is electric coral on dark slate.',
    });
    const { db } = createSearchTestDb([row]);

    const slowEmbedding: TextEmbeddingService = {
      enabled: true,
      model: 'slow-embedding',
      dimensions: 1024,
      async embedTexts(_texts, options) {
        return new Promise((_resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error('should have been aborted by timeout'));
          }, 5000);
          options?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(options.signal?.reason ?? new Error('aborted'));
            },
            { once: true },
          );
        });
      },
    };

    const searchService = new MemorySearchService({
      db,
      config: { MEMORY_ENABLED: true, MEMORY_RECALL_TIMEOUT_MS: 80 },
      embedding: slowEmbedding,
    });

    const start = Date.now();
    const result = await searchService.searchMemories(makeAuth(), {
      query: 'Brand Color Palette coral',
    });
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 600, `Expected fast timeout fallback, took ${elapsed}ms`);
    assert.equal(result.mode, 'text_only');
    assert.equal(result.degradedReason, 'embedding_timeout');
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].memory.id, row.id);
  });

  it('applies scope boost (project > user > workspace) and filters low-similarity vector noise', () => {
    const common = { title: 'Rule', content: 'Rule content', importance: 3 };
    const wsRow = makeMemoryRow({ id: '1', scope: 'workspace', ...common });
    const userRow = makeMemoryRow({ id: '2', scope: 'user', ...common });
    const projRow = makeMemoryRow({ id: '3', scope: 'project', ...common });
    const noiseRow = makeMemoryRow({ id: '4', scope: 'project', ...common });

    const fused = fuseHybridMemoryCandidates({
      vectorCandidates: [
        { row: wsRow, cosineSimilarity: 0.7 },
        { row: userRow, cosineSimilarity: 0.7 },
        { row: projRow, cosineSimilarity: 0.7 },
        { row: noiseRow, cosineSimilarity: 0.05 },
      ],
      textCandidates: [],
    });

    assert.deepEqual(
      fused.map((item) => item.row.id),
      ['3', '2', '1'],
    );
  });

  it('backfills embeddings non-blockingly on MemoryService write and via backfillMemoryEmbeddings script', async () => {
    const { db, rows } = createSearchTestDb([]);
    const failingEmbedding: TextEmbeddingService = {
      enabled: true,
      model: 'flaky',
      dimensions: 1024,
      async embedTexts() {
        throw new Error('sidecar temporarily unavailable');
      },
    };

    // Write must succeed even when embedding fails.
    const memorySvc = new MemoryService({ db, embedding: failingEmbedding });
    const created = await memorySvc.createMemory(makeAuth(), {
      scope: 'user',
      category: 'preference',
      title: 'Clean outro pacing',
      content: 'Hold final logo card for 1.8 seconds.',
    });
    assert.equal(created.title, 'Clean outro pacing');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(rows[0].embedding, null);

    // Backfill script populates missing embeddings when sidecar is available.
    const summary = await backfillMemoryEmbeddings(
      { db, embedding: new MockTextEmbeddingService() },
      { log: () => {} },
    );
    assert.equal(summary.updatedCount, 1);
    assert.equal(summary.failedCount, 0);
    assert.equal(rows[0].embedding?.length, 1024);
    assert.equal(rows[0].embeddingModel, 'mock-embedding-1024');
    // Verify normalizeL2 produces unit length.
    const normalized = normalizeL2([3, 4]);
    assert.ok(Math.abs(normalized[0] - 0.6) < 1e-6);
  });
});
