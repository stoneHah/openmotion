import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentStreamEvent,
  LocalAgentActiveRunSnapshot,
  LocalAgentBridgeStatus,
  LocalAgentProviderId,
  LocalAgentProviderStatus,
  LocalAgentToolStep,
  WorkBuddySignInStatus,
} from '../../shared/local-agent-chat.ts';
import { ClaudeCliAdapter } from './claude-adapter.ts';
import { CodexCliAdapter } from './codex-adapter.ts';
import type {
  LocalAgentAdapter,
  LocalAgentImageAttachment,
  LocalAgentMcpConnection,
} from './types.ts';
import { WorkBuddyCliAdapter } from './workbuddy-adapter.ts';
import { WorkBuddySignInError, WorkBuddySignInService } from './workbuddy-sign-in.ts';

const STATUS_CACHE_TTL_MS = 30_000;
const DEFAULT_TURN_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_STAGED_IMAGE_BYTES = 10 * 1024 * 1024;
const STAGEABLE_IMAGE_EXT = /\.(?:png|jpe?g|webp|gif)$/i;
const DESKTOP_WORKBUDDY_OWNER = 'desktop-host';
const MAX_SNAPSHOT_TEXT_CHARS = 200_000;
const MAX_SNAPSHOT_TOOL_STEPS = 200;

export type LocalAgentHostErrorCode =
  | 'INVALID_PARAMS'
  | 'CONFLICT'
  | 'NOT_FOUND'
  | 'EXEC_FAILED'
  | 'UNSUPPORTED'
  | 'INTERNAL_ERROR';

export class LocalAgentHostError extends Error {
  readonly code: LocalAgentHostErrorCode;

  constructor(code: LocalAgentHostErrorCode, message: string) {
    super(message);
    this.name = 'LocalAgentHostError';
    this.code = code;
  }
}

export interface DesktopLocalAgentStagedAttachment {
  readonly projectPath: string;
  readonly mimeType: string;
  readonly base64: string;
}

export interface DesktopLocalAgentStartTurnInput {
  readonly runId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly provider: LocalAgentProviderId;
  readonly prompt: string;
  readonly mcp: LocalAgentMcpConnection;
  readonly cliSessionId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly timeoutMs?: number;
  readonly attachments?: readonly DesktopLocalAgentStagedAttachment[];
}

export interface DesktopLocalAgentTurnOutcome {
  readonly status: 'completed' | 'aborted' | 'timed_out' | 'failed';
  readonly text: string;
  readonly thinking: string;
  readonly cliSessionId?: string;
  readonly code?: string;
  readonly error?: string;
}

export interface DesktopLocalAgentEventPayload {
  readonly runId: string;
  readonly projectId: string;
  readonly event?: AgentStreamEvent;
  readonly outcome?: DesktopLocalAgentTurnOutcome;
}

export interface DesktopLocalAgentHostOptions {
  readonly defaultProvider?: LocalAgentProviderId;
  readonly defaultTimeoutMs?: number;
  readonly adapters?: readonly LocalAgentAdapter[];
  readonly workBuddySignIn?: WorkBuddySignInService;
  readonly getWorkBuddyCustomCliPath?: () => string | undefined;
  readonly logger?: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

interface ActiveHostRun {
  readonly runId: string;
  readonly projectId: string;
  readonly provider: LocalAgentProviderId;
  readonly startedAt: string;
  readonly controller: AbortController;
  text: string;
  thinking: string;
  toolSteps: LocalAgentToolStep[];
}

function appendBounded(current: string, delta: string): string {
  if (!delta || current.length >= MAX_SNAPSHOT_TEXT_CHARS) return current;
  const remaining = MAX_SNAPSHOT_TEXT_CHARS - current.length;
  return delta.length <= remaining ? current + delta : current + delta.slice(0, remaining);
}

function recordActiveRunEvent(active: ActiveHostRun, event: AgentStreamEvent): void {
  switch (event.type) {
    case 'text_delta':
      active.text = appendBounded(active.text, event.delta);
      break;
    case 'thinking_delta':
      active.thinking = appendBounded(active.thinking, event.delta);
      break;
    case 'tool_call': {
      const idx = active.toolSteps.findIndex(step => step.callId === event.callId);
      if (idx >= 0) {
        const existing = active.toolSteps[idx];
        if (event.inputPreview && existing.inputPreview !== event.inputPreview) {
          active.toolSteps[idx] = { ...existing, inputPreview: event.inputPreview };
        }
      } else if (active.toolSteps.length < MAX_SNAPSHOT_TOOL_STEPS) {
        active.toolSteps.push({
          callId: event.callId,
          name: event.name,
          status: 'running',
          inputPreview: event.inputPreview,
          startedAt: Date.now(),
        });
      }
      break;
    }
    case 'tool_result': {
      const idx = active.toolSteps.findIndex(step => step.callId === event.callId);
      if (idx >= 0) {
        active.toolSteps[idx] = {
          ...active.toolSteps[idx],
          status: event.ok ? 'done' : 'error',
          summary: event.summary,
          finishedAt: Date.now(),
        };
      } else if (active.toolSteps.length < MAX_SNAPSHOT_TOOL_STEPS) {
        const now = Date.now();
        active.toolSteps.push({
          callId: event.callId,
          name: event.name,
          status: event.ok ? 'done' : 'error',
          summary: event.summary,
          startedAt: now,
          finishedAt: now,
        });
      }
      break;
    }
    default:
      break;
  }
}

function sanitizeBearerLeak(message: string, bearerToken: string): string {
  if (!bearerToken) return message;
  return message.split(bearerToken).join('[REDACTED]');
}

/**
 * Pure-Node local Agent host runtime intended for the Electron Desktop App
 * main process. Executes locally installed CLIs (Claude Code, Codex, WorkBuddy)
 * on the user's computer and connects to the self-hosted backend over MCP/HTTPS.
 */
export class DesktopLocalAgentHost {
  private readonly defaultProvider: LocalAgentProviderId;
  private readonly defaultTimeoutMs: number;
  private readonly adapters: Map<LocalAgentProviderId, LocalAgentAdapter>;
  private readonly workBuddySignIn: WorkBuddySignInService;
  private readonly logger?: { warn: (msg: string, meta?: Record<string, unknown>) => void };
  private readonly activeByProject = new Map<string, ActiveHostRun>();
  private readonly activeByRunId = new Map<string, ActiveHostRun>();
  private cachedProviders: { expiresAt: number; providers: LocalAgentProviderStatus[] } | null = null;

  constructor(options: DesktopLocalAgentHostOptions = {}) {
    this.defaultProvider = options.defaultProvider ?? 'claude';
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    const adapterList = options.adapters ?? [
      new ClaudeCliAdapter(),
      new CodexCliAdapter(),
      new WorkBuddyCliAdapter(process.env, {
        getCustomCliPath: options.getWorkBuddyCustomCliPath,
      }),
    ];
    this.adapters = new Map(adapterList.map(adapter => [adapter.id, adapter]));
    this.workBuddySignIn = options.workBuddySignIn ?? new WorkBuddySignInService();
    this.logger = options.logger;
  }

  async getStatus(options?: { forceRefresh?: boolean }): Promise<LocalAgentBridgeStatus> {
    const now = Date.now();
    if (!options?.forceRefresh && this.cachedProviders && this.cachedProviders.expiresAt > now) {
      return {
        enabled: true,
        defaultProvider: this.pickDefaultProvider(this.cachedProviders.providers),
        providers: this.cachedProviders.providers,
      };
    }

    const providers = await Promise.all([...this.adapters.values()].map(adapter => adapter.detect()));
    this.cachedProviders = { expiresAt: now + STATUS_CACHE_TTL_MS, providers };

    return {
      enabled: true,
      defaultProvider: this.pickDefaultProvider(providers),
      providers,
    };
  }

  private pickDefaultProvider(providers: readonly LocalAgentProviderStatus[]): LocalAgentProviderId {
    if (providers.some(p => p.id === this.defaultProvider && p.installed)) {
      return this.defaultProvider;
    }
    const firstInstalled = providers.find(p => p.installed);
    return firstInstalled?.id ?? this.defaultProvider;
  }

  getActiveRun(projectId: string): LocalAgentActiveRunSnapshot | null {
    const active = this.activeByProject.get(projectId);
    if (!active) return null;
    return {
      runId: active.runId,
      provider: active.provider,
      startedAt: active.startedAt,
      text: active.text,
      thinking: active.thinking,
      toolSteps: active.toolSteps.map(step => ({ ...step })),
    };
  }

  startTurn(
    input: DesktopLocalAgentStartTurnInput,
    emit: (payload: DesktopLocalAgentEventPayload) => void,
  ): { runId: string; started: true } {
    const adapter = this.adapters.get(input.provider);
    if (!adapter) {
      throw new LocalAgentHostError(
        'INVALID_PARAMS',
        `Unsupported local agent provider: ${String(input.provider)}`,
      );
    }

    const cleanPrompt = input.prompt.trim();
    if (!cleanPrompt) {
      throw new LocalAgentHostError('INVALID_PARAMS', 'Prompt cannot be empty.');
    }

    if (this.activeByProject.has(input.projectId)) {
      throw new LocalAgentHostError(
        'CONFLICT',
        'An agent turn is already running for this project. Wait for it to finish or abort it first.',
      );
    }

    if (this.activeByRunId.has(input.runId)) {
      throw new LocalAgentHostError('CONFLICT', `Run "${input.runId}" is already active.`);
    }

    const controller = new AbortController();
    const activeRun: ActiveHostRun = {
      runId: input.runId,
      projectId: input.projectId,
      provider: adapter.id,
      startedAt: new Date().toISOString(),
      controller,
      text: '',
      thinking: '',
      toolSteps: [],
    };

    this.activeByProject.set(input.projectId, activeRun);
    this.activeByRunId.set(input.runId, activeRun);

    void this.executeTurnInBackground(adapter, input, cleanPrompt, activeRun, emit);

    return { runId: input.runId, started: true };
  }

  private async executeTurnInBackground(
    adapter: LocalAgentAdapter,
    input: DesktopLocalAgentStartTurnInput,
    cleanPrompt: string,
    activeRun: ActiveHostRun,
    emit: (payload: DesktopLocalAgentEventPayload) => void,
  ): Promise<void> {
    const { controller } = activeRun;
    let stagedAttachmentsDir: string | null = null;
    const timeoutMs =
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs >= 5_000
        ? Math.min(input.timeoutMs, 3_600_000)
        : this.defaultTimeoutMs;

    try {
      const stagedImages: LocalAgentImageAttachment[] = [];
      if (input.attachments && input.attachments.length > 0) {
        for (const attachment of input.attachments.slice(0, 8)) {
          if (!STAGEABLE_IMAGE_EXT.test(attachment.projectPath)) continue;
          try {
            const buffer = Buffer.from(attachment.base64, 'base64');
            if (buffer.length === 0 || buffer.length > MAX_STAGED_IMAGE_BYTES) continue;
            if (!stagedAttachmentsDir) {
              stagedAttachmentsDir = await mkdtemp(
                path.join(os.tmpdir(), 'openmotion-agent-attachments-'),
              );
            }
            const safeBase =
              path.basename(attachment.projectPath).replace(/[^a-zA-Z0-9._-]/g, '_') || 'image.png';
            const localPath = path.join(
              stagedAttachmentsDir,
              `${String(stagedImages.length + 1).padStart(2, '0')}-${safeBase}`,
            );
            await writeFile(localPath, buffer, { mode: 0o600 });
            stagedImages.push({
              projectPath: attachment.projectPath,
              localPath,
              mimeType: attachment.mimeType || 'image/png',
            });
          } catch (err) {
            this.logger?.warn('Failed to stage desktop local agent image attachment', {
              projectId: input.projectId,
              projectPath: attachment.projectPath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      const safeProjectDir = input.projectId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'project';
      const cwd = path.join(os.tmpdir(), 'openmotion-local-agent-cwd', safeProjectDir);
      await mkdir(cwd, { recursive: true });

      if (controller.signal.aborted) {
        emit({
          runId: input.runId,
          projectId: input.projectId,
          outcome: {
            status: 'aborted',
            text: '',
            thinking: '',
            ...(input.cliSessionId ? { cliSessionId: input.cliSessionId } : {}),
          },
        });
        return;
      }

      emit({
        runId: input.runId,
        projectId: input.projectId,
        event: {
          type: 'run_started',
          runId: input.runId,
          sessionId: input.sessionId,
          provider: adapter.id,
          ...(input.cliSessionId ? { cliSessionId: input.cliSessionId } : {}),
        },
      });

      const outcome = await adapter.runTurn({
        runId: input.runId,
        prompt: cleanPrompt,
        cwd,
        mcp: input.mcp,
        cliSessionId: input.cliSessionId,
        model: input.model,
        effort: input.effort,
        ...(stagedImages.length > 0 ? { imageFiles: stagedImages } : {}),
        signal: controller.signal,
        timeoutMs,
        onEvent: event => {
          recordActiveRunEvent(activeRun, event);
          emit({
            runId: input.runId,
            projectId: input.projectId,
            event,
          });
        },
      });

      const resolvedSessionId = outcome.cliSessionId ?? input.cliSessionId;

      if (outcome.timedOut) {
        const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
        emit({
          runId: input.runId,
          projectId: input.projectId,
          outcome: {
            status: 'timed_out',
            text: outcome.text,
            thinking: outcome.thinking,
            ...(resolvedSessionId ? { cliSessionId: resolvedSessionId } : {}),
            code: 'LOCAL_AGENT_TIMEOUT',
            error: `Agent turn timed out after ${minutes} min. Progress and CLI session were saved — send "continue" to resume.`,
          },
        });
        return;
      }

      if (outcome.aborted) {
        emit({
          runId: input.runId,
          projectId: input.projectId,
          outcome: {
            status: 'aborted',
            text: outcome.text,
            thinking: outcome.thinking,
            ...(resolvedSessionId ? { cliSessionId: resolvedSessionId } : {}),
          },
        });
        return;
      }

      emit({
        runId: input.runId,
        projectId: input.projectId,
        outcome: {
          status: 'completed',
          text: outcome.text,
          thinking: outcome.thinking,
          ...(resolvedSessionId ? { cliSessionId: resolvedSessionId } : {}),
        },
      });
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMessage = sanitizeBearerLeak(rawMessage, input.mcp.bearerToken);
      this.logger?.warn('Desktop local agent turn failed', {
        runId: input.runId,
        projectId: input.projectId,
        provider: adapter.id,
        error: safeMessage,
      });
      emit({
        runId: input.runId,
        projectId: input.projectId,
        outcome: {
          status: 'failed',
          text: '',
          thinking: '',
          ...(input.cliSessionId ? { cliSessionId: input.cliSessionId } : {}),
          code: 'LOCAL_AGENT_ERROR',
          error: safeMessage,
        },
      });
    } finally {
      this.activeByProject.delete(input.projectId);
      this.activeByRunId.delete(input.runId);
      if (stagedAttachmentsDir) {
        await rm(stagedAttachmentsDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  abortRun(runId: string): boolean {
    const active = this.activeByRunId.get(runId);
    if (!active) return false;
    active.controller.abort();
    return true;
  }

  abortAll(): void {
    for (const active of this.activeByRunId.values()) {
      active.controller.abort();
    }
  }

  getWorkBuddySignIn(owner = DESKTOP_WORKBUDDY_OWNER): WorkBuddySignInStatus | null {
    return this.workBuddySignIn.current(owner);
  }

  async startWorkBuddySignIn(owner = DESKTOP_WORKBUDDY_OWNER): Promise<WorkBuddySignInStatus> {
    const status = await this.getStatus({ forceRefresh: true });
    const provider = status.providers.find(item => item.id === 'workbuddy');
    if (!provider?.installed || provider.setupRequired) {
      throw new LocalAgentHostError(
        'INVALID_PARAMS',
        'Install and open WorkBuddy on this computer, then refresh its status.',
      );
    }
    try {
      return await this.workBuddySignIn.start(owner);
    } catch (error) {
      throw mapSignInError(error);
    }
  }

  async cancelWorkBuddySignIn(id: string, owner = DESKTOP_WORKBUDDY_OWNER): Promise<WorkBuddySignInStatus> {
    try {
      return await this.workBuddySignIn.cancel(owner, id);
    } catch (error) {
      throw mapSignInError(error);
    }
  }
}

function mapSignInError(error: unknown): LocalAgentHostError {
  if (error instanceof LocalAgentHostError) return error;
  if (error instanceof WorkBuddySignInError) {
    if (error.code === 'CONFLICT') return new LocalAgentHostError('CONFLICT', error.message);
    if (error.code === 'NOT_FOUND') return new LocalAgentHostError('NOT_FOUND', error.message);
    return new LocalAgentHostError('EXEC_FAILED', error.message);
  }
  return new LocalAgentHostError(
    'INTERNAL_ERROR',
    error instanceof Error ? error.message : String(error),
  );
}
