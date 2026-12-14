import { create } from 'zustand';
import { isVideoStudioOnlyMode } from '../../../../shared/product-profile';
import {
  isLocalAgentProviderId,
  type AgentStreamEvent,
  type AgentWorkflowMode,
  type LocalAgentBridgeStatus,
  type LocalAgentChatMessage,
  type LocalAgentEditorContext,
  type LocalAgentProviderId,
  type LocalAgentToolStep,
} from '../../../../shared/local-agent-chat';
import type { MemoryEventRecord, RecalledMemorySummary } from '../../../../shared/memory';
import { listMemoryEvents, undoMemoryEvent } from '../../motion/memoryClient';
import {
  abortLocalAgentRun,
  attachDesktopLocalAgentRun,
  fetchLocalAgentHistory,
  fetchLocalAgentStatus,
  resetLocalAgentThread,
  streamLocalAgentTurn,
} from './localAgentClient';

export interface ProjectAgentState {
  readonly loaded: boolean;
  readonly loadingHistory: boolean;
  readonly messages: readonly LocalAgentChatMessage[];
  readonly threads: Partial<Record<LocalAgentProviderId, string>>;
  readonly running: boolean;
  readonly activeRunId: string | null;
  readonly error: string | null;
  readonly useMemory: boolean;
  readonly memoryEvents: readonly MemoryEventRecord[];
}

const EMPTY_PROJECT_STATE: ProjectAgentState = {
  loaded: false,
  loadingHistory: false,
  messages: [],
  threads: {},
  running: false,
  activeRunId: null,
  error: null,
  useMemory: true,
  memoryEvents: [],
};

export interface PendingAgentPrompt {
  readonly projectId: string;
  readonly prompt: string;
  readonly mode?: AgentWorkflowMode;
  readonly attachmentPaths?: readonly string[];
  readonly createdAt: number;
}

const PENDING_PROMPT_STORAGE_KEY = 'openmotion.pending-agent-prompt.v1';
const PENDING_PROMPT_TTL_MS = 120_000;
export const LOCAL_AGENT_DEFAULTS_STORAGE_KEY = 'openmotion.local-agent.defaults.v1';
export const AGENT_COLUMN_STORAGE_KEY = 'openmotion.agent-column.v1';
export const AGENT_COLUMN_DEFAULT_WIDTH = 348;
export const AGENT_COLUMN_MIN_WIDTH = 280;
export const AGENT_COLUMN_MAX_WIDTH = 520;

export function clampAgentColumnWidth(width: number): number {
  if (!Number.isFinite(width)) return AGENT_COLUMN_DEFAULT_WIDTH;
  return Math.max(AGENT_COLUMN_MIN_WIDTH, Math.min(AGENT_COLUMN_MAX_WIDTH, Math.round(width)));
}

function readPersistedColumnState(): { open: boolean; width: number } {
  const defaultOpen = isVideoStudioOnlyMode();
  if (typeof window === 'undefined') {
    return { open: defaultOpen, width: AGENT_COLUMN_DEFAULT_WIDTH };
  }
  try {
    const raw = window.localStorage.getItem(AGENT_COLUMN_STORAGE_KEY);
    if (!raw) return { open: defaultOpen, width: AGENT_COLUMN_DEFAULT_WIDTH };
    const parsed = JSON.parse(raw) as { open?: unknown; width?: unknown };
    return {
      open: typeof parsed?.open === 'boolean' ? parsed.open : defaultOpen,
      width: typeof parsed?.width === 'number' ? clampAgentColumnWidth(parsed.width) : AGENT_COLUMN_DEFAULT_WIDTH,
    };
  } catch {
    return { open: defaultOpen, width: AGENT_COLUMN_DEFAULT_WIDTH };
  }
}

function persistColumnState(next: { open: boolean; width: number }): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      AGENT_COLUMN_STORAGE_KEY,
      JSON.stringify({
        open: Boolean(next.open),
        width: clampAgentColumnWidth(next.width),
      }),
    );
  } catch {
    // localStorage may be unavailable in restricted contexts
  }
}

export interface LocalAgentDefaultPreferences {
  readonly defaultProvider: LocalAgentProviderId | null;
  readonly defaultModelByProvider: Partial<Record<LocalAgentProviderId, string>>;
}

export function readPersistedLocalAgentDefaults(): LocalAgentDefaultPreferences {
  if (typeof window === 'undefined') {
    return { defaultProvider: null, defaultModelByProvider: {} };
  }
  try {
    const raw = window.localStorage.getItem(LOCAL_AGENT_DEFAULTS_STORAGE_KEY);
    if (!raw) return { defaultProvider: null, defaultModelByProvider: {} };
    const parsed = JSON.parse(raw) as {
      defaultProvider?: unknown;
      defaultModelByProvider?: unknown;
    };
    const defaultProvider = isLocalAgentProviderId(parsed?.defaultProvider)
      ? parsed.defaultProvider
      : null;
    const defaultModelByProvider: Partial<Record<LocalAgentProviderId, string>> = {};
    if (parsed?.defaultModelByProvider && typeof parsed.defaultModelByProvider === 'object') {
      for (const [key, value] of Object.entries(parsed.defaultModelByProvider)) {
        if (isLocalAgentProviderId(key) && typeof value === 'string') {
          const trimmed = value.trim();
          if (trimmed) defaultModelByProvider[key] = trimmed;
        }
      }
    }
    return { defaultProvider, defaultModelByProvider };
  } catch {
    return { defaultProvider: null, defaultModelByProvider: {} };
  }
}

function persistLocalAgentDefaults(prefs: LocalAgentDefaultPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    const cleanModels: Partial<Record<LocalAgentProviderId, string>> = {};
    for (const [key, value] of Object.entries(prefs.defaultModelByProvider)) {
      if (isLocalAgentProviderId(key) && typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed) cleanModels[key] = trimmed;
      }
    }
    if (!prefs.defaultProvider && Object.keys(cleanModels).length === 0) {
      window.localStorage.removeItem(LOCAL_AGENT_DEFAULTS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        LOCAL_AGENT_DEFAULTS_STORAGE_KEY,
        JSON.stringify({
          defaultProvider: prefs.defaultProvider,
          defaultModelByProvider: cleanModels,
        }),
      );
    }
  } catch {
    // localStorage may be unavailable in restricted contexts
  }
}

function persistPendingPrompt(entry: PendingAgentPrompt | null): void {
  try {
    if (!entry) {
      sessionStorage.removeItem(PENDING_PROMPT_STORAGE_KEY);
    } else {
      sessionStorage.setItem(PENDING_PROMPT_STORAGE_KEY, JSON.stringify(entry));
    }
  } catch {
    // sessionStorage may be unavailable in restricted contexts
  }
}

function readPersistedPendingPrompt(): PendingAgentPrompt | null {
  try {
    const raw = sessionStorage.getItem(PENDING_PROMPT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingAgentPrompt>;
    if (
      typeof parsed.projectId !== 'string' ||
      !parsed.projectId ||
      typeof parsed.prompt !== 'string' ||
      !parsed.prompt.trim() ||
      typeof parsed.createdAt !== 'number'
    ) {
      sessionStorage.removeItem(PENDING_PROMPT_STORAGE_KEY);
      return null;
    }
    if (Date.now() - parsed.createdAt > PENDING_PROMPT_TTL_MS) {
      sessionStorage.removeItem(PENDING_PROMPT_STORAGE_KEY);
      return null;
    }
    const attachmentPaths = Array.isArray(parsed.attachmentPaths)
      ? parsed.attachmentPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : undefined;
    return {
      projectId: parsed.projectId,
      prompt: parsed.prompt,
      ...(parsed.mode ? { mode: parsed.mode } : {}),
      ...(attachmentPaths && attachmentPaths.length > 0 ? { attachmentPaths } : {}),
      createdAt: parsed.createdAt,
    };
  } catch {
    return null;
  }
}

interface AgentPanelStoreState {
  status: LocalAgentBridgeStatus | null;
  loadingStatus: boolean;
  statusError: string | null;
  defaultProvider: LocalAgentProviderId | null;
  defaultModelByProvider: Partial<Record<LocalAgentProviderId, string>>;
  providerExplicitlySelected: boolean;
  provider: LocalAgentProviderId;
  modelByProvider: Partial<Record<LocalAgentProviderId, string>>;
  mode: AgentWorkflowMode;
  includeContext: boolean;
  pendingPrompt: PendingAgentPrompt | null;
  columnOpen: boolean;
  columnWidth: number;
  byProject: Record<string, ProjectAgentState>;

  loadStatus: (forceRefresh?: boolean) => Promise<LocalAgentBridgeStatus | null>;
  loadProjectHistory: (projectId: string) => Promise<void>;
  setProvider: (provider: LocalAgentProviderId) => void;
  setModel: (provider: LocalAgentProviderId, model: string) => void;
  setDefaultAgent: (provider: LocalAgentProviderId) => void;
  setDefaultModel: (provider: LocalAgentProviderId, model: string) => void;
  syncDefaultsFromStorage: () => void;
  setColumnOpen: (open: boolean) => void;
  toggleColumnOpen: () => void;
  setColumnWidth: (width: number) => void;
  setMode: (mode: AgentWorkflowMode) => void;
  setIncludeContext: (include: boolean) => void;
  setProjectUseMemory: (projectId: string, useMemory: boolean) => void;
  refreshProjectMemoryEvents: (projectId: string) => Promise<void>;
  undoMessageMemoryEvent: (projectId: string, messageId: string, eventId: string) => Promise<void>;
  queuePendingPrompt: (entry: {
    projectId: string;
    prompt: string;
    mode?: AgentWorkflowMode;
    attachmentPaths?: readonly string[];
  }) => void;
  consumePendingPrompt: (projectId: string) => PendingAgentPrompt | null;
  sendMessage: (params: {
    projectId: string;
    prompt: string;
    editorContext?: LocalAgentEditorContext;
    attachmentPaths?: readonly string[];
    onToolsCompleted?: () => void;
  }) => Promise<void>;
  abortProjectRun: (projectId: string) => Promise<void>;
  resetThread: (projectId: string) => Promise<void>;
}

const activeControllers = new Map<string, AbortController>();
const projectRefreshHandlers = new Map<string, () => void>();

export function registerProjectRefreshHandler(projectId: string, handler: () => void): () => void {
  projectRefreshHandlers.set(projectId, handler);
  return () => {
    if (projectRefreshHandlers.get(projectId) === handler) {
      projectRefreshHandlers.delete(projectId);
    }
  };
}

function triggerProjectRefresh(projectId: string, fallback?: () => void): void {
  const registered = projectRefreshHandlers.get(projectId);
  if (registered) {
    registered();
    return;
  }
  if (projectRefreshHandlers.size === 0) {
    fallback?.();
  }
}

function makeClientId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function mergeUniqueRecalled(
  existing: readonly RecalledMemorySummary[] | undefined,
  incoming: readonly RecalledMemorySummary[],
): readonly RecalledMemorySummary[] {
  if (!existing || existing.length === 0) return [...incoming];
  const seen = new Set(existing.map((item) => item.id));
  const out = [...existing];
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function mergeUniqueMemoryEvents(
  existing: readonly MemoryEventRecord[] | undefined,
  incoming: readonly MemoryEventRecord[],
): readonly MemoryEventRecord[] {
  if (!existing || existing.length === 0) return [...incoming];
  const seen = new Set(existing.map((item) => item.id));
  const out = [...existing];
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function createTurnStreamController(params: {
  readonly set: (updater: (state: AgentPanelStoreState) => Partial<AgentPanelStoreState>) => void;
  readonly projectId: string;
  readonly assistantMsgId: string;
  readonly provider: LocalAgentProviderId;
  readonly initialSawToolCalls?: boolean;
  readonly preferLongerCompletedText?: boolean;
  readonly onToolsCompleted?: () => void;
  readonly onMemoryToolsCompleted?: (messageId: string, runId: string) => void;
}) {
  const {
    set,
    projectId,
    assistantMsgId,
    provider,
    preferLongerCompletedText = false,
    onToolsCompleted,
    onMemoryToolsCompleted,
  } = params;
  let sawToolCalls = Boolean(params.initialSawToolCalls);
  let sawMemoryToolCalls = false;
  let sawTerminalEvent = false;

  const updateAssistant = (updater: (msg: LocalAgentChatMessage) => LocalAgentChatMessage) => {
    set((state) => {
      const prev = getProjectSlice(state.byProject, projectId);
      const nextMessages = prev.messages.map((msg) => (msg.id === assistantMsgId ? updater(msg) : msg));
      return {
        byProject: {
          ...state.byProject,
          [projectId]: {
            ...prev,
            messages: nextMessages,
          },
        },
      };
    });
  };

  const handleEvent = (event: AgentStreamEvent) => {
    switch (event.type) {
      case 'run_started':
        set((state) => {
          const prev = getProjectSlice(state.byProject, projectId);
          const nextMessages = prev.messages.map((msg) =>
            msg.id === assistantMsgId
              ? {
                  ...msg,
                  runId: event.runId,
                  ...(event.recalledMemories && event.recalledMemories.length > 0
                    ? { recalledMemories: mergeUniqueRecalled(msg.recalledMemories, event.recalledMemories) }
                    : {}),
                }
              : msg,
          );
          return {
            byProject: {
              ...state.byProject,
              [projectId]: {
                ...prev,
                activeRunId: event.runId,
                messages: nextMessages,
                threads: event.cliSessionId
                  ? { ...prev.threads, [event.provider]: event.cliSessionId }
                  : prev.threads,
              },
            },
          };
        });
        break;

      case 'memory_recalled':
        if (event.memories.length > 0) {
          updateAssistant((msg) => ({
            ...msg,
            runId: msg.runId ?? event.runId,
            recalledMemories: mergeUniqueRecalled(msg.recalledMemories, event.memories),
          }));
        }
        break;

      case 'memory_saved':
        if (event.events.length > 0) {
          updateAssistant((msg) => ({
            ...msg,
            runId: msg.runId ?? event.runId,
            memoryEvents: mergeUniqueMemoryEvents(msg.memoryEvents, event.events),
          }));
        }
        break;

      case 'text_delta':
        updateAssistant((msg) => ({
          ...msg,
          content: msg.content + event.delta,
        }));
        break;

      case 'thinking_delta':
        updateAssistant((msg) => ({
          ...msg,
          thinking: (msg.thinking ?? '') + event.delta,
        }));
        break;

      case 'tool_call':
        sawToolCalls = true;
        if (/memory/i.test(event.name)) {
          sawMemoryToolCalls = true;
        }
        updateAssistant((msg) => {
          const existing = msg.toolSteps ?? [];
          const already = existing.find((step) => step.callId === event.callId);
          if (already) {
            if (!event.inputPreview || already.inputPreview === event.inputPreview) return msg;
            return {
              ...msg,
              toolSteps: existing.map((step) =>
                step.callId === event.callId ? { ...step, inputPreview: event.inputPreview } : step,
              ),
            };
          }
          const nextStep: LocalAgentToolStep = {
            callId: event.callId,
            name: event.name,
            status: 'running',
            inputPreview: event.inputPreview,
            startedAt: Date.now(),
          };
          return { ...msg, toolSteps: [...existing, nextStep] };
        });
        break;

      case 'tool_result':
        if (/memory/i.test(event.name)) {
          sawMemoryToolCalls = true;
        }
        updateAssistant((msg) => {
          const existing = msg.toolSteps ?? [];
          const found = existing.some((step) => step.callId === event.callId);
          const nextSteps: LocalAgentToolStep[] = found
            ? existing.map((step) =>
                step.callId === event.callId
                  ? {
                      ...step,
                      status: event.ok ? 'done' : 'error',
                      summary: event.summary,
                      finishedAt: Date.now(),
                    }
                  : step,
              )
            : [
                ...existing,
                {
                  callId: event.callId,
                  name: event.name,
                  status: event.ok ? 'done' : 'error',
                  summary: event.summary,
                  startedAt: Date.now(),
                  finishedAt: Date.now(),
                },
              ];
          return { ...msg, toolSteps: nextSteps };
        });
        break;

      case 'run_completed':
        sawTerminalEvent = true;
        set((state) => {
          const prev = getProjectSlice(state.byProject, projectId);
          const nextMessages = prev.messages.map((msg) =>
            msg.id === assistantMsgId
              ? {
                  ...msg,
                  id: event.messageId || msg.id,
                  content:
                    preferLongerCompletedText && event.text && event.text.length >= msg.content.length
                      ? event.text
                      : msg.content || event.text,
                }
              : msg,
          );
          return {
            byProject: {
              ...state.byProject,
              [projectId]: {
                ...prev,
                running: false,
                activeRunId: null,
                messages: nextMessages,
                threads: event.cliSessionId
                  ? { ...prev.threads, [provider]: event.cliSessionId }
                  : prev.threads,
              },
            },
          };
        });
        if (sawToolCalls) {
          triggerProjectRefresh(projectId, onToolsCompleted);
        }
        if (sawMemoryToolCalls) {
          onMemoryToolsCompleted?.(event.messageId || assistantMsgId, event.runId);
        }
        break;

      case 'run_aborted':
        sawTerminalEvent = true;
        updateAssistant((msg) => ({ ...msg, aborted: true }));
        set((state) => {
          const prev = getProjectSlice(state.byProject, projectId);
          return {
            byProject: {
              ...state.byProject,
              [projectId]: { ...prev, running: false, activeRunId: null },
            },
          };
        });
        break;

      case 'run_failed':
        sawTerminalEvent = true;
        updateAssistant((msg) => ({ ...msg, error: event.error }));
        set((state) => {
          const prev = getProjectSlice(state.byProject, projectId);
          return {
            byProject: {
              ...state.byProject,
              [projectId]: { ...prev, running: false, activeRunId: null, error: event.error },
            },
          };
        });
        break;

      case 'stage_update':
      case 'artifact_card':
        // Phase 2 (Form B) structured UI hooks — safely ignored in Phase 1.
        break;
    }
  };

  return {
    updateAssistant,
    handleEvent,
    hasTerminalEvent: () => sawTerminalEvent,
  };
}

function getProjectSlice(byProject: Record<string, ProjectAgentState>, projectId: string): ProjectAgentState {
  return byProject[projectId] ?? EMPTY_PROJECT_STATE;
}

const initialDefaults = readPersistedLocalAgentDefaults();
const initialColumn = readPersistedColumnState();

export const useAgentPanelStore = create<AgentPanelStoreState>((set, get) => ({
  status: null,
  loadingStatus: false,
  statusError: null,
  defaultProvider: initialDefaults.defaultProvider,
  defaultModelByProvider: initialDefaults.defaultModelByProvider,
  providerExplicitlySelected: false,
  provider: initialDefaults.defaultProvider ?? 'claude',
  modelByProvider: { ...initialDefaults.defaultModelByProvider },
  mode: 'auto',
  includeContext: true,
  pendingPrompt: null,
  columnOpen: initialColumn.open,
  columnWidth: initialColumn.width,
  byProject: {},

  async loadStatus(forceRefresh = false) {
    if (get().loadingStatus && !forceRefresh) return get().status;
    set({ loadingStatus: true, statusError: null });
    try {
      const rawStatus = await fetchLocalAgentStatus(forceRefresh);
      const providers = Array.isArray(rawStatus?.providers) ? rawStatus.providers : [];
      const state = get();
      const isInstalled = (id: LocalAgentProviderId | null | undefined): id is LocalAgentProviderId =>
        Boolean(id && providers.some((p) => p.id === id && p.installed));
      const preferredDefault: LocalAgentProviderId = isInstalled(state.defaultProvider)
        ? state.defaultProvider
        : isInstalled(rawStatus?.defaultProvider)
          ? rawStatus.defaultProvider
          : providers.find((p) => p.installed)?.id ?? state.provider;
      const nextProvider: LocalAgentProviderId = state.providerExplicitlySelected
        ? (isInstalled(state.provider) ? state.provider : preferredDefault)
        : preferredDefault;
      const nextModels: Partial<Record<LocalAgentProviderId, string>> = { ...state.modelByProvider };
      for (const [key, value] of Object.entries(state.defaultModelByProvider)) {
        if (isLocalAgentProviderId(key) && typeof value === 'string' && nextModels[key] === undefined) {
          nextModels[key] = value;
        }
      }
      const status: LocalAgentBridgeStatus = {
        enabled: Boolean(rawStatus?.enabled),
        defaultProvider: rawStatus?.defaultProvider ?? nextProvider,
        providers,
        ...(rawStatus?.reason ? { reason: rawStatus.reason } : {}),
      };
      set({
        status,
        loadingStatus: false,
        statusError: null,
        provider: nextProvider,
        modelByProvider: nextModels,
      });
      return status;
    } catch (error) {
      set({
        loadingStatus: false,
        statusError: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  },

  async loadProjectHistory(projectId: string) {
    if (!projectId) return;
    const status = get().status ?? (await get().loadStatus());
    if (!status?.enabled) return;

    const current = getProjectSlice(get().byProject, projectId);
    if (current.running || current.loadingHistory) return;

    set((state) => ({
      byProject: {
        ...state.byProject,
        [projectId]: { ...getProjectSlice(state.byProject, projectId), loadingHistory: true, error: null },
      },
    }));

    try {
      const history = await fetchLocalAgentHistory(projectId);
      const activeRun = history.activeRun;
      const shouldAttach = Boolean(activeRun && !activeControllers.has(projectId));
      const assistantMsgId = shouldAttach ? makeClientId('assistant') : null;
      let attached = false;

      set((state) => {
        const latest = getProjectSlice(state.byProject, projectId);
        // Do not clobber an active local stream if the user sent a turn while loading.
        if (latest.running) return state;
        const nextMessages: LocalAgentChatMessage[] = [...history.messages];
        if (activeRun && assistantMsgId) {
          attached = true;
          nextMessages.push({
            id: assistantMsgId,
            role: 'assistant',
            content: activeRun.text ?? '',
            createdAt: activeRun.startedAt ?? new Date().toISOString(),
            provider: activeRun.provider,
            thinking: activeRun.thinking ?? '',
            toolSteps: activeRun.toolSteps ? [...activeRun.toolSteps] : [],
          });
        }
        return {
          byProject: {
            ...state.byProject,
            [projectId]: {
              ...latest,
              loaded: true,
              loadingHistory: false,
              messages: nextMessages,
              threads: history.threads,
              running: Boolean(activeRun),
              activeRunId: activeRun?.runId ?? null,
              error: null,
            },
          },
        };
      });

      if (attached && activeRun && assistantMsgId && !activeControllers.has(projectId)) {
        const controller = new AbortController();
        activeControllers.set(projectId, controller);
        const turnStream = createTurnStreamController({
          set,
          projectId,
          assistantMsgId,
          provider: activeRun.provider,
          initialSawToolCalls: Boolean(activeRun.toolSteps && activeRun.toolSteps.length > 0),
          preferLongerCompletedText: true,
        });

        void attachDesktopLocalAgentRun(
          { projectId, runId: activeRun.runId, provider: activeRun.provider },
          turnStream.handleEvent,
          controller.signal,
        )
          .then((result) => {
            if (result === 'already_finished') {
              if (activeControllers.get(projectId) === controller) {
                activeControllers.delete(projectId);
              }
              set((state) => {
                const prev = getProjectSlice(state.byProject, projectId);
                return {
                  byProject: {
                    ...state.byProject,
                    [projectId]: { ...prev, running: false, activeRunId: null },
                  },
                };
              });
              void get().loadProjectHistory(projectId);
              return;
            }
            if (result === 'completed' && !turnStream.hasTerminalEvent()) {
              set((state) => {
                const prev = getProjectSlice(state.byProject, projectId);
                return {
                  byProject: {
                    ...state.byProject,
                    [projectId]: { ...prev, running: false, activeRunId: null },
                  },
                };
              });
            }
          })
          .catch(() => {
            set((state) => {
              const prev = getProjectSlice(state.byProject, projectId);
              return {
                byProject: {
                  ...state.byProject,
                  [projectId]: { ...prev, running: false, activeRunId: null },
                },
              };
            });
          })
          .finally(() => {
            if (activeControllers.get(projectId) === controller) {
              activeControllers.delete(projectId);
            }
          });
      }
    } catch (error) {
      set((state) => ({
        byProject: {
          ...state.byProject,
          [projectId]: {
            ...getProjectSlice(state.byProject, projectId),
            loaded: true,
            loadingHistory: false,
            error: error instanceof Error ? error.message : String(error),
          },
        },
      }));
    }
  },

  setProvider(provider) {
    set((state) => {
      const fallbackModel = state.defaultModelByProvider[provider];
      const nextModels =
        state.modelByProvider[provider] === undefined && fallbackModel
          ? { ...state.modelByProvider, [provider]: fallbackModel }
          : state.modelByProvider;
      return {
        provider,
        providerExplicitlySelected: true,
        modelByProvider: nextModels,
      };
    });
  },

  setModel(provider, model) {
    set((state) => ({
      modelByProvider: {
        ...state.modelByProvider,
        [provider]: model,
      },
    }));
  },

  setDefaultAgent(provider) {
    set((state) => {
      persistLocalAgentDefaults({
        defaultProvider: provider,
        defaultModelByProvider: state.defaultModelByProvider,
      });
      return {
        defaultProvider: provider,
        provider,
        providerExplicitlySelected: false,
        modelByProvider: {
          ...state.modelByProvider,
          [provider]: state.defaultModelByProvider[provider] ?? '',
        },
      };
    });
  },

  setDefaultModel(provider, model) {
    set((state) => {
      const trimmed = model.trim();
      const nextDefaultModels: Partial<Record<LocalAgentProviderId, string>> = {
        ...state.defaultModelByProvider,
      };
      if (trimmed) {
        nextDefaultModels[provider] = trimmed;
      } else {
        delete nextDefaultModels[provider];
      }
      const nextDefaultProvider = state.defaultProvider ?? provider;
      persistLocalAgentDefaults({
        defaultProvider: nextDefaultProvider,
        defaultModelByProvider: nextDefaultModels,
      });
      return {
        defaultProvider: nextDefaultProvider,
        defaultModelByProvider: nextDefaultModels,
        provider: nextDefaultProvider,
        providerExplicitlySelected: false,
        modelByProvider: {
          ...state.modelByProvider,
          [provider]: trimmed,
        },
      };
    });
  },

  syncDefaultsFromStorage() {
    const persisted = readPersistedLocalAgentDefaults();
    set((state) => {
      const providers = state.status?.providers ?? [];
      const isInstalled = (id: LocalAgentProviderId | null | undefined): id is LocalAgentProviderId =>
        Boolean(id && (providers.length === 0 || providers.some((p) => p.id === id && p.installed)));
      const nextProvider = isInstalled(persisted.defaultProvider)
        ? persisted.defaultProvider
        : state.status?.defaultProvider ?? state.provider;
      return {
        defaultProvider: persisted.defaultProvider,
        defaultModelByProvider: persisted.defaultModelByProvider,
        provider: state.providerExplicitlySelected ? state.provider : nextProvider,
        modelByProvider: {
          ...persisted.defaultModelByProvider,
          ...(state.providerExplicitlySelected ? state.modelByProvider : {}),
        },
      };
    });
  },

  setMode(mode) {
    set({ mode });
  },

  setIncludeContext(includeContext) {
    set({ includeContext });
  },

  setProjectUseMemory(projectId, useMemory) {
    if (!projectId) return;
    set((state) => {
      const prev = getProjectSlice(state.byProject, projectId);
      return {
        byProject: {
          ...state.byProject,
          [projectId]: {
            ...prev,
            useMemory,
          },
        },
      };
    });
  },

  async refreshProjectMemoryEvents(projectId) {
    if (!projectId) return;
    try {
      const events = await listMemoryEvents({ projectId, limit: 50 });
      const writeEventsByRunId = new Map<string, MemoryEventRecord[]>();
      for (const ev of events) {
        if (
          !ev.runId ||
          (ev.eventType !== 'created' && ev.eventType !== 'proposed' && ev.eventType !== 'superseded')
        ) {
          continue;
        }
        const list = writeEventsByRunId.get(ev.runId) ?? [];
        list.push(ev);
        writeEventsByRunId.set(ev.runId, list);
      }
      set((state) => {
        const prev = getProjectSlice(state.byProject, projectId);
        return {
          byProject: {
            ...state.byProject,
            [projectId]: {
              ...prev,
              memoryEvents: events,
              messages:
                writeEventsByRunId.size > 0
                  ? prev.messages.map((msg) => {
                      const matched = msg.runId ? writeEventsByRunId.get(msg.runId) : undefined;
                      if (!matched || matched.length === 0) return msg;
                      return {
                        ...msg,
                        memoryEvents: mergeUniqueMemoryEvents(msg.memoryEvents, matched),
                      };
                    })
                  : prev.messages,
            },
          },
        };
      });
    } catch {
      // Non-critical sidebar feedback; ignore transient failures.
    }
  },

  async undoMessageMemoryEvent(projectId, messageId, eventId) {
    await undoMemoryEvent(eventId);
    set((state) => {
      const prev = getProjectSlice(state.byProject, projectId);
      return {
        byProject: {
          ...state.byProject,
          [projectId]: {
            ...prev,
            memoryEvents: prev.memoryEvents.filter((ev) => ev.id !== eventId),
            messages: prev.messages.map((msg) =>
              msg.id === messageId
                ? {
                    ...msg,
                    memoryEvents: (msg.memoryEvents ?? []).filter((ev) => ev.id !== eventId),
                  }
                : msg,
            ),
          },
        },
      };
    });
  },

  setColumnOpen(open) {
    set((state) => {
      persistColumnState({ open, width: state.columnWidth });
      return { columnOpen: open };
    });
  },

  toggleColumnOpen() {
    set((state) => {
      const next = !state.columnOpen;
      persistColumnState({ open: next, width: state.columnWidth });
      return { columnOpen: next };
    });
  },

  setColumnWidth(width) {
    const clamped = clampAgentColumnWidth(width);
    set((state) => {
      persistColumnState({ open: state.columnOpen, width: clamped });
      return { columnWidth: clamped };
    });
  },

  queuePendingPrompt({ projectId, prompt, mode, attachmentPaths }) {
    const trimmed = prompt.trim();
    if (!projectId || !trimmed) return;
    const cleanAttachments = attachmentPaths?.filter((p) => p.trim().length > 0);
    const entry: PendingAgentPrompt = {
      projectId,
      prompt: trimmed,
      ...(mode ? { mode } : {}),
      ...(cleanAttachments && cleanAttachments.length > 0 ? { attachmentPaths: cleanAttachments } : {}),
      createdAt: Date.now(),
    };
    persistPendingPrompt(entry);
    set({ pendingPrompt: entry });
  },

  consumePendingPrompt(projectId) {
    if (!projectId) return null;
    const candidate = get().pendingPrompt ?? readPersistedPendingPrompt();
    if (!candidate) return null;
    if (Date.now() - candidate.createdAt > PENDING_PROMPT_TTL_MS) {
      persistPendingPrompt(null);
      if (get().pendingPrompt) set({ pendingPrompt: null });
      return null;
    }
    if (candidate.projectId !== projectId) return null;
    persistPendingPrompt(null);
    set({ pendingPrompt: null });
    return candidate;
  },

  async sendMessage({ projectId, prompt, editorContext, attachmentPaths, onToolsCompleted }) {
    const trimmed = prompt.trim();
    if (!projectId || !trimmed) return;
    const slice = getProjectSlice(get().byProject, projectId);
    if (slice.running) return;

    const { provider, modelByProvider, mode, includeContext } = get();
    const useMemory = slice.useMemory;
    const selectedModel = modelByProvider[provider]?.trim() || undefined;
    const userMsgId = makeClientId('user');
    const assistantMsgId = makeClientId('assistant');
    const nowIso = new Date().toISOString();
    const turnStartedMs = Date.now() - 1000;

    const userMsg: LocalAgentChatMessage = {
      id: userMsgId,
      role: 'user',
      content: trimmed,
      createdAt: nowIso,
      provider,
      mode,
    };

    const assistantDraft: LocalAgentChatMessage = {
      id: assistantMsgId,
      role: 'assistant',
      content: '',
      createdAt: nowIso,
      provider,
      mode,
      thinking: '',
      toolSteps: [],
    };

    const controller = new AbortController();
    activeControllers.set(projectId, controller);

    set((state) => {
      const prev = getProjectSlice(state.byProject, projectId);
      return {
        byProject: {
          ...state.byProject,
          [projectId]: {
            ...prev,
            loaded: true,
            running: true,
            activeRunId: null,
            error: null,
            messages: [...prev.messages, userMsg, assistantDraft],
          },
        },
      };
    });

    const turnStream = createTurnStreamController({
      set,
      projectId,
      assistantMsgId,
      provider,
      onToolsCompleted,
      onMemoryToolsCompleted: (finalMessageId, runId) => {
        void listMemoryEvents({ projectId, limit: 25 })
          .then((events) => {
            const writeEvents = events.filter((ev) => {
              if (ev.eventType !== 'created' && ev.eventType !== 'proposed' && ev.eventType !== 'superseded') {
                return false;
              }
              if (ev.runId && ev.runId === runId) return true;
              const ts = Date.parse(ev.createdAt);
              return Number.isFinite(ts) && ts >= turnStartedMs;
            });
            set((state) => {
              const prev = getProjectSlice(state.byProject, projectId);
              return {
                byProject: {
                  ...state.byProject,
                  [projectId]: {
                    ...prev,
                    memoryEvents: events,
                    messages:
                      writeEvents.length > 0
                        ? prev.messages.map((msg) =>
                            msg.id === finalMessageId || msg.id === assistantMsgId
                              ? {
                                  ...msg,
                                  memoryEvents: mergeUniqueMemoryEvents(msg.memoryEvents, writeEvents),
                                }
                              : msg,
                          )
                        : prev.messages,
                  },
                },
              };
            });
          })
          .catch(() => {});
      },
    });

    try {
      await streamLocalAgentTurn(
        projectId,
        {
          provider,
          mode,
          prompt: trimmed,
          useMemory,
          ...(selectedModel ? { model: selectedModel } : {}),
          ...(includeContext && editorContext ? { editorContext } : {}),
          ...(attachmentPaths && attachmentPaths.length > 0 ? { attachmentPaths } : {}),
        },
        turnStream.handleEvent,
        controller.signal,
      );
      if (!turnStream.hasTerminalEvent()) {
        set((state) => {
          const prev = getProjectSlice(state.byProject, projectId);
          return {
            byProject: {
              ...state.byProject,
              [projectId]: { ...prev, running: false, activeRunId: null },
            },
          };
        });
      }
    } catch (error) {
      const aborted = controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError');
      if (aborted) {
        turnStream.updateAssistant((msg) => ({ ...msg, aborted: true }));
        set((state) => {
          const prev = getProjectSlice(state.byProject, projectId);
          return {
            byProject: {
              ...state.byProject,
              [projectId]: { ...prev, running: false, activeRunId: null },
            },
          };
        });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        turnStream.updateAssistant((msg) => ({ ...msg, error: message }));
        set((state) => {
          const prev = getProjectSlice(state.byProject, projectId);
          return {
            byProject: {
              ...state.byProject,
              [projectId]: { ...prev, running: false, activeRunId: null, error: message },
            },
          };
        });
      }
    } finally {
      if (activeControllers.get(projectId) === controller) {
        activeControllers.delete(projectId);
      }
    }
  },

  async abortProjectRun(projectId: string) {
    const slice = getProjectSlice(get().byProject, projectId);
    const controller = activeControllers.get(projectId);
    if (slice.activeRunId) {
      await abortLocalAgentRun(slice.activeRunId).catch(() => {});
    }
    controller?.abort();
  },

  async resetThread(projectId: string) {
    if (!projectId) return;
    const provider = get().provider;
    const result = await resetLocalAgentThread(projectId, provider);
    set((state) => {
      const prev = getProjectSlice(state.byProject, projectId);
      return {
        byProject: {
          ...state.byProject,
          [projectId]: {
            ...prev,
            threads: result.threads,
          },
        },
      };
    });
  },
}));

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === LOCAL_AGENT_DEFAULTS_STORAGE_KEY) {
      useAgentPanelStore.getState().syncDefaultsFromStorage();
    }
  });
}
