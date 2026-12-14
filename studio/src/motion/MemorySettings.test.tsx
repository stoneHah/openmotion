// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryRecord } from '../../../shared/memory';
import { I18nProvider } from '../i18n/I18n';
import { resetAccountSummaryCacheForTest } from './AccountSettings';
import { MemorySettings } from './MemorySettings';
import { SettingsCenter } from './SettingsCenter';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  resetAccountSummaryCacheForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const SAMPLE_PERSONAL: MemoryRecord = {
  id: '11111111-1111-4111-8111-111111111101',
  workspaceId: '00000000-0000-4000-8000-000000000001',
  scope: 'user',
  ownerUserId: '00000000-0000-4000-8000-000000000002',
  projectId: null,
  category: 'preference',
  title: 'Fast 1.5s pacing',
  content: 'Keep product demo shots around 1.5 seconds and avoid centered captions.',
  tags: ['pacing', 'captions'],
  linkedAssetIds: ['22222222-2222-4222-8222-222222222201'],
  linkedAssets: [
    {
      assetId: '22222222-2222-4222-8222-222222222201',
      versionId: '33333333-3333-4333-8333-333333333301',
      name: 'Brand Logo.png',
      modality: 'image',
    },
  ],
  pinned: true,
  importance: 4,
  status: 'active',
  source: 'manual',
  sourceRunId: null,
  confidence: null,
  supersededById: null,
  createdByUserId: '00000000-0000-4000-8000-000000000002',
  approvedByUserId: null,
  approvedAt: null,
  lastUsedAt: null,
  useCount: 3,
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

const SAMPLE_PENDING: MemoryRecord = {
  ...SAMPLE_PERSONAL,
  id: '11111111-1111-4111-8111-111111111102',
  scope: 'workspace',
  ownerUserId: null,
  category: 'brand',
  title: 'New 2026 Brand Slogan',
  content: 'Always end launch films with "Move at light speed".',
  tags: ['brand'],
  linkedAssetIds: [],
  linkedAssets: [],
  pinned: false,
  status: 'pending',
  source: 'auto_extract',
  confidence: 0.92,
  createdByName: 'Bob Editor',
  proposalMeta: {
    sourceProjectId: '44444444-4444-4444-8444-444444444441',
    sourceProjectTitle: 'Spring Launch Film',
    reason: 'Extracted updated company brand slogan from conversation.',
    replacesMemory: {
      id: '11111111-1111-4111-8111-111111111109',
      title: '2025 Brand Slogan',
      content: 'Always end launch films with "Design in motion".',
      category: 'brand',
      tags: ['brand'],
    },
  },
};

const SAMPLE_SUPERSEDED: MemoryRecord = {
  ...SAMPLE_PERSONAL,
  id: '11111111-1111-4111-8111-111111111103',
  title: 'Slow 3s pacing (legacy)',
  content: 'Keep product demo shots around 3 seconds.',
  pinned: false,
  status: 'superseded',
  supersededById: SAMPLE_PERSONAL.id,
  supersededByTitle: SAMPLE_PERSONAL.title,
};

function makeJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function stubAccountAndMemoryFetch(options: {
  role?: 'owner' | 'admin' | 'editor' | 'viewer';
  initialMemories?: MemoryRecord[];
} = {}) {
  const role = options.role ?? 'owner';
  const records: MemoryRecord[] = [...(options.initialMemories ?? [SAMPLE_PERSONAL, SAMPLE_PENDING])];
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
        user: { id: '00000000-0000-4000-8000-000000000002', displayName: 'Test User' },
        activeWorkspace: {
          id: '00000000-0000-4000-8000-000000000001',
          slug: 'dev',
          name: 'Dev Workspace',
          role,
        },
      });
    }

    if (url.startsWith('/motion-api/memories')) {
      const parsed = new URL(url, 'http://localhost');
      const pathname = parsed.pathname;

      if (method === 'GET' && pathname === '/motion-api/memories') {
        const scope = parsed.searchParams.get('scope');
        const status = parsed.searchParams.get('status');
        const query = (parsed.searchParams.get('query') ?? '').toLowerCase();
        const filtered = records.filter((item) => {
          if (scope && scope !== 'all' && item.scope !== scope) return false;
          if (status && status !== 'all' && item.status !== status) return false;
          if (query && !`${item.title} ${item.content}`.toLowerCase().includes(query)) return false;
          return true;
        });
        const pendingCount = records.filter((r) => r.scope === 'workspace' && r.status === 'pending').length;
        return makeJsonResponse({
          items: filtered,
          total: filtered.length,
          pendingCount,
          limit: 100,
          offset: 0,
        });
      }

      if (method === 'POST' && pathname === '/motion-api/memories') {
        const created: MemoryRecord = {
          ...SAMPLE_PERSONAL,
          id: `11111111-1111-4111-8111-1111111111${String(records.length + 10)}`,
          scope: body.scope,
          ownerUserId: body.scope === 'user' ? '00000000-0000-4000-8000-000000000002' : null,
          category: body.category,
          title: body.title,
          content: body.content,
          tags: body.tags ?? [],
          linkedAssetIds: body.linkedAssetIds ?? [],
          linkedAssets: [],
          pinned: Boolean(body.pinned),
          importance: body.importance ?? 3,
          status: body.scope === 'workspace' && role === 'editor' ? 'pending' : 'active',
        };
        records.push(created);
        return makeJsonResponse({ memory: created }, 201);
      }

      const reviewMatch = pathname.match(/^\/motion-api\/memories\/([^/]+)\/review$/);
      if (method === 'POST' && reviewMatch) {
        const id = decodeURIComponent(reviewMatch[1]);
        const idx = records.findIndex((r) => r.id === id);
        if (idx >= 0) {
          records[idx] = {
            ...records[idx],
            ...(body.title ? { title: body.title } : {}),
            ...(body.content ? { content: body.content } : {}),
            status: body.decision === 'approve' ? 'active' : 'rejected',
          };
          return makeJsonResponse({ memory: records[idx] });
        }
        return makeJsonResponse({ error: 'Not found' }, 404);
      }

      const restoreMatch = pathname.match(/^\/motion-api\/memories\/([^/]+)\/restore$/);
      if (method === 'POST' && restoreMatch) {
        const id = decodeURIComponent(restoreMatch[1]);
        const idx = records.findIndex((r) => r.id === id);
        if (idx >= 0) {
          records[idx] = {
            ...records[idx],
            status: 'active',
            supersededById: null,
          };
          return makeJsonResponse({ memory: records[idx] });
        }
        return makeJsonResponse({ error: 'Not found' }, 404);
      }

      const idMatch = pathname.match(/^\/motion-api\/memories\/([^/]+)$/);
      if (idMatch) {
        const id = decodeURIComponent(idMatch[1]);
        const idx = records.findIndex((r) => r.id === id);
        if (idx < 0) return makeJsonResponse({ error: 'Not found' }, 404);
        if (method === 'PATCH') {
          records[idx] = { ...records[idx], ...body };
          return makeJsonResponse({ memory: records[idx] });
        }
        if (method === 'DELETE') {
          records.splice(idx, 1);
          return makeJsonResponse({ deleted: true, id });
        }
      }
    }

    return makeJsonResponse({});
  });

  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, calls, records };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

describe('MemorySettings', () => {
  it('renders personal memories with linked assets and supports pinning, disabling, and deleting', async () => {
    const { calls } = stubAccountAndMemoryFetch({ role: 'owner' });

    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider initialLocale="en">
          <MemorySettings />
        </I18nProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain('Fast 1.5s pacing');
    expect(container.textContent).toContain('Brand Logo.png');
    expect(container.querySelector('[data-pending-count="1"]')?.textContent).toBe('1');

    // Toggle pin off.
    const unpinBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin memory"]');
    expect(unpinBtn).not.toBeNull();
    await act(async () => unpinBtn!.click());
    await flush();
    expect(
      calls.some(
        (c) =>
          c.method === 'PATCH' &&
          c.url.includes(SAMPLE_PERSONAL.id) &&
          (c.body as { pinned?: boolean })?.pinned === false,
      ),
    ).toBe(true);

    // Disable memory via switch toggle.
    const switchBtn = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Enable memory Fast 1.5s pacing"]',
    );
    expect(switchBtn).not.toBeNull();
    await act(async () => switchBtn!.click());
    await flush();
    expect(
      calls.some(
        (c) =>
          c.method === 'PATCH' &&
          c.url.includes(SAMPLE_PERSONAL.id) &&
          (c.body as { status?: string })?.status === 'disabled',
      ),
    ).toBe(true);

    // Delete memory.
    const deleteBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Delete memory"]');
    expect(deleteBtn).not.toBeNull();
    await act(async () => deleteBtn!.click());
    await flush();
    expect(calls.some((c) => c.method === 'DELETE' && c.url.includes(SAMPLE_PERSONAL.id))).toBe(true);
    expect(container.textContent).toContain('No personal memories yet');
  });

  it('creates a memory via MemoryEditorModal and allows owner to approve pending proposals', async () => {
    const { calls } = stubAccountAndMemoryFetch({ role: 'owner' });

    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider initialLocale="en">
          <MemorySettings />
        </I18nProvider>,
      );
    });
    await flush();

    // Open New memory modal.
    const addBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Add memory',
    );
    expect(addBtn).toBeTruthy();
    await act(async () => addBtn!.click());
    await flush();

    const titleInput = document.body.querySelector<HTMLInputElement>('input[type="text"]');
    const contentInput = document.body.querySelector<HTMLTextAreaElement>('textarea');
    expect(titleInput).not.toBeNull();
    expect(contentInput).not.toBeNull();

    const setNativeValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      setter?.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    await act(async () => {
      setNativeValue(titleInput!, 'Audio Ducking Rule');
      setNativeValue(contentInput!, 'Always duck background music to 0.22 under voiceover.');
    });

    const saveBtn = Array.from(document.body.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save memory',
    );
    expect(saveBtn).toBeTruthy();
    await act(async () => saveBtn!.click());
    await flush();

    expect(
      calls.some(
        (c) =>
          c.method === 'POST' &&
          c.url === '/motion-api/memories' &&
          (c.body as { title?: string })?.title === 'Audio Ducking Rule',
      ),
    ).toBe(true);

    // Switch to Pending review tab and approve proposal.
    const pendingTab = Array.from(container.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.includes('Pending review'),
    ) as HTMLElement;
    expect(pendingTab).toBeTruthy();
    await act(async () => pendingTab.click());
    await flush();

    expect(container.textContent).toContain('New 2026 Brand Slogan');
    const approveBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Approve',
    );
    expect(approveBtn).toBeTruthy();
    await act(async () => approveBtn!.click());
    await flush();

    expect(
      calls.some(
        (c) =>
          c.method === 'POST' &&
          c.url.includes(`${SAMPLE_PENDING.id}/review`) &&
          (c.body as { decision?: string })?.decision === 'approve',
      ),
    ).toBe(true);
  });

  it('wires Memory entry and pending badge into SettingsCenter', async () => {
    stubAccountAndMemoryFetch({ role: 'owner' });

    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider initialLocale="en">
          <SettingsCenter section="memory" onSection={() => {}} openConnections={() => {}} />
        </I18nProvider>,
      );
    });
    await flush();

    expect(container.querySelector('[data-memory-settings="true"]')).not.toBeNull();
    const navButtons = Array.from(container.querySelectorAll('nav button'));
    const memoryNav = navButtons.find((btn) => btn.textContent?.includes('Memory'));
    expect(memoryNav).toBeTruthy();
    expect(memoryNav?.querySelector('[data-nav-badge]')?.textContent).toBe('1');
  });

  it('displays pending proposal source, replacement diff, edit-and-approve flow, and one-click superseded history restore', async () => {
    const { calls } = stubAccountAndMemoryFetch({
      role: 'owner',
      initialMemories: [SAMPLE_PERSONAL, SAMPLE_SUPERSEDED, SAMPLE_PENDING],
    });

    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider initialLocale="en">
          <MemorySettings />
        </I18nProvider>,
      );
    });
    await flush();

    // Expand "History & replaced" in Personal tab and restore the superseded memory.
    const historySection = container.querySelector('[data-memory-history="true"]');
    expect(historySection).not.toBeNull();
    const historyToggle = historySection?.querySelector<HTMLButtonElement>('button');
    expect(historyToggle?.textContent).toContain('History & replaced (1)');
    await act(async () => historyToggle!.click());
    await flush();

    expect(container.textContent).toContain('Slow 3s pacing (legacy)');
    expect(container.textContent).toContain('Replaced by Fast 1.5s pacing');
    const restoreBtn = Array.from(historySection!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Restore',
    );
    expect(restoreBtn).toBeTruthy();
    await act(async () => restoreBtn!.click());
    await flush();
    expect(
      calls.some(
        (c) => c.method === 'POST' && c.url.includes(`${SAMPLE_SUPERSEDED.id}/restore`),
      ),
    ).toBe(true);

    // Switch to Pending review tab and verify source metadata + replacement diff comparison.
    const pendingTab = Array.from(container.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.includes('Pending review'),
    ) as HTMLElement;
    await act(async () => pendingTab.click());
    await flush();

    expect(container.querySelector('[data-proposal-source="true"]')?.textContent).toContain('Bob Editor');
    expect(container.querySelector('[data-proposal-source="true"]')?.textContent).toContain(
      'Spring Launch Film',
    );
    expect(container.textContent).toContain('Auto-extracted');
    expect(container.textContent).toContain('Confidence 92%');

    const diffBlock = container.querySelector('[data-proposal-diff="true"]');
    expect(diffBlock).not.toBeNull();
    expect(diffBlock?.textContent).toContain('2025 Brand Slogan');
    expect(diffBlock?.textContent).toContain('Design in motion');
    expect(diffBlock?.textContent).toContain('New 2026 Brand Slogan');
    expect(diffBlock?.textContent).toContain('Move at light speed');

    // Open Edit & approve modal and submit edited approval.
    const editApproveBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Edit & approve',
    );
    expect(editApproveBtn).toBeTruthy();
    await act(async () => editApproveBtn!.click());
    await flush();

    const titleInput = document.body.querySelector<HTMLInputElement>('input[type="text"]');
    expect(titleInput).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(titleInput!, 'Final 2026 Brand Slogan');
      titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const approveSaveBtn = Array.from(document.body.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Approve & save',
    );
    expect(approveSaveBtn).toBeTruthy();
    await act(async () => approveSaveBtn!.click());
    await flush();

    expect(
      calls.some(
        (c) =>
          c.method === 'POST' &&
          c.url.includes(`${SAMPLE_PENDING.id}/review`) &&
          (c.body as { decision?: string; title?: string })?.decision === 'approve' &&
          (c.body as { decision?: string; title?: string })?.title === 'Final 2026 Brand Slogan',
      ),
    ).toBe(true);
  });
});
