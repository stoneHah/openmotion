import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEFAULT_PAT_SCOPES, PAT_SCOPES, type AuthContext } from '../src/contracts/auth.ts';
import { CloudError } from '../src/contracts/errors.ts';
import type { Database } from '../src/db/client.ts';
import { assets, assetVersions } from '../src/db/schema/blobs-assets.ts';
import { agentMemories, agentMemoryEvents, type AgentMemoryEventRow, type AgentMemoryRow } from '../src/db/schema/memories.ts';
import { projects } from '../src/db/schema/projects.ts';
import { parseConfig } from '../src/infra/config.ts';
import { createMemoryRoutes } from '../src/routes/memories.ts';
import { MemoryService } from '../src/services/memory-service.ts';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const dialect = new PgDialect();

const WID_A = '11111111-1111-4111-8111-111111111111';
const WID_B = '22222222-2222-4222-8222-222222222222';
const UID_OWNER = '33333333-3333-4333-8333-333333333331';
const UID_ADMIN = '33333333-3333-4333-8333-333333333332';
const UID_EDITOR = '33333333-3333-4333-8333-333333333333';
const UID_VIEWER = '33333333-3333-4333-8333-333333333334';
const UID_OTHER_WS = '33333333-3333-4333-8333-333333333335';
const PID_A = '44444444-4444-4444-8444-444444444441';
const PID_B = '44444444-4444-4444-8444-444444444442';
const AID_LOGO = '55555555-5555-4555-8555-555555555551';
const AID_OUTRO = '55555555-5555-4555-8555-555555555552';
const AID_TRASHED = '55555555-5555-4555-8555-555555555553';
const AID_OTHER_WS = '55555555-5555-4555-8555-555555555554';
const VID_LOGO = '66666666-6666-4666-8666-666666666661';
const VID_OUTRO = '66666666-6666-4666-8666-666666666662';
const RUN_1 = '77777777-7777-4777-8777-777777777771';

function authFor(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    workspaceId: WID_A,
    userId: UID_OWNER,
    role: 'owner',
    scopes: [...PAT_SCOPES],
    authMode: 'dev',
    authMethod: 'session_cookie',
    ...overrides,
  };
}

interface AssetFixture {
  id: string;
  workspaceId: string;
  name: string;
  modality: 'image' | 'video' | 'audio';
  currentVersionId: string | null;
  trashed: boolean;
}

interface ProjectFixture {
  id: string;
  workspaceId: string;
  ownerUserId: string | null;
  sessionId: string;
  title: string;
  trashed: boolean;
  sourceMeta: Record<string, unknown> | null;
}

const COLUMN_TO_PROP: Record<string, string> = {
  id: 'id',
  workspace_id: 'workspaceId',
  scope: 'scope',
  owner_user_id: 'ownerUserId',
  project_id: 'projectId',
  category: 'category',
  title: 'title',
  content: 'content',
  tags: 'tags',
  linked_asset_ids: 'linkedAssetIds',
  pinned: 'pinned',
  importance: 'importance',
  status: 'status',
  source: 'source',
  source_run_id: 'sourceRunId',
  confidence: 'confidence',
  superseded_by_id: 'supersededById',
  search_text: 'searchText',
  created_by_user_id: 'createdByUserId',
  approved_by_user_id: 'approvedByUserId',
  approved_at: 'approvedAt',
  last_used_at: 'lastUsedAt',
  use_count: 'useCount',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
  memory_id: 'memoryId',
  run_id: 'runId',
  actor_user_id: 'actorUserId',
  event_type: 'eventType',
  trashed: 'trashed',
};

/**
 * Evaluates compiled PostgreSQL WHERE clauses from Drizzle (`PgDialect.sqlToQuery`)
 * against in-memory rows so RBAC/tenant/filter predicates are genuinely exercised.
 */
function compilePredicate(whereSql: SQL | undefined): (row: Record<string, unknown>) => boolean {
  if (!whereSql) return () => true;
  const { sql: rawSql, params } = dialect.sqlToQuery(whereSql);
  const expr = rawSql.trim();

  const resolveParam = (token: string): unknown => {
    const match = token.trim().match(/^\$(\d+)$/);
    if (!match) return token.trim();
    return params[Number.parseInt(match[1], 10) - 1];
  };

  const splitTopLevel = (input: string, keyword: 'and' | 'or'): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    const upper = input.toLowerCase();
    const token = ` ${keyword} `;
    for (let i = 0; i < input.length; i++) {
      if (input[i] === '(') depth++;
      else if (input[i] === ')') depth--;
      else if (depth === 0 && upper.startsWith(token, i)) {
        parts.push(input.slice(start, i).trim());
        i += token.length - 1;
        start = i + 1;
      }
    }
    parts.push(input.slice(start).trim());
    return parts.filter(Boolean);
  };

  const stripParens = (input: string): string => {
    let s = input.trim();
    while (s.startsWith('(') && s.endsWith(')')) {
      let depth = 0;
      let wrapsAll = true;
      for (let i = 0; i < s.length; i++) {
        if (s[i] === '(') depth++;
        else if (s[i] === ')') depth--;
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false;
          break;
        }
      }
      if (!wrapsAll) break;
      s = s.slice(1, -1).trim();
    }
    return s;
  };

  const evalNode = (node: string, row: Record<string, unknown>): boolean => {
    const clean = stripParens(node);
    const orParts = splitTopLevel(clean, 'or');
    if (orParts.length > 1) return orParts.some((p) => evalNode(p, row));
    const andParts = splitTopLevel(clean, 'and');
    if (andParts.length > 1) return andParts.every((p) => evalNode(p, row));

    // "table"."col" = $1
    let m = clean.match(/^(?:"[^"]+"\.)?"([^"]+)"\s*=\s*(\$\d+|true|false)$/);
    if (m) {
      const prop = COLUMN_TO_PROP[m[1]] ?? m[1];
      const expected = m[2] === 'true' ? true : m[2] === 'false' ? false : resolveParam(m[2]);
      return row[prop] === expected;
    }
    // "table"."col" in ($1, $2)
    m = clean.match(/^(?:"[^"]+"\.)?"([^"]+)"\s+in\s+\(([^)]+)\)$/i);
    if (m) {
      const prop = COLUMN_TO_PROP[m[1]] ?? m[1];
      const values = m[2].split(',').map(resolveParam);
      return values.includes(row[prop]);
    }
    // "table"."col" ilike $1
    m = clean.match(/^(?:"[^"]+"\.)?"([^"]+)"\s+ilike\s+(\$\d+)$/i);
    if (m) {
      const prop = COLUMN_TO_PROP[m[1]] ?? m[1];
      const pattern = String(resolveParam(m[2]) ?? '').toLowerCase();
      const needle = pattern.replace(/^%|%$/g, '').replace(/\\([%_\\])/g, '$1');
      return String(row[prop] ?? '').toLowerCase().includes(needle);
    }
    throw new Error(`Unsupported test SQL predicate: ${clean}`);
  };

  return (row) => evalNode(expr, row);
}

function createInMemoryMemoryDb(seed?: {
  assets?: AssetFixture[];
  versions?: Array<{ id: string; workspaceId: string; assetId: string }>;
  projects?: ProjectFixture[];
}) {
  const memoryRows: AgentMemoryRow[] = [];
  const eventRows: AgentMemoryEventRow[] = [];
  const assetRows: AssetFixture[] = [...(seed?.assets ?? [])];
  const versionRows = [...(seed?.versions ?? [])];
  const projectRows: ProjectFixture[] = [...(seed?.projects ?? [])];

  const getTableRows = (table: unknown): Record<string, unknown>[] => {
    if (table === agentMemories) return memoryRows as unknown as Record<string, unknown>[];
    if (table === agentMemoryEvents) return eventRows as unknown as Record<string, unknown>[];
    if (table === assets) return assetRows as unknown as Record<string, unknown>[];
    if (table === assetVersions) return versionRows as unknown as Record<string, unknown>[];
    if (table === projects) return projectRows as unknown as Record<string, unknown>[];
    throw new Error('Unknown table in test DB');
  };

  const makeExecutor = (): Record<string, unknown> => {
    const exec: Record<string, unknown> = {
      select(fields?: Record<string, unknown>) {
        let targetTable: unknown;
        let leftJoinedVersions = false;
        let predicate: (row: Record<string, unknown>) => boolean = () => true;
        let limitVal: number | undefined;
        let offsetVal = 0;
        let ordered = false;

        const run = (): unknown[] => {
          let rows = getTableRows(targetTable).filter(predicate);

          if (targetTable === agentMemories && ordered) {
            rows = [...rows].sort((a, b) => {
              const pa = a.pinned ? 1 : 0;
              const pb = b.pinned ? 1 : 0;
              if (pb !== pa) return pb - pa;
              if (Number(b.importance) !== Number(a.importance)) return Number(b.importance) - Number(a.importance);
              return (b.updatedAt as Date).getTime() - (a.updatedAt as Date).getTime();
            });
          } else if (targetTable === agentMemoryEvents && ordered) {
            rows = [...rows].sort(
              (a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime(),
            );
          }

          if (fields && 'count' in fields) {
            return [{ count: rows.length }];
          }

          if (offsetVal > 0) rows = rows.slice(offsetVal);
          if (limitVal !== undefined) rows = rows.slice(0, limitVal);

          if (targetTable === assets && leftJoinedVersions) {
            return rows.map((row) => {
              const ver = versionRows.find(
                (v) => v.id === row.currentVersionId && v.workspaceId === row.workspaceId,
              );
              return {
                id: row.id,
                name: row.name,
                modality: row.modality,
                trashed: row.trashed,
                currentVersionId: row.currentVersionId,
                resolvedVersionId: ver?.id ?? null,
              };
            });
          }

          return rows.map((row) => ({ ...row }));
        };

        const chain: Record<string, unknown> = {
          from(table: unknown) {
            targetTable = table;
            return chain;
          },
          leftJoin(joinTable: unknown) {
            if (joinTable === assetVersions) leftJoinedVersions = true;
            return chain;
          },
          where(whereSql: SQL) {
            predicate = compilePredicate(whereSql);
            return chain;
          },
          orderBy() {
            ordered = true;
            return chain;
          },
          limit(n: number) {
            limitVal = n;
            return chain;
          },
          offset(n: number) {
            offsetVal = n;
            return chain;
          },
          for() {
            return chain;
          },
          then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
            return Promise.resolve(run()).then(onFulfilled, onRejected);
          },
        };
        return chain;
      },

      insert(table: unknown) {
        return {
          values(input: Record<string, unknown> | Record<string, unknown>[]) {
            const list = Array.isArray(input) ? input : [input];
            const inserted: Record<string, unknown>[] = [];
            for (const raw of list) {
              if (table === agentMemories) {
                const row: AgentMemoryRow = {
                  id: String(raw.id),
                  workspaceId: String(raw.workspaceId),
                  scope: raw.scope as AgentMemoryRow['scope'],
                  ownerUserId: (raw.ownerUserId as string | null) ?? null,
                  projectId: (raw.projectId as string | null) ?? null,
                  category: raw.category as AgentMemoryRow['category'],
                  title: String(raw.title),
                  content: String(raw.content),
                  tags: Array.isArray(raw.tags) ? [...(raw.tags as string[])] : [],
                  linkedAssetIds: Array.isArray(raw.linkedAssetIds)
                    ? [...(raw.linkedAssetIds as string[])]
                    : [],
                  pinned: Boolean(raw.pinned),
                  importance: Number(raw.importance ?? 3),
                  status: (raw.status as AgentMemoryRow['status']) ?? 'active',
                  source: (raw.source as AgentMemoryRow['source']) ?? 'manual',
                  sourceRunId: (raw.sourceRunId as string | null) ?? null,
                  confidence: (raw.confidence as number | null) ?? null,
                  supersededById: (raw.supersededById as string | null) ?? null,
                  searchText: String(raw.searchText ?? ''),
                  embedding: null,
                  embeddingModel: null,
                  createdByUserId: (raw.createdByUserId as string | null) ?? null,
                  approvedByUserId: (raw.approvedByUserId as string | null) ?? null,
                  approvedAt: (raw.approvedAt as Date | null) ?? null,
                  lastUsedAt: (raw.lastUsedAt as Date | null) ?? null,
                  useCount: Number(raw.useCount ?? 0),
                  createdAt: (raw.createdAt as Date) ?? new Date(),
                  updatedAt: (raw.updatedAt as Date) ?? new Date(),
                };
                memoryRows.push(row);
                inserted.push({ ...row });
              } else if (table === agentMemoryEvents) {
                const row: AgentMemoryEventRow = {
                  id: String(raw.id),
                  workspaceId: String(raw.workspaceId),
                  memoryId: (raw.memoryId as string | null) ?? null,
                  projectId: (raw.projectId as string | null) ?? null,
                  runId: (raw.runId as string | null) ?? null,
                  actorUserId: (raw.actorUserId as string | null) ?? null,
                  eventType: raw.eventType as AgentMemoryEventRow['eventType'],
                  summary: (raw.summary as Record<string, unknown>) ?? {},
                  createdAt: (raw.createdAt as Date) ?? new Date(),
                };
                eventRows.push(row);
                inserted.push({ ...row });
              }
            }
            const resultPromise = Promise.resolve(inserted);
            return Object.assign(resultPromise, {
              returning() {
                return resultPromise;
              },
            });
          },
        };
      },

      update(table: unknown) {
        return {
          set(patch: Record<string, unknown>) {
            return {
              where(whereSql: SQL) {
                const predicate = compilePredicate(whereSql);
                const rows = getTableRows(table);
                const updated: Record<string, unknown>[] = [];
                for (const row of rows) {
                  if (!predicate(row)) continue;
                  for (const [key, value] of Object.entries(patch)) {
                    if (key === 'useCount' && typeof value === 'object' && value !== null) {
                      row.useCount = Number(row.useCount ?? 0) + 1;
                    } else if (value !== undefined) {
                      row[key] = value;
                    }
                  }
                  updated.push({ ...row });
                }
                const resultPromise = Promise.resolve(updated);
                return Object.assign(resultPromise, {
                  returning() {
                    return resultPromise;
                  },
                });
              },
            };
          },
        };
      },

      delete(table: unknown) {
        return {
          where(whereSql: SQL) {
            const predicate = compilePredicate(whereSql);
            const rows = getTableRows(table);
            for (let i = rows.length - 1; i >= 0; i--) {
              if (predicate(rows[i])) {
                const removedId = rows[i].id;
                rows.splice(i, 1);
                if (table === agentMemories) {
                  for (const other of memoryRows) {
                    if (other.supersededById === removedId) other.supersededById = null;
                  }
                  for (const ev of eventRows) {
                    if (ev.memoryId === removedId) ev.memoryId = null;
                  }
                }
              }
            }
            return Promise.resolve([]);
          },
        };
      },

      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        return fn(exec);
      },
    };
    return exec;
  };

  return {
    db: makeExecutor() as unknown as Database,
    memoryRows,
    eventRows,
    assetRows,
    projectRows,
  };
}

function makeSeededStore() {
  return createInMemoryMemoryDb({
    assets: [
      {
        id: AID_LOGO,
        workspaceId: WID_A,
        name: 'Brand Logo.png',
        modality: 'image',
        currentVersionId: VID_LOGO,
        trashed: false,
      },
      {
        id: AID_OUTRO,
        workspaceId: WID_A,
        name: 'Brand Outro.mp4',
        modality: 'video',
        currentVersionId: VID_OUTRO,
        trashed: false,
      },
      {
        id: AID_TRASHED,
        workspaceId: WID_A,
        name: 'Old Logo.png',
        modality: 'image',
        currentVersionId: null,
        trashed: true,
      },
      {
        id: AID_OTHER_WS,
        workspaceId: WID_B,
        name: 'Other Tenant Logo.png',
        modality: 'image',
        currentVersionId: null,
        trashed: false,
      },
    ],
    versions: [
      { id: VID_LOGO, workspaceId: WID_A, assetId: AID_LOGO },
      { id: VID_OUTRO, workspaceId: WID_A, assetId: AID_OUTRO },
    ],
    projects: [
      {
        id: PID_A,
        workspaceId: WID_A,
        ownerUserId: UID_EDITOR,
        sessionId: '88888888-8888-4888-8888-888888888881',
        title: 'Launch Teaser',
        trashed: false,
        sourceMeta: null,
      },
      {
        id: PID_B,
        workspaceId: WID_B,
        ownerUserId: UID_OTHER_WS,
        sessionId: '88888888-8888-4888-8888-888888888882',
        title: 'Other Workspace Project',
        trashed: false,
        sourceMeta: null,
      },
    ],
  });
}

describe('M1 memory config and migration contract', () => {
  it('parses memory and embedding config defaults and bounds', () => {
    const cfg = parseConfig({
      DATABASE_URL: 'postgres://openmotion:test@127.0.0.1:5432/openmotion',
      REDIS_URL: 'redis://127.0.0.1:6379',
      AUTH_MODE: 'dev',
      MODEL_GATEWAY_MODE: 'mock',
    });
    assert.equal(cfg.MEMORY_ENABLED, true);
    assert.equal(cfg.MEMORY_EXTRACTION_ENABLED, true);
    assert.equal(cfg.MEMORY_CORE_MAX_CHARS, 4500);
    assert.equal(cfg.MEMORY_RECALL_TIMEOUT_MS, 1500);
    assert.equal(cfg.EMBEDDING_DIMENSIONS, 1024);
    assert.equal(cfg.EMBEDDING_BASE_URL, undefined);
    assert.equal(cfg.NEW_API_MEMORY_MODEL, undefined);

    assert.throws(
      () =>
        parseConfig({
          DATABASE_URL: 'postgres://openmotion:test@127.0.0.1:5432/openmotion',
          REDIS_URL: 'redis://127.0.0.1:6379',
          AUTH_MODE: 'dev',
          MODEL_GATEWAY_MODE: 'mock',
          MEMORY_CORE_MAX_CHARS: '500',
        }),
      /INVALID_CONFIG/,
    );
  });

  it('ships idempotent 0007_agent_memories.sql with vector(1024) and journal entry idx=7', async () => {
    const migrationSql = await readFile(`${REPO_ROOT}src/db/migrations/0007_agent_memories.sql`, 'utf8');
    const journal = JSON.parse(
      await readFile(`${REPO_ROOT}src/db/migrations/meta/_journal.json`, 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string }> };

    assert.match(migrationSql, /CREATE EXTENSION IF NOT EXISTS vector;/);
    assert.match(migrationSql, /CREATE EXTENSION IF NOT EXISTS pg_trgm;/);
    assert.match(migrationSql, /"embedding" vector\(1024\)/);
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS "agent_memories"/);
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS "agent_memory_events"/);
    assert.match(migrationSql, /idx_agent_memories_vec.*USING hnsw/s);
    assert.match(migrationSql, /idx_agent_memories_trgm.*gin_trgm_ops/s);
    assert.match(migrationSql, /idx_agent_memories_fts.*to_tsvector/s);
    assert.ok(journal.entries.some((entry) => entry.idx === 7 && entry.tag === '0007_agent_memories'));
  });
});

describe('MemoryService three-tier RBAC and tenant isolation', () => {
  it('strictly isolates user memories by (workspace_id, user_id), even from workspace owners', async () => {
    const store = makeSeededStore();
    const service = new MemoryService({ db: store.db });

    const editorAuth = authFor({ userId: UID_EDITOR, role: 'editor' });
    const ownerAuth = authFor({ userId: UID_OWNER, role: 'owner' });
    const otherWsAuth = authFor({ workspaceId: WID_B, userId: UID_OTHER_WS, role: 'owner' });

    const personal = await service.createMemory(editorAuth, {
      scope: 'user',
      category: 'preference',
      title: 'Fast cuts only',
      content: 'Prefer 1.5s cuts and never center-align subtitles.',
      tags: ['pacing', 'captions'],
      pinned: true,
    });
    assert.equal(personal.status, 'active');
    assert.equal(personal.ownerUserId, UID_EDITOR);

    // Editor can read their own personal memory.
    const ownList = await service.listMemories(editorAuth, { scope: 'user' });
    assert.equal(ownList.items.length, 1);
    assert.equal(ownList.items[0].id, personal.id);

    // Workspace owner CANNOT see, read, edit, or delete another user's personal memory.
    const ownerList = await service.listMemories(ownerAuth, { scope: 'user' });
    assert.equal(ownerList.items.length, 0);
    await assert.rejects(() => service.getMemory(ownerAuth, personal.id), (err: unknown) => {
      assert.ok(err instanceof CloudError);
      assert.equal(err.code, 'NOT_FOUND');
      return true;
    });
    await assert.rejects(
      () => service.updateMemory(ownerAuth, personal.id, { title: 'Hacked' }),
      (err: unknown) => err instanceof CloudError && err.code === 'NOT_FOUND',
    );
    await assert.rejects(
      () => service.deleteMemory(ownerAuth, personal.id),
      (err: unknown) => err instanceof CloudError && err.code === 'NOT_FOUND',
    );

    // Cross-workspace caller also gets NOT_FOUND.
    await assert.rejects(
      () => service.getMemory(otherWsAuth, personal.id),
      (err: unknown) => err instanceof CloudError && err.code === 'NOT_FOUND',
    );
  });

  it('routes editor workspace writes into pending proposals and lets only owner/admin approve or edit', async () => {
    const store = makeSeededStore();
    const service = new MemoryService({ db: store.db });

    const viewerAuth = authFor({ userId: UID_VIEWER, role: 'viewer' });
    const editorAuth = authFor({ userId: UID_EDITOR, role: 'editor' });
    const adminAuth = authFor({ userId: UID_ADMIN, role: 'admin' });
    const ownerAuth = authFor({ userId: UID_OWNER, role: 'owner' });

    // Viewer cannot create workspace memory.
    await assert.rejects(
      () =>
        service.createMemory(viewerAuth, {
          scope: 'workspace',
          category: 'brand',
          title: 'Viewer attempt',
          content: 'Should be forbidden',
        }),
      (err: unknown) => err instanceof CloudError && err.code === 'FORBIDDEN',
    );

    // Editor creating workspace memory automatically becomes pending proposal.
    const proposal = await service.createMemory(editorAuth, {
      scope: 'workspace',
      category: 'brand',
      title: '2026 Slogan',
      content: 'Always close product videos with "Move at light speed".',
      linkedAssetIds: [AID_LOGO],
    });
    assert.equal(proposal.status, 'pending');
    assert.equal(proposal.linkedAssets?.[0]?.versionId, VID_LOGO);

    // Editor cannot edit, delete, or approve workspace memory.
    await assert.rejects(
      () => service.updateMemory(editorAuth, proposal.id, { title: 'Bypass' }),
      (err: unknown) => err instanceof CloudError && err.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => service.deleteMemory(editorAuth, proposal.id),
      (err: unknown) => err instanceof CloudError && err.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => service.reviewPendingMemory(editorAuth, proposal.id, 'approve'),
      (err: unknown) => err instanceof CloudError && err.code === 'FORBIDDEN',
    );

    // Admin approves proposal with an edit.
    const approved = await service.reviewPendingMemory(adminAuth, proposal.id, 'approve', {
      title: 'Official 2026 Slogan',
      pinned: true,
    });
    assert.equal(approved.status, 'active');
    assert.equal(approved.title, 'Official 2026 Slogan');
    assert.equal(approved.pinned, true);
    assert.equal(approved.approvedByUserId, UID_ADMIN);

    // Viewer can read active workspace memory.
    const viewerList = await service.listMemories(viewerAuth, { scope: 'workspace' });
    assert.equal(viewerList.items.length, 1);
    assert.equal(viewerList.items[0].id, approved.id);
    assert.equal(viewerList.pendingCount, 0);

    // Owner creates another proposal and rejects it.
    const proposal2 = await service.createMemory(editorAuth, {
      scope: 'workspace',
      category: 'pitfall',
      title: 'Draft rule',
      content: 'Unapproved rule.',
    });
    assert.equal(proposal2.status, 'pending');
    const rejected = await service.reviewPendingMemory(ownerAuth, proposal2.id, 'reject');
    assert.equal(rejected.status, 'rejected');
  });

  it('enforces project RBAC via loadProjectOrThrow for project-scoped memory', async () => {
    const store = makeSeededStore();
    const service = new MemoryService({ db: store.db });

    const editorAuth = authFor({ userId: UID_EDITOR, role: 'editor', scopes: [...DEFAULT_PAT_SCOPES] });
    const viewerAuth = authFor({ userId: UID_VIEWER, role: 'viewer', scopes: ['projects:read', 'projects:write'] });
    const oauthOtherUser = authFor({
      userId: UID_ADMIN,
      role: 'admin',
      authMethod: 'oauth_bearer',
      scopes: [...DEFAULT_PAT_SCOPES],
    });

    const projectMem = await service.createMemory(editorAuth, {
      scope: 'project',
      projectId: PID_A,
      category: 'project_decision',
      title: 'No dark scrims on hero',
      content: 'Keep hero product footage full-bleed without dark overlays.',
      pinned: true,
    });
    assert.equal(projectMem.scope, 'project');
    assert.equal(projectMem.projectId, PID_A);

    // Viewer cannot write project memory.
    await assert.rejects(
      () =>
        service.createMemory(viewerAuth, {
          scope: 'project',
          projectId: PID_A,
          category: 'project_decision',
          title: 'Nope',
          content: 'Viewer write forbidden',
        }),
      (err: unknown) => err instanceof CloudError && err.code === 'FORBIDDEN',
    );

    // Cross-workspace project ID fails loadProjectOrThrow.
    await assert.rejects(
      () =>
        service.createMemory(editorAuth, {
          scope: 'project',
          projectId: PID_B,
          category: 'project_decision',
          title: 'Cross workspace',
          content: 'Must fail',
        }),
      (err: unknown) => err instanceof CloudError && err.code === 'PROJECT_NOT_FOUND',
    );

    // OAuth bearer belonging to another user cannot access PID_A owned by UID_EDITOR.
    await assert.rejects(
      () => service.listMemories(oauthOtherUser, { scope: 'project', projectId: PID_A }),
      (err: unknown) => err instanceof CloudError && err.code === 'PROJECT_NOT_FOUND',
    );
  });
});

describe('MemoryService asset validation, supersede, undo, and core context', () => {
  it('validates linkedAssetIds against workspace and trashed status, and degrades gracefully if trashed later', async () => {
    const store = makeSeededStore();
    const service = new MemoryService({ db: store.db });
    const ownerAuth = authFor();

    // Reject trashed asset.
    await assert.rejects(
      () =>
        service.createMemory(ownerAuth, {
          scope: 'workspace',
          category: 'brand',
          title: 'Bad asset',
          content: 'References trashed logo',
          linkedAssetIds: [AID_TRASHED],
        }),
      (err: unknown) => err instanceof CloudError && err.code === 'INVALID_ARGUMENT',
    );

    // Reject cross-workspace asset.
    await assert.rejects(
      () =>
        service.createMemory(ownerAuth, {
          scope: 'workspace',
          category: 'brand',
          title: 'Cross tenant asset',
          content: 'References other workspace logo',
          linkedAssetIds: [AID_OTHER_WS],
        }),
      (err: unknown) => err instanceof CloudError && err.code === 'INVALID_ARGUMENT',
    );

    // Reject > 5 linked assets.
    await assert.rejects(
      () =>
        service.createMemory(ownerAuth, {
          scope: 'workspace',
          category: 'brand',
          title: 'Too many assets',
          content: 'Over limit',
          linkedAssetIds: [
            '55555555-5555-4555-8555-555555555501',
            '55555555-5555-4555-8555-555555555502',
            '55555555-5555-4555-8555-555555555503',
            '55555555-5555-4555-8555-555555555504',
            '55555555-5555-4555-8555-555555555505',
            '55555555-5555-4555-8555-555555555506',
          ],
        }),
      (err: unknown) => err instanceof CloudError && err.code === 'INVALID_ARGUMENT',
    );

    // Accept valid workspace assets and hydrate metadata.
    const saved = await service.createMemory(ownerAuth, {
      scope: 'workspace',
      category: 'brand',
      title: 'Brand Kit Assets',
      content: 'Always use the official logo and outro.',
      linkedAssetIds: [AID_LOGO, AID_OUTRO],
    });
    assert.equal(saved.linkedAssets?.length, 2);
    assert.equal(saved.linkedAssets?.[0]?.name, 'Brand Logo.png');
    assert.equal(saved.linkedAssets?.[0]?.missing, undefined);

    // If an asset is trashed later, reading gracefully marks missing: true without throwing.
    store.assetRows.find((a) => a.id === AID_LOGO)!.trashed = true;
    const reloaded = await service.getMemory(ownerAuth, saved.id);
    assert.equal(reloaded.linkedAssets?.[0]?.missing, true);
    assert.equal(reloaded.linkedAssets?.[1]?.missing, undefined);
  });

  it('supports atomic supersedeMemory and undoMemoryEvent restoration', async () => {
    const store = makeSeededStore();
    const service = new MemoryService({ db: store.db });
    const ownerAuth = authFor();

    const original = await service.createMemory(ownerAuth, {
      scope: 'user',
      category: 'preference',
      title: 'Subtitle placement',
      content: 'Put subtitles at bottom-center.',
      sourceRunId: RUN_1,
    });

    const { memory: replacement, supersededMemoryId } = await service.supersedeMemory(
      ownerAuth,
      original.id,
      {
        title: 'Subtitle placement v2',
        content: 'Put subtitles at bottom-left, never centered.',
        sourceRunId: RUN_1,
      },
    );
    assert.equal(supersededMemoryId, original.id);
    assert.equal(replacement.status, 'active');

    const oldAfter = await service.getMemory(ownerAuth, original.id);
    assert.equal(oldAfter.status, 'superseded');
    assert.equal(oldAfter.supersededById, replacement.id);

    const events = await service.listMemoryEvents(ownerAuth, { runId: RUN_1 });
    const supersedeEvent = events.events.find((ev) => ev.eventType === 'superseded');
    assert.ok(supersedeEvent);

    const undone = await service.undoMemoryEvent(ownerAuth, supersedeEvent.id);
    assert.equal(undone.action, 'restored_superseded_memory');
    assert.equal(undone.restoredMemory?.id, original.id);
    assert.equal(undone.restoredMemory?.status, 'active');
    assert.equal(undone.restoredMemory?.supersededById, null);

    // Replacement was removed by undo.
    await assert.rejects(
      () => service.getMemory(ownerAuth, replacement.id),
      (err: unknown) => err instanceof CloudError && err.code === 'NOT_FOUND',
    );
  });

  it('orders buildCoreMemoryContext by pinned priority and enforces maxChars budget', async () => {
    let clock = 1_700_000_000_000;
    const store = makeSeededStore();
    const service = new MemoryService({
      db: store.db,
      now: () => {
        clock += 1000;
        return new Date(clock);
      },
    });
    const ownerAuth = authFor();

    await service.createMemory(ownerAuth, {
      scope: 'user',
      category: 'preference',
      title: 'User Pinned',
      content: 'Keep pacing under 2s per cut.',
      pinned: true,
    });
    await service.createMemory(ownerAuth, {
      scope: 'workspace',
      category: 'brand',
      title: 'Workspace Pinned',
      content: 'Use official logo in the final shot.',
      linkedAssetIds: [AID_LOGO],
      pinned: true,
    });
    await service.createMemory(ownerAuth, {
      scope: 'project',
      projectId: PID_A,
      category: 'project_decision',
      title: 'Project Pinned',
      content: 'Opening hook must feature macro product texture.',
      pinned: true,
    });
    await service.createMemory(ownerAuth, {
      scope: 'workspace',
      category: 'product',
      title: 'Long Non-Pinned Product Sheet',
      content: 'A'.repeat(600),
      pinned: false,
      importance: 5,
    });

    const full = await service.buildCoreMemoryContext(ownerAuth, {
      projectId: PID_A,
      maxChars: 4500,
    });
    assert.deepEqual(
      full.recalled.map((r) => r.title),
      ['Project Pinned', 'Workspace Pinned', 'User Pinned', 'Long Non-Pinned Product Sheet'],
    );
    assert.match(full.promptBlock, /Brand Logo\.png/);
    assert.match(full.promptBlock, new RegExp(AID_LOGO));
    assert.match(full.promptBlock, new RegExp(VID_LOGO));

    // Tight budget keeps pinned high-priority entries and drops the oversized non-pinned entry.
    const budgeted = await service.buildCoreMemoryContext(ownerAuth, {
      projectId: PID_A,
      maxChars: 500,
    });
    assert.ok(budgeted.promptBlock.length <= 500);
    assert.ok(budgeted.recalled.some((r) => r.title === 'Project Pinned'));
    assert.ok(!budgeted.recalled.some((r) => r.title === 'Long Non-Pinned Product Sheet'));
  });

  it('serves /motion-api/memories REST routes end-to-end with Zod validation and review flow', async () => {
    const store = makeSeededStore();
    const service = new MemoryService({ db: store.db });
    let activeAuth = authFor({ userId: UID_EDITOR, role: 'editor' });
    const app = createMemoryRoutes({
      memoryService: service,
      getAuth: () => activeAuth,
    });

    // Editor creates workspace memory -> pending proposal (201).
    const createRes = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'workspace',
        category: 'brand',
        title: 'Color Palette',
        content: 'Use emerald green highlights.',
      }),
    });
    assert.equal(createRes.status, 201);
    const createdPayload = (await createRes.json()) as { memory: { id: string; status: string } };
    assert.equal(createdPayload.memory.status, 'pending');

    // Invalid body rejected with 400.
    const badRes = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'workspace', category: 'brand', title: '', content: '' }),
    });
    assert.equal(badRes.status, 400);

    // Owner lists pending proposals and approves.
    activeAuth = authFor({ userId: UID_OWNER, role: 'owner' });
    const listRes = await app.request('/?scope=workspace&status=pending');
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { items: Array<{ id: string }>; pendingCount: number };
    assert.equal(listJson.pendingCount, 1);
    assert.equal(listJson.items[0].id, createdPayload.memory.id);

    const reviewRes = await app.request(`/${createdPayload.memory.id}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', pinned: true }),
    });
    assert.equal(reviewRes.status, 200);
    const reviewJson = (await reviewRes.json()) as { memory: { status: string; pinned: boolean } };
    assert.equal(reviewJson.memory.status, 'active');
    assert.equal(reviewJson.memory.pinned, true);
  });
});
