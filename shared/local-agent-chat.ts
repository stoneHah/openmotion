import type { MemoryEventRecord, RecalledMemorySummary } from './memory.ts';

export const LOCAL_AGENT_PROVIDERS = ['claude', 'codex', 'workbuddy'] as const;
export type LocalAgentProviderId = (typeof LOCAL_AGENT_PROVIDERS)[number];

export const AGENT_WORKFLOW_MODES = ['auto', 'director', 'edit', 'template'] as const;
export type AgentWorkflowMode = (typeof AGENT_WORKFLOW_MODES)[number];

export interface LocalAgentModelOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface LocalAgentProviderStatus {
  readonly id: LocalAgentProviderId;
  readonly label: string;
  readonly bin: string;
  readonly installed: boolean;
  readonly resolvedPath?: string;
  readonly version?: string;
  readonly defaultModel?: string;
  readonly models: readonly LocalAgentModelOption[];
  readonly authorization?: 'required' | 'connected' | 'expired';
  readonly setupRequired?: boolean;
  readonly customLocation?: boolean;
  readonly error?: string;
}

export interface WorkBuddySignInStatus {
  readonly id: string;
  readonly status: 'pending' | 'connected' | 'cancelled' | 'expired' | 'failed';
  readonly url: string;
  readonly expiresAt: number;
}

export interface LocalAgentBridgeStatus {
  readonly enabled: boolean;
  readonly defaultProvider: LocalAgentProviderId;
  readonly providers: readonly LocalAgentProviderStatus[];
  readonly reason?: string;
}

export interface LocalAgentEditorContext {
  readonly compositionPath?: string;
  readonly currentTime?: number;
  readonly selectedElementIds?: readonly string[];
  readonly selectedSummary?: string;
}

export interface LocalAgentTurnRequest {
  readonly provider: LocalAgentProviderId;
  readonly mode?: AgentWorkflowMode;
  readonly prompt: string;
  readonly model?: string;
  readonly effort?: string;
  readonly editorContext?: LocalAgentEditorContext;
  readonly attachmentPaths?: readonly string[];
  readonly useMemory?: boolean;
}

export interface LocalAgentToolStep {
  readonly callId: string;
  readonly name: string;
  readonly status: 'running' | 'done' | 'error';
  readonly inputPreview?: string;
  readonly summary?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

export interface LocalAgentChatMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAt: string;
  readonly provider?: LocalAgentProviderId;
  readonly mode?: AgentWorkflowMode;
  readonly runId?: string;
  readonly thinking?: string;
  readonly toolSteps?: readonly LocalAgentToolStep[];
  readonly recalledMemories?: readonly RecalledMemorySummary[];
  readonly memoryEvents?: readonly MemoryEventRecord[];
  readonly aborted?: boolean;
  readonly error?: string;
}

export interface LocalAgentActiveRunSnapshot {
  readonly runId: string;
  readonly provider: LocalAgentProviderId;
  readonly startedAt?: string;
  readonly text?: string;
  readonly thinking?: string;
  readonly toolSteps?: readonly LocalAgentToolStep[];
}

export interface LocalAgentProjectHistory {
  readonly projectId: string;
  readonly sessionId: string;
  readonly messages: readonly LocalAgentChatMessage[];
  readonly threads: Partial<Record<LocalAgentProviderId, string>>;
  readonly activeRun: LocalAgentActiveRunSnapshot | null;
}

export type AgentStageStatus = 'active' | 'awaiting_confirm' | 'done';
export type AgentArtifactCardKind = 'brief' | 'storyboard' | 'style_frame' | 'review';

export type AgentStreamEvent =
  | {
      readonly type: 'run_started';
      readonly runId: string;
      readonly sessionId: string;
      readonly provider: LocalAgentProviderId;
      readonly cliSessionId?: string;
      readonly recalledMemories?: readonly RecalledMemorySummary[];
    }
  | {
      readonly type: 'memory_recalled';
      readonly runId: string;
      readonly memories: readonly RecalledMemorySummary[];
    }
  | {
      readonly type: 'memory_saved';
      readonly runId: string;
      readonly events: readonly MemoryEventRecord[];
    }
  | { readonly type: 'text_delta'; readonly runId: string; readonly delta: string }
  | { readonly type: 'thinking_delta'; readonly runId: string; readonly delta: string }
  | {
      readonly type: 'tool_call';
      readonly runId: string;
      readonly callId: string;
      readonly name: string;
      readonly inputPreview?: string;
    }
  | {
      readonly type: 'tool_result';
      readonly runId: string;
      readonly callId: string;
      readonly name: string;
      readonly ok: boolean;
      readonly summary?: string;
    }
  // Reserved for Phase 2 (Form B): explicit director stages & structured review/storyboard cards.
  | {
      readonly type: 'stage_update';
      readonly runId: string;
      readonly stage: string;
      readonly status: AgentStageStatus;
    }
  | {
      readonly type: 'artifact_card';
      readonly runId: string;
      readonly kind: AgentArtifactCardKind;
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly type: 'run_completed';
      readonly runId: string;
      readonly cliSessionId?: string;
      readonly messageId: string;
      readonly text: string;
    }
  | {
      readonly type: 'run_failed';
      readonly runId: string;
      readonly code: string;
      readonly error: string;
    }
  | { readonly type: 'run_aborted'; readonly runId: string };

export function isLocalAgentProviderId(value: unknown): value is LocalAgentProviderId {
  return typeof value === 'string' && (LOCAL_AGENT_PROVIDERS as readonly string[]).includes(value);
}

export function isAgentWorkflowMode(value: unknown): value is AgentWorkflowMode {
  return typeof value === 'string' && (AGENT_WORKFLOW_MODES as readonly string[]).includes(value);
}
