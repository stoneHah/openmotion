import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import type {
  AgentStreamEvent,
  AgentWorkflowMode,
  LocalAgentBridgeStatus,
  LocalAgentChatMessage,
  LocalAgentProjectHistory,
  LocalAgentProviderId,
  LocalAgentProviderStatus,
  LocalAgentTurnRequest,
} from '../../../shared/local-agent-chat.ts';
import { LOCAL_AGENT_PROVIDERS } from '../../../shared/local-agent-chat.ts';
import type { RecalledMemorySummary } from '../../../shared/memory.ts';
import type { AuthContext } from '../../contracts/auth.ts';
import { CloudError } from '../../contracts/errors.ts';
import type { MemoryExtractPayloadMap } from '../../contracts/jobs.ts';
import type { Database } from '../../db/client.ts';
import { asUpdate } from '../../db/helpers.ts';
import { projects } from '../../db/schema/projects.ts';
import type { AppConfig } from '../../infra/config.ts';
import type { Logger } from '../../infra/logger.ts';
import type { MemorySearchService } from '../memory-search-service.ts';
import type { MemoryService } from '../memory-service.ts';
import { loadProjectOrThrow, type ProjectFilesService } from '../project-files-service.ts';
import type { WorkspaceService } from '../workspace-service.ts';
import { ClaudeCliAdapter } from './claude-adapter.ts';
import { CodexCliAdapter } from './codex-adapter.ts';
import { WorkBuddyCliAdapter } from './workbuddy-adapter.ts';
import {
  buildEmbeddedAgentPrompt,
  type EmbeddedMediaCapabilities,
  type LocalAgentAdapter,
  type LocalAgentImageAttachment,
  type LocalAgentMcpConnection,
} from './types.ts';

const MAX_STORED_MESSAGE_CHARS = 7800;
const STATUS_CACHE_TTL_MS = 15_000;
const MAX_STAGED_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_CLIENT_STAGED_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CLIENT_STAGED_TOTAL_BYTES = 16 * 1024 * 1024;
const STAGEABLE_IMAGE_EXT = /\.(?:png|jpe?g|webp|gif)$/i;

export interface ClientPreparedAttachment {
  readonly projectPath: string;
  readonly mimeType: string;
  readonly base64: string;
}

export interface ClientPreparedTurn {
  readonly runId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly provider: LocalAgentProviderId;
  readonly prompt: string;
  readonly cliSessionId?: string;
  readonly mcp: LocalAgentMcpConnection;
  readonly timeoutMs: number;
  readonly attachments: readonly ClientPreparedAttachment[];
  readonly recalledMemories?: readonly RecalledMemorySummary[];
}

export interface ClientCompleteTurnInput {
  readonly runId: string;
  readonly provider: LocalAgentProviderId;
  readonly status: 'completed' | 'aborted' | 'timed_out' | 'failed';
  readonly text?: string;
  readonly cliSessionId?: string;
  readonly mcpToken?: string;
  readonly timeoutMs?: number;
  readonly useMemory?: boolean;
}

interface ActiveRun {
  readonly runId: string;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly provider: LocalAgentProviderId;
  readonly controller: AbortController;
}

export interface LocalAgentRunnerDeps {
  readonly config: Pick<
    AppConfig,
    | 'NODE_ENV'
    | 'PORT'
    | 'AUTH_MODE'
    | 'DEV_PAT'
    | 'LOCAL_AGENT_BRIDGE_ENABLED'
    | 'LOCAL_AGENT_OPERATOR_OIDC_SUB'
    | 'LOCAL_AGENT_DEFAULT_PROVIDER'
    | 'LOCAL_AGENT_TURN_TIMEOUT_MS'
  > & {
    readonly APP_PUBLIC_ORIGIN?: string;
    readonly MEMORY_ENABLED?: boolean;
    readonly MEMORY_EXTRACTION_ENABLED?: boolean;
    readonly MEMORY_RECALL_TIMEOUT_MS?: number;
    readonly NEW_API_MEMORY_MODEL?: string;
  };
  readonly db: Database;
  readonly workspace: Pick<WorkspaceService, 'listProjectConversation' | 'appendMessage'>;
  readonly files?: Pick<ProjectFilesService, 'readBinaryFile'>;
  readonly memory?: Pick<MemoryService, 'buildCoreMemoryContext' | 'recordRecalledMemories'>;
  readonly memorySearch?: Pick<MemorySearchService, 'buildRelevantMemoriesContext'>;
  readonly enqueueMemoryExtract?: (
    payload: MemoryExtractPayloadMap['extract_turn_memories'],
  ) => Promise<unknown>;
  readonly logger?: Logger;
  readonly adapters?: readonly LocalAgentAdapter[];
  readonly resolveMcpConnection?: (
    auth: AuthContext,
    options?: { projectId?: string },
  ) => Promise<{ connection: LocalAgentMcpConnection; cleanup?: () => Promise<void> }>;
  readonly issueClientMcpConnection?: (
    auth: AuthContext,
    requestOrigin?: string,
    options?: { projectId?: string },
  ) => Promise<LocalAgentMcpConnection>;
  readonly revokeClientMcpToken?: (auth: AuthContext, token: string) => Promise<void>;
  readonly inspectMediaCapabilities?: (auth: AuthContext) => Promise<EmbeddedMediaCapabilities | undefined>;
}

function readThreadsFromSourceMeta(
  sourceMeta: Record<string, unknown> | null | undefined,
): Partial<Record<LocalAgentProviderId, string>> {
  if (!sourceMeta || typeof sourceMeta !== 'object') return {};
  const raw = sourceMeta.localAgentThreads;
  if (!raw || typeof raw !== 'object') return {};
  const result: Partial<Record<LocalAgentProviderId, string>> = {};
  const record = raw as Record<string, unknown>;
  for (const provider of LOCAL_AGENT_PROVIDERS) {
    const value = record[provider];
    if (typeof value === 'string' && value.trim()) result[provider] = value.trim();
  }
  return result;
}

function readInjectedMemoryIdsFromSourceMeta(
  sourceMeta: Record<string, unknown> | null | undefined,
): Partial<Record<LocalAgentProviderId, string[]>> {
  if (!sourceMeta || typeof sourceMeta !== 'object') return {};
  const raw = sourceMeta.localAgentInjectedMemoryIds;
  if (!raw || typeof raw !== 'object') return {};
  const result: Partial<Record<LocalAgentProviderId, string[]>> = {};
  const record = raw as Record<string, unknown>;
  for (const provider of LOCAL_AGENT_PROVIDERS) {
    const value = record[provider];
    if (Array.isArray(value)) {
      const ids = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      if (ids.length > 0) result[provider] = [...new Set(ids)];
    }
  }
  return result;
}

function clampStoredMessage(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '(No text output)';
  if (trimmed.length <= MAX_STORED_MESSAGE_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_STORED_MESSAGE_CHARS - 16)}\n… (truncated)`;
}

const PREPARED_RUN_MEMORY_TTL_MS = 2 * 60 * 60_000;
const MAX_PREPARED_RUN_MEMORY_ENTRIES = 1_000;

export class LocalAgentRunnerService {
  private readonly deps: LocalAgentRunnerDeps;
  private readonly adapters: Map<LocalAgentProviderId, LocalAgentAdapter>;
  private readonly activeByProject = new Map<string, ActiveRun>();
  private readonly activeByRunId = new Map<string, ActiveRun>();
  private readonly preparedRunUseMemory = new Map<string, { useMemory: boolean; expiresAt: number }>();
  private cachedProviders: { expiresAt: number; providers: LocalAgentProviderStatus[] } | null = null;

  constructor(deps: LocalAgentRunnerDeps) {
    this.deps = deps;
    const adapterList = deps.adapters ?? [new ClaudeCliAdapter(), new CodexCliAdapter(), new WorkBuddyCliAdapter()];
    this.adapters = new Map(adapterList.map((adapter) => [adapter.id, adapter]));
  }

  isEnabled(): boolean {
    return this.deps.config.LOCAL_AGENT_BRIDGE_ENABLED && this.deps.config.NODE_ENV !== 'production';
  }

  assertEnabled(): void {
    if (!this.isEnabled()) {
      throw new CloudError(
        'FORBIDDEN',
        'Local CLI Agent bridge is disabled. Start the local backend with LOCAL_AGENT_BRIDGE_ENABLED=true.',
        { status: 403, applied: false },
      );
    }
  }

  isOperator(auth: AuthContext): boolean {
    return this.isEnabled() && this.deps.config.AUTH_MODE === auth.authMode && (auth.authMode === 'dev' ||
      Boolean(this.deps.config.LOCAL_AGENT_OPERATOR_OIDC_SUB &&
        auth.authUserId === this.deps.config.LOCAL_AGENT_OPERATOR_OIDC_SUB));
  }

  assertOperator(auth: AuthContext): void {
    this.assertEnabled();
    if (!this.isOperator(auth)) {
      throw new CloudError('FORBIDDEN', 'Local Agent access is limited to this computer\'s designated operator.', {
        status: 403, applied: false,
      });
    }
  }

  disabledStatus(): LocalAgentBridgeStatus {
    return { enabled: false, defaultProvider: this.deps.config.LOCAL_AGENT_DEFAULT_PROVIDER, providers: [] };
  }

  async getStatus(options?: { forceRefresh?: boolean }): Promise<LocalAgentBridgeStatus> {
    if (!this.isEnabled()) {
      return {
        enabled: false,
        defaultProvider: this.deps.config.LOCAL_AGENT_DEFAULT_PROVIDER,
        providers: [],
        reason:
          this.deps.config.NODE_ENV === 'production'
            ? 'Local CLI Agent bridge is unavailable in production.'
            : 'Start the local backend with LOCAL_AGENT_BRIDGE_ENABLED=true to enable embedded local Agent CLIs.',
      };
    }

    const now = Date.now();
    if (!options?.forceRefresh && this.cachedProviders && this.cachedProviders.expiresAt > now) {
      return {
        enabled: true,
        defaultProvider: this.pickDefaultProvider(this.cachedProviders.providers),
        providers: this.cachedProviders.providers,
      };
    }

    const providers = await Promise.all([...this.adapters.values()].map((adapter) => adapter.detect()));
    this.cachedProviders = { expiresAt: now + STATUS_CACHE_TTL_MS, providers };

    return {
      enabled: true,
      defaultProvider: this.pickDefaultProvider(providers),
      providers,
    };
  }

  private pickDefaultProvider(providers: readonly LocalAgentProviderStatus[]): LocalAgentProviderId {
    const preferred = this.deps.config.LOCAL_AGENT_DEFAULT_PROVIDER;
    if (providers.some((p) => p.id === preferred && p.installed)) {
      return preferred;
    }
    const firstInstalled = providers.find((p) => p.installed);
    return firstInstalled?.id ?? preferred;
  }

  async getProjectHistory(auth: AuthContext, projectId: string): Promise<LocalAgentProjectHistory> {
    this.assertOperator(auth);
    return this.loadProjectHistoryInternal(auth, projectId, true);
  }

  /**
   * Client-hosted Desktop App history read. Available to all authenticated users
   * across development, staging, and production without server-side CLI execution.
   */
  async getClientProjectHistory(auth: AuthContext, projectId: string): Promise<LocalAgentProjectHistory> {
    return this.loadProjectHistoryInternal(auth, projectId, false);
  }

  private async loadProjectHistoryInternal(
    auth: AuthContext,
    projectId: string,
    includeServerActiveRun: boolean,
  ): Promise<LocalAgentProjectHistory> {
    const project = await loadProjectOrThrow(this.deps.db, auth.workspaceId, projectId, { auth });
    const conv = await this.workspaceConversation(auth, projectId);
    const threads = readThreadsFromSourceMeta(project.sourceMeta);
    const active = includeServerActiveRun ? this.activeByProject.get(project.id) : undefined;

    const messages: LocalAgentChatMessage[] = conv.messages.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      createdAt: new Date(m.createdAt).toISOString(),
    }));

    return {
      projectId: project.id,
      sessionId: project.sessionId,
      messages,
      threads,
      activeRun:
        active && active.workspaceId === auth.workspaceId
          ? { runId: active.runId, provider: active.provider }
          : null,
    };
  }

  private async workspaceConversation(auth: AuthContext, projectId: string) {
    return this.deps.workspace.listProjectConversation(auth, projectId);
  }

  private async persistThreadId(
    auth: AuthContext,
    projectId: string,
    provider: LocalAgentProviderId,
    cliSessionId: string | null,
  ): Promise<void> {
    const project = await loadProjectOrThrow(this.deps.db, auth.workspaceId, projectId, { auth });
    const currentMeta =
      project.sourceMeta && typeof project.sourceMeta === 'object' ? { ...project.sourceMeta } : {};
    const currentThreads = readThreadsFromSourceMeta(project.sourceMeta);
    const nextThreads: Partial<Record<LocalAgentProviderId, string>> = { ...currentThreads };
    if (cliSessionId) {
      nextThreads[provider] = cliSessionId;
    } else {
      delete nextThreads[provider];
    }
    currentMeta.localAgentThreads = nextThreads;

    await this.deps.db
      .update(projects)
      .set(asUpdate(projects, { sourceMeta: currentMeta, updatedAt: new Date() }))
      .where(and(eq(projects.workspaceId, auth.workspaceId), eq(projects.id, project.id)));
  }

  async resetProjectThread(
    auth: AuthContext,
    projectId: string,
    provider?: LocalAgentProviderId,
  ): Promise<{ projectId: string; threads: Partial<Record<LocalAgentProviderId, string>> }> {
    this.assertOperator(auth);
    return this.resetProjectThreadInternal(auth, projectId, provider);
  }

  /** Client-hosted Desktop App thread reset. Available to all authenticated project writers. */
  async resetClientProjectThread(
    auth: AuthContext,
    projectId: string,
    provider?: LocalAgentProviderId,
  ): Promise<{ projectId: string; threads: Partial<Record<LocalAgentProviderId, string>> }> {
    return this.resetProjectThreadInternal(auth, projectId, provider);
  }

  private async persistInjectedMemoryIds(
    auth: AuthContext,
    projectId: string,
    provider: LocalAgentProviderId,
    memoryIds: readonly string[],
  ): Promise<void> {
    if (memoryIds.length === 0) return;
    const project = await loadProjectOrThrow(this.deps.db, auth.workspaceId, projectId, { auth });
    const currentMeta =
      project.sourceMeta && typeof project.sourceMeta === 'object' ? { ...project.sourceMeta } : {};
    const currentMap = readInjectedMemoryIdsFromSourceMeta(project.sourceMeta);
    const merged = [...new Set([...(currentMap[provider] ?? []), ...memoryIds])];
    currentMeta.localAgentInjectedMemoryIds = {
      ...currentMap,
      [provider]: merged,
    };

    await this.deps.db
      .update(projects)
      .set(asUpdate(projects, { sourceMeta: currentMeta, updatedAt: new Date() }))
      .where(and(eq(projects.workspaceId, auth.workspaceId), eq(projects.id, project.id)));
  }

  private async withRecallTimeout<T>(timeoutMs: number, task: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Memory recall timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async resolveTurnMemories(input: {
    readonly auth: AuthContext;
    readonly projectId: string;
    readonly projectSourceMeta: Record<string, unknown> | null | undefined;
    readonly provider: LocalAgentProviderId;
    readonly runId: string;
    readonly isFirstTurnInThread: boolean;
    readonly cleanPrompt: string;
    readonly useMemory: boolean | undefined;
  }): Promise<{
    readonly memoryContext?: string;
    readonly relevantMemoriesContext?: string;
    readonly recalled: readonly RecalledMemorySummary[];
  }> {
    if (input.useMemory === false) {
      return { recalled: [] };
    }

    const timeoutMs = Math.max(50, Math.floor(this.deps.config.MEMORY_RECALL_TIMEOUT_MS ?? 1500));

    if (input.isFirstTurnInThread) {
      if (!this.deps.memory) return { recalled: [] };
      try {
        const core = await this.withRecallTimeout(timeoutMs, () =>
          this.deps.memory!.buildCoreMemoryContext(input.auth, { projectId: input.projectId }),
        );
        if (!core.promptBlock || core.memoryIds.length === 0) {
          return { recalled: [] };
        }
        await Promise.all([
          this.persistInjectedMemoryIds(input.auth, input.projectId, input.provider, core.memoryIds),
          this.deps.memory.recordRecalledMemories(input.auth, {
            recalled: core.recalled,
            projectId: input.projectId,
            runId: input.runId,
          }),
        ]);
        return { memoryContext: core.promptBlock, recalled: core.recalled };
      } catch (err) {
        this.deps.logger?.warn('Failed to load or record core agent memories for first turn', {
          projectId: input.projectId,
          provider: input.provider,
          error: err instanceof Error ? err.message : String(err),
        });
        return { recalled: [] };
      }
    }

    if (!this.deps.memorySearch) {
      return { recalled: [] };
    }

    try {
      const injectedByProvider = readInjectedMemoryIdsFromSourceMeta(input.projectSourceMeta);
      const alreadyInjectedIds = injectedByProvider[input.provider] ?? [];
      const incremental = await this.withRecallTimeout(timeoutMs, () =>
        this.deps.memorySearch!.buildRelevantMemoriesContext(input.auth, {
          query: input.cleanPrompt,
          projectId: input.projectId,
          excludeIds: alreadyInjectedIds,
          limit: 5,
          maxChars: 1800,
          timeoutMs,
        }),
      );
      if (!incremental.promptBlock || incremental.memoryIds.length === 0) {
        return { recalled: [] };
      }
      const alreadySet = new Set(alreadyInjectedIds);
      const freshIds = incremental.memoryIds.filter((id) => !alreadySet.has(id));
      const freshRecalled = incremental.recalled.filter((item) => !alreadySet.has(item.id));
      if (freshIds.length === 0 || freshRecalled.length === 0) {
        return { recalled: [] };
      }

      const sideEffects: Array<Promise<unknown>> = [
        this.persistInjectedMemoryIds(input.auth, input.projectId, input.provider, freshIds),
      ];
      if (this.deps.memory) {
        sideEffects.push(
          this.deps.memory.recordRecalledMemories(input.auth, {
            recalled: freshRecalled,
            projectId: input.projectId,
            runId: input.runId,
          }),
        );
      }
      await Promise.all(sideEffects);
      return {
        relevantMemoriesContext: incremental.promptBlock,
        recalled: freshRecalled,
      };
    } catch (err) {
      this.deps.logger?.warn('Incremental memory recall skipped due to timeout or error', {
        projectId: input.projectId,
        provider: input.provider,
        timeoutMs,
        error: err instanceof Error ? err.message : String(err),
      });
      return { recalled: [] };
    }
  }

  private async resetProjectThreadInternal(
    auth: AuthContext,
    projectId: string,
    provider?: LocalAgentProviderId,
  ): Promise<{ projectId: string; threads: Partial<Record<LocalAgentProviderId, string>> }> {
    const project = await loadProjectOrThrow(this.deps.db, auth.workspaceId, projectId, { auth });
    const currentMeta =
      project.sourceMeta && typeof project.sourceMeta === 'object' ? { ...project.sourceMeta } : {};
    const nextThreads = readThreadsFromSourceMeta(project.sourceMeta);
    const nextInjectedMemoryIds = readInjectedMemoryIdsFromSourceMeta(project.sourceMeta);
    if (provider) {
      delete nextThreads[provider];
      delete nextInjectedMemoryIds[provider];
    } else {
      for (const id of LOCAL_AGENT_PROVIDERS) {
        delete nextThreads[id];
        delete nextInjectedMemoryIds[id];
      }
    }
    currentMeta.localAgentThreads = nextThreads;
    currentMeta.localAgentInjectedMemoryIds = nextInjectedMemoryIds;

    await this.deps.db
      .update(projects)
      .set(asUpdate(projects, { sourceMeta: currentMeta, updatedAt: new Date() }))
      .where(and(eq(projects.workspaceId, auth.workspaceId), eq(projects.id, project.id)));

    return { projectId: project.id, threads: nextThreads };
  }

  private resolveClientMcpBaseOrigin(requestOrigin?: string): string {
    const fallbackOrigin = this.deps.config.APP_PUBLIC_ORIGIN?.trim() || `http://127.0.0.1:${this.deps.config.PORT}`;
    if (!requestOrigin?.trim()) return fallbackOrigin;
    try {
      const configured = new URL(fallbackOrigin);
      const requested = new URL(requestOrigin.trim());
      if (requested.origin === configured.origin) return requested.origin;
      const isLoopback = (host: string) => host === '127.0.0.1' || host === 'localhost';
      if (
        requested.protocol === configured.protocol &&
        requested.port === configured.port &&
        isLoopback(requested.hostname) &&
        isLoopback(configured.hostname)
      ) {
        return requested.origin;
      }
    } catch {
      // fall through to configured public origin
    }
    return fallbackOrigin;
  }

  private async resolveClientMcp(
    auth: AuthContext,
    projectId: string,
    requestOrigin?: string,
  ): Promise<LocalAgentMcpConnection> {
    if (this.deps.issueClientMcpConnection) {
      return this.deps.issueClientMcpConnection(auth, requestOrigin, { projectId });
    }
    if (this.deps.config.AUTH_MODE === 'dev') {
      const origin = this.resolveClientMcpBaseOrigin(requestOrigin);
      return {
        mcpUrl: new URL('/mcp', origin).href,
        bearerToken: this.deps.config.DEV_PAT,
      };
    }
    if (this.deps.resolveMcpConnection) {
      const resolved = await this.deps.resolveMcpConnection(auth, { projectId });
      const origin = this.resolveClientMcpBaseOrigin(requestOrigin);
      return {
        mcpUrl: new URL('/mcp', origin).href,
        bearerToken: resolved.connection.bearerToken,
      };
    }
    throw new CloudError(
      'FORBIDDEN',
      'Client Agent bridge requires AUTH_MODE=dev or a configured MCP token issuer.',
      { status: 403, applied: false },
    );
  }

  /**
   * Prepares a turn to execute on the user's computer inside the Desktop App.
   * Persists the user message, assembles the context prompt, loads stageable
   * image attachments, and issues a short-lived non-admin user/workspace-scoped
   * MCP credential for any authenticated OIDC or dev user in any environment.
   */
  async prepareClientTurn(
    auth: AuthContext,
    projectId: string,
    request: LocalAgentTurnRequest,
    options?: { requestOrigin?: string },
  ): Promise<ClientPreparedTurn> {
    if (!LOCAL_AGENT_PROVIDERS.includes(request.provider)) {
      throw new CloudError('INVALID_ARGUMENT', `Unsupported local agent provider: ${String(request.provider)}`, {
        status: 400,
        applied: false,
      });
    }

    const cleanPrompt = request.prompt.trim();
    if (!cleanPrompt) {
      throw new CloudError('INVALID_ARGUMENT', 'Prompt cannot be empty.', { status: 400, applied: false });
    }

    const project = await loadProjectOrThrow(this.deps.db, auth.workspaceId, projectId, { auth });
    const threads = readThreadsFromSourceMeta(project.sourceMeta);
    const existingCliSessionId = threads[request.provider];
    const mode: AgentWorkflowMode = request.mode ?? 'auto';

    const attachments: ClientPreparedAttachment[] = [];
    if (this.deps.files && request.attachmentPaths && request.attachmentPaths.length > 0) {
      let totalBytes = 0;
      for (const projectPath of request.attachmentPaths.slice(0, 8)) {
        if (!STAGEABLE_IMAGE_EXT.test(projectPath)) continue;
        try {
          const loaded = await this.deps.files.readBinaryFile(
            auth,
            project.id,
            projectPath,
            MAX_CLIENT_STAGED_IMAGE_BYTES,
          );
          if (!loaded || loaded.buffer.length === 0) continue;
          if (totalBytes + loaded.buffer.length > MAX_CLIENT_STAGED_TOTAL_BYTES) break;
          totalBytes += loaded.buffer.length;
          attachments.push({
            projectPath,
            mimeType: loaded.file.mimeType || 'image/png',
            base64: loaded.buffer.toString('base64'),
          });
        } catch (err) {
          this.deps.logger?.warn('Failed to load attachment for desktop local agent turn', {
            projectId: project.id,
            projectPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    await this.deps.workspace.appendMessage(auth, project.sessionId, {
      role: 'user',
      content: clampStoredMessage(cleanPrompt),
    });

    const mcp = await this.resolveClientMcp(auth, project.id, options?.requestOrigin);

    const runId = randomUUID();
    const isFirstTurnInThread = !existingCliSessionId;
    this.recordPreparedRunMemoryPreference(runId, request.useMemory !== false);

    let mediaCapabilities: EmbeddedMediaCapabilities | undefined;
    if (isFirstTurnInThread && this.deps.inspectMediaCapabilities) {
      try {
        mediaCapabilities = await this.deps.inspectMediaCapabilities(auth);
      } catch (err) {
        this.deps.logger?.warn('Failed to inspect media capabilities for desktop local agent prompt', {
          projectId: project.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const turnMemories = await this.resolveTurnMemories({
      auth,
      projectId: project.id,
      projectSourceMeta: project.sourceMeta,
      provider: request.provider,
      runId,
      isFirstTurnInThread,
      cleanPrompt,
      useMemory: request.useMemory,
    });

    const fullPrompt = buildEmbeddedAgentPrompt({
      projectId: project.id,
      projectTitle: project.title,
      mode,
      isFirstTurnInThread,
      editorContext: request.editorContext,
      mediaCapabilities,
      ...(turnMemories.memoryContext ? { memoryContext: turnMemories.memoryContext } : {}),
      ...(turnMemories.relevantMemoriesContext
        ? { relevantMemoriesContext: turnMemories.relevantMemoriesContext }
        : {}),
      userPrompt: cleanPrompt,
    });

    return {
      runId,
      projectId: project.id,
      sessionId: project.sessionId,
      provider: request.provider,
      prompt: fullPrompt,
      ...(existingCliSessionId ? { cliSessionId: existingCliSessionId } : {}),
      mcp,
      timeoutMs: this.deps.config.LOCAL_AGENT_TURN_TIMEOUT_MS,
      attachments,
      ...(turnMemories.recalled.length > 0 ? { recalledMemories: turnMemories.recalled } : {}),
    };
  }

  /**
   * Finalizes a Desktop App local Agent turn: immediately revokes its ephemeral
   * MCP credential, persists any updated CLI thread ID, and stores the assistant
   * message in project conversation history.
   */
  async completeClientTurn(
    auth: AuthContext,
    projectId: string,
    input: ClientCompleteTurnInput,
  ): Promise<{ runId: string; projectId: string; messageId?: string; cliSessionId?: string }> {
    try {
      const project = await loadProjectOrThrow(this.deps.db, auth.workspaceId, projectId, { auth });
      const existingThreads = readThreadsFromSourceMeta(project.sourceMeta);
      const existingCliSessionId = existingThreads[input.provider];
      const nextCliSessionId = input.cliSessionId?.trim() || existingCliSessionId;

      if (nextCliSessionId && nextCliSessionId !== existingCliSessionId) {
        await this.persistThreadId(auth, project.id, input.provider, nextCliSessionId).catch((err) => {
          this.deps.logger?.warn('Failed to persist desktop local agent thread id', {
            projectId: project.id,
            provider: input.provider,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }

      const rawText = typeof input.text === 'string' ? input.text : '';
      let messageId: string | undefined;

      if (input.status === 'timed_out') {
        this.preparedRunUseMemory.delete(input.runId);
        const timeoutMs =
          typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
            ? input.timeoutMs
            : this.deps.config.LOCAL_AGENT_TURN_TIMEOUT_MS;
        const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
        if (rawText.trim()) {
          const saved = await this.deps.workspace.appendMessage(auth, project.sessionId, {
            role: 'assistant',
            content: clampStoredMessage(`${rawText.trim()}\n\n[Timed out after ${minutes} min]`),
          });
          messageId = saved.message.id;
        }
      } else if (input.status === 'aborted') {
        this.preparedRunUseMemory.delete(input.runId);
        if (rawText.trim()) {
          const saved = await this.deps.workspace.appendMessage(auth, project.sessionId, {
            role: 'assistant',
            content: clampStoredMessage(`${rawText.trim()}\n\n[Stopped]`),
          });
          messageId = saved.message.id;
        }
      } else if (input.status === 'completed') {
        const saved = await this.deps.workspace.appendMessage(auth, project.sessionId, {
          role: 'assistant',
          content: clampStoredMessage(rawText),
        });
        messageId = saved.message.id;

        const effectiveUseMemory = this.consumePreparedRunMemoryPreference(input.runId, input.useMemory);
        this.maybeEnqueueMemoryExtract(auth, {
          projectId: project.id,
          sessionId: project.sessionId,
          runId: input.runId,
          useMemory: effectiveUseMemory,
        });
      } else {
        this.preparedRunUseMemory.delete(input.runId);
      }

      return {
        runId: input.runId,
        projectId: project.id,
        ...(messageId ? { messageId } : {}),
        ...(nextCliSessionId ? { cliSessionId: nextCliSessionId } : {}),
      };
    } finally {
      if (input.mcpToken && this.deps.revokeClientMcpToken) {
        await this.deps.revokeClientMcpToken(auth, input.mcpToken).catch(() => {});
      }
    }
  }

  abortRun(auth: AuthContext, runId: string): boolean {
    this.assertOperator(auth);
    this.assertEnabled();
    const active = this.activeByRunId.get(runId);
    if (!active || active.workspaceId !== auth.workspaceId) return false;
    active.controller.abort();
    return true;
  }

  isProjectRunning(projectId: string): boolean {
    return this.activeByProject.has(projectId);
  }

  abortAll(): void {
    for (const active of this.activeByRunId.values()) {
      active.controller.abort();
    }
  }

  private recordPreparedRunMemoryPreference(runId: string, useMemory: boolean): void {
    const now = Date.now();
    if (this.preparedRunUseMemory.size >= MAX_PREPARED_RUN_MEMORY_ENTRIES) {
      for (const [key, entry] of this.preparedRunUseMemory) {
        if (entry.expiresAt <= now || this.preparedRunUseMemory.size >= MAX_PREPARED_RUN_MEMORY_ENTRIES) {
          this.preparedRunUseMemory.delete(key);
        }
      }
    }
    this.preparedRunUseMemory.set(runId, {
      useMemory,
      expiresAt: now + PREPARED_RUN_MEMORY_TTL_MS,
    });
  }

  private consumePreparedRunMemoryPreference(runId: string, explicitOverride?: boolean): boolean {
    const entry = this.preparedRunUseMemory.get(runId);
    this.preparedRunUseMemory.delete(runId);
    if (explicitOverride !== undefined) return explicitOverride;
    if (entry && entry.expiresAt > Date.now()) return entry.useMemory;
    return true;
  }

  private maybeEnqueueMemoryExtract(
    auth: AuthContext,
    input: {
      readonly projectId: string;
      readonly sessionId: string;
      readonly runId: string;
      readonly useMemory: boolean;
    },
  ): void {
    if (!input.useMemory) return;
    if (!this.deps.enqueueMemoryExtract) return;
    if (this.deps.config.MEMORY_ENABLED === false) return;
    if (this.deps.config.MEMORY_EXTRACTION_ENABLED === false) return;
    if (!this.deps.config.NEW_API_MEMORY_MODEL?.trim()) return;

    void this.deps
      .enqueueMemoryExtract({
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        userRole: auth.role,
        projectId: input.projectId,
        sessionId: input.sessionId,
        runId: input.runId,
      })
      .catch((err) => {
        this.deps.logger?.warn('Non-blocking memory extraction enqueue failed', {
          projectId: input.projectId,
          runId: input.runId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private async resolveMcp(auth: AuthContext, projectId: string): Promise<{
    connection: LocalAgentMcpConnection;
    cleanup?: () => Promise<void>;
  }> {
    if (this.deps.resolveMcpConnection) {
      return this.deps.resolveMcpConnection(auth, { projectId });
    }
    if (this.deps.config.AUTH_MODE === 'dev') {
      return {
        connection: {
          mcpUrl: `http://127.0.0.1:${this.deps.config.PORT}/mcp`,
          bearerToken: this.deps.config.DEV_PAT,
        },
      };
    }
    throw new CloudError(
      'FORBIDDEN',
      'Local CLI Agent bridge requires AUTH_MODE=dev or a configured MCP token resolver.',
      { status: 403, applied: false },
    );
  }

  async runTurn(
    auth: AuthContext,
    projectId: string,
    request: LocalAgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    externalSignal?: AbortSignal,
  ): Promise<void> {
    this.assertOperator(auth);

    const adapter = this.adapters.get(request.provider);
    if (!adapter) {
      throw new CloudError('INVALID_ARGUMENT', `Unsupported local agent provider: ${String(request.provider)}`, {
        status: 400,
        applied: false,
      });
    }

    const cleanPrompt = request.prompt.trim();
    if (!cleanPrompt) {
      throw new CloudError('INVALID_ARGUMENT', 'Prompt cannot be empty.', { status: 400, applied: false });
    }

    const project = await loadProjectOrThrow(this.deps.db, auth.workspaceId, projectId, { auth });

    if (this.activeByProject.has(project.id)) {
      throw new CloudError(
        'REQUEST_ID_CONFLICT',
        'An agent turn is already running for this project. Wait for it to finish or abort it first.',
        { status: 409, applied: false },
      );
    }

    const runId = randomUUID();
    const controller = new AbortController();
    const activeRun: ActiveRun = {
      runId,
      projectId: project.id,
      workspaceId: auth.workspaceId,
      provider: adapter.id,
      controller,
    };

    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    this.activeByProject.set(project.id, activeRun);
    this.activeByRunId.set(runId, activeRun);

    let mcpCleanup: (() => Promise<void>) | undefined;
    let stagedAttachmentsDir: string | null = null;

    try {
      const threads = readThreadsFromSourceMeta(project.sourceMeta);
      const existingCliSessionId = threads[adapter.id];
      const mode: AgentWorkflowMode = request.mode ?? 'auto';

      // Stage uploaded image attachments from project CAS into an isolated temp directory
      // so multimodal local CLIs (Codex `-i`, Claude `Read` + `--add-dir`) can inspect pixels directly.
      const stagedImages: LocalAgentImageAttachment[] = [];
      if (this.deps.files && request.attachmentPaths && request.attachmentPaths.length > 0) {
        for (const projectPath of request.attachmentPaths.slice(0, 8)) {
          if (!STAGEABLE_IMAGE_EXT.test(projectPath)) continue;
          try {
            const loaded = await this.deps.files.readBinaryFile(
              auth,
              project.id,
              projectPath,
              MAX_STAGED_IMAGE_BYTES,
            );
            if (!loaded || loaded.buffer.length === 0) continue;
            if (!stagedAttachmentsDir) {
              stagedAttachmentsDir = await mkdtemp(path.join(os.tmpdir(), 'openmotion-agent-attachments-'));
            }
            const safeBase = path.basename(projectPath).replace(/[^a-zA-Z0-9._-]/g, '_') || 'image.png';
            const localPath = path.join(stagedAttachmentsDir, `${String(stagedImages.length + 1).padStart(2, '0')}-${safeBase}`);
            await writeFile(localPath, loaded.buffer, { mode: 0o600 });
            stagedImages.push({
              projectPath,
              localPath,
              mimeType: loaded.file.mimeType || 'image/png',
            });
          } catch (err) {
            this.deps.logger?.warn('Failed to stage local agent image attachment', {
              projectId: project.id,
              projectPath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      // Persist user message before launching CLI so reload preserves history.
      await this.deps.workspace.appendMessage(auth, project.sessionId, {
        role: 'user',
        content: clampStoredMessage(cleanPrompt),
      });

      const resolvedMcp = await this.resolveMcp(auth, project.id);
      mcpCleanup = resolvedMcp.cleanup;

      const cwd = path.join(os.tmpdir(), 'openmotion-local-agent-cwd', project.id);
      await mkdir(cwd, { recursive: true });

      const isFirstTurnInThread = !existingCliSessionId;

      let mediaCapabilities: EmbeddedMediaCapabilities | undefined;
      if (isFirstTurnInThread && this.deps.inspectMediaCapabilities) {
        try {
          mediaCapabilities = await this.deps.inspectMediaCapabilities(auth);
        } catch (err) {
          this.deps.logger?.warn('Failed to inspect media capabilities for local agent prompt', {
            projectId: project.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const turnMemories = await this.resolveTurnMemories({
        auth,
        projectId: project.id,
        projectSourceMeta: project.sourceMeta,
        provider: adapter.id,
        runId,
        isFirstTurnInThread,
        cleanPrompt,
        useMemory: request.useMemory,
      });

      const fullPrompt = buildEmbeddedAgentPrompt({
        projectId: project.id,
        projectTitle: project.title,
        mode,
        isFirstTurnInThread,
        editorContext: request.editorContext,
        mediaCapabilities,
        ...(turnMemories.memoryContext ? { memoryContext: turnMemories.memoryContext } : {}),
        ...(turnMemories.relevantMemoriesContext
          ? { relevantMemoriesContext: turnMemories.relevantMemoriesContext }
          : {}),
        userPrompt: cleanPrompt,
      });

      onEvent({
        type: 'run_started',
        runId,
        sessionId: project.sessionId,
        provider: adapter.id,
        cliSessionId: existingCliSessionId,
        ...(turnMemories.recalled.length > 0 ? { recalledMemories: turnMemories.recalled } : {}),
      });

      if (turnMemories.recalled.length > 0) {
        onEvent({
          type: 'memory_recalled',
          runId,
          memories: turnMemories.recalled,
        });
      }

      const outcome = await adapter.runTurn({
        runId,
        prompt: fullPrompt,
        cwd,
        mcp: resolvedMcp.connection,
        cliSessionId: existingCliSessionId,
        model: request.model,
        effort: request.effort,
        ...(stagedImages.length > 0 ? { imageFiles: stagedImages } : {}),
        signal: controller.signal,
        timeoutMs: this.deps.config.LOCAL_AGENT_TURN_TIMEOUT_MS,
        onEvent,
      });

      if (outcome.cliSessionId && outcome.cliSessionId !== existingCliSessionId) {
        await this.persistThreadId(auth, project.id, adapter.id, outcome.cliSessionId).catch((err) => {
          this.deps.logger?.warn('Failed to persist local agent thread id', {
            projectId: project.id,
            provider: adapter.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }

      if (outcome.timedOut) {
        const minutes = Math.max(1, Math.round(this.deps.config.LOCAL_AGENT_TURN_TIMEOUT_MS / 60_000));
        const timeoutMessage = `Agent turn timed out after ${minutes} min. Progress and CLI session were saved — send "continue" to resume.`;
        if (outcome.text.trim()) {
          await this.deps.workspace
            .appendMessage(auth, project.sessionId, {
              role: 'assistant',
              content: clampStoredMessage(`${outcome.text.trim()}\n\n[Timed out after ${minutes} min]`),
            })
            .catch(() => {});
        }
        onEvent({
          type: 'run_failed',
          runId,
          code: 'LOCAL_AGENT_TIMEOUT',
          error: timeoutMessage,
        });
        return;
      }

      if (outcome.aborted) {
        if (outcome.text.trim()) {
          await this.deps.workspace
            .appendMessage(auth, project.sessionId, {
              role: 'assistant',
              content: clampStoredMessage(`${outcome.text.trim()}\n\n[Stopped]`),
            })
            .catch(() => {});
        }
        onEvent({ type: 'run_aborted', runId });
        return;
      }

      const savedAssistant = await this.deps.workspace.appendMessage(auth, project.sessionId, {
        role: 'assistant',
        content: clampStoredMessage(outcome.text),
      });

      onEvent({
        type: 'run_completed',
        runId,
        cliSessionId: outcome.cliSessionId ?? existingCliSessionId,
        messageId: savedAssistant.message.id,
        text: outcome.text,
      });

      this.maybeEnqueueMemoryExtract(auth, {
        projectId: project.id,
        sessionId: project.sessionId,
        runId,
        useMemory: request.useMemory !== false,
      });
    } catch (error) {
      const code = error instanceof CloudError ? error.code : 'LOCAL_AGENT_ERROR';
      const message = error instanceof Error ? error.message : String(error);
      this.deps.logger?.warn('Local agent turn failed', {
        runId,
        projectId: project.id,
        provider: adapter.id,
        code,
        error: message,
      });
      onEvent({
        type: 'run_failed',
        runId,
        code,
        error: message,
      });
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      this.activeByProject.delete(project.id);
      this.activeByRunId.delete(runId);
      if (mcpCleanup) {
        await mcpCleanup().catch(() => {});
      }
      if (stagedAttachmentsDir) {
        await rm(stagedAttachmentsDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
