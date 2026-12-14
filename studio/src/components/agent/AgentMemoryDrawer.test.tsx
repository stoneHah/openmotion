// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryEventRecord, MemoryRecord, RecalledMemorySummary } from '../../../../shared/memory';
import { I18nProvider } from '../../i18n/I18n';
import { resetAccountSummaryCacheForTest } from '../../motion/AccountSettings';
import { AgentMemoryDrawer } from './AgentMemoryDrawer';
import { AgentMemoryFeedbackPill } from './AgentMemoryFeedbackPill';
import { AgentSidebarPanel } from './AgentSidebarPanel';
import { useAgentPanelStore } from './agentPanelStore';
import * as localAgentClient from './localAgentClient';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT_ID = '44444444-4444-4444-8444-444444444441';
const WID = '00000000-0000-4000-8000-000000000001';
const UID = '00000000-0000-4000-8000-000000000002';

const SAMPLE_PROJECT_MEM: MemoryRecord = {
  id: '11111111-1111-4111-8111-111111111101',
  workspaceId: WID,
  scope: 'project',
  ownerUserId: null,
  projectId: PROJECT_ID,
  category: 'project_decision',
  title: 'Opening 2s macro hook',
  content: 'Open with a low-angle macro hero shot for 2 seconds.',
  tags: ['hook'],
  linkedAssetIds: [],
  linkedAssets: [],
  pinned: true,
  importance: 5,
  status: 'active',
  source: 'manual',
  sourceRunId: null,
  confidence: null,
  supersededById: null,
  createdByUserId: UID,
  approvedByUserId: null,
  approvedAt: null,
  lastUsedAt: null,
  useCount: 2,
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

const SAMPLE_USER_MEM: MemoryRecord = {
  ...SAMPLE_PROJECT_MEM,
  id: '11111111-1111-4111-8111-111111111102',
  scope: 'user',
  ownerUserId: UID,
  projectId: null,
  category: 'preference',
  title: 'Fast 1.5s cuts',
  content: 'Keep product demo cuts brisk at 1.5s and avoid centered captions.',
  pinned: false,
  importance: 4,
};

const SAMPLE_WORKSPACE_MEM: MemoryRecord = {
  ...SAMPLE_PROJECT_MEM,
  id: '11111111-1111-4111-8111-111111111103',
  scope: 'workspace',
  ownerUserId: null,
  projectId: null,
  category: 'brand',
  title: 'Brand tagline',
  content: 'Always end launch films with "Design in motion".',
  pinned: true,
  importance: 5,
};

function makeJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

let root: Root | undefined;

beforeEach(() => {
  sessionStorage.clear();
  resetAccountSummaryCacheForTest();
  useAgentPanelStore.setState({
    status: null,
    loadingStatus: false,
    statusError: null,
    provider: 'claude',
    modelByProvider: {},
    mode: 'auto',
    includeContext: true,
    pendingPrompt: null,
    byProject: {},
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  resetAccountSummaryCacheForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubMemoryFetch(role: 'owner' | 'editor' = 'owner') {
  const records: MemoryRecord[] = [SAMPLE_PROJECT_MEM, SAMPLE_USER_MEM, SAMPLE_WORKSPACE_MEM];
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });

    if (url.startsWith('/motion-api/account')) {
      return makeJsonResponse({
        authenticated: true,
        authMode: 'dev',
        user: { id: UID, displayName: 'Test Owner' },
        activeWorkspace: { id: WID, slug: 'dev', name: 'Dev WS', role },
      });
    }

    if (url.startsWith('/motion-api/memories')) {
      const parsed = new URL(url, 'http://localhost');
      const pathname = parsed.pathname;

      if (method === 'GET' && pathname === '/motion-api/memories') {
        return makeJsonResponse({
          items: records,
          total: records.length,
          pendingCount: 1,
          limit: 60,
          offset: 0,
        });
      }

      if (method === 'POST' && pathname === '/motion-api/memories') {
        const created: MemoryRecord = {
          ...SAMPLE_PROJECT_MEM,
          id: '11111111-1111-4111-8111-111111111199',
          scope: body.scope,
          projectId: body.scope === 'project' ? body.projectId ?? PROJECT_ID : null,
          ownerUserId: body.scope === 'user' ? UID : null,
          category: body.category,
          title: body.title,
          content: body.content,
          pinned: Boolean(body.pinned),
          status: 'active',
        };
        records.push(created);
        return makeJsonResponse({ memory: created }, 201);
      }

      const undoMatch = pathname.match(/^\/motion-api\/memories\/events\/([^/]+)\/undo$/);
      if (method === 'POST' && undoMatch) {
        return makeJsonResponse({
          undoneEventId: decodeURIComponent(undoMatch[1]),
          action: 'deleted_created_memory',
        });
      }

      const reviewMatch = pathname.match(/^\/motion-api\/memories\/([^/]+)\/review$/);
      if (method === 'POST' && reviewMatch) {
        const id = decodeURIComponent(reviewMatch[1]);
        return makeJsonResponse({ memory: { ...SAMPLE_WORKSPACE_MEM, id, status: 'active' } });
      }

      const idMatch = pathname.match(/^\/motion-api\/memories\/([^/]+)$/);
      if (idMatch) {
        const id = decodeURIComponent(idMatch[1]);
        const idx = records.findIndex((r) => r.id === id);
        if (method === 'GET') {
          return idx >= 0
            ? makeJsonResponse({ memory: records[idx] })
            : makeJsonResponse({ error: 'Not found' }, 404);
        }
        if (method === 'PATCH' && idx >= 0) {
          records[idx] = { ...records[idx], ...body };
          return makeJsonResponse({ memory: records[idx] });
        }
      }
    }

    return makeJsonResponse({});
  });

  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, calls, records };
}

describe('AgentMemoryDrawer and AgentMemoryFeedbackPill', () => {
  it('groups project, personal, and workspace memories and supports pin/disable toggles in the drawer', async () => {
    const { calls } = stubMemoryFetch('owner');
    const onToggleUseMemory = vi.fn();
    const toasts: string[] = [];

    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider initialLocale="en">
          <AgentMemoryDrawer
            projectId={PROJECT_ID}
            useMemory={true}
            onToggleUseMemory={onToggleUseMemory}
            showToast={(msg) => toasts.push(msg)}
          />
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="agent-memory-drawer-trigger"]');
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());
    await flush();

    expect(document.body.textContent).toContain('Opening 2s macro hook');
    expect(document.body.textContent).toContain('Fast 1.5s cuts');
    expect(document.body.textContent).toContain('Brand tagline');
    expect(document.body.textContent).toContain('1 pending');

    // Toggle chat memory switch off.
    const useMemorySwitch = document.body.querySelector<HTMLElement>(
      '[role="switch"][aria-label="Use memory in this chat"]',
    );
    expect(useMemorySwitch).not.toBeNull();
    await act(async () => useMemorySwitch!.click());
    expect(onToggleUseMemory).toHaveBeenCalledWith(false);
    expect(toasts.some((msg) => msg.includes('paused'))).toBe(true);

    // Pin personal memory.
    const personalGroup = document.body.querySelector('[data-memory-group="user"]');
    const pinBtn = personalGroup?.querySelector<HTMLButtonElement>('button[aria-label="Pin memory"]');
    expect(pinBtn).not.toBeNull();
    await act(async () => pinBtn!.click());
    await flush();
    expect(
      calls.some(
        (c) =>
          c.method === 'PATCH' &&
          c.url.includes(SAMPLE_USER_MEM.id) &&
          (c.body as { pinned?: boolean })?.pinned === true,
      ),
    ).toBe(true);

    // Disable project memory.
    const projectDisableSwitch = document.body.querySelector<HTMLElement>(
      `[role="switch"][aria-label="Enable memory ${SAMPLE_PROJECT_MEM.title}"]`,
    );
    expect(projectDisableSwitch).not.toBeNull();
    await act(async () => projectDisableSwitch!.click());
    await flush();
    expect(
      calls.some(
        (c) =>
          c.method === 'PATCH' &&
          c.url.includes(SAMPLE_PROJECT_MEM.id) &&
          (c.body as { status?: string })?.status === 'disabled',
      ),
    ).toBe(true);
  });

  it('passes useMemory=false from AgentSidebarPanel when incognito toggle is off and renders collapsible recall pill', async () => {
    stubMemoryFetch('owner');

    vi.spyOn(localAgentClient, 'fetchLocalAgentStatus').mockResolvedValue({
      enabled: true,
      defaultProvider: 'claude',
      providers: [
        { id: 'claude', label: 'Claude Code', bin: 'claude', installed: true, models: [] },
      ],
    });
    vi.spyOn(localAgentClient, 'fetchLocalAgentHistory').mockResolvedValue({
      projectId: PROJECT_ID,
      sessionId: 'sess-1',
      messages: [],
      threads: {},
      activeRun: null,
    });

    const sentRequests: Array<{ useMemory?: boolean; prompt: string }> = [];
    vi.spyOn(localAgentClient, 'streamLocalAgentTurn').mockImplementation(
      async (_projectId, req, onEvent) => {
        sentRequests.push({ useMemory: req.useMemory, prompt: req.prompt });
        onEvent({
          type: 'run_started',
          runId: 'run-1',
          sessionId: 'sess-1',
          provider: 'claude',
          ...(req.useMemory !== false
            ? {
                recalledMemories: [
                  {
                    id: SAMPLE_PROJECT_MEM.id,
                    scope: 'project',
                    category: 'project_decision',
                    title: SAMPLE_PROJECT_MEM.title,
                    pinned: true,
                    reason: 'core_pinned',
                  },
                ],
              }
            : {}),
        });
        onEvent({ type: 'text_delta', runId: 'run-1', delta: 'Done!' });
        onEvent({
          type: 'run_completed',
          runId: `run-${sentRequests.length}`,
          messageId: `msg-assistant-${sentRequests.length}`,
          text: 'Done!',
        });
      },
    );

    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider initialLocale="en">
          <AgentSidebarPanel projectId={PROJECT_ID} />
        </I18nProvider>,
      );
    });
    await flush();

    // Open memory drawer and disable memory for this chat.
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="agent-memory-drawer-trigger"]');
    await act(async () => trigger!.click());
    await flush();
    const useMemorySwitch = document.body.querySelector<HTMLElement>(
      '[role="switch"][aria-label="Use memory in this chat"]',
    );
    await act(async () => useMemorySwitch!.click());
    await flush();

    // Incognito notice and paused chip appear.
    expect(document.body.querySelector('[data-testid="memory-incognito-notice"]')).not.toBeNull();
    const pausedChip = container.querySelector<HTMLButtonElement>('[data-testid="agent-memory-paused-chip"]');
    expect(pausedChip).not.toBeNull();

    // Send a prompt via starter button while memory is paused -> useMemory: false.
    const starterBtn = container.querySelector<HTMLButtonElement>('.om-agent-starter-btn');
    expect(starterBtn).not.toBeNull();
    await act(async () => starterBtn!.click());
    await flush();
    expect(sentRequests[0]?.useMemory).toBe(false);
    expect(container.querySelector('[data-testid="agent-memory-feedback-pill"]')).toBeNull();

    // Re-enable memory via paused chip and send again -> useMemory: true and recall pill appears.
    await act(async () => pausedChip!.click());
    await flush();
    await act(async () => {
      await useAgentPanelStore.getState().sendMessage({
        projectId: PROJECT_ID,
        prompt: 'Tighten the intro hook.',
      });
    });
    await flush();
    expect(sentRequests[1]?.useMemory).toBe(true);
    const pill = container.querySelector('[data-testid="agent-memory-feedback-pill"]');
    expect(pill?.textContent).toContain('Referenced 1 memory');
  });

  it('expands AgentMemoryFeedbackPill and triggers Edit, Undo, and Approve now actions', async () => {
    const { calls } = stubMemoryFetch('owner');
    const onEditMemory = vi.fn();
    const onUndoEvent = vi.fn(async () => {});
    const toasts: string[] = [];

    const recalled: RecalledMemorySummary[] = [
      {
        id: SAMPLE_PROJECT_MEM.id,
        scope: 'project',
        category: 'project_decision',
        title: SAMPLE_PROJECT_MEM.title,
        pinned: true,
        reason: 'semantic_match',
      },
    ];
    const events: MemoryEventRecord[] = [
      {
        id: 'ev-created-1',
        workspaceId: WID,
        memoryId: SAMPLE_USER_MEM.id,
        projectId: PROJECT_ID,
        runId: 'run-1',
        actorUserId: UID,
        eventType: 'created',
        summary: { title: SAMPLE_USER_MEM.title, scope: 'user', category: 'preference' },
        createdAt: '2026-12-14T00:01:00.000Z',
      },
      {
        id: 'ev-proposed-1',
        workspaceId: WID,
        memoryId: SAMPLE_WORKSPACE_MEM.id,
        projectId: PROJECT_ID,
        runId: 'run-1',
        actorUserId: UID,
        eventType: 'proposed',
        summary: { title: 'Proposed Brand Slogan', scope: 'workspace', category: 'brand' },
        createdAt: '2026-12-14T00:01:05.000Z',
      },
    ];

    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider initialLocale="en">
          <AgentMemoryFeedbackPill
            recalledMemories={recalled}
            memoryEvents={events}
            onEditMemory={onEditMemory}
            onUndoEvent={onUndoEvent}
            showToast={(msg) => toasts.push(msg)}
          />
        </I18nProvider>,
      );
    });

    const toggleBtn = container.querySelector<HTMLButtonElement>('.om-memory-pill-trigger');
    expect(toggleBtn?.textContent).toContain('Referenced 1 memory');
    expect(toggleBtn?.textContent).toContain('Saved 1 new memory');
    expect(toggleBtn?.textContent).toContain('Submitted 1 workspace proposal');

    // Expand details.
    await act(async () => toggleBtn!.click());
    await flush();
    expect(container.querySelector('[data-testid="agent-memory-feedback-details"]')).not.toBeNull();
    expect(container.textContent).toContain(SAMPLE_PROJECT_MEM.title);
    expect(container.textContent).toContain('Proposed Brand Slogan');

    // Click Approve now on pending proposal.
    const approveBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Approve now',
    );
    expect(approveBtn).toBeTruthy();
    await act(async () => approveBtn!.click());
    await flush();
    expect(
      calls.some(
        (c) =>
          c.method === 'POST' &&
          c.url.includes(`${SAMPLE_WORKSPACE_MEM.id}/review`) &&
          (c.body as { decision?: string })?.decision === 'approve',
      ),
    ).toBe(true);

    // Click Edit on recalled memory.
    const editBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Edit',
    );
    expect(editBtn).toBeTruthy();
    await act(async () => editBtn!.click());
    await flush();
    expect(onEditMemory).toHaveBeenCalledTimes(1);
    expect(onEditMemory.mock.calls[0][0].id).toBe(SAMPLE_PROJECT_MEM.id);

    // Click Undo on created memory event.
    const undoBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Undo',
    );
    expect(undoBtn).toBeTruthy();
    await act(async () => undoBtn!.click());
    await flush();
    expect(onUndoEvent).toHaveBeenCalledWith('ev-created-1');
    expect(toasts.some((msg) => msg.includes('undone'))).toBe(true);
  });

  it('supports standalone one-click undo via POST /motion-api/memories/events/:eventId/undo with built-in useToast feedback', async () => {
    const { calls } = stubMemoryFetch('owner');

    const events: MemoryEventRecord[] = [
      {
        id: 'ev-auto-superseded-1',
        workspaceId: WID,
        memoryId: SAMPLE_USER_MEM.id,
        projectId: PROJECT_ID,
        runId: 'run-auto-1',
        actorUserId: UID,
        eventType: 'superseded',
        summary: {
          title: 'Steady 2.5s cuts',
          previousTitle: 'Fast 1.5s cuts',
          scope: 'user',
          category: 'preference',
          source: 'auto_extract',
        },
        createdAt: '2026-12-14T00:02:00.000Z',
      },
    ];

    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider initialLocale="en">
          <AgentMemoryFeedbackPill memoryEvents={events} />
        </I18nProvider>,
      );
    });

    const toggleBtn = container.querySelector<HTMLButtonElement>('.om-memory-pill-trigger');
    expect(toggleBtn?.textContent).toContain('Saved 1 new memory');
    await act(async () => toggleBtn!.click());
    await flush();

    expect(container.textContent).toContain('Auto-extracted');
    expect(container.textContent).toContain('Updated');

    const undoBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Undo',
    );
    expect(undoBtn).toBeTruthy();
    await act(async () => undoBtn!.click());
    await flush();

    expect(
      calls.some(
        (c) =>
          c.method === 'POST' &&
          c.url === '/motion-api/memories/events/ev-auto-superseded-1/undo',
      ),
    ).toBe(true);
    expect(document.body.textContent).toContain('Previous memory version restored.');
  });
});
