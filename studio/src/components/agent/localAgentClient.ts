import {
  HOST_CAPABILITIES,
  type DesktopLocalAgentAbortRunResult,
  type DesktopLocalAgentAttachmentParam,
  type DesktopLocalAgentClearWorkBuddyLocationResult,
  type DesktopLocalAgentGetActiveRunResult,
  type DesktopLocalAgentPickWorkBuddyLocationResult,
  type DesktopLocalAgentStartTurnResult,
  type UniversalHostBridge,
} from '../../../../shared/desktop-contract';
import type {
  AgentStreamEvent,
  LocalAgentBridgeStatus,
  LocalAgentProjectHistory,
  LocalAgentProviderId,
  LocalAgentTurnRequest,
  WorkBuddySignInStatus,
} from '../../../../shared/local-agent-chat';
import type { RecalledMemorySummary } from '../../../../shared/memory';
import { getDesktopHostBridge, hasHostCapability, hasHostCapabilityMethod } from '../../utils/platformHost';

const LEGACY_BASE = '/motion-api/local-agent';
const BRIDGE_BASE = '/motion-api/agent-bridge';

interface ClientPreparedTurnResponse {
  readonly runId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly provider: LocalAgentProviderId;
  readonly prompt: string;
  readonly cliSessionId?: string;
  readonly mcp: {
    readonly mcpUrl: string;
    readonly bearerToken: string;
  };
  readonly timeoutMs: number;
  readonly attachments: DesktopLocalAgentAttachmentParam[];
  readonly recalledMemories?: readonly RecalledMemorySummary[];
}

interface ClientCompleteTurnResponse {
  readonly runId: string;
  readonly projectId: string;
  readonly messageId?: string;
  readonly cliSessionId?: string;
}

interface DesktopHostEventPayload {
  readonly runId?: string;
  readonly projectId?: string;
  readonly event?: AgentStreamEvent;
  readonly outcome?: {
    readonly status: 'completed' | 'aborted' | 'timed_out' | 'failed';
    readonly text: string;
    readonly thinking: string;
    readonly cliSessionId?: string;
    readonly code?: string;
    readonly error?: string;
  };
}

async function resolveDesktopLocalAgentBridge(): Promise<UniversalHostBridge | null> {
  const bridge = getDesktopHostBridge();
  if (!bridge) return null;
  const supported = await hasHostCapability(HOST_CAPABILITIES.LOCAL_AGENT, '1.0.0', bridge);
  return supported ? bridge : null;
}

async function invokeDesktopLocalAgent<T>(
  bridge: UniversalHostBridge,
  method: string,
  params?: Record<string, unknown>,
): Promise<T> {
  const result = await bridge.invoke<T>(HOST_CAPABILITIES.LOCAL_AGENT, method, params);
  if (!result.ok) {
    throw new Error(result.error.message || `Desktop localAgent.${method} failed`);
  }
  return result.data;
}

async function workBuddySignInRequest(method: 'GET' | 'POST', suffix = ''): Promise<WorkBuddySignInStatus | null> {
  const response = await fetch(`${LEGACY_BASE}/workbuddy/sign-in${suffix}`, {
    method,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return response.json();
}

export async function fetchWorkBuddySignIn(): Promise<WorkBuddySignInStatus | null> {
  const bridge = await resolveDesktopLocalAgentBridge();
  if (bridge) {
    return invokeDesktopLocalAgent<WorkBuddySignInStatus | null>(bridge, 'getWorkBuddySignIn');
  }
  return workBuddySignInRequest('GET');
}

export async function startWorkBuddySignIn(): Promise<WorkBuddySignInStatus | null> {
  const bridge = await resolveDesktopLocalAgentBridge();
  if (bridge) {
    return invokeDesktopLocalAgent<WorkBuddySignInStatus>(bridge, 'startWorkBuddySignIn');
  }
  return workBuddySignInRequest('POST');
}

export async function cancelWorkBuddySignIn(id: string): Promise<WorkBuddySignInStatus | null> {
  const bridge = await resolveDesktopLocalAgentBridge();
  if (bridge) {
    return invokeDesktopLocalAgent<WorkBuddySignInStatus>(bridge, 'cancelWorkBuddySignIn', { id });
  }
  return workBuddySignInRequest('POST', `/${encodeURIComponent(id)}/cancel`);
}

export async function canPickWorkBuddyLocation(): Promise<boolean> {
  const bridge = getDesktopHostBridge();
  if (!bridge) return false;
  return hasHostCapabilityMethod(HOST_CAPABILITIES.LOCAL_AGENT, 'pickWorkBuddyLocation', '1.0.0', bridge);
}

export async function pickWorkBuddyLocation(): Promise<DesktopLocalAgentPickWorkBuddyLocationResult> {
  const bridge = await resolveDesktopLocalAgentBridge();
  if (!bridge) {
    throw new Error('Selecting WorkBuddy location requires the desktop app.');
  }
  return invokeDesktopLocalAgent<DesktopLocalAgentPickWorkBuddyLocationResult>(
    bridge,
    'pickWorkBuddyLocation',
  );
}

export async function clearWorkBuddyLocation(): Promise<DesktopLocalAgentClearWorkBuddyLocationResult> {
  const bridge = await resolveDesktopLocalAgentBridge();
  if (!bridge) {
    throw new Error('Clearing WorkBuddy location requires the desktop app.');
  }
  return invokeDesktopLocalAgent<DesktopLocalAgentClearWorkBuddyLocationResult>(
    bridge,
    'clearWorkBuddyLocation',
  );
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { error?: string; message?: string };
    if (typeof data.error === 'string' && data.error.trim()) return data.error.trim();
    if (typeof data.message === 'string' && data.message.trim()) return data.message.trim();
  } catch {
    // ignore non-JSON body
  }
  return `Request failed (${response.status})`;
}

export async function fetchLocalAgentStatus(forceRefresh = false): Promise<LocalAgentBridgeStatus> {
  const bridge = await resolveDesktopLocalAgentBridge();
  if (bridge) {
    return invokeDesktopLocalAgent<LocalAgentBridgeStatus>(bridge, 'getStatus', { forceRefresh });
  }
  const query = forceRefresh ? '?refresh=1' : '';
  const response = await fetch(`${LEGACY_BASE}/status${query}`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  return (await response.json()) as LocalAgentBridgeStatus;
}

export async function fetchLocalAgentHistory(projectId: string): Promise<LocalAgentProjectHistory> {
  const bridge = await resolveDesktopLocalAgentBridge();
  const baseUrl = bridge ? BRIDGE_BASE : LEGACY_BASE;
  const response = await fetch(`${baseUrl}/projects/${encodeURIComponent(projectId)}/history`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  const history = (await response.json()) as LocalAgentProjectHistory;
  if (!bridge) return history;

  const activeResult = await bridge.invoke<DesktopLocalAgentGetActiveRunResult>(
    HOST_CAPABILITIES.LOCAL_AGENT,
    'getActiveRun',
    { projectId },
  );
  if (activeResult.ok) {
    return {
      ...history,
      activeRun: activeResult.data.activeRun,
    };
  }
  return history;
}

export async function resetLocalAgentThread(
  projectId: string,
  provider?: LocalAgentProviderId,
): Promise<{ projectId: string; threads: Partial<Record<LocalAgentProviderId, string>> }> {
  const bridge = await resolveDesktopLocalAgentBridge();
  const baseUrl = bridge ? BRIDGE_BASE : LEGACY_BASE;
  const query = provider ? `?provider=${encodeURIComponent(provider)}` : '';
  const response = await fetch(`${baseUrl}/projects/${encodeURIComponent(projectId)}/thread${query}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  return (await response.json()) as {
    projectId: string;
    threads: Partial<Record<LocalAgentProviderId, string>>;
  };
}

export async function abortLocalAgentRun(runId: string): Promise<boolean> {
  const bridge = await resolveDesktopLocalAgentBridge();
  if (bridge) {
    const result = await bridge.invoke<DesktopLocalAgentAbortRunResult>(
      HOST_CAPABILITIES.LOCAL_AGENT,
      'abortRun',
      { runId },
    );
    return Boolean(result.ok && result.data.aborted);
  }
  const response = await fetch(`${LEGACY_BASE}/runs/${encodeURIComponent(runId)}/abort`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) return false;
  const data = (await response.json().catch(() => null)) as { aborted?: boolean } | null;
  return Boolean(data?.aborted);
}

async function completeDesktopTurn(
  projectId: string,
  payload: {
    runId: string;
    provider: LocalAgentProviderId;
    status: 'completed' | 'aborted' | 'timed_out' | 'failed';
    text?: string;
    cliSessionId?: string;
    mcpToken?: string;
    timeoutMs?: number;
  },
): Promise<ClientCompleteTurnResponse | null> {
  try {
    const response = await fetch(`${BRIDGE_BASE}/projects/${encodeURIComponent(projectId)}/turns/complete`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) return null;
    return (await response.json()) as ClientCompleteTurnResponse;
  } catch {
    return null;
  }
}

async function streamDesktopLocalAgentTurn(
  bridge: UniversalHostBridge,
  projectId: string,
  request: LocalAgentTurnRequest,
  onEvent: (event: AgentStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const prepareResponse = await fetch(`${BRIDGE_BASE}/projects/${encodeURIComponent(projectId)}/turns/prepare`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(request),
    signal,
  });

  if (!prepareResponse.ok) {
    throw new Error(await readErrorMessage(prepareResponse));
  }

  const prepared = (await prepareResponse.json()) as ClientPreparedTurnResponse;

  if (prepared.recalledMemories && prepared.recalledMemories.length > 0) {
    onEvent({
      type: 'memory_recalled',
      runId: prepared.runId,
      memories: prepared.recalledMemories,
    });
  }

  let resolveOutcome!: (outcome: NonNullable<DesktopHostEventPayload['outcome']>) => void;
  const outcomePromise = new Promise<NonNullable<DesktopHostEventPayload['outcome']>>(resolve => {
    resolveOutcome = resolve;
  });

  const unsubscribe = bridge.subscribe(HOST_CAPABILITIES.LOCAL_AGENT, 'event', rawPayload => {
    if (!rawPayload || typeof rawPayload !== 'object') return;
    const payload = rawPayload as DesktopHostEventPayload;
    if (payload.runId !== prepared.runId) return;
    if (payload.event && typeof payload.event.type === 'string') {
      onEvent(payload.event);
    }
    if (payload.outcome) {
      resolveOutcome(payload.outcome);
    }
  });

  const onSignalAbort = () => {
    void bridge.invoke<DesktopLocalAgentAbortRunResult>(HOST_CAPABILITIES.LOCAL_AGENT, 'abortRun', {
      runId: prepared.runId,
    });
  };
  if (signal) {
    if (signal.aborted) {
      onSignalAbort();
    } else {
      signal.addEventListener('abort', onSignalAbort, { once: true });
    }
  }

  try {
    const startResult = await bridge.invoke<DesktopLocalAgentStartTurnResult>(
      HOST_CAPABILITIES.LOCAL_AGENT,
      'startTurn',
      {
        runId: prepared.runId,
        projectId: prepared.projectId,
        sessionId: prepared.sessionId,
        provider: prepared.provider,
        prompt: prepared.prompt,
        mcp: prepared.mcp,
        ...(prepared.cliSessionId ? { cliSessionId: prepared.cliSessionId } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(request.effort ? { effort: request.effort } : {}),
        timeoutMs: prepared.timeoutMs,
        ...(prepared.attachments.length > 0 ? { attachments: prepared.attachments } : {}),
      },
    );

    if (!startResult.ok) {
      await completeDesktopTurn(projectId, {
        runId: prepared.runId,
        provider: prepared.provider,
        status: 'failed',
        mcpToken: prepared.mcp.bearerToken,
        timeoutMs: prepared.timeoutMs,
      });
      throw new Error(startResult.error.message || 'Failed to start local Agent turn on Desktop.');
    }

    const outcome = await outcomePromise;
    const completed = await completeDesktopTurn(projectId, {
      runId: prepared.runId,
      provider: prepared.provider,
      status: outcome.status,
      text: outcome.text,
      cliSessionId: outcome.cliSessionId ?? prepared.cliSessionId,
      mcpToken: prepared.mcp.bearerToken,
      timeoutMs: prepared.timeoutMs,
    });

    if (outcome.status === 'aborted') {
      onEvent({ type: 'run_aborted', runId: prepared.runId });
      return;
    }

    if (outcome.status === 'timed_out' || outcome.status === 'failed') {
      onEvent({
        type: 'run_failed',
        runId: prepared.runId,
        code: outcome.code ?? (outcome.status === 'timed_out' ? 'LOCAL_AGENT_TIMEOUT' : 'LOCAL_AGENT_ERROR'),
        error: outcome.error ?? 'Local Agent turn failed.',
      });
      return;
    }

    onEvent({
      type: 'run_completed',
      runId: prepared.runId,
      cliSessionId: completed?.cliSessionId ?? outcome.cliSessionId ?? prepared.cliSessionId,
      messageId: completed?.messageId ?? prepared.runId,
      text: outcome.text,
    });
  } finally {
    unsubscribe();
    if (signal) {
      signal.removeEventListener('abort', onSignalAbort);
    }
  }
}

export async function attachDesktopLocalAgentRun(
  params: {
    readonly projectId: string;
    readonly runId: string;
    readonly provider: LocalAgentProviderId;
  },
  onEvent: (event: AgentStreamEvent) => void,
  signal?: AbortSignal,
): Promise<'completed' | 'already_finished' | 'unsupported'> {
  const bridge = await resolveDesktopLocalAgentBridge();
  if (!bridge) return 'unsupported';

  let settled = false;
  let resolveOutcome!: (outcome: NonNullable<DesktopHostEventPayload['outcome']> | null) => void;
  const outcomePromise = new Promise<NonNullable<DesktopHostEventPayload['outcome']> | null>(resolve => {
    resolveOutcome = resolve;
  });
  const finishOutcome = (outcome: NonNullable<DesktopHostEventPayload['outcome']> | null) => {
    if (settled) return;
    settled = true;
    resolveOutcome(outcome);
  };

  const unsubscribe = bridge.subscribe(HOST_CAPABILITIES.LOCAL_AGENT, 'event', rawPayload => {
    if (!rawPayload || typeof rawPayload !== 'object') return;
    const payload = rawPayload as DesktopHostEventPayload;
    if (payload.runId !== params.runId) return;
    if (payload.event && typeof payload.event.type === 'string') {
      onEvent(payload.event);
    }
    if (payload.outcome) {
      finishOutcome(payload.outcome);
    }
  });

  const onSignalAbort = () => {
    void bridge.invoke<DesktopLocalAgentAbortRunResult>(HOST_CAPABILITIES.LOCAL_AGENT, 'abortRun', {
      runId: params.runId,
    });
  };
  if (signal) {
    if (signal.aborted) {
      onSignalAbort();
    } else {
      signal.addEventListener('abort', onSignalAbort, { once: true });
    }
  }

  try {
    const check = await bridge.invoke<DesktopLocalAgentGetActiveRunResult>(
      HOST_CAPABILITIES.LOCAL_AGENT,
      'getActiveRun',
      { projectId: params.projectId },
    );
    if (!settled && (!check.ok || check.data.activeRun?.runId !== params.runId)) {
      finishOutcome(null);
      return 'already_finished';
    }

    const outcome = await outcomePromise;
    if (!outcome) return 'already_finished';

    const completed = await completeDesktopTurn(params.projectId, {
      runId: params.runId,
      provider: params.provider,
      status: outcome.status,
      text: outcome.text,
      cliSessionId: outcome.cliSessionId,
    });

    if (outcome.status === 'aborted') {
      onEvent({ type: 'run_aborted', runId: params.runId });
      return 'completed';
    }

    if (outcome.status === 'timed_out' || outcome.status === 'failed') {
      onEvent({
        type: 'run_failed',
        runId: params.runId,
        code: outcome.code ?? (outcome.status === 'timed_out' ? 'LOCAL_AGENT_TIMEOUT' : 'LOCAL_AGENT_ERROR'),
        error: outcome.error ?? 'Local Agent turn failed.',
      });
      return 'completed';
    }

    onEvent({
      type: 'run_completed',
      runId: params.runId,
      cliSessionId: completed?.cliSessionId ?? outcome.cliSessionId,
      messageId: completed?.messageId ?? params.runId,
      text: outcome.text,
    });
    return 'completed';
  } finally {
    unsubscribe();
    if (signal) {
      signal.removeEventListener('abort', onSignalAbort);
    }
  }
}

export async function streamLocalAgentTurn(
  projectId: string,
  request: LocalAgentTurnRequest,
  onEvent: (event: AgentStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const bridge = await resolveDesktopLocalAgentBridge();
  if (bridge) {
    return streamDesktopLocalAgentTurn(bridge, projectId, request, onEvent, signal);
  }

  const response = await fetch(`${LEGACY_BASE}/projects/${encodeURIComponent(projectId)}/turns`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(request),
    signal,
  });

  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }

  if (!response.body) {
    throw new Error('Streaming response body is unavailable.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const flushBlock = (rawBlock: string) => {
    const lines = rawBlock.split(/\r?\n/);
    const dataLines: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const rawJson = dataLines.join('\n');
    try {
      const parsed = JSON.parse(rawJson) as AgentStreamEvent;
      if (parsed && typeof parsed.type === 'string') {
        onEvent(parsed);
      }
    } catch {
      // ignore malformed SSE chunk
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sepIndex = buffer.indexOf('\n\n');
      while (sepIndex !== -1) {
        const block = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);
        flushBlock(block);
        sepIndex = buffer.indexOf('\n\n');
      }
    }
    if (buffer.trim()) {
      flushBlock(buffer);
    }
  } finally {
    reader.releaseLock();
  }
}
