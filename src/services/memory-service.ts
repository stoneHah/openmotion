import { randomUUID } from 'node:crypto';
import { and, desc, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import {
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_LINKED_ASSETS,
  MAX_MEMORY_TAG_CHARS,
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TITLE_CHARS,
  MEMORY_SCOPE_SOFT_LIMITS,
  isMemoryCategory,
  isMemoryScope,
  isMemoryStatus,
  type MemoryCategory,
  type MemoryEventRecord,
  type MemoryEventType,
  type MemoryLinkedAsset,
  type MemoryProposalMeta,
  type MemoryRecord,
  type MemoryReplacementPreview,
  type MemoryScope,
  type MemorySource,
  type MemoryStatus,
  type RecalledMemorySummary,
} from '../../shared/memory.ts';
import { isUuid } from '../../shared/project-validation.ts';
import { hasMinRole, hasScope, type AuthContext } from '../contracts/auth.ts';
import { CloudError } from '../contracts/errors.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import { users } from '../db/schema/auth.ts';
import { assets, assetVersions } from '../db/schema/blobs-assets.ts';
import {
  agentMemories,
  agentMemoryEvents,
  type AgentMemoryEventRow,
  type AgentMemoryRow,
} from '../db/schema/memories.ts';
import { projects } from '../db/schema/projects.ts';
import type { AppConfig } from '../infra/config.ts';
import type { Logger } from '../infra/logger.ts';
import type { TextEmbeddingService } from './embedding-service.ts';
import { loadProjectOrThrow } from './project-files-service.ts';

const DEFAULT_CORE_MAX_CHARS = 4500;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const DEFAULT_EVENTS_LIMIT = 50;
const MAX_EVENTS_LIMIT = 100;
const BACKGROUND_EMBED_TIMEOUT_MS = 5000;

export interface MemoryServiceDeps {
  readonly db: Database;
  readonly config?: Pick<AppConfig, 'MEMORY_ENABLED' | 'MEMORY_CORE_MAX_CHARS'>;
  readonly embedding?: TextEmbeddingService;
  readonly logger?: Logger;
  readonly now?: () => Date;
}

export interface ListMemoriesFilter {
  readonly scope?: MemoryScope | 'all';
  readonly projectId?: string;
  readonly category?: MemoryCategory;
  readonly status?: MemoryStatus | 'all';
  readonly pinned?: boolean;
  readonly query?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ListMemoriesResult {
  readonly items: readonly MemoryRecord[];
  readonly total: number;
  readonly pendingCount: number;
  readonly limit: number;
  readonly offset: number;
}

export interface CreateMemoryInput {
  readonly scope: MemoryScope;
  readonly projectId?: string | null;
  readonly category: MemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly tags?: readonly string[];
  readonly linkedAssetIds?: readonly string[];
  readonly pinned?: boolean;
  readonly importance?: number;
  readonly source?: MemorySource;
  readonly sourceRunId?: string | null;
  readonly confidence?: number | null;
  readonly proposeOnly?: boolean;
  /** Optional project context recorded on the audit event (e.g. for workspace/user auto-extracted memories). */
  readonly eventProjectId?: string | null;
  /** Optional existing workspace memory ID that a pending proposal intends to replace upon approval. */
  readonly replacesMemoryId?: string | null;
  /** Optional rationale recorded in the audit event summary for reviewer visibility. */
  readonly proposalReason?: string | null;
}

export interface UpdateMemoryInput {
  readonly category?: MemoryCategory;
  readonly title?: string;
  readonly content?: string;
  readonly tags?: readonly string[];
  readonly linkedAssetIds?: readonly string[];
  readonly pinned?: boolean;
  readonly importance?: number;
  readonly status?: 'active' | 'disabled';
}

export interface ReviewPendingMemoryEdits {
  readonly title?: string;
  readonly content?: string;
  readonly category?: MemoryCategory;
  readonly tags?: readonly string[];
  readonly linkedAssetIds?: readonly string[];
  readonly pinned?: boolean;
  readonly importance?: number;
}

export interface SupersedeMemoryInput {
  readonly category?: MemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly tags?: readonly string[];
  readonly linkedAssetIds?: readonly string[];
  readonly pinned?: boolean;
  readonly importance?: number;
  readonly source?: MemorySource;
  readonly sourceRunId?: string | null;
  readonly confidence?: number | null;
  readonly eventProjectId?: string | null;
}

export interface ListMemoryEventsFilter {
  readonly projectId?: string;
  readonly runId?: string;
  readonly limit?: number;
}

export interface CoreMemoryContextResult {
  readonly promptBlock: string;
  readonly recalled: readonly RecalledMemorySummary[];
  readonly memoryIds: readonly string[];
}

export interface UndoMemoryEventResult {
  readonly undoneEventId: string;
  readonly action: 'deleted_created_memory' | 'restored_superseded_memory';
  readonly removedMemoryId?: string;
  readonly restoredMemory?: MemoryRecord;
}

export interface RestoreSupersededMemoryResult {
  readonly memory: MemoryRecord;
  readonly supersededReplacementId?: string;
}

function escapeIlikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function normalizeTitle(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new CloudError('INVALID_ARGUMENT', 'title must be a non-empty string.', { status: 400, applied: false });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MEMORY_TITLE_CHARS) {
    throw new CloudError(
      'INVALID_ARGUMENT',
      `title must be between 1 and ${MAX_MEMORY_TITLE_CHARS} characters.`,
      { status: 400, applied: false },
    );
  }
  return trimmed;
}

function normalizeContent(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new CloudError('INVALID_ARGUMENT', 'content must be a non-empty string.', { status: 400, applied: false });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MEMORY_CONTENT_CHARS) {
    throw new CloudError(
      'INVALID_ARGUMENT',
      `content must be between 1 and ${MAX_MEMORY_CONTENT_CHARS} characters.`,
      { status: 400, applied: false },
    );
  }
  return trimmed;
}

function normalizeTags(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new CloudError('INVALID_ARGUMENT', 'tags must be an array of strings.', { status: 400, applied: false });
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new CloudError('INVALID_ARGUMENT', 'Each tag must be a string.', { status: 400, applied: false });
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_MEMORY_TAG_CHARS) {
      throw new CloudError(
        'INVALID_ARGUMENT',
        `Each tag must be at most ${MAX_MEMORY_TAG_CHARS} characters.`,
        { status: 400, applied: false },
      );
    }
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    result.push(trimmed);
    if (result.length > MAX_MEMORY_TAGS) {
      throw new CloudError(
        'INVALID_ARGUMENT',
        `At most ${MAX_MEMORY_TAGS} tags are allowed per memory.`,
        { status: 400, applied: false },
      );
    }
  }
  return result;
}

function normalizeLinkedAssetIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new CloudError('INVALID_ARGUMENT', 'linkedAssetIds must be an array of asset UUIDs.', {
      status: 400,
      applied: false,
    });
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !isUuid(item.trim())) {
      throw new CloudError('INVALID_ARGUMENT', 'Each linkedAssetId must be a valid UUID.', {
        status: 400,
        applied: false,
      });
    }
    const id = item.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  if (result.length > MAX_MEMORY_LINKED_ASSETS) {
    throw new CloudError(
      'INVALID_ARGUMENT',
      `At most ${MAX_MEMORY_LINKED_ASSETS} linked assets are allowed per memory.`,
      { status: 400, applied: false },
    );
  }
  return result;
}

function normalizeImportance(raw: unknown, fallback = 3): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 5) {
    throw new CloudError('INVALID_ARGUMENT', 'importance must be an integer between 1 and 5.', {
      status: 400,
      applied: false,
    });
  }
  return raw;
}

function normalizeConfidence(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    throw new CloudError('INVALID_ARGUMENT', 'confidence must be a number between 0 and 1.', {
      status: 400,
      applied: false,
    });
  }
  return raw;
}

function normalizeSource(raw: unknown): MemorySource {
  if (raw === undefined || raw === null) return 'manual';
  if (raw === 'manual' || raw === 'agent_tool' || raw === 'auto_extract') return raw;
  throw new CloudError('INVALID_ARGUMENT', `Invalid memory source: ${String(raw)}`, {
    status: 400,
    applied: false,
  });
}

function buildSearchText(input: {
  title: string;
  content: string;
  tags: readonly string[];
  category: MemoryCategory;
}): string {
  return [input.title, input.content, input.tags.join(' '), input.category]
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n');
}

function serializeMemoryRow(
  row: AgentMemoryRow,
  linkedAssets?: readonly MemoryLinkedAsset[],
): MemoryRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    scope: row.scope,
    ownerUserId: row.ownerUserId ?? null,
    projectId: row.projectId ?? null,
    category: row.category,
    title: row.title,
    content: row.content,
    tags: Array.isArray(row.tags) ? [...row.tags] : [],
    linkedAssetIds: Array.isArray(row.linkedAssetIds) ? [...row.linkedAssetIds] : [],
    ...(linkedAssets !== undefined ? { linkedAssets } : {}),
    pinned: Boolean(row.pinned),
    importance: row.importance,
    status: row.status,
    source: row.source,
    sourceRunId: row.sourceRunId ?? null,
    confidence: row.confidence ?? null,
    supersededById: row.supersededById ?? null,
    createdByUserId: row.createdByUserId ?? null,
    approvedByUserId: row.approvedByUserId ?? null,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    useCount: row.useCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeEventRow(row: AgentMemoryEventRow): MemoryEventRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    memoryId: row.memoryId ?? null,
    projectId: row.projectId ?? null,
    runId: row.runId ?? null,
    actorUserId: row.actorUserId ?? null,
    eventType: row.eventType,
    summary: row.summary && typeof row.summary === 'object' ? row.summary : {},
    createdAt: row.createdAt.toISOString(),
  };
}

export function formatMemoryBullet(record: MemoryRecord): string {
  const metaParts: string[] = [record.category];
  if (record.pinned) metaParts.push('pinned');
  if (record.tags.length > 0) metaParts.push(`tags: ${record.tags.join(', ')}`);
  const lines = [`- **${record.title}** (${metaParts.join(' | ')}): ${record.content}`];
  const validAssets = (record.linkedAssets ?? []).filter((asset) => !asset.missing);
  if (validAssets.length > 0) {
    const assetDescriptions = validAssets.map((asset) => {
      const versionPart = asset.versionId ? `, versionId=${asset.versionId}` : '';
      return `${asset.name} (assetId=${asset.assetId}${versionPart}, modality=${asset.modality})`;
    });
    lines.push(`  - Linked assets: ${assetDescriptions.join('; ')}`);
  }
  return lines.join('\n');
}

export async function hydrateMemoryLinkedAssets(
  executor: DbExecutor,
  workspaceId: string,
  rows: readonly AgentMemoryRow[],
): Promise<MemoryRecord[]> {
  const allAssetIds = new Set<string>();
  for (const row of rows) {
    if (Array.isArray(row.linkedAssetIds)) {
      for (const id of row.linkedAssetIds) {
        if (id) allAssetIds.add(id);
      }
    }
  }

  const assetMap = new Map<
    string,
    {
      id: string;
      name: string;
      modality: 'image' | 'video' | 'audio';
      trashed: boolean;
      versionId: string | null;
    }
  >();

  if (allAssetIds.size > 0) {
    const joined = await executor
      .select({
        id: assets.id,
        name: assets.name,
        modality: assets.modality,
        trashed: assets.trashed,
        currentVersionId: assets.currentVersionId,
        resolvedVersionId: assetVersions.id,
      })
      .from(assets)
      .leftJoin(
        assetVersions,
        and(
          eq(assetVersions.id, assets.currentVersionId),
          eq(assetVersions.workspaceId, workspaceId),
        ),
      )
      .where(
        and(
          eq(assets.workspaceId, workspaceId),
          inArray(assets.id, [...allAssetIds]),
        ),
      );

    for (const item of joined) {
      assetMap.set(item.id, {
        id: item.id,
        name: item.name,
        modality: item.modality,
        trashed: item.trashed,
        versionId: item.resolvedVersionId ?? item.currentVersionId ?? null,
      });
    }
  }

  return rows.map((row) => {
    const ids = Array.isArray(row.linkedAssetIds) ? row.linkedAssetIds : [];
    const linkedAssets: MemoryLinkedAsset[] = ids.map((assetId) => {
      const found = assetMap.get(assetId);
      if (!found || found.trashed) {
        return {
          assetId,
          versionId: null,
          name: found?.name ?? 'Missing asset',
          modality: found?.modality ?? 'image',
          missing: true,
        };
      }
      return {
        assetId: found.id,
        versionId: found.versionId,
        name: found.name,
        modality: found.modality,
      };
    });
    return serializeMemoryRow(row, linkedAssets);
  });
}

export class MemoryService {
  private readonly db: Database;
  private readonly config?: Pick<AppConfig, 'MEMORY_ENABLED' | 'MEMORY_CORE_MAX_CHARS'>;
  private readonly embedding?: TextEmbeddingService;
  private readonly logger?: Logger;
  private readonly now: () => Date;

  constructor(deps: MemoryServiceDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.embedding = deps.embedding;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
  }

  isEnabled(): boolean {
    return this.config?.MEMORY_ENABLED !== false;
  }

  private scheduleEmbeddingBackfill(workspaceId: string, memoryId: string, searchText: string): void {
    const embedding = this.embedding;
    if (!embedding?.enabled || !searchText.trim()) return;
    void (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Background memory embedding timed out')), BACKGROUND_EMBED_TIMEOUT_MS);
      try {
        const result = await embedding.embedTexts([searchText], { signal: controller.signal });
        const vector = result.embeddings[0];
        if (!vector || vector.length !== embedding.dimensions) return;
        await this.db
          .update(agentMemories)
          .set(
            asUpdate(agentMemories, {
              embedding: vector,
              embeddingModel: result.model || embedding.model,
            }),
          )
          .where(and(eq(agentMemories.workspaceId, workspaceId), eq(agentMemories.id, memoryId)));
      } catch (err) {
        this.logger?.warn('Non-blocking memory embedding backfill failed', {
          workspaceId,
          memoryId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        clearTimeout(timer);
      }
    })();
  }

  private async validateLinkedAssets(
    executor: DbExecutor,
    workspaceId: string,
    linkedAssetIds: readonly string[],
  ): Promise<void> {
    if (linkedAssetIds.length === 0) return;
    const rows = await executor
      .select({ id: assets.id })
      .from(assets)
      .where(
        and(
          eq(assets.workspaceId, workspaceId),
          eq(assets.trashed, false),
          inArray(assets.id, [...linkedAssetIds]),
        ),
      );
    const validSet = new Set(rows.map((row) => row.id));
    const invalidIds = linkedAssetIds.filter((id) => !validSet.has(id));
    if (invalidIds.length > 0) {
      throw new CloudError(
        'INVALID_ARGUMENT',
        'One or more linkedAssetIds do not belong to the active workspace or have been trashed.',
        { status: 400, applied: false, details: { invalidAssetIds: invalidIds } },
      );
    }
  }

  private async hydrateLinkedAssets(
    executor: DbExecutor,
    workspaceId: string,
    rows: readonly AgentMemoryRow[],
  ): Promise<MemoryRecord[]> {
    const records = await hydrateMemoryLinkedAssets(executor, workspaceId, rows);
    if (records.length === 0) return records;

    const pendingIds = records.filter((r) => r.status === 'pending').map((r) => r.id);
    const supersededByIds = [
      ...new Set(
        records
          .map((r) => r.supersededById)
          .filter((id): id is string => typeof id === 'string' && isUuid(id)),
      ),
    ];
    const creatorIds = [
      ...new Set(
        records
          .filter((r) => r.status === 'pending')
          .map((r) => r.createdByUserId)
          .filter((id): id is string => typeof id === 'string' && isUuid(id)),
      ),
    ];

    if (pendingIds.length === 0 && supersededByIds.length === 0 && creatorIds.length === 0) {
      return records;
    }

    const userNameMap = new Map<string, string>();
    const proposalEventByMemoryId = new Map<string, AgentMemoryEventRow>();
    const projectTitleMap = new Map<string, string>();
    const memoryPreviewMap = new Map<string, MemoryReplacementPreview>();
    const supersededByTitleMap = new Map<string, string>();

    try {
      if (creatorIds.length > 0) {
        const userRows = await executor
          .select({ id: users.id, displayName: users.displayName, email: users.email })
          .from(users)
          .where(inArray(users.id, creatorIds));
        for (const u of userRows) {
          const label = u.displayName?.trim() || u.email?.trim() || '';
          if (label) userNameMap.set(u.id, label);
        }
      }

      if (pendingIds.length > 0) {
        const evRows = await executor
          .select()
          .from(agentMemoryEvents)
          .where(
            and(
              eq(agentMemoryEvents.workspaceId, workspaceId),
              eq(agentMemoryEvents.eventType, 'proposed'),
              inArray(agentMemoryEvents.memoryId, pendingIds),
            ),
          )
          .orderBy(desc(agentMemoryEvents.createdAt));

        const sourceProjectIds = new Set<string>();
        const replacesIds = new Set<string>();
        for (const ev of evRows) {
          if (!ev.memoryId || proposalEventByMemoryId.has(ev.memoryId)) continue;
          proposalEventByMemoryId.set(ev.memoryId, ev);
          const pid =
            ev.projectId ??
            (typeof ev.summary?.sourceProjectId === 'string' && isUuid(ev.summary.sourceProjectId)
              ? ev.summary.sourceProjectId
              : null);
          if (pid) sourceProjectIds.add(pid);
          const repId =
            typeof ev.summary?.replacesMemoryId === 'string' && isUuid(ev.summary.replacesMemoryId)
              ? ev.summary.replacesMemoryId
              : null;
          if (repId) replacesIds.add(repId);
        }

        if (sourceProjectIds.size > 0) {
          const projRows = await executor
            .select({ id: projects.id, title: projects.title })
            .from(projects)
            .where(
              and(
                eq(projects.workspaceId, workspaceId),
                inArray(projects.id, [...sourceProjectIds]),
              ),
            );
          for (const p of projRows) {
            if (p.title) projectTitleMap.set(p.id, p.title);
          }
        }

        const lookupMemIds = [...new Set([...replacesIds, ...supersededByIds])];
        if (lookupMemIds.length > 0) {
          const relatedRows = await executor
            .select()
            .from(agentMemories)
            .where(
              and(
                eq(agentMemories.workspaceId, workspaceId),
                inArray(agentMemories.id, lookupMemIds),
              ),
            );
          for (const rel of relatedRows) {
            supersededByTitleMap.set(rel.id, rel.title);
            if (replacesIds.has(rel.id)) {
              memoryPreviewMap.set(rel.id, {
                id: rel.id,
                title: rel.title,
                content: rel.content,
                category: rel.category,
                tags: Array.isArray(rel.tags) ? [...rel.tags] : [],
              });
            }
          }
        }
      } else if (supersededByIds.length > 0) {
        const relatedRows = await executor
          .select({ id: agentMemories.id, title: agentMemories.title })
          .from(agentMemories)
          .where(
            and(
              eq(agentMemories.workspaceId, workspaceId),
              inArray(agentMemories.id, supersededByIds),
            ),
          );
        for (const rel of relatedRows) {
          supersededByTitleMap.set(rel.id, rel.title);
        }
      }
    } catch {
      // Optional enrichment (creator name, proposal metadata, replacement title) must never fail core reads.
    }

    return records.map((record) => {
      const createdByName = record.createdByUserId ? userNameMap.get(record.createdByUserId) ?? null : null;
      const supersededByTitle = record.supersededById
        ? supersededByTitleMap.get(record.supersededById) ?? null
        : null;
      let proposalMeta: MemoryProposalMeta | null | undefined;
      if (record.status === 'pending') {
        const ev = proposalEventByMemoryId.get(record.id);
        const sourceProjectId =
          ev?.projectId ??
          (typeof ev?.summary?.sourceProjectId === 'string' && isUuid(ev.summary.sourceProjectId)
            ? ev.summary.sourceProjectId
            : null);
        const reason =
          typeof ev?.summary?.reason === 'string' && ev.summary.reason.trim()
            ? ev.summary.reason.trim()
            : null;
        const replacesMemoryId =
          typeof ev?.summary?.replacesMemoryId === 'string' && isUuid(ev.summary.replacesMemoryId)
            ? ev.summary.replacesMemoryId
            : null;
        const replacesMemory = replacesMemoryId ? memoryPreviewMap.get(replacesMemoryId) ?? null : null;
        if (sourceProjectId || reason || replacesMemory) {
          proposalMeta = {
            ...(sourceProjectId ? { sourceProjectId, sourceProjectTitle: projectTitleMap.get(sourceProjectId) ?? null } : {}),
            ...(reason ? { reason } : {}),
            ...(replacesMemory ? { replacesMemory } : {}),
          };
        }
      }

      if (!createdByName && !supersededByTitle && !proposalMeta) {
        return record;
      }
      return {
        ...record,
        ...(createdByName ? { createdByName } : {}),
        ...(supersededByTitle ? { supersededByTitle } : {}),
        ...(proposalMeta ? { proposalMeta } : {}),
      };
    });
  }

  private async assertProjectRead(executor: DbExecutor, auth: AuthContext, projectId: string): Promise<void> {
    if (!hasScope(auth, 'projects:read')) {
      throw new CloudError('INSUFFICIENT_SCOPE', "Missing required scope 'projects:read'", {
        status: 403,
        applied: false,
      });
    }
    await loadProjectOrThrow(executor, auth.workspaceId, projectId, { allowTrashed: true, auth });
  }

  private async assertProjectWrite(executor: DbExecutor, auth: AuthContext, projectId: string): Promise<void> {
    if (!hasScope(auth, 'projects:write')) {
      throw new CloudError('INSUFFICIENT_SCOPE', "Missing required scope 'projects:write'", {
        status: 403,
        applied: false,
      });
    }
    if (!hasMinRole(auth, 'editor')) {
      throw new CloudError('FORBIDDEN', 'Workspace editor role or higher is required to modify project memory.', {
        status: 403,
        applied: false,
      });
    }
    await loadProjectOrThrow(executor, auth.workspaceId, projectId, { allowTrashed: false, auth });
  }

  private async assertRowReadAccess(executor: DbExecutor, auth: AuthContext, row: AgentMemoryRow): Promise<void> {
    if (row.workspaceId !== auth.workspaceId) {
      throw new CloudError('NOT_FOUND', `Memory '${row.id}' was not found.`, { status: 404, applied: false });
    }
    if (row.scope === 'user') {
      if (row.ownerUserId !== auth.userId) {
        throw new CloudError('NOT_FOUND', `Memory '${row.id}' was not found.`, { status: 404, applied: false });
      }
      return;
    }
    if (row.scope === 'project') {
      if (!row.projectId) {
        throw new CloudError('NOT_FOUND', `Memory '${row.id}' was not found.`, { status: 404, applied: false });
      }
      await this.assertProjectRead(executor, auth, row.projectId);
    }
  }

  private async assertRowWriteAccess(executor: DbExecutor, auth: AuthContext, row: AgentMemoryRow): Promise<void> {
    if (row.workspaceId !== auth.workspaceId) {
      throw new CloudError('NOT_FOUND', `Memory '${row.id}' was not found.`, { status: 404, applied: false });
    }
    if (row.scope === 'user') {
      if (row.ownerUserId !== auth.userId) {
        throw new CloudError('NOT_FOUND', `Memory '${row.id}' was not found.`, { status: 404, applied: false });
      }
      return;
    }
    if (row.scope === 'workspace') {
      if (!hasMinRole(auth, 'admin')) {
        throw new CloudError(
          'FORBIDDEN',
          'Only workspace owners and admins can edit or delete shared workspace memories.',
          { status: 403, applied: false },
        );
      }
      return;
    }
    if (!row.projectId) {
      throw new CloudError('NOT_FOUND', `Memory '${row.id}' was not found.`, { status: 404, applied: false });
    }
    await this.assertProjectWrite(executor, auth, row.projectId);
  }

  private async assertActiveSoftLimit(
    executor: DbExecutor,
    params: {
      workspaceId: string;
      scope: MemoryScope;
      ownerUserId: string | null;
      projectId: string | null;
    },
  ): Promise<void> {
    const limit = MEMORY_SCOPE_SOFT_LIMITS[params.scope];
    const conditions: SQL[] = [
      eq(agentMemories.workspaceId, params.workspaceId),
      eq(agentMemories.scope, params.scope),
      eq(agentMemories.status, 'active'),
    ];
    if (params.scope === 'user' && params.ownerUserId) {
      conditions.push(eq(agentMemories.ownerUserId, params.ownerUserId));
    } else if (params.scope === 'project' && params.projectId) {
      conditions.push(eq(agentMemories.projectId, params.projectId));
    }

    const [countRow] = await executor
      .select({ count: sql<number>`count(*)::int` })
      .from(agentMemories)
      .where(and(...conditions));

    if ((countRow?.count ?? 0) >= limit) {
      throw new CloudError(
        'QUOTA_EXCEEDED',
        `Active ${params.scope} memory limit (${limit}) reached. Disable or delete older memories first.`,
        { status: 429, applied: false, details: { scope: params.scope, limit } },
      );
    }
  }

  private async recordEvent(
    executor: DbExecutor,
    input: {
      workspaceId: string;
      memoryId: string | null;
      projectId: string | null;
      runId?: string | null;
      actorUserId: string | null;
      eventType: MemoryEventType;
      summary: Record<string, unknown>;
    },
  ): Promise<void> {
    await executor.insert(agentMemoryEvents).values(
      asInsert(agentMemoryEvents, {
        id: randomUUID(),
        workspaceId: input.workspaceId,
        memoryId: input.memoryId,
        projectId: input.projectId,
        runId: input.runId ?? null,
        actorUserId: input.actorUserId,
        eventType: input.eventType,
        summary: input.summary,
        createdAt: this.now(),
      }),
    );
  }

  private async loadRowByIdOrThrow(
    executor: DbExecutor,
    workspaceId: string,
    memoryId: string,
  ): Promise<AgentMemoryRow> {
    if (!isUuid(memoryId)) {
      throw new CloudError('NOT_FOUND', `Memory '${memoryId}' was not found.`, { status: 404, applied: false });
    }
    const [row] = await executor
      .select()
      .from(agentMemories)
      .where(and(eq(agentMemories.workspaceId, workspaceId), eq(agentMemories.id, memoryId)))
      .limit(1);
    if (!row) {
      throw new CloudError('NOT_FOUND', `Memory '${memoryId}' was not found.`, { status: 404, applied: false });
    }
    return row;
  }

  async listMemories(auth: AuthContext, filter: ListMemoriesFilter = {}): Promise<ListMemoriesResult> {
    const scope = filter.scope ?? 'all';
    if (scope !== 'all' && !isMemoryScope(scope)) {
      throw new CloudError('INVALID_ARGUMENT', `Invalid scope: ${String(scope)}`, { status: 400, applied: false });
    }
    if (filter.category !== undefined && !isMemoryCategory(filter.category)) {
      throw new CloudError('INVALID_ARGUMENT', `Invalid category: ${String(filter.category)}`, {
        status: 400,
        applied: false,
      });
    }
    const status = filter.status ?? 'active';
    if (status !== 'all' && !isMemoryStatus(status)) {
      throw new CloudError('INVALID_ARGUMENT', `Invalid status: ${String(status)}`, { status: 400, applied: false });
    }

    const limit = Math.min(Math.max(1, Math.floor(filter.limit ?? DEFAULT_LIST_LIMIT)), MAX_LIST_LIMIT);
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));

    let validatedProjectId: string | undefined;
    if (filter.projectId !== undefined && filter.projectId !== '') {
      if (!isUuid(filter.projectId)) {
        throw new CloudError('INVALID_ARGUMENT', 'projectId must be a valid UUID.', { status: 400, applied: false });
      }
      await this.assertProjectRead(this.db, auth, filter.projectId);
      validatedProjectId = filter.projectId;
    }

    if (scope === 'project' && !validatedProjectId) {
      throw new CloudError('INVALID_ARGUMENT', 'projectId is required when scope is "project".', {
        status: 400,
        applied: false,
      });
    }

    const conditions: SQL[] = [eq(agentMemories.workspaceId, auth.workspaceId)];

    if (scope === 'workspace') {
      conditions.push(eq(agentMemories.scope, 'workspace'));
    } else if (scope === 'user') {
      conditions.push(eq(agentMemories.scope, 'user'), eq(agentMemories.ownerUserId, auth.userId));
    } else if (scope === 'project') {
      conditions.push(eq(agentMemories.scope, 'project'), eq(agentMemories.projectId, validatedProjectId!));
    } else {
      const visibilityBranches: SQL[] = [
        eq(agentMemories.scope, 'workspace'),
        and(eq(agentMemories.scope, 'user'), eq(agentMemories.ownerUserId, auth.userId))!,
      ];
      if (validatedProjectId) {
        visibilityBranches.push(
          and(eq(agentMemories.scope, 'project'), eq(agentMemories.projectId, validatedProjectId))!,
        );
      }
      conditions.push(or(...visibilityBranches)!);
    }

    if (filter.category) {
      conditions.push(eq(agentMemories.category, filter.category));
    }
    if (status !== 'all') {
      conditions.push(eq(agentMemories.status, status));
    }
    if (typeof filter.pinned === 'boolean') {
      conditions.push(eq(agentMemories.pinned, filter.pinned));
    }
    const queryText = filter.query?.trim();
    if (queryText) {
      conditions.push(ilike(agentMemories.searchText, `%${escapeIlikePattern(queryText)}%`));
    }

    const whereClause = and(...conditions);

    const [rows, [totalRow], [pendingRow]] = await Promise.all([
      this.db
        .select()
        .from(agentMemories)
        .where(whereClause)
        .orderBy(desc(agentMemories.pinned), desc(agentMemories.importance), desc(agentMemories.updatedAt))
        .limit(limit)
        .offset(offset),
      this.db.select({ count: sql<number>`count(*)::int` }).from(agentMemories).where(whereClause),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(agentMemories)
        .where(
          and(
            eq(agentMemories.workspaceId, auth.workspaceId),
            eq(agentMemories.scope, 'workspace'),
            eq(agentMemories.status, 'pending'),
          ),
        ),
    ]);

    const items = await this.hydrateLinkedAssets(this.db, auth.workspaceId, rows);
    return {
      items,
      total: totalRow?.count ?? items.length,
      pendingCount: pendingRow?.count ?? 0,
      limit,
      offset,
    };
  }

  async getMemory(auth: AuthContext, memoryId: string): Promise<MemoryRecord> {
    const row = await this.loadRowByIdOrThrow(this.db, auth.workspaceId, memoryId);
    await this.assertRowReadAccess(this.db, auth, row);
    const [hydrated] = await this.hydrateLinkedAssets(this.db, auth.workspaceId, [row]);
    return hydrated;
  }

  async createMemory(auth: AuthContext, input: CreateMemoryInput): Promise<MemoryRecord> {
    if (!isMemoryScope(input.scope)) {
      throw new CloudError('INVALID_ARGUMENT', `Invalid scope: ${String(input.scope)}`, { status: 400, applied: false });
    }
    if (!isMemoryCategory(input.category)) {
      throw new CloudError('INVALID_ARGUMENT', `Invalid category: ${String(input.category)}`, {
        status: 400,
        applied: false,
      });
    }

    const title = normalizeTitle(input.title);
    const content = normalizeContent(input.content);
    const tags = normalizeTags(input.tags);
    const linkedAssetIds = normalizeLinkedAssetIds(input.linkedAssetIds);
    const pinned = Boolean(input.pinned);
    const importance = normalizeImportance(input.importance, 3);
    const source = normalizeSource(input.source);
    const confidence = normalizeConfidence(input.confidence);
    const sourceRunId =
      input.sourceRunId && isUuid(input.sourceRunId) ? input.sourceRunId : null;

    let ownerUserId: string | null = null;
    let projectId: string | null = null;
    let status: MemoryStatus = 'active';
    let approvedByUserId: string | null = null;
    let approvedAt: Date | null = null;
    const now = this.now();

    if (input.scope === 'workspace') {
      if (!hasMinRole(auth, 'editor')) {
        throw new CloudError(
          'FORBIDDEN',
          'Workspace editor role or higher is required to create or propose workspace memory.',
          { status: 403, applied: false },
        );
      }
      const isDirectActive =
        hasMinRole(auth, 'admin') && input.proposeOnly !== true && source !== 'auto_extract';
      if (isDirectActive) {
        status = 'active';
        approvedByUserId = auth.userId;
        approvedAt = now;
      } else {
        status = 'pending';
      }
    } else if (input.scope === 'user') {
      ownerUserId = auth.userId;
      status = 'active';
    } else {
      if (!input.projectId || !isUuid(input.projectId)) {
        throw new CloudError('INVALID_ARGUMENT', 'projectId (UUID) is required for project memory.', {
          status: 400,
          applied: false,
        });
      }
      await this.assertProjectWrite(this.db, auth, input.projectId);
      projectId = input.projectId;
      status = 'active';
    }

    await this.validateLinkedAssets(this.db, auth.workspaceId, linkedAssetIds);
    if (status === 'active') {
      await this.assertActiveSoftLimit(this.db, {
        workspaceId: auth.workspaceId,
        scope: input.scope,
        ownerUserId,
        projectId,
      });
    }

    const searchText = buildSearchText({ title, content, tags, category: input.category });
    const id = randomUUID();

    const [inserted] = await this.db
      .insert(agentMemories)
      .values(
        asInsert(agentMemories, {
          id,
          workspaceId: auth.workspaceId,
          scope: input.scope,
          ownerUserId,
          projectId,
          category: input.category,
          title,
          content,
          tags,
          linkedAssetIds,
          pinned,
          importance,
          status,
          source,
          sourceRunId,
          confidence,
          searchText,
          createdByUserId: auth.userId,
          approvedByUserId,
          approvedAt,
          createdAt: now,
          updatedAt: now,
        }),
      )
      .returning();

    const eventProjectId =
      inserted.projectId ??
      (input.eventProjectId && isUuid(input.eventProjectId) ? input.eventProjectId : null);
    const replacesMemoryId =
      input.replacesMemoryId && isUuid(input.replacesMemoryId) ? input.replacesMemoryId : null;
    const proposalReason =
      typeof input.proposalReason === 'string' && input.proposalReason.trim()
        ? input.proposalReason.trim().slice(0, 400)
        : null;

    await this.recordEvent(this.db, {
      workspaceId: auth.workspaceId,
      memoryId: inserted.id,
      projectId: eventProjectId,
      runId: sourceRunId,
      actorUserId: auth.userId,
      eventType: status === 'pending' ? 'proposed' : 'created',
      summary: {
        title: inserted.title,
        scope: inserted.scope,
        category: inserted.category,
        status: inserted.status,
        source: inserted.source,
        ...(eventProjectId ? { sourceProjectId: eventProjectId } : {}),
        ...(replacesMemoryId ? { replacesMemoryId } : {}),
        ...(proposalReason ? { reason: proposalReason } : {}),
      },
    });

    if (inserted.status === 'active') {
      this.scheduleEmbeddingBackfill(auth.workspaceId, inserted.id, inserted.searchText);
    }

    const [hydrated] = await this.hydrateLinkedAssets(this.db, auth.workspaceId, [inserted]);
    return hydrated;
  }

  async updateMemory(
    auth: AuthContext,
    memoryId: string,
    patch: UpdateMemoryInput,
  ): Promise<MemoryRecord> {
    const existing = await this.loadRowByIdOrThrow(this.db, auth.workspaceId, memoryId);
    await this.assertRowWriteAccess(this.db, auth, existing);

    if (existing.status === 'superseded' || existing.status === 'rejected') {
      throw new CloudError(
        'INVALID_ARGUMENT',
        `Cannot edit a memory in '${existing.status}' state.`,
        { status: 400, applied: false },
      );
    }

    const nextCategory =
      patch.category !== undefined
        ? (() => {
            if (!isMemoryCategory(patch.category)) {
              throw new CloudError('INVALID_ARGUMENT', `Invalid category: ${String(patch.category)}`, {
                status: 400,
                applied: false,
              });
            }
            return patch.category;
          })()
        : existing.category;
    const nextTitle = patch.title !== undefined ? normalizeTitle(patch.title) : existing.title;
    const nextContent = patch.content !== undefined ? normalizeContent(patch.content) : existing.content;
    const nextTags = patch.tags !== undefined ? normalizeTags(patch.tags) : existing.tags;
    const nextLinkedAssetIds =
      patch.linkedAssetIds !== undefined
        ? normalizeLinkedAssetIds(patch.linkedAssetIds)
        : existing.linkedAssetIds;
    const nextPinned = patch.pinned !== undefined ? Boolean(patch.pinned) : existing.pinned;
    const nextImportance =
      patch.importance !== undefined ? normalizeImportance(patch.importance) : existing.importance;

    let nextStatus = existing.status;
    if (patch.status !== undefined) {
      if (patch.status !== 'active' && patch.status !== 'disabled') {
        throw new CloudError('INVALID_ARGUMENT', 'status can only be updated to "active" or "disabled".', {
          status: 400,
          applied: false,
        });
      }
      if (existing.status === 'pending') {
        throw new CloudError('INVALID_ARGUMENT', 'Use the review endpoint to approve or reject pending memories.', {
          status: 400,
          applied: false,
        });
      }
      nextStatus = patch.status;
    }

    if (patch.linkedAssetIds !== undefined) {
      await this.validateLinkedAssets(this.db, auth.workspaceId, nextLinkedAssetIds);
    }
    if (existing.status !== 'active' && nextStatus === 'active') {
      await this.assertActiveSoftLimit(this.db, {
        workspaceId: auth.workspaceId,
        scope: existing.scope,
        ownerUserId: existing.ownerUserId ?? null,
        projectId: existing.projectId ?? null,
      });
    }

    const nextSearchText = buildSearchText({
      title: nextTitle,
      content: nextContent,
      tags: nextTags,
      category: nextCategory,
    });
    const now = this.now();

    const [updated] = await this.db
      .update(agentMemories)
      .set(
        asUpdate(agentMemories, {
          category: nextCategory,
          title: nextTitle,
          content: nextContent,
          tags: nextTags,
          linkedAssetIds: nextLinkedAssetIds,
          pinned: nextPinned,
          importance: nextImportance,
          status: nextStatus,
          searchText: nextSearchText,
          updatedAt: now,
        }),
      )
      .where(and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, existing.id)))
      .returning();

    const eventType: MemoryEventType =
      existing.status !== 'disabled' && nextStatus === 'disabled' ? 'disabled' : 'updated';

    await this.recordEvent(this.db, {
      workspaceId: auth.workspaceId,
      memoryId: updated.id,
      projectId: updated.projectId ?? null,
      actorUserId: auth.userId,
      eventType,
      summary: {
        title: updated.title,
        scope: updated.scope,
        category: updated.category,
        status: updated.status,
      },
    });

    const contentChanged = nextSearchText !== existing.searchText;
    const becameActive = existing.status !== 'active' && updated.status === 'active';
    if (updated.status === 'active' && (contentChanged || becameActive || !updated.embedding)) {
      this.scheduleEmbeddingBackfill(auth.workspaceId, updated.id, updated.searchText);
    }

    const [hydrated] = await this.hydrateLinkedAssets(this.db, auth.workspaceId, [updated]);
    return hydrated;
  }

  async supersedeMemory(
    auth: AuthContext,
    targetId: string,
    replacementInput: SupersedeMemoryInput,
  ): Promise<{ readonly memory: MemoryRecord; readonly supersededMemoryId: string }> {
    const title = normalizeTitle(replacementInput.title);
    const content = normalizeContent(replacementInput.content);
    const tags = normalizeTags(replacementInput.tags);
    const linkedAssetIds = normalizeLinkedAssetIds(replacementInput.linkedAssetIds);
    const importance = normalizeImportance(replacementInput.importance, 3);
    const source = normalizeSource(replacementInput.source);
    const confidence = normalizeConfidence(replacementInput.confidence);
    const sourceRunId =
      replacementInput.sourceRunId && isUuid(replacementInput.sourceRunId)
        ? replacementInput.sourceRunId
        : null;

    const createdRow = await this.db.transaction(async (tx) => {
      const target = await this.loadRowByIdOrThrow(tx, auth.workspaceId, targetId);
      await this.assertRowWriteAccess(tx, auth, target);

      if (target.status === 'superseded' || target.status === 'rejected') {
        throw new CloudError(
          'INVALID_ARGUMENT',
          `Cannot supersede memory '${target.id}' because its status is '${target.status}'.`,
          { status: 400, applied: false },
        );
      }

      const category =
        replacementInput.category !== undefined
          ? (() => {
              if (!isMemoryCategory(replacementInput.category)) {
                throw new CloudError('INVALID_ARGUMENT', `Invalid category: ${String(replacementInput.category)}`, {
                  status: 400,
                  applied: false,
                });
              }
              return replacementInput.category;
            })()
          : target.category;

      await this.validateLinkedAssets(tx, auth.workspaceId, linkedAssetIds);

      const now = this.now();
      const newId = randomUUID();
      const pinned = replacementInput.pinned ?? target.pinned;
      const searchText = buildSearchText({ title, content, tags, category });

      const [inserted] = await tx
        .insert(agentMemories)
        .values(
          asInsert(agentMemories, {
            id: newId,
            workspaceId: auth.workspaceId,
            scope: target.scope,
            ownerUserId: target.ownerUserId ?? null,
            projectId: target.projectId ?? null,
            category,
            title,
            content,
            tags,
            linkedAssetIds,
            pinned,
            importance,
            status: 'active',
            source,
            sourceRunId,
            confidence,
            searchText,
            createdByUserId: auth.userId,
            approvedByUserId: target.scope === 'workspace' ? auth.userId : null,
            approvedAt: target.scope === 'workspace' ? now : null,
            createdAt: now,
            updatedAt: now,
          }),
        )
        .returning();

      await tx
        .update(agentMemories)
        .set(
          asUpdate(agentMemories, {
            status: 'superseded',
            supersededById: inserted.id,
            updatedAt: now,
          }),
        )
        .where(and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, target.id)));

      const eventProjectId =
        inserted.projectId ??
        (replacementInput.eventProjectId && isUuid(replacementInput.eventProjectId)
          ? replacementInput.eventProjectId
          : null);

      await this.recordEvent(tx, {
        workspaceId: auth.workspaceId,
        memoryId: inserted.id,
        projectId: eventProjectId,
        runId: sourceRunId,
        actorUserId: auth.userId,
        eventType: 'superseded',
        summary: {
          title: inserted.title,
          previousTitle: target.title,
          previousMemoryId: target.id,
          newMemoryId: inserted.id,
          previousStatus: target.status,
          scope: inserted.scope,
          category: inserted.category,
          source: inserted.source,
        },
      });

      return inserted;
    });

    this.scheduleEmbeddingBackfill(auth.workspaceId, createdRow.id, createdRow.searchText);

    const [hydrated] = await this.hydrateLinkedAssets(this.db, auth.workspaceId, [createdRow]);
    return { memory: hydrated, supersededMemoryId: targetId };
  }

  async reviewPendingMemory(
    auth: AuthContext,
    memoryId: string,
    decision: 'approve' | 'reject',
    edits?: ReviewPendingMemoryEdits,
  ): Promise<MemoryRecord> {
    if (!hasMinRole(auth, 'admin')) {
      throw new CloudError(
        'FORBIDDEN',
        'Only workspace owners and admins can review pending workspace memories.',
        { status: 403, applied: false },
      );
    }
    if (decision !== 'approve' && decision !== 'reject') {
      throw new CloudError('INVALID_ARGUMENT', 'decision must be "approve" or "reject".', {
        status: 400,
        applied: false,
      });
    }

    const existing = await this.loadRowByIdOrThrow(this.db, auth.workspaceId, memoryId);
    if (existing.scope !== 'workspace' || existing.status !== 'pending') {
      throw new CloudError(
        'INVALID_ARGUMENT',
        'Only pending workspace memories can be reviewed.',
        { status: 400, applied: false },
      );
    }

    const now = this.now();
    if (decision === 'reject') {
      const [rejected] = await this.db
        .update(agentMemories)
        .set(
          asUpdate(agentMemories, {
            status: 'rejected',
            approvedByUserId: auth.userId,
            approvedAt: now,
            updatedAt: now,
          }),
        )
        .where(and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, existing.id)))
        .returning();

      await this.recordEvent(this.db, {
        workspaceId: auth.workspaceId,
        memoryId: rejected.id,
        projectId: null,
        actorUserId: auth.userId,
        eventType: 'rejected',
        summary: {
          title: rejected.title,
          scope: rejected.scope,
          category: rejected.category,
        },
      });

      const [hydrated] = await this.hydrateLinkedAssets(this.db, auth.workspaceId, [rejected]);
      return hydrated;
    }

    const nextCategory =
      edits?.category !== undefined
        ? (() => {
            if (!isMemoryCategory(edits.category)) {
              throw new CloudError('INVALID_ARGUMENT', `Invalid category: ${String(edits.category)}`, {
                status: 400,
                applied: false,
              });
            }
            return edits.category;
          })()
        : existing.category;
    const nextTitle = edits?.title !== undefined ? normalizeTitle(edits.title) : existing.title;
    const nextContent = edits?.content !== undefined ? normalizeContent(edits.content) : existing.content;
    const nextTags = edits?.tags !== undefined ? normalizeTags(edits.tags) : existing.tags;
    const nextLinkedAssetIds =
      edits?.linkedAssetIds !== undefined
        ? normalizeLinkedAssetIds(edits.linkedAssetIds)
        : existing.linkedAssetIds;
    const nextPinned = edits?.pinned !== undefined ? Boolean(edits.pinned) : existing.pinned;
    const nextImportance =
      edits?.importance !== undefined ? normalizeImportance(edits.importance) : existing.importance;

    await this.validateLinkedAssets(this.db, auth.workspaceId, nextLinkedAssetIds);

    const nextSearchText = buildSearchText({
      title: nextTitle,
      content: nextContent,
      tags: nextTags,
      category: nextCategory,
    });

    const approved = await this.db.transaction(async (tx) => {
      // Check if this pending proposal was intended to replace an active workspace memory.
      let replacesMemory: AgentMemoryRow | null = null;
      try {
        const [proposedEv] = await tx
          .select()
          .from(agentMemoryEvents)
          .where(
            and(
              eq(agentMemoryEvents.workspaceId, auth.workspaceId),
              eq(agentMemoryEvents.memoryId, existing.id),
              eq(agentMemoryEvents.eventType, 'proposed'),
            ),
          )
          .orderBy(desc(agentMemoryEvents.createdAt))
          .limit(1);
        const repId =
          typeof proposedEv?.summary?.replacesMemoryId === 'string' &&
          isUuid(proposedEv.summary.replacesMemoryId)
            ? proposedEv.summary.replacesMemoryId
            : null;
        if (repId && repId !== existing.id) {
          const [candidate] = await tx
            .select()
            .from(agentMemories)
            .where(
              and(
                eq(agentMemories.workspaceId, auth.workspaceId),
                eq(agentMemories.id, repId),
                eq(agentMemories.scope, 'workspace'),
                eq(agentMemories.status, 'active'),
              ),
            )
            .limit(1);
          if (candidate) {
            replacesMemory = candidate;
          }
        }
      } catch {
        replacesMemory = null;
      }

      if (!replacesMemory) {
        await this.assertActiveSoftLimit(tx, {
          workspaceId: auth.workspaceId,
          scope: 'workspace',
          ownerUserId: null,
          projectId: null,
        });
      }

      const [updatedApproved] = await tx
        .update(agentMemories)
        .set(
          asUpdate(agentMemories, {
            category: nextCategory,
            title: nextTitle,
            content: nextContent,
            tags: nextTags,
            linkedAssetIds: nextLinkedAssetIds,
            pinned: nextPinned,
            importance: nextImportance,
            searchText: nextSearchText,
            status: 'active',
            approvedByUserId: auth.userId,
            approvedAt: now,
            updatedAt: now,
          }),
        )
        .where(and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, existing.id)))
        .returning();

      if (replacesMemory) {
        await tx
          .update(agentMemories)
          .set(
            asUpdate(agentMemories, {
              status: 'superseded',
              supersededById: updatedApproved.id,
              updatedAt: now,
            }),
          )
          .where(
            and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, replacesMemory.id)),
          );

        await this.recordEvent(tx, {
          workspaceId: auth.workspaceId,
          memoryId: updatedApproved.id,
          projectId: null,
          actorUserId: auth.userId,
          eventType: 'superseded',
          summary: {
            title: updatedApproved.title,
            previousTitle: replacesMemory.title,
            previousMemoryId: replacesMemory.id,
            newMemoryId: updatedApproved.id,
            previousStatus: replacesMemory.status,
            scope: updatedApproved.scope,
            category: updatedApproved.category,
            source: updatedApproved.source,
          },
        });
      }

      await this.recordEvent(tx, {
        workspaceId: auth.workspaceId,
        memoryId: updatedApproved.id,
        projectId: null,
        actorUserId: auth.userId,
        eventType: 'approved',
        summary: {
          title: updatedApproved.title,
          scope: updatedApproved.scope,
          category: updatedApproved.category,
          ...(replacesMemory ? { supersededMemoryId: replacesMemory.id } : {}),
        },
      });

      return updatedApproved;
    });

    this.scheduleEmbeddingBackfill(auth.workspaceId, approved.id, approved.searchText);

    const [hydrated] = await this.hydrateLinkedAssets(this.db, auth.workspaceId, [approved]);
    return hydrated;
  }

  /**
   * Restores a soft-archived `superseded` memory back to `active`, soft-archiving any still-active
   * replacement memory so full version history is preserved without silent hard deletion.
   */
  async restoreSupersededMemory(
    auth: AuthContext,
    memoryId: string,
  ): Promise<RestoreSupersededMemoryResult> {
    const result = await this.db.transaction(async (tx) => {
      const target = await this.loadRowByIdOrThrow(tx, auth.workspaceId, memoryId);
      await this.assertRowWriteAccess(tx, auth, target);

      if (target.status !== 'superseded') {
        throw new CloudError(
          'INVALID_ARGUMENT',
          `Only superseded memories can be restored (current status: '${target.status}').`,
          { status: 400, applied: false },
        );
      }

      const now = this.now();
      let supersededReplacementId: string | undefined;

      if (target.supersededById && isUuid(target.supersededById)) {
        const [replacement] = await tx
          .select()
          .from(agentMemories)
          .where(
            and(
              eq(agentMemories.workspaceId, auth.workspaceId),
              eq(agentMemories.id, target.supersededById),
            ),
          )
          .limit(1);
        if (replacement && replacement.status === 'active') {
          await this.assertRowWriteAccess(tx, auth, replacement);
          await tx
            .update(agentMemories)
            .set(
              asUpdate(agentMemories, {
                status: 'superseded',
                supersededById: target.id,
                updatedAt: now,
              }),
            )
            .where(
              and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, replacement.id)),
            );
          supersededReplacementId = replacement.id;
        }
      }

      if (!supersededReplacementId) {
        await this.assertActiveSoftLimit(tx, {
          workspaceId: auth.workspaceId,
          scope: target.scope,
          ownerUserId: target.ownerUserId ?? null,
          projectId: target.projectId ?? null,
        });
      }

      const [restored] = await tx
        .update(agentMemories)
        .set(
          asUpdate(agentMemories, {
            status: 'active',
            supersededById: null,
            updatedAt: now,
          }),
        )
        .where(and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, target.id)))
        .returning();

      await this.recordEvent(tx, {
        workspaceId: auth.workspaceId,
        memoryId: restored.id,
        projectId: restored.projectId ?? null,
        actorUserId: auth.userId,
        eventType: 'updated',
        summary: {
          action: 'restored_superseded',
          restoredMemoryId: restored.id,
          ...(supersededReplacementId ? { supersededReplacementId } : {}),
          title: restored.title,
          scope: restored.scope,
          category: restored.category,
        },
      });

      return { restored, supersededReplacementId };
    });

    this.scheduleEmbeddingBackfill(
      auth.workspaceId,
      result.restored.id,
      result.restored.searchText,
    );

    const [hydrated] = await this.hydrateLinkedAssets(this.db, auth.workspaceId, [result.restored]);
    return {
      memory: hydrated,
      ...(result.supersededReplacementId
        ? { supersededReplacementId: result.supersededReplacementId }
        : {}),
    };
  }

  async undoMemoryEvent(auth: AuthContext, eventId: string): Promise<UndoMemoryEventResult> {
    if (!isUuid(eventId)) {
      throw new CloudError('NOT_FOUND', `Memory event '${eventId}' was not found.`, {
        status: 404,
        applied: false,
      });
    }

    return this.db.transaction(async (tx) => {
      const [event] = await tx
        .select()
        .from(agentMemoryEvents)
        .where(
          and(
            eq(agentMemoryEvents.workspaceId, auth.workspaceId),
            eq(agentMemoryEvents.id, eventId),
          ),
        )
        .limit(1);

      if (!event) {
        throw new CloudError('NOT_FOUND', `Memory event '${eventId}' was not found.`, {
          status: 404,
          applied: false,
        });
      }

      if (event.eventType === 'created' || event.eventType === 'proposed') {
        if (!event.memoryId) {
          throw new CloudError('NOT_FOUND', 'Associated memory has already been deleted.', {
            status: 404,
            applied: false,
          });
        }
        const target = await this.loadRowByIdOrThrow(tx, auth.workspaceId, event.memoryId);
        // Allow author to undo their own pending proposal; otherwise enforce normal write RBAC.
        const canWithdrawOwnProposal =
          event.eventType === 'proposed' &&
          target.scope === 'workspace' &&
          target.status === 'pending' &&
          target.createdByUserId === auth.userId;
        if (!canWithdrawOwnProposal) {
          await this.assertRowWriteAccess(tx, auth, target);
        }

        await tx
          .delete(agentMemories)
          .where(and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, target.id)));

        await this.recordEvent(tx, {
          workspaceId: auth.workspaceId,
          memoryId: null,
          projectId: target.projectId ?? null,
          runId: event.runId ?? null,
          actorUserId: auth.userId,
          eventType: 'deleted',
          summary: {
            deletedMemoryId: target.id,
            undoneEventId: event.id,
            title: target.title,
            scope: target.scope,
            category: target.category,
          },
        });

        return {
          undoneEventId: event.id,
          action: 'deleted_created_memory' as const,
          removedMemoryId: target.id,
        };
      }

      if (event.eventType === 'superseded') {
        const summary = event.summary ?? {};
        const previousMemoryId =
          typeof summary.previousMemoryId === 'string' && isUuid(summary.previousMemoryId)
            ? summary.previousMemoryId
            : null;
        const newMemoryId =
          (typeof summary.newMemoryId === 'string' && isUuid(summary.newMemoryId)
            ? summary.newMemoryId
            : event.memoryId) ?? null;

        if (!previousMemoryId) {
          throw new CloudError('INVALID_ARGUMENT', 'Superseded event does not contain a restorable memory ID.', {
            status: 400,
            applied: false,
          });
        }

        const previous = await this.loadRowByIdOrThrow(tx, auth.workspaceId, previousMemoryId);
        await this.assertRowWriteAccess(tx, auth, previous);

        const restoredStatus: MemoryStatus =
          summary.previousStatus === 'disabled' ? 'disabled' : 'active';
        const now = this.now();

        const [restored] = await tx
          .update(agentMemories)
          .set(
            asUpdate(agentMemories, {
              status: restoredStatus,
              supersededById: null,
              updatedAt: now,
            }),
          )
          .where(and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, previous.id)))
          .returning();

        let removedMemoryId: string | undefined;
        if (newMemoryId) {
          const [replacement] = await tx
            .select()
            .from(agentMemories)
            .where(and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, newMemoryId)))
            .limit(1);
          if (replacement) {
            await this.assertRowWriteAccess(tx, auth, replacement);
            await tx
              .delete(agentMemories)
              .where(and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, replacement.id)));
            removedMemoryId = replacement.id;
          }
        }

        await this.recordEvent(tx, {
          workspaceId: auth.workspaceId,
          memoryId: restored.id,
          projectId: restored.projectId ?? null,
          runId: event.runId ?? null,
          actorUserId: auth.userId,
          eventType: 'updated',
          summary: {
            undoneEventId: event.id,
            restoredMemoryId: restored.id,
            ...(removedMemoryId ? { removedMemoryId } : {}),
            title: restored.title,
            scope: restored.scope,
            category: restored.category,
          },
        });

        const [hydrated] = await this.hydrateLinkedAssets(tx, auth.workspaceId, [restored]);
        return {
          undoneEventId: event.id,
          action: 'restored_superseded_memory' as const,
          restoredMemory: hydrated,
          ...(removedMemoryId ? { removedMemoryId } : {}),
        };
      }

      throw new CloudError(
        'INVALID_ARGUMENT',
        `Memory event of type '${event.eventType}' cannot be undone.`,
        { status: 400, applied: false },
      );
    });
  }

  async deleteMemory(auth: AuthContext, memoryId: string): Promise<{ readonly deleted: true; readonly id: string }> {
    const existing = await this.loadRowByIdOrThrow(this.db, auth.workspaceId, memoryId);
    await this.assertRowWriteAccess(this.db, auth, existing);

    await this.db
      .delete(agentMemories)
      .where(and(eq(agentMemories.workspaceId, auth.workspaceId), eq(agentMemories.id, existing.id)));

    await this.recordEvent(this.db, {
      workspaceId: auth.workspaceId,
      memoryId: null,
      projectId: existing.projectId ?? null,
      actorUserId: auth.userId,
      eventType: 'deleted',
      summary: {
        deletedMemoryId: existing.id,
        title: existing.title,
        scope: existing.scope,
        category: existing.category,
      },
    });

    return { deleted: true, id: existing.id };
  }

  async listMemoryEvents(
    auth: AuthContext,
    filter: ListMemoryEventsFilter = {},
  ): Promise<{ readonly events: readonly MemoryEventRecord[] }> {
    const limit = Math.min(Math.max(1, Math.floor(filter.limit ?? DEFAULT_EVENTS_LIMIT)), MAX_EVENTS_LIMIT);
    const conditions: SQL[] = [eq(agentMemoryEvents.workspaceId, auth.workspaceId)];

    if (filter.projectId) {
      if (!isUuid(filter.projectId)) {
        throw new CloudError('INVALID_ARGUMENT', 'projectId must be a valid UUID.', { status: 400, applied: false });
      }
      await this.assertProjectRead(this.db, auth, filter.projectId);
      conditions.push(eq(agentMemoryEvents.projectId, filter.projectId));
    }

    if (filter.runId) {
      if (!isUuid(filter.runId)) {
        throw new CloudError('INVALID_ARGUMENT', 'runId must be a valid UUID.', { status: 400, applied: false });
      }
      conditions.push(eq(agentMemoryEvents.runId, filter.runId));
    }

    const rows = await this.db
      .select()
      .from(agentMemoryEvents)
      .where(and(...conditions))
      .orderBy(desc(agentMemoryEvents.createdAt))
      .limit(limit);

    // Protect per-user memory privacy: never expose another user's `user`-scoped memory events.
    const filtered = rows.filter((row) => {
      const scope = row.summary && typeof row.summary === 'object' ? row.summary.scope : undefined;
      if (scope === 'user' && row.actorUserId !== auth.userId) {
        return false;
      }
      return true;
    });

    return { events: filtered.map(serializeEventRow) };
  }

  async recordRecalledMemories(
    auth: AuthContext,
    input: {
      readonly recalled: readonly RecalledMemorySummary[];
      readonly projectId?: string | null;
      readonly runId?: string | null;
    },
  ): Promise<void> {
    if (input.recalled.length === 0) return;
    const ids = [...new Set(input.recalled.map((item) => item.id))];
    const now = this.now();

    await this.db
      .update(agentMemories)
      .set(
        asUpdate(agentMemories, {
          useCount: sql`${agentMemories.useCount} + 1`,
          lastUsedAt: now,
        }),
      )
      .where(and(eq(agentMemories.workspaceId, auth.workspaceId), inArray(agentMemories.id, ids)));

    const eventRows = input.recalled.map((item) =>
      asInsert(agentMemoryEvents, {
        id: randomUUID(),
        workspaceId: auth.workspaceId,
        memoryId: item.id,
        projectId: input.projectId ?? null,
        runId: input.runId && isUuid(input.runId) ? input.runId : null,
        actorUserId: auth.userId,
        eventType: 'recalled' as const,
        summary: {
          title: item.title,
          scope: item.scope,
          category: item.category,
          pinned: item.pinned,
          reason: item.reason,
        },
        createdAt: now,
      }),
    );

    await this.db.insert(agentMemoryEvents).values(eventRows);
  }

  async buildCoreMemoryContext(
    auth: AuthContext,
    options: { readonly projectId?: string; readonly maxChars?: number } = {},
  ): Promise<CoreMemoryContextResult> {
    if (!this.isEnabled()) {
      return { promptBlock: '', recalled: [], memoryIds: [] };
    }

    const maxChars = Math.max(
      200,
      Math.floor(options.maxChars ?? this.config?.MEMORY_CORE_MAX_CHARS ?? DEFAULT_CORE_MAX_CHARS),
    );

    let activeProjectId: string | undefined;
    if (options.projectId && isUuid(options.projectId)) {
      await this.assertProjectRead(this.db, auth, options.projectId);
      activeProjectId = options.projectId;
    }

    const visibilityBranches: SQL[] = [
      eq(agentMemories.scope, 'workspace'),
      and(eq(agentMemories.scope, 'user'), eq(agentMemories.ownerUserId, auth.userId))!,
    ];
    if (activeProjectId) {
      visibilityBranches.push(
        and(eq(agentMemories.scope, 'project'), eq(agentMemories.projectId, activeProjectId))!,
      );
    }

    const rows = await this.db
      .select()
      .from(agentMemories)
      .where(
        and(
          eq(agentMemories.workspaceId, auth.workspaceId),
          eq(agentMemories.status, 'active'),
          or(...visibilityBranches)!,
        ),
      )
      .orderBy(desc(agentMemories.pinned), desc(agentMemories.importance), desc(agentMemories.updatedAt))
      .limit(120);

    if (rows.length === 0) {
      return { promptBlock: '', recalled: [], memoryIds: [] };
    }

    const hydrated = await this.hydrateLinkedAssets(this.db, auth.workspaceId, rows);

    const byPriority = (a: MemoryRecord, b: MemoryRecord) => {
      if (b.importance !== a.importance) return b.importance - a.importance;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    };

    const projectPinned = hydrated.filter((m) => m.scope === 'project' && m.pinned).sort(byPriority);
    const workspacePinned = hydrated.filter((m) => m.scope === 'workspace' && m.pinned).sort(byPriority);
    const userPinned = hydrated.filter((m) => m.scope === 'user' && m.pinned).sort(byPriority);
    const projectOther = hydrated.filter((m) => m.scope === 'project' && !m.pinned).sort(byPriority);
    const workspaceOther = hydrated.filter((m) => m.scope === 'workspace' && !m.pinned).sort(byPriority);
    const userOther = hydrated.filter((m) => m.scope === 'user' && !m.pinned).sort(byPriority);

    const orderedCandidates: Array<{ record: MemoryRecord; reason: 'core_pinned' | 'core_priority' }> = [
      ...projectPinned.map((record) => ({ record, reason: 'core_pinned' as const })),
      ...workspacePinned.map((record) => ({ record, reason: 'core_pinned' as const })),
      ...userPinned.map((record) => ({ record, reason: 'core_pinned' as const })),
      ...projectOther.map((record) => ({ record, reason: 'core_priority' as const })),
      ...workspaceOther.map((record) => ({ record, reason: 'core_priority' as const })),
      ...userOther.map((record) => ({ record, reason: 'core_priority' as const })),
    ];

    const selectedByScope: Record<MemoryScope, string[]> = {
      project: [],
      workspace: [],
      user: [],
    };
    const recalled: RecalledMemorySummary[] = [];
    const memoryIds: string[] = [];

    const renderBlock = (): string => {
      const sections: string[] = [];
      if (selectedByScope.project.length > 0) {
        sections.push(`### Project Memory\n${selectedByScope.project.join('\n')}`);
      }
      if (selectedByScope.workspace.length > 0) {
        sections.push(`### Workspace & Brand Memory\n${selectedByScope.workspace.join('\n')}`);
      }
      if (selectedByScope.user.length > 0) {
        sections.push(`### Personal Preferences\n${selectedByScope.user.join('\n')}`);
      }
      return sections.join('\n\n');
    };

    for (const candidate of orderedCandidates) {
      const bullet = formatMemoryBullet(candidate.record);
      selectedByScope[candidate.record.scope].push(bullet);
      const rendered = renderBlock();
      if (rendered.length <= maxChars) {
        recalled.push({
          id: candidate.record.id,
          scope: candidate.record.scope,
          category: candidate.record.category,
          title: candidate.record.title,
          pinned: candidate.record.pinned,
          reason: candidate.reason,
        });
        memoryIds.push(candidate.record.id);
      } else {
        selectedByScope[candidate.record.scope].pop();
        if (recalled.length === 0) {
          // Ensure at least a truncated single highest-priority memory fits within maxChars.
          const headerOverhead = 40;
          const available = Math.max(40, maxChars - headerOverhead);
          const truncated = `${bullet.slice(0, available - 1)}…`;
          selectedByScope[candidate.record.scope].push(truncated);
          recalled.push({
            id: candidate.record.id,
            scope: candidate.record.scope,
            category: candidate.record.category,
            title: candidate.record.title,
            pinned: candidate.record.pinned,
            reason: candidate.reason,
          });
          memoryIds.push(candidate.record.id);
        }
        break;
      }
    }

    const promptBlock = renderBlock();
    return {
      promptBlock: promptBlock.length <= maxChars ? promptBlock : promptBlock.slice(0, maxChars),
      recalled,
      memoryIds,
    };
  }
}
