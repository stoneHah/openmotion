import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PAT_SCOPES, type AuthContext } from '../src/contracts/auth.ts';
import type { Database } from '../src/db/client.ts';
import { parseConfig } from '../src/infra/config.ts';
import {
  InMemoryMcpSessionStore,
  McpStreamableHttpHandler,
  McpToolDispatcher,
  MEMORY_CONTEXT_RESOURCE_URI,
} from '../src/mcp/index.ts';
import type { MemoryService } from '../src/services/memory-service.ts';
import {
  LocalAgentRunnerService,
  buildEmbeddedAgentPrompt,
} from '../src/services/local-agent/index.ts';
import type { MemoryRecord, RecalledMemorySummary } from '../shared/memory.ts';

const WID = '11111111-1111-4111-8111-111111111111';
const UID = '22222222-2222-4222-8222-222222222222';
const PID = '33333333-3333-4333-8333-333333333333';
const SID = '44444444-4444-4444-8444-444444444444';
const MID_1 = '55555555-5555-4555-8555-555555555551';
const MID_2 = '55555555-5555-4555-8555-555555555552';

function baseConfig() {
  return parseConfig({
    NODE_ENV: 'development',
    AUTH_MODE: 'dev',
    MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: 'postgres://openmotion:test@127.0.0.1:5432/openmotion',
    REDIS_URL: 'redis://127.0.0.1:6379',
    LOCAL_AGENT_BRIDGE_ENABLED: 'true',
  });
}

function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    workspaceId: WID,
    userId: UID,
    role: 'owner',
    scopes: [...PAT_SCOPES],
    authMode: 'dev',
    authMethod: 'dev_bypass',
    ...overrides,
  };
}

function makeFakeMemoryService() {
  const items: MemoryRecord[] = [];
  const recordedRecalls: Array<{ recalled: readonly RecalledMemorySummary[]; projectId?: string | null; runId?: string | null }> = [];
  let seq = 0;

  const service = {
    async listMemories(_auth: AuthContext, filter: Record<string, unknown> = {}) {
      const query = typeof filter.query === 'string' ? filter.query.toLowerCase() : '';
      const filtered = items.filter((item) => {
        if (filter.scope && filter.scope !== 'all' && item.scope !== filter.scope) return false;
        if (filter.projectId && item.scope === 'project' && item.projectId !== filter.projectId) return false;
        if (query && !`${item.title} ${item.content}`.toLowerCase().includes(query)) return false;
        return true;
      });
      return {
        items: filtered,
        total: filtered.length,
        pendingCount: items.filter((i) => i.scope === 'workspace' && i.status === 'pending').length,
        limit: 50,
        offset: 0,
      };
    },
    async createMemory(auth: AuthContext, input: Record<string, unknown>) {
      seq += 1;
      const scope = input.scope as MemoryRecord['scope'];
      const isPending =
        scope === 'workspace' && (input.proposeOnly === true || (auth.role !== 'owner' && auth.role !== 'admin'));
      const record: MemoryRecord = {
        id: seq === 1 ? MID_1 : MID_2,
        workspaceId: auth.workspaceId,
        scope,
        ownerUserId: scope === 'user' ? auth.userId : null,
        projectId: scope === 'project' ? String(input.projectId ?? PID) : null,
        category: input.category as MemoryRecord['category'],
        title: String(input.title),
        content: String(input.content),
        tags: Array.isArray(input.tags) ? (input.tags as string[]) : [],
        linkedAssetIds: Array.isArray(input.linkedAssetIds) ? (input.linkedAssetIds as string[]) : [],
        linkedAssets: [],
        pinned: Boolean(input.pinned),
        importance: Number(input.importance ?? 3),
        status: isPending ? 'pending' : 'active',
        source: (input.source as MemoryRecord['source']) ?? 'agent_tool',
        sourceRunId: null,
        confidence: null,
        supersededById: null,
        createdByUserId: auth.userId,
        approvedByUserId: isPending ? null : auth.userId,
        approvedAt: isPending ? null : new Date().toISOString(),
        lastUsedAt: null,
        useCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      items.push(record);
      return record;
    },
    async updateMemory(_auth: AuthContext, id: string, patch: Record<string, unknown>) {
      const idx = items.findIndex((i) => i.id === id);
      if (idx === -1) throw new Error('not found');
      const updated = { ...items[idx], ...patch } as MemoryRecord;
      items[idx] = updated;
      return updated;
    },
    async deleteMemory(_auth: AuthContext, id: string) {
      const idx = items.findIndex((i) => i.id === id);
      if (idx >= 0) items.splice(idx, 1);
      return { deleted: true as const, id };
    },
    async buildCoreMemoryContext(_auth: AuthContext, options?: { projectId?: string }) {
      const active = items.filter(
        (i) => i.status === 'active' && (i.scope !== 'project' || i.projectId === options?.projectId),
      );
      if (active.length === 0) {
        return { promptBlock: '', recalled: [], memoryIds: [] };
      }
      const promptBlock = active.map((m) => `- **${m.title}**: ${m.content}`).join('\n');
      const recalled: RecalledMemorySummary[] = active.map((m) => ({
        id: m.id,
        scope: m.scope,
        category: m.category,
        title: m.title,
        pinned: m.pinned,
        reason: m.pinned ? 'core_pinned' : 'core_priority',
      }));
      return {
        promptBlock,
        recalled,
        memoryIds: active.map((m) => m.id),
      };
    },
    async recordRecalledMemories(
      _auth: AuthContext,
      input: { recalled: readonly RecalledMemorySummary[]; projectId?: string | null; runId?: string | null },
    ) {
      recordedRecalls.push(input);
    },
  };

  return {
    service: service as unknown as MemoryService,
    items,
    recordedRecalls,
  };
}

function makeFakeProjectDb(initialSourceMeta: Record<string, unknown> | null = null) {
  const projectState = {
    id: PID,
    workspaceId: WID,
    sessionId: SID,
    title: 'Product Promo',
    trashed: false,
    sourceMeta: initialSourceMeta,
  };
  const fakeDb = {
    select() {
      return {
        from() {
          return {
            where() {
              const res = Promise.resolve([projectState]);
              return Object.assign(res, { limit: () => Promise.resolve([projectState]) });
            },
          };
        },
      };
    },
    update() {
      return {
        set(patch: Record<string, unknown>) {
          return {
            where() {
              if ('sourceMeta' in patch) {
                projectState.sourceMeta = (patch.sourceMeta as Record<string, unknown> | null) ?? null;
              }
              return Promise.resolve([]);
            },
          };
        },
      };
    },
  };
  return { db: fakeDb as unknown as Database, projectState };
}

describe('MCP openmotion_memory tool and openmotion://memory/context resource', () => {
  it('exposes openmotion_memory and openmotion://memory/context over Streamable HTTP MCP', async () => {
    const config = baseConfig();
    const { service } = makeFakeMemoryService();
    const dispatcher = new McpToolDispatcher(config, { memory: service });
    const handler = new McpStreamableHttpHandler({
      config,
      dispatcher,
      sessionStore: new InMemoryMcpSessionStore(),
    });

    const post = async (body: unknown, auth: AuthContext, sessionId?: string) => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Host: '127.0.0.1:4173',
      };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      const res = await handler.handle(
        new Request('http://127.0.0.1:4173/mcp', {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        }),
        auth,
      );
      return { status: res.status, sessionId: res.headers.get('mcp-session-id'), json: await res.json() as any };
    };

    const ownerAuth = makeAuth({ role: 'owner', embeddedProjectId: PID });
    const init = await post(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      },
      ownerAuth,
    );
    assert.equal(init.status, 200);
    assert.match(init.json.result.instructions, /openmotion:\/\/memory\/context/);
    const sid = init.sessionId ?? undefined;

    // Resource appears in resources/list.
    const resources = await post({ jsonrpc: '2.0', id: 2, method: 'resources/list' }, ownerAuth, sid);
    assert.ok(
      resources.json.result.resources.some((r: { uri: string }) => r.uri === MEMORY_CONTEXT_RESOURCE_URI),
    );

    // Save a project decision memory (projectId auto-bound from embeddedProjectId).
    const saveRes = await post(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'openmotion_memory',
          arguments: {
            action: 'save',
            category: 'project_decision',
            title: 'Hero Camera Angle',
            content: 'Use low-angle macro hero shot for the first 2 seconds.',
            pinned: true,
          },
        },
      },
      ownerAuth,
      sid,
    );
    assert.equal(saveRes.json.result.isError, undefined);
    assert.equal(saveRes.json.result.structuredContent.memory.scope, 'project');
    assert.equal(saveRes.json.result.structuredContent.memory.projectId, PID);

    // Editor saving to workspace gets explicit pending proposal notice.
    const editorAuth = makeAuth({ role: 'editor' });
    const proposeRes = await dispatcher.dispatch(
      'openmotion_memory',
      {
        action: 'save',
        scope: 'workspace',
        category: 'brand',
        title: 'New Brand Tagline',
        content: 'Design in motion.',
      },
      { auth: editorAuth, supportsMcpAppsUi: false },
    );
    assert.equal(proposeRes.isError, undefined);
    assert.equal(proposeRes.structuredContent?.status, 'pending');
    assert.match(String(proposeRes.structuredContent?.notice ?? ''), /pending/i);

    // Read openmotion://memory/context returns saved active memory markdown.
    const readRes = await post(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: MEMORY_CONTEXT_RESOURCE_URI },
      },
      ownerAuth,
      sid,
    );
    assert.equal(readRes.status, 200);
    assert.match(readRes.json.result.contents[0].text, /Hero Camera Angle/);

    // Search & update & delete actions work cleanly.
    const searchRes = await dispatcher.dispatch(
      'openmotion_memory',
      { action: 'search', query: 'Hero' },
      { auth: ownerAuth, boundProjectId: PID, supportsMcpAppsUi: false },
    );
    assert.equal((searchRes.structuredContent?.items as unknown[]).length, 1);

    const updateRes = await dispatcher.dispatch(
      'openmotion_memory',
      { action: 'update', memoryId: MID_1, title: 'Hero Camera Angle Updated' },
      { auth: ownerAuth, supportsMcpAppsUi: false },
    );
    assert.equal((updateRes.structuredContent?.memory as MemoryRecord).title, 'Hero Camera Angle Updated');

    const deleteRes = await dispatcher.dispatch(
      'openmotion_memory',
      { action: 'delete', memoryId: MID_1 },
      { auth: ownerAuth, supportsMcpAppsUi: false },
    );
    assert.equal(deleteRes.structuredContent?.deleted, true);
  });
});

describe('First-turn core memory injection and thread reset cleanup', () => {
  it('injects core memory block only on first turn in buildEmbeddedAgentPrompt', () => {
    const firstTurn = buildEmbeddedAgentPrompt({
      projectId: PID,
      projectTitle: 'Demo',
      mode: 'auto',
      isFirstTurnInThread: true,
      memoryContext: '### Personal Preferences\n- **Fast Cuts**: 1.5s average shot length.',
      userPrompt: 'Make a 10s teaser.',
    });
    assert.match(firstTurn, /\[Workspace, User & Project Memory\]/);
    assert.match(firstTurn, /openmotion_memory/);
    assert.match(firstTurn, /Fast Cuts/);

    const secondTurn = buildEmbeddedAgentPrompt({
      projectId: PID,
      projectTitle: 'Demo',
      mode: 'edit',
      isFirstTurnInThread: false,
      memoryContext: 'Should not appear on turn 2',
      relevantMemoriesContext: '- **Audio Duck**: Duck BGM to 0.22 under VO.',
      userPrompt: 'Adjust the music volume.',
    });
    assert.doesNotMatch(secondTurn, /\[Workspace, User & Project Memory\]/);
    assert.match(secondTurn, /\[Relevant Memories for This Turn\]/);
    assert.match(secondTurn, /Audio Duck/);
  });

  it('persists localAgentInjectedMemoryIds on first turn, skips when useMemory=false, and clears on thread reset', async () => {
    const config = baseConfig();
    const { service, recordedRecalls } = makeFakeMemoryService();
    const auth = makeAuth();

    await service.createMemory(auth, {
      scope: 'user',
      category: 'preference',
      title: 'Kinetic Pacing',
      content: 'Use 1.5s cuts.',
      pinned: true,
    });

    const { db, projectState } = makeFakeProjectDb(null);
    const runner = new LocalAgentRunnerService({
      config,
      db,
      memory: service,
      workspace: {
        async listProjectConversation(_a, projectId) {
          return { projectId, messages: [] } as any;
        },
        async appendMessage(_a, _sid, input) {
          return {
            message: { id: 'msg-1', role: input.role ?? 'user', content: input.content, createdAt: Date.now() },
            messages: [],
            replayed: false,
          } as any;
        },
      },
    });

    // Turn 1 with memory enabled injects core memory and records injected IDs.
    const prepared1 = await runner.prepareClientTurn(auth, PID, {
      provider: 'claude',
      prompt: 'Build the product promo.',
    });
    assert.match(prepared1.prompt, /\[Workspace, User & Project Memory\]/);
    assert.match(prepared1.prompt, /Kinetic Pacing/);
    assert.equal(prepared1.recalledMemories?.length, 1);
    assert.equal(recordedRecalls.length, 1);
    assert.deepEqual(
      (projectState.sourceMeta?.localAgentInjectedMemoryIds as Record<string, string[]>)?.claude,
      [MID_1],
    );

    // Resetting claude thread clears localAgentInjectedMemoryIds.claude.
    await runner.resetClientProjectThread(auth, PID, 'claude');
    assert.equal(
      (projectState.sourceMeta?.localAgentInjectedMemoryIds as Record<string, string[]>)?.claude,
      undefined,
    );

    // First turn with useMemory=false skips core memory injection completely.
    const preparedNoMem = await runner.prepareClientTurn(auth, PID, {
      provider: 'codex',
      prompt: 'Quick incognito experiment.',
      useMemory: false,
    });
    assert.doesNotMatch(preparedNoMem.prompt, /\[Workspace, User & Project Memory\]/);
    assert.equal(preparedNoMem.recalledMemories, undefined);
    assert.equal(recordedRecalls.length, 1);
  });
});
