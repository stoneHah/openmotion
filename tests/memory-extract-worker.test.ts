import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { PAT_SCOPES, type AuthContext } from '../src/contracts/auth.ts';
import type { MemoryExtractPayloadMap } from '../src/contracts/jobs.ts';
import type { Database } from '../src/db/client.ts';
import { users } from '../src/db/schema/auth.ts';
import { assets, assetVersions } from '../src/db/schema/blobs-assets.ts';
import {
  agentMemories,
  agentMemoryEvents,
  type AgentMemoryEventRow,
  type AgentMemoryRow,
} from '../src/db/schema/memories.ts';
import { projects, sessionMessages } from '../src/db/schema/projects.ts';
import { buildMemoryExtractJobId } from '../src/infra/queues.ts';
import { MockTextEmbeddingService } from '../src/services/embedding-service.ts';
import { LocalAgentRunnerService } from '../src/services/local-agent/runner-service.ts';
import type { LocalAgentAdapter } from '../src/services/local-agent/types.ts';
import { MemoryService } from '../src/services/memory-service.ts';
import { MockModelGateway } from '../src/services/mock-model-adapter.ts';
import {
  NewApiModelGateway,
  extractJsonObjectFromText,
} from '../src/services/newapi-adapter.ts';
import {
  isLowInformationUserMessage,
  processMemoryExtractJob,
} from '../src/workers/memory-extract.ts';

const dialect = new PgDialect();

const WID = '11111111-1111-4111-8111-111111111111';
const UID_OWNER = '33333333-3333-4333-8333-333333333331';
const UID_EDITOR = '33333333-3333-4333-8333-333333333333';
const PID = '44444444-4444-4444-8444-444444444441';
const SID = '55555555-5555-4555-8555-555555555551';
const RUN_1 = '77777777-7777-4777-8777-777777777771';
const RUN_2 = '77777777-7777-4777-8777-777777777772';
const RUN_3 = '77777777-7777-4777-8777-777777777773';

function authFor(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    workspaceId: WID,
    userId: UID_OWNER,
    role: 'owner',
    scopes: [...PAT_SCOPES],
    authMode: 'dev',
    authMethod: 'session_cookie',
    ...overrides,
  };
}

const COLUMN_TO_PROP: Record<string, string> = {
  id: 'id',
  workspace_id: 'workspaceId',
  scope: 'scope',
  owner_user_id: 'ownerUserId',
  project_id: 'projectId',
  session_id: 'sessionId',
  role: 'role',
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
  embedding: 'embedding',
  embedding_model: 'embeddingModel',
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
  display_name: 'displayName',
  email: 'email',
};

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
    const lower = input.toLowerCase();
    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      if (depth === 0) {
        const needle = ` ${keyword} `;
        if (lower.startsWith(needle, i)) {
          parts.push(input.slice(start, i).trim());
          i += needle.length - 1;
          start = i + 1;
        }
      }
    }
    parts.push(input.slice(start).trim());
    return parts.filter(Boolean);
  };

  const evalExpr = (raw: string, row: Record<string, unknown>): boolean => {
    let s = raw.trim();
    while (s.startsWith('(') && s.endsWith(')')) {
      let depth = 0;
      let wrapsAll = true;
      for (let i = 0; i < s.length; i += 1) {
        if (s[i] === '(') depth += 1;
        else if (s[i] === ')') depth -= 1;
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false;
          break;
        }
      }
      if (!wrapsAll) break;
      s = s.slice(1, -1).trim();
    }

    const orParts = splitTopLevel(s, 'or');
    if (orParts.length > 1) return orParts.some((part) => evalExpr(part, row));

    const andParts = splitTopLevel(s, 'and');
    if (andParts.length > 1) return andParts.every((part) => evalExpr(part, row));

    const inMatch = s.match(/^(?:"[^"]+"\.)?"([^"]+)"\s+in\s+\((.+)\)$/i);
    if (inMatch) {
      const prop = COLUMN_TO_PROP[inMatch[1]] ?? inMatch[1];
      const vals = inMatch[2].split(',').map((t) => resolveParam(t));
      return vals.includes(row[prop]);
    }

    const eqMatch = s.match(/^(?:"[^"]+"\.)?"([^"]+)"\s*=\s*(\$\d+|true|false|'[^']*')$/i);
    if (eqMatch) {
      const prop = COLUMN_TO_PROP[eqMatch[1]] ?? eqMatch[1];
      const rhsRaw = eqMatch[2];
      const rhs = rhsRaw.startsWith('$')
        ? resolveParam(rhsRaw)
        : rhsRaw === 'true'
          ? true
          : rhsRaw === 'false'
            ? false
            : rhsRaw.slice(1, -1);
      return row[prop] === rhs;
    }

    return true;
  };

  return (row) => evalExpr(expr, row);
}

interface MessageFixture {
  id: string;
  workspaceId: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: Date;
}

function createInMemoryExtractDb(initial?: {
  messages?: MessageFixture[];
  memories?: AgentMemoryRow[];
  events?: AgentMemoryEventRow[];
}) {
  const memoryRows: AgentMemoryRow[] = [...(initial?.memories ?? [])];
  const eventRows: AgentMemoryEventRow[] = [...(initial?.events ?? [])];
  const messageRows: MessageFixture[] = [...(initial?.messages ?? [])];
  const projectRows = [
    {
      id: PID,
      workspaceId: WID,
      ownerUserId: UID_OWNER,
      sessionId: SID,
      title: 'Launch Film Project',
      trashed: false,
      sourceMeta: {} as Record<string, unknown> | null,
    },
  ];
  const userRows = [
    { id: UID_OWNER, displayName: 'Alice Owner', email: 'alice@example.com' },
    { id: UID_EDITOR, displayName: 'Bob Editor', email: 'bob@example.com' },
  ];

  const getRows = (table: unknown): Record<string, unknown>[] => {
    if (table === agentMemories) return memoryRows as unknown as Record<string, unknown>[];
    if (table === agentMemoryEvents) return eventRows as unknown as Record<string, unknown>[];
    if (table === sessionMessages) return messageRows as unknown as Record<string, unknown>[];
    if (table === projects) return projectRows as unknown as Record<string, unknown>[];
    if (table === users) return userRows as unknown as Record<string, unknown>[];
    if (table === assets || table === assetVersions) return [];
    return [];
  };

  const exec = {
    select(fields?: Record<string, unknown>) {
      let targetTable: unknown;
      let predicate: (row: Record<string, unknown>) => boolean = () => true;
      let ordered = false;
      let limitVal: number | undefined;
      let offsetVal = 0;

      const run = () => {
        let rows = getRows(targetTable).filter(predicate);
        if (targetTable === agentMemories && ordered) {
          rows = [...rows].sort((a, b) => {
            if (Boolean(b.pinned) !== Boolean(a.pinned)) return Number(b.pinned) - Number(a.pinned);
            if (Number(b.importance) !== Number(a.importance)) {
              return Number(b.importance) - Number(a.importance);
            }
            return (b.updatedAt as Date).getTime() - (a.updatedAt as Date).getTime();
          });
        } else if ((targetTable === agentMemoryEvents || targetTable === sessionMessages) && ordered) {
          rows = [...rows].sort(
            (a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime(),
          );
        }
        if (fields && 'count' in fields) {
          return [{ count: rows.length }];
        }
        if (offsetVal > 0) rows = rows.slice(offsetVal);
        if (limitVal !== undefined) rows = rows.slice(0, limitVal);
        return rows.map((row) => ({ ...row }));
      };

      const chain: Record<string, unknown> = {
        from(table: unknown) {
          targetTable = table;
          return chain;
        },
        leftJoin() {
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
                embedding: (raw.embedding as number[] | null) ?? null,
                embeddingModel: (raw.embeddingModel as string | null) ?? null,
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
          const promise = Promise.resolve(inserted);
          return Object.assign(promise, {
            returning() {
              return promise;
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
              const rows = getRows(table);
              const updated: Record<string, unknown>[] = [];
              for (const row of rows) {
                if (!predicate(row)) continue;
                for (const [key, value] of Object.entries(patch)) {
                  if (value !== undefined) row[key] = value;
                }
                updated.push({ ...row });
              }
              const promise = Promise.resolve(updated);
              return Object.assign(promise, {
                returning() {
                  return promise;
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
          const rows = getRows(table);
          for (let i = rows.length - 1; i >= 0; i -= 1) {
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

  return {
    db: exec as unknown as Database,
    memoryRows,
    eventRows,
    messageRows,
    projectRows,
  };
}

describe('PlatformModelGateway.completeJson & BullMQ jobId conventions', () => {
  it('builds colon-free memory-extract BullMQ jobIds using __ separator', () => {
    const jobId = buildMemoryExtractJobId(PID, RUN_1);
    assert.equal(jobId, `memext__${PID}__${RUN_1}`);
    assert.equal(jobId.includes(':'), false);
  });

  it('extracts JSON robustly from fenced markdown, think tags, and prose wrappers', () => {
    const fromFence = extractJsonObjectFromText(
      '<think>internal reasoning {"ignored": true}</think>\nHere is the JSON:\n```json\n{"operations":[{"op":"add"}]}\n```',
    );
    assert.deepEqual(fromFence, { operations: [{ op: 'add' }] });

    const fromProse = extractJsonObjectFromText(
      'Sure! Result: {"operations": [], "note": "brace } inside string"} done.',
    );
    assert.deepEqual(fromProse, { operations: [], note: 'brace } inside string' });
  });

  it('falls back cleanly without response_format when upstream rejects json_object', async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const gateway = new NewApiModelGateway({
      baseUrl: 'http://127.0.0.1:3000',
      apiKey: 'sk-test-token',
      defaultMemoryModel: 'qwen-plus',
      fetcher: async (_url, init) => {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenBodies.push(parsedBody);
        if (parsedBody.response_format) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'invalid_request_error',
                message: 'response_format json_object is not supported by this upstream model',
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            model: 'qwen-plus',
            choices: [
              {
                message: {
                  content: '```json\n{"operations":[{"op":"add","scope":"user"}]}\n```',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const result = await gateway.completeJson(
      { workspaceId: WID },
      { systemPrompt: 'Return JSON', userPrompt: 'Extract memories' },
    );

    assert.equal(seenBodies.length, 2);
    assert.deepEqual(seenBodies[0].response_format, { type: 'json_object' });
    assert.equal(seenBodies[1].response_format, undefined);
    assert.equal(result.model, 'qwen-plus');
    assert.deepEqual(result.data, { operations: [{ op: 'add', scope: 'user' }] });
  });
});

describe('processMemoryExtractJob anti-noise, dedupe, supersede, governance, and undo', () => {
  const baseConfig = {
    MEMORY_ENABLED: true,
    MEMORY_EXTRACTION_ENABLED: true,
    NEW_API_MEMORY_MODEL: 'gpt-4o-mini',
    MEMORY_CORE_MAX_CHARS: 4500,
  };

  it('skips with zero LLM calls when model is unset, extraction disabled, or user turn is short/low-info', async () => {
    let llmCalls = 0;
    const gateway = new MockModelGateway({
      completeJsonHandler: () => {
        llmCalls += 1;
        return { data: { operations: [] }, model: 'mock-llm' };
      },
    });

    const { db, messageRows } = createInMemoryExtractDb({
      messages: [
        {
          id: 'm1',
          workspaceId: WID,
          sessionId: SID,
          role: 'user',
          content: '记住我以后产品片都喜欢快节奏 1.5s 切镜，不要用居中字幕',
          createdAt: new Date('2026-12-14T10:00:00Z'),
        },
      ],
    });

    const payload: MemoryExtractPayloadMap['extract_turn_memories'] = {
      workspaceId: WID,
      userId: UID_OWNER,
      userRole: 'owner',
      projectId: PID,
      sessionId: SID,
      runId: RUN_1,
    };

    const unconfigured = await processMemoryExtractJob(
      { db, config: { ...baseConfig, NEW_API_MEMORY_MODEL: undefined }, modelGateway: gateway },
      payload,
    );
    assert.equal(unconfigured.status, 'skipped');
    assert.equal(unconfigured.reason, 'model_unconfigured');

    const disabled = await processMemoryExtractJob(
      { db, config: { ...baseConfig, MEMORY_EXTRACTION_ENABLED: false }, modelGateway: gateway },
      payload,
    );
    assert.equal(disabled.status, 'skipped');
    assert.equal(disabled.reason, 'extraction_disabled');

    // Verify short/low-information phrases skip with zero LLM calls.
    for (const shortMsg of ['继续', '好的', '导出', 'ok', 'looks good', 'go on']) {
      assert.equal(isLowInformationUserMessage(shortMsg), true, `Expected "${shortMsg}" to be filtered`);
    }
    messageRows.push({
      id: 'm2',
      workspaceId: WID,
      sessionId: SID,
      role: 'user',
      content: '继续',
      createdAt: new Date('2026-12-14T10:01:00Z'),
    });

    const lowInfo = await processMemoryExtractJob(
      { db, config: baseConfig, modelGateway: gateway },
      payload,
    );
    assert.equal(lowInfo.status, 'skipped');
    assert.equal(lowInfo.reason, 'low_information_turn');
    assert.equal(llmCalls, 0);
  });

  it('filters confidence < 0.75, enforces max 3 entries per turn, and deduplicates same-run MCP writes', async () => {
    const { db, memoryRows, eventRows } = createInMemoryExtractDb({
      messages: [
        {
          id: 'm1',
          workspaceId: WID,
          sessionId: SID,
          role: 'user',
          content: '记住我以后产品片都喜欢快节奏 1.5s 切镜，不要居中字幕，而且音乐要轻快电子风，转场用硬切，项目开场用微距特写。',
          createdAt: new Date('2026-12-14T10:00:00Z'),
        },
      ],
    });
    const embedding = new MockTextEmbeddingService();
    const memoryService = new MemoryService({ db, config: baseConfig, embedding });

    // Simulate MCP `openmotion_memory(save)` already executed during this same runId.
    await memoryService.createMemory(authFor(), {
      scope: 'user',
      category: 'preference',
      title: 'Fast 1.5s cuts',
      content: 'Use fast 1.5s cuts for product showcase videos.',
      source: 'agent_tool',
      sourceRunId: RUN_1,
    });

    const gateway = new MockModelGateway({
      completeJsonHandler: () => ({
        model: 'gpt-4o-mini',
        data: {
          operations: [
            // Low confidence (< 0.75) -> must be dropped
            {
              op: 'add',
              scope: 'user',
              category: 'preference',
              title: 'Uncertain blue tint',
              content: 'Maybe prefer slight blue color grade.',
              tags: ['color'],
              importance: 2,
              confidence: 0.62,
            },
            // Same-run MCP duplicate -> must be skipped
            {
              op: 'add',
              scope: 'user',
              category: 'preference',
              title: 'Fast 1.5s cuts',
              content: 'Use fast 1.5s cuts for product showcase videos.',
              tags: ['pacing'],
              importance: 4,
              confidence: 0.92,
            },
            // Valid #1
            {
              op: 'add',
              scope: 'user',
              category: 'pitfall',
              title: 'No centered captions',
              content: 'Avoid placing subtitles in the center of the frame.',
              tags: ['captions'],
              importance: 4,
              confidence: 0.91,
            },
            // Valid #2
            {
              op: 'add',
              scope: 'user',
              category: 'preference',
              title: 'Upbeat electronic BGM',
              content: 'Prefer upbeat electronic background music with clean transients.',
              tags: ['audio'],
              importance: 3,
              confidence: 0.85,
            },
            // Valid #3
            {
              op: 'add',
              scope: 'project',
              category: 'project_decision',
              title: 'Macro hero opener',
              content: 'Open the launch film with a 2-second low-angle macro hero shot.',
              tags: ['opening'],
              importance: 5,
              confidence: 0.89,
            },
            // Valid #4 -> exceeds per-turn cap of 3!
            {
              op: 'add',
              scope: 'user',
              category: 'preference',
              title: 'Hard cut transitions',
              content: 'Prefer crisp hard cuts over cross dissolves between product angles.',
              tags: ['transitions'],
              importance: 3,
              confidence: 0.84,
            },
          ],
        },
      }),
    });

    const result = await processMemoryExtractJob(
      { db, config: baseConfig, modelGateway: gateway, embedding, memoryService },
      {
        workspaceId: WID,
        userId: UID_OWNER,
        userRole: 'owner',
        projectId: PID,
        sessionId: SID,
        runId: RUN_1,
      },
    );

    assert.equal(result.status, 'completed');
    assert.equal(result.skippedLowConfidence, 1);
    assert.equal(result.skippedSameRunDuplicate, 1);
    assert.equal(result.persistedCount, 3);
    assert.equal(result.createdIds.length, 3);

    // Total memories = 1 MCP write + 3 auto-extracted (capped at 3).
    assert.equal(memoryRows.length, 4);
    assert.equal(memoryRows.some((m) => m.title === 'Hard cut transitions'), false);
    assert.equal(memoryRows.some((m) => m.title === 'Uncertain blue tint'), false);
    assert.equal(
      eventRows.filter((ev) => ev.runId === RUN_1 && ev.eventType === 'created').length,
      4,
    );
  });

  it('auto-activates user/project memories, deduplicates >=0.90 similarity, soft-archives conflicts via supersede, and supports undo restore', async () => {
    const { db, memoryRows, eventRows } = createInMemoryExtractDb({
      messages: [
        {
          id: 'm1',
          workspaceId: WID,
          sessionId: SID,
          role: 'user',
          content: '以后节奏改成 2.5 秒稳重镜头，不要再用 1.5 秒快切了；另外字幕依然放在底部安全区。',
          createdAt: new Date('2026-12-14T10:00:00Z'),
        },
      ],
    });
    const embedding = new MockTextEmbeddingService();
    const memoryService = new MemoryService({ db, config: baseConfig, embedding });

    const existingPacing = await memoryService.createMemory(authFor(), {
      scope: 'user',
      category: 'preference',
      title: 'Product pacing rule',
      content: 'Use fast 1.5s cuts for product showcase videos.',
      tags: ['pacing'],
      importance: 4,
    });
    const existingCaption = await memoryService.createMemory(authFor(), {
      scope: 'user',
      category: 'preference',
      title: 'Bottom safe-area captions',
      content: 'Always place subtitles in the bottom safe area.',
      tags: ['captions'],
      importance: 4,
    });

    const gateway = new MockModelGateway({
      completeJsonHandler: () => ({
        model: 'gpt-4o-mini',
        data: {
          operations: [
            // Near-identical duplicate (>= 0.90) -> skip
            {
              op: 'add',
              scope: 'user',
              category: 'preference',
              title: 'Bottom safe-area captions',
              content: 'Always place subtitles in the bottom safe area.',
              tags: ['captions'],
              importance: 4,
              confidence: 0.93,
            },
            // Conflicting update -> supersede soft archive
            {
              op: 'supersede',
              scope: 'user',
              category: 'preference',
              title: 'Steady 2.5s pacing rule',
              content: 'Switch product showcase pacing to steady 2.5s shots instead of 1.5s fast cuts.',
              tags: ['pacing'],
              importance: 4,
              confidence: 0.92,
              targetMemoryId: existingPacing.id,
              reason: 'User updated preferred shot duration from 1.5s to 2.5s.',
            },
          ],
        },
      }),
    });

    const result = await processMemoryExtractJob(
      { db, config: baseConfig, modelGateway: gateway, embedding, memoryService },
      {
        workspaceId: WID,
        userId: UID_OWNER,
        userRole: 'owner',
        projectId: PID,
        sessionId: SID,
        runId: RUN_2,
      },
    );

    assert.equal(result.skippedHighSimilarity, 1);
    assert.equal(result.supersededIds.length, 1);
    assert.equal(result.supersededIds[0], existingPacing.id);
    assert.equal(result.createdIds.length, 1);

    const oldRow = memoryRows.find((r) => r.id === existingPacing.id)!;
    const newRow = memoryRows.find((r) => r.id === result.createdIds[0])!;
    assert.equal(oldRow.status, 'superseded');
    assert.equal(oldRow.supersededById, newRow.id);
    assert.equal(newRow.status, 'active');
    assert.equal(newRow.source, 'auto_extract');
    assert.equal(memoryRows.find((r) => r.id === existingCaption.id)?.status, 'active');

    // Undo the supersede event -> restores old pacing rule and removes auto-extracted replacement.
    const supersedeEvent = eventRows.find(
      (ev) => ev.eventType === 'superseded' && ev.runId === RUN_2,
    );
    assert.ok(supersedeEvent, 'Expected superseded audit event with runId');
    assert.equal(supersedeEvent.projectId, PID);

    const undone = await memoryService.undoMemoryEvent(authFor(), supersedeEvent.id);
    assert.equal(undone.action, 'restored_superseded_memory');
    assert.equal(undone.restoredMemory?.id, existingPacing.id);
    assert.equal(undone.restoredMemory?.status, 'active');
    assert.equal(memoryRows.some((r) => r.id === newRow.id), false);
    assert.equal(memoryRows.find((r) => r.id === existingPacing.id)?.supersededById, null);

    // Also test restoreSupersededMemory directly (Settings "History & replaced" one-click restore).
    const secondSupersede = await memoryService.supersedeMemory(authFor(), existingPacing.id, {
      title: 'Manual 3s pacing rule',
      content: 'Use calm 3s cuts.',
    });
    const restoredViaHistory = await memoryService.restoreSupersededMemory(
      authFor(),
      existingPacing.id,
    );
    assert.equal(restoredViaHistory.memory.status, 'active');
    assert.equal(restoredViaHistory.supersededReplacementId, secondSupersede.memory.id);
    assert.equal(
      memoryRows.find((r) => r.id === secondSupersede.memory.id)?.status,
      'superseded',
    );
  });

  it('forces auto-extracted workspace memories into pending queue even for workspace owners and archives replaced workspace memory on approval', async () => {
    const { db, memoryRows } = createInMemoryExtractDb({
      messages: [
        {
          id: 'm1',
          workspaceId: WID,
          sessionId: SID,
          role: 'user',
          content: '我们公司品牌 Slogan 更新为「让创意自由流动」，所有片尾都要用新标语。',
          createdAt: new Date('2026-12-14T10:00:00Z'),
        },
      ],
    });
    const embedding = new MockTextEmbeddingService();
    const memoryService = new MemoryService({ db, config: baseConfig, embedding });

    const oldBrand = await memoryService.createMemory(authFor({ role: 'owner' }), {
      scope: 'workspace',
      category: 'brand',
      title: 'Official Brand Slogan',
      content: 'End launch films with "Design in motion".',
      tags: ['brand'],
      importance: 5,
    });
    assert.equal(oldBrand.status, 'active');

    const gateway = new MockModelGateway({
      completeJsonHandler: () => ({
        model: 'gpt-4o-mini',
        data: {
          operations: [
            {
              op: 'supersede',
              scope: 'workspace',
              category: 'brand',
              title: '2026 Brand Slogan',
              content: 'End every launch film with "Let creativity flow freely".',
              tags: ['brand', 'slogan'],
              importance: 5,
              confidence: 0.94,
              targetMemoryId: oldBrand.id,
              reason: 'User announced updated company brand slogan for all outros.',
            },
          ],
        },
      }),
    });

    // Even when triggered by an `owner`, auto-extracted workspace memory MUST enter `pending`.
    const result = await processMemoryExtractJob(
      { db, config: baseConfig, modelGateway: gateway, embedding, memoryService },
      {
        workspaceId: WID,
        userId: UID_OWNER,
        userRole: 'owner',
        projectId: PID,
        sessionId: SID,
        runId: RUN_3,
      },
    );

    assert.equal(result.status, 'completed');
    assert.equal(result.proposedIds.length, 1);
    assert.equal(result.createdIds.length, 0);

    // Old workspace memory stays active until admin explicitly approves.
    assert.equal(memoryRows.find((r) => r.id === oldBrand.id)?.status, 'active');

    const pendingList = await memoryService.listMemories(authFor({ role: 'owner' }), {
      scope: 'workspace',
      status: 'pending',
    });
    assert.equal(pendingList.items.length, 1);
    const proposal = pendingList.items[0];
    assert.equal(proposal.status, 'pending');
    assert.equal(proposal.source, 'auto_extract');
    assert.equal(proposal.createdByName, 'Alice Owner');
    assert.equal(proposal.proposalMeta?.sourceProjectTitle, 'Launch Film Project');
    assert.equal(proposal.proposalMeta?.replacesMemory?.id, oldBrand.id);
    assert.equal(proposal.proposalMeta?.replacesMemory?.title, 'Official Brand Slogan');

    // Approve with edits -> activates proposal AND soft-archives the replaced workspace memory.
    const approved = await memoryService.reviewPendingMemory(
      authFor({ role: 'owner' }),
      proposal.id,
      'approve',
      { title: 'Official 2026 Brand Slogan' },
    );
    assert.equal(approved.status, 'active');
    assert.equal(approved.title, 'Official 2026 Brand Slogan');
    const archivedOld = memoryRows.find((r) => r.id === oldBrand.id)!;
    assert.equal(archivedOld.status, 'superseded');
    assert.equal(archivedOld.supersededById, approved.id);
  });
});

describe('LocalAgentRunnerService non-blocking memory-extract enqueueing', () => {
  it('enqueues memory-extract on completed turns when useMemory !== false and skips when useMemory === false or aborted', async () => {
    const { db } = createInMemoryExtractDb();
    const enqueued: MemoryExtractPayloadMap['extract_turn_memories'][] = [];
    const appended: Array<{ role: string; content: string }> = [];

    const stubAdapter: LocalAgentAdapter = {
      id: 'claude',
      label: 'Claude Code',
      bin: 'claude',
      async detect() {
        return { id: 'claude', label: 'Claude Code', bin: 'claude', installed: true, models: [] };
      },
      async runTurn(opts) {
        opts.onEvent({ type: 'text_delta', runId: opts.runId, delta: 'Got it, saved your preferences.' });
        return { text: 'Got it, saved your preferences.', cliSessionId: 'cli-sess-1', aborted: false, timedOut: false };
      },
    };

    const runner = new LocalAgentRunnerService({
      config: {
        NODE_ENV: 'test',
        PORT: 4173,
        AUTH_MODE: 'dev',
        DEV_PAT: 'om_pat_devlocal_000000000000000000000000',
        LOCAL_AGENT_BRIDGE_ENABLED: true,
        LOCAL_AGENT_OPERATOR_OIDC_SUB: undefined,
        LOCAL_AGENT_DEFAULT_PROVIDER: 'claude',
        LOCAL_AGENT_TURN_TIMEOUT_MS: 60_000,
        MEMORY_ENABLED: true,
        MEMORY_EXTRACTION_ENABLED: true,
        NEW_API_MEMORY_MODEL: 'gpt-4o-mini',
      },
      db,
      workspace: {
        async listProjectConversation() {
          return { projectId: PID, sessionId: SID, messages: [] } as never;
        },
        async appendMessage(_auth, _sessionId, msg) {
          appended.push(msg);
          return { message: { id: `msg-${appended.length}`, ...msg, createdAt: new Date() } } as never;
        },
      },
      adapters: [stubAdapter],
      enqueueMemoryExtract: async (payload) => {
        enqueued.push(payload);
      },
    });

    const auth = authFor({ role: 'editor', userId: UID_EDITOR });

    // 1. Desktop client turn with default useMemory -> enqueues on completed.
    const prepared1 = await runner.prepareClientTurn(auth, PID, {
      provider: 'claude',
      prompt: '记住以后片头不要加黑屏过渡，直接进画面。',
    });
    await runner.completeClientTurn(auth, PID, {
      runId: prepared1.runId,
      provider: 'claude',
      status: 'completed',
      text: '好的，后续片头会直接切入主画面。',
    });
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].runId, prepared1.runId);
    assert.equal(enqueued[0].projectId, PID);
    assert.equal(enqueued[0].sessionId, SID);
    assert.equal(enqueued[0].userRole, 'editor');

    // 2. Desktop client turn with useMemory: false -> zero-cost skip (no enqueue).
    const prepared2 = await runner.prepareClientTurn(auth, PID, {
      provider: 'claude',
      prompt: '这次临时试试极慢节奏，不要记住。',
      useMemory: false,
    });
    await runner.completeClientTurn(auth, PID, {
      runId: prepared2.runId,
      provider: 'claude',
      status: 'completed',
      text: '好的。',
    });
    assert.equal(enqueued.length, 1);

    // 3. Aborted turn -> no enqueue.
    const prepared3 = await runner.prepareClientTurn(auth, PID, {
      provider: 'claude',
      prompt: '做一个 15 秒的产品快闪片。',
    });
    await runner.completeClientTurn(auth, PID, {
      runId: prepared3.runId,
      provider: 'claude',
      status: 'aborted',
      text: '',
    });
    assert.equal(enqueued.length, 1);

    // 4. Server-hosted runTurn with useMemory !== false -> enqueues on completed; useMemory: false -> skips.
    await runner.runTurn(
      auth,
      PID,
      { provider: 'claude', prompt: '我偏好暖色调胶片质感。', useMemory: true },
      () => {},
    );
    assert.equal(enqueued.length, 2);

    await runner.runTurn(
      auth,
      PID,
      { provider: 'claude', prompt: '无痕模式下测试一下。', useMemory: false },
      () => {},
    );
    assert.equal(enqueued.length, 2);
  });
});
