// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOST_CAPABILITIES,
  hostOk,
  type HostCapabilityDescriptor,
  type UniversalHostBridge,
} from '../../../../shared/desktop-contract';
import type { AgentStreamEvent } from '../../../../shared/local-agent-chat';
import { invalidateHostCapabilities } from '../../utils/platformHost';
import {
  abortLocalAgentRun,
  canPickWorkBuddyLocation,
  clearWorkBuddyLocation,
  fetchLocalAgentHistory,
  fetchLocalAgentStatus,
  pickWorkBuddyLocation,
  resetLocalAgentThread,
  streamLocalAgentTurn,
} from './localAgentClient';

function installDesktopLocalAgentBridge() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const invokeSpy = vi.fn(async (capability: string, method: string, params?: Record<string, unknown>) => {
    if (capability === HOST_CAPABILITIES.LOCAL_AGENT && method === 'getStatus') {
      return hostOk({
        enabled: true,
        defaultProvider: 'claude',
        providers: [
          { id: 'claude', label: 'Claude Code', bin: 'claude', installed: true, models: [] },
        ],
      });
    }
    if (capability === HOST_CAPABILITIES.LOCAL_AGENT && method === 'getActiveRun') {
      return hostOk({ activeRun: { runId: 'run-active', provider: 'claude' } });
    }
    if (capability === HOST_CAPABILITIES.LOCAL_AGENT && method === 'abortRun') {
      return hostOk({ runId: String(params?.runId ?? ''), aborted: true });
    }
    if (capability === HOST_CAPABILITIES.LOCAL_AGENT && method === 'pickWorkBuddyLocation') {
      return hostOk({ canceled: false, path: '/custom/WorkBuddy/cli/bin/codebuddy' });
    }
    if (capability === HOST_CAPABILITIES.LOCAL_AGENT && method === 'clearWorkBuddyLocation') {
      return hostOk({ cleared: true });
    }
    if (capability === HOST_CAPABILITIES.LOCAL_AGENT && method === 'startTurn') {
      const runId = String(params?.runId ?? '');
      queueMicrotask(() => {
        const emit = (payload: unknown) => {
          for (const cb of listeners.get(`${HOST_CAPABILITIES.LOCAL_AGENT}:event`) ?? []) {
            cb(payload);
          }
        };
        emit({
          runId,
          projectId: String(params?.projectId ?? ''),
          event: { type: 'run_started', runId, sessionId: 'sess-1', provider: 'claude' },
        });
        emit({
          runId,
          projectId: String(params?.projectId ?? ''),
          event: { type: 'text_delta', runId, delta: 'Done from desktop.' },
        });
        emit({
          runId,
          projectId: String(params?.projectId ?? ''),
          outcome: {
            status: 'completed',
            text: 'Done from desktop.',
            thinking: '',
            cliSessionId: 'cli-desktop-99',
          },
        });
      });
      return hostOk({ runId, started: true });
    }
    return hostOk({});
  });

  const caps: HostCapabilityDescriptor[] = [
    {
      name: HOST_CAPABILITIES.LOCAL_AGENT,
      version: '1.0.0',
      status: 'available',
      methods: [
        'getStatus',
        'getActiveRun',
        'startTurn',
        'abortRun',
        'getWorkBuddySignIn',
        'startWorkBuddySignIn',
        'cancelWorkBuddySignIn',
        'pickWorkBuddyLocation',
        'clearWorkBuddyLocation',
      ],
      events: ['event'],
    },
  ];

  const bridge: UniversalHostBridge = {
    info: vi.fn(async () => ({
      hostKind: 'desktop',
      shellVersion: '0.2.1',
      contractVersion: '1.0.0',
      platform: 'darwin',
      arch: 'arm64',
      releaseChannel: 'dev',
      isPackaged: false,
    })),
    capabilities: vi.fn(async () => caps),
    invoke: invokeSpy as UniversalHostBridge['invoke'],
    subscribe: (capability, event, cb) => {
      const key = `${capability}:${event}`;
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(cb);
      return () => {
        set?.delete(cb);
      };
    },
  };

  (window as unknown as { __OPENMOTION_HOST__?: UniversalHostBridge }).__OPENMOTION_HOST__ = bridge;
  invalidateHostCapabilities(bridge);
  return { bridge, invokeSpy };
}

afterEach(() => {
  delete (window as unknown as { __OPENMOTION_HOST__?: UniversalHostBridge }).__OPENMOTION_HOST__;
  vi.restoreAllMocks();
});

describe('localAgentClient Desktop bridge orchestration', () => {
  it('routes status, history, thread reset, turn execution, and abort through Desktop localAgent + /agent-bridge', async () => {
    const { invokeSpy } = installDesktopLocalAgentBridge();

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/motion-api/agent-bridge/projects/proj-1/history') {
        return new Response(
          JSON.stringify({
            projectId: 'proj-1',
            sessionId: 'sess-1',
            messages: [],
            threads: {},
            activeRun: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/motion-api/agent-bridge/projects/proj-1/thread?provider=claude' && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ projectId: 'proj-1', threads: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/motion-api/agent-bridge/projects/proj-1/turns/prepare') {
        return new Response(
          JSON.stringify({
            runId: 'run-desktop-1',
            projectId: 'proj-1',
            sessionId: 'sess-1',
            provider: 'claude',
            prompt: '[Context]\nEdit hero',
            mcp: { mcpUrl: 'https://studio.example.com/mcp', bearerToken: 'om_pat_12345678_ephemeral' },
            timeoutMs: 600_000,
            attachments: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/motion-api/agent-bridge/projects/proj-1/turns/complete') {
        return new Response(
          JSON.stringify({
            runId: 'run-desktop-1',
            projectId: 'proj-1',
            messageId: 'msg-saved-1',
            cliSessionId: 'cli-desktop-99',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('unexpected url: ' + url, { status: 404 });
    });

    const status = await fetchLocalAgentStatus(true);
    expect(status.enabled).toBe(true);
    expect(status.defaultProvider).toBe('claude');
    expect(invokeSpy).toHaveBeenCalledWith(HOST_CAPABILITIES.LOCAL_AGENT, 'getStatus', {
      forceRefresh: true,
    });

    const history = await fetchLocalAgentHistory('proj-1');
    expect(history.activeRun).toEqual({ runId: 'run-active', provider: 'claude' });

    await resetLocalAgentThread('proj-1', 'claude');

    const events: AgentStreamEvent[] = [];
    await streamLocalAgentTurn('proj-1', { provider: 'claude', prompt: 'Edit hero' }, ev =>
      events.push(ev),
    );

    expect(events.map(e => e.type)).toEqual(['run_started', 'text_delta', 'run_completed']);
    const completed = events[2];
    expect(completed?.type).toBe('run_completed');
    if (completed?.type === 'run_completed') {
      expect(completed.messageId).toBe('msg-saved-1');
      expect(completed.cliSessionId).toBe('cli-desktop-99');
    }

    const completeCall = fetchSpy.mock.calls.find(
      ([url]) => String(url) === '/motion-api/agent-bridge/projects/proj-1/turns/complete',
    );
    expect(completeCall).toBeTruthy();
    const completeBody = JSON.parse(String(completeCall?.[1]?.body ?? '{}')) as {
      mcpToken?: string;
      status?: string;
    };
    expect(completeBody.mcpToken).toBe('om_pat_12345678_ephemeral');
    expect(completeBody.status).toBe('completed');

    expect(await abortLocalAgentRun('run-desktop-1')).toBe(true);
    expect(await canPickWorkBuddyLocation()).toBe(true);
    expect(await pickWorkBuddyLocation()).toEqual({
      canceled: false,
      path: '/custom/WorkBuddy/cli/bin/codebuddy',
    });
    expect(await clearWorkBuddyLocation()).toEqual({ cleared: true });
  });

  it('falls back to /motion-api/local-agent when Desktop host bridge is absent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ enabled: false, defaultProvider: 'claude', providers: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const status = await fetchLocalAgentStatus();
    expect(status.enabled).toBe(false);
    expect(fetchSpy).toHaveBeenCalledWith(
      '/motion-api/local-agent/status',
      expect.objectContaining({ method: 'GET' }),
    );
  });
});
