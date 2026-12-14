import type {
  MemoryCategory,
  MemoryEventRecord,
  MemoryRecord,
  MemoryScope,
  MemoryStatus,
} from '../../../shared/memory';
import { gatewayRequest } from './gatewayClient';

export const MEMORY_CHANGED_EVENT = 'motion:memory-changed';

export interface MemoryListResponse {
  readonly items: readonly MemoryRecord[];
  readonly total: number;
  readonly pendingCount: number;
  readonly limit: number;
  readonly offset: number;
}

export interface ListMemoriesParams {
  readonly scope?: MemoryScope | 'all';
  readonly projectId?: string;
  readonly category?: MemoryCategory;
  readonly status?: MemoryStatus | 'all';
  readonly pinned?: boolean;
  readonly query?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface CreateMemoryPayload {
  readonly scope: MemoryScope;
  readonly projectId?: string | null;
  readonly category: MemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly tags?: readonly string[];
  readonly linkedAssetIds?: readonly string[];
  readonly pinned?: boolean;
  readonly importance?: number;
  readonly proposeOnly?: boolean;
}

export interface UpdateMemoryPayload {
  readonly category?: MemoryCategory;
  readonly title?: string;
  readonly content?: string;
  readonly tags?: readonly string[];
  readonly linkedAssetIds?: readonly string[];
  readonly pinned?: boolean;
  readonly importance?: number;
  readonly status?: 'active' | 'disabled';
}

export interface ReviewMemoryPayload {
  readonly decision: 'approve' | 'reject';
  readonly title?: string;
  readonly content?: string;
  readonly category?: MemoryCategory;
  readonly tags?: readonly string[];
  readonly linkedAssetIds?: readonly string[];
  readonly pinned?: boolean;
  readonly importance?: number;
}

export function notifyMemoriesChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(MEMORY_CHANGED_EVENT));
  }
}

export async function listMemories(params: ListMemoriesParams = {}): Promise<MemoryListResponse> {
  const search = new URLSearchParams();
  if (params.scope) search.set('scope', params.scope);
  if (params.projectId) search.set('projectId', params.projectId);
  if (params.category) search.set('category', params.category);
  if (params.status) search.set('status', params.status);
  if (typeof params.pinned === 'boolean') search.set('pinned', String(params.pinned));
  if (params.query?.trim()) search.set('query', params.query.trim());
  if (params.limit !== undefined) search.set('limit', String(params.limit));
  if (params.offset !== undefined) search.set('offset', String(params.offset));
  const qs = search.toString();
  return gatewayRequest<MemoryListResponse>(qs ? `memories?${qs}` : 'memories');
}

export async function fetchMemoryPendingCount(): Promise<number> {
  const result = await listMemories({ scope: 'workspace', status: 'pending', limit: 1 });
  return typeof result.pendingCount === 'number' ? result.pendingCount : 0;
}

export async function getMemory(id: string): Promise<MemoryRecord> {
  const result = await gatewayRequest<{ memory: MemoryRecord }>(`memories/${encodeURIComponent(id)}`);
  return result.memory;
}

export async function createMemory(payload: CreateMemoryPayload): Promise<MemoryRecord> {
  const result = await gatewayRequest<{ memory: MemoryRecord }>('memories', 'POST', payload);
  notifyMemoriesChanged();
  return result.memory;
}

export async function updateMemory(id: string, payload: UpdateMemoryPayload): Promise<MemoryRecord> {
  const result = await gatewayRequest<{ memory: MemoryRecord }>(
    `memories/${encodeURIComponent(id)}`,
    'PATCH',
    payload,
  );
  notifyMemoriesChanged();
  return result.memory;
}

export async function deleteMemory(id: string): Promise<{ deleted: true; id: string }> {
  const result = await gatewayRequest<{ deleted: true; id: string }>(
    `memories/${encodeURIComponent(id)}`,
    'DELETE',
  );
  notifyMemoriesChanged();
  return result;
}

export async function reviewMemory(id: string, payload: ReviewMemoryPayload): Promise<MemoryRecord> {
  const result = await gatewayRequest<{ memory: MemoryRecord }>(
    `memories/${encodeURIComponent(id)}/review`,
    'POST',
    payload,
  );
  notifyMemoriesChanged();
  return result.memory;
}

export async function restoreSupersededMemory(id: string): Promise<{
  readonly memory: MemoryRecord;
  readonly supersededReplacementId?: string;
}> {
  const result = await gatewayRequest<{
    readonly memory: MemoryRecord;
    readonly supersededReplacementId?: string;
  }>(`memories/${encodeURIComponent(id)}/restore`, 'POST');
  notifyMemoriesChanged();
  return result;
}

export async function listMemoryEvents(params: {
  projectId?: string;
  runId?: string;
  limit?: number;
} = {}): Promise<readonly MemoryEventRecord[]> {
  const search = new URLSearchParams();
  if (params.projectId) search.set('projectId', params.projectId);
  if (params.runId) search.set('runId', params.runId);
  if (params.limit !== undefined) search.set('limit', String(params.limit));
  const qs = search.toString();
  const result = await gatewayRequest<{ events?: readonly MemoryEventRecord[] }>(
    qs ? `memories/events?${qs}` : 'memories/events',
  );
  return Array.isArray(result?.events) ? result.events : [];
}

export async function undoMemoryEvent(eventId: string): Promise<Record<string, unknown>> {
  const result = await gatewayRequest<Record<string, unknown>>(
    `memories/events/${encodeURIComponent(eventId)}/undo`,
    'POST',
  );
  notifyMemoriesChanged();
  return result;
}
