import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
  varchar,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type {
  MemoryCategory,
  MemoryEventType,
  MemoryScope,
  MemorySource,
  MemoryStatus,
} from '../../../shared/memory.ts';
import { users, workspaces } from './auth.ts';
import { projects } from './projects.ts';

export const vector = customType<{
  data: number[];
  driverData: string;
  config: { dimensions?: number };
}>({
  dataType(config) {
    const dimensions = config?.dimensions ?? 1024;
    return `vector(${dimensions})`;
  },
  toDriver(value: number[]): string {
    return `[${value.join(',')}]`;
  },
  fromDriver(value: string): number[] {
    const trimmed = value.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return [];
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((item) => Number.parseFloat(item));
  },
});

export const agentMemories = pgTable(
  'agent_memories',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    scope: varchar('scope', { length: 16 }).$type<MemoryScope>().notNull(),
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    category: varchar('category', { length: 32 }).$type<MemoryCategory>().notNull(),
    title: varchar('title', { length: 160 }).notNull(),
    content: text('content').notNull(),
    tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
    linkedAssetIds: uuid('linked_asset_ids').array().notNull().default(sql`'{}'::uuid[]`),
    pinned: boolean('pinned').notNull().default(false),
    importance: smallint('importance').notNull().default(3),
    status: varchar('status', { length: 16 }).$type<MemoryStatus>().notNull().default('active'),
    source: varchar('source', { length: 16 }).$type<MemorySource>().notNull().default('manual'),
    sourceRunId: uuid('source_run_id'),
    confidence: doublePrecision('confidence'),
    supersededById: uuid('superseded_by_id').references((): AnyPgColumn => agentMemories.id, {
      onDelete: 'set null',
    }),
    searchText: text('search_text').notNull(),
    embedding: vector('embedding', { dimensions: 1024 }),
    embeddingModel: varchar('embedding_model', { length: 160 }),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    approvedByUserId: uuid('approved_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    useCount: integer('use_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_agent_memories_ws_scope_status').on(
      t.workspaceId,
      t.scope,
      t.status,
      t.pinned.desc(),
      t.importance.desc(),
      t.updatedAt.desc(),
    ),
    index('idx_agent_memories_user_active')
      .on(t.workspaceId, t.ownerUserId, t.pinned.desc(), t.updatedAt.desc())
      .where(sql`${t.scope} = 'user' AND ${t.status} = 'active'`),
    index('idx_agent_memories_project_active')
      .on(t.workspaceId, t.projectId, t.pinned.desc(), t.updatedAt.desc())
      .where(sql`${t.scope} = 'project' AND ${t.status} = 'active'`),
    check('chk_agent_memories_scope', sql`${t.scope} IN ('workspace', 'user', 'project')`),
    check(
      'chk_agent_memories_category',
      sql`${t.category} IN ('brand', 'product', 'preference', 'pitfall', 'project_decision')`,
    ),
    check(
      'chk_agent_memories_status',
      sql`${t.status} IN ('active', 'pending', 'disabled', 'superseded', 'rejected')`,
    ),
    check('chk_agent_memories_source', sql`${t.source} IN ('manual', 'agent_tool', 'auto_extract')`),
    check('chk_agent_memories_importance', sql`${t.importance} >= 1 AND ${t.importance} <= 5`),
    check(
      'chk_agent_memories_confidence',
      sql`${t.confidence} IS NULL OR (${t.confidence} >= 0 AND ${t.confidence} <= 1)`,
    ),
    check('chk_agent_memories_use_count', sql`${t.useCount} >= 0`),
    check(
      'chk_agent_memories_scope_target',
      sql`(${t.scope} = 'workspace' AND ${t.ownerUserId} IS NULL AND ${t.projectId} IS NULL) OR (${t.scope} = 'user' AND ${t.ownerUserId} IS NOT NULL AND ${t.projectId} IS NULL) OR (${t.scope} = 'project' AND ${t.projectId} IS NOT NULL AND ${t.ownerUserId} IS NULL)`,
    ),
  ],
);

export const agentMemoryEvents = pgTable(
  'agent_memory_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    memoryId: uuid('memory_id').references(() => agentMemories.id, { onDelete: 'set null' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    runId: uuid('run_id'),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    eventType: varchar('event_type', { length: 24 }).$type<MemoryEventType>().notNull(),
    summary: jsonb('summary').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_agent_memory_events_run')
      .on(t.workspaceId, t.runId, t.createdAt.desc())
      .where(sql`${t.runId} IS NOT NULL`),
    index('idx_agent_memory_events_project')
      .on(t.workspaceId, t.projectId, t.createdAt.desc())
      .where(sql`${t.projectId} IS NOT NULL`),
    check(
      'chk_agent_memory_events_type',
      sql`${t.eventType} IN ('recalled', 'created', 'proposed', 'updated', 'superseded', 'approved', 'rejected', 'disabled', 'deleted')`,
    ),
  ],
);

export type AgentMemoryRow = typeof agentMemories.$inferSelect;
export type AgentMemoryEventRow = typeof agentMemoryEvents.$inferSelect;
