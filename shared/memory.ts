export const MEMORY_SCOPES = ['workspace', 'user', 'project'] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export const MEMORY_CATEGORIES = [
  'brand',
  'product',
  'preference',
  'pitfall',
  'project_decision',
] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const MEMORY_STATUSES = [
  'active',
  'pending',
  'disabled',
  'superseded',
  'rejected',
] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_SOURCES = ['manual', 'agent_tool', 'auto_extract'] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

export const MEMORY_EVENT_TYPES = [
  'recalled',
  'created',
  'proposed',
  'updated',
  'superseded',
  'approved',
  'rejected',
  'disabled',
  'deleted',
] as const;
export type MemoryEventType = (typeof MEMORY_EVENT_TYPES)[number];

export const MAX_MEMORY_TITLE_CHARS = 160;
export const MAX_MEMORY_CONTENT_CHARS = 2000;
export const MAX_MEMORY_TAGS = 12;
export const MAX_MEMORY_TAG_CHARS = 40;
export const MAX_MEMORY_LINKED_ASSETS = 5;

export const MEMORY_SCOPE_SOFT_LIMITS: Readonly<Record<MemoryScope, number>> = {
  workspace: 200,
  user: 200,
  project: 100,
};

export interface MemoryLinkedAsset {
  readonly assetId: string;
  readonly versionId: string | null;
  readonly name: string;
  readonly modality: 'image' | 'video' | 'audio';
  readonly missing?: boolean;
}

export interface MemoryReplacementPreview {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly category: MemoryCategory;
  readonly tags: readonly string[];
}

export interface MemoryProposalMeta {
  readonly sourceProjectId?: string | null;
  readonly sourceProjectTitle?: string | null;
  readonly reason?: string | null;
  readonly replacesMemory?: MemoryReplacementPreview | null;
}

export interface MemoryRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly scope: MemoryScope;
  readonly ownerUserId: string | null;
  readonly projectId: string | null;
  readonly category: MemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly linkedAssetIds: readonly string[];
  readonly linkedAssets?: readonly MemoryLinkedAsset[];
  readonly pinned: boolean;
  readonly importance: number; // 1..5
  readonly status: MemoryStatus;
  readonly source: MemorySource;
  readonly sourceRunId: string | null;
  readonly confidence: number | null;
  readonly supersededById: string | null;
  readonly supersededByTitle?: string | null;
  readonly createdByUserId: string | null;
  readonly createdByName?: string | null;
  readonly approvedByUserId: string | null;
  readonly approvedAt: string | null;
  readonly proposalMeta?: MemoryProposalMeta | null;
  readonly lastUsedAt: string | null;
  readonly useCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MemoryEventRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly memoryId: string | null;
  readonly projectId: string | null;
  readonly runId: string | null;
  readonly actorUserId: string | null;
  readonly eventType: MemoryEventType;
  readonly summary: Record<string, unknown>;
  readonly createdAt: string;
}

export interface RecalledMemorySummary {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly category: MemoryCategory;
  readonly title: string;
  readonly pinned: boolean;
  readonly reason: 'core_pinned' | 'core_priority' | 'semantic_match';
}

export function isMemoryScope(value: unknown): value is MemoryScope {
  return typeof value === 'string' && (MEMORY_SCOPES as readonly string[]).includes(value);
}

export function isMemoryCategory(value: unknown): value is MemoryCategory {
  return typeof value === 'string' && (MEMORY_CATEGORIES as readonly string[]).includes(value);
}

export function isMemoryStatus(value: unknown): value is MemoryStatus {
  return typeof value === 'string' && (MEMORY_STATUSES as readonly string[]).includes(value);
}
