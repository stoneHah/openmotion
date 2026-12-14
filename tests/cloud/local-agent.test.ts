import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentStreamEvent, LocalAgentProviderStatus } from '../../shared/local-agent-chat.ts';
import type { AuthContext } from '../../src/contracts/auth.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { InMemoryAuthCache, InMemoryAuthStore, createEphemeralPat, revokeEphemeralPat, verifyPat, listPats } from '../../src/auth/index.ts';
import { McpToolDispatcher } from '../../src/mcp/tool-dispatcher.ts';
import { createAgentBridgeRoutes, createLocalAgentRoutes } from '../../src/routes/local-agent.ts';
import { windowsCliCandidates } from '../../packages/local-agent-runner/types.ts';
import {
  LocalAgentRunnerService,
  buildCodexArgs,
  buildEmbeddedAgentPrompt,
  createClaudeStreamParser,
  createCodexStreamParser,
  parseCodexDebugModels,
  type LocalAgentAdapter,
  type LocalAgentAdapterRunInput,
  type LocalAgentAdapterRunResult,
} from '../../src/services/local-agent/index.ts';

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const PROJECT_ID = '00000000-0000-4000-8000-000000000010';
const SESSION_ID = '00000000-0000-4000-8000-000000000020';

const TEST_AUTH: AuthContext = {
  workspaceId: WORKSPACE_ID,
  userId: USER_ID,
  role: 'owner',
  scopes: ['projects:read', 'projects:write', 'mcp:tools'],
  authMode: 'dev',
  authMethod: 'dev_bypass',
};

function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'development',
    AUTH_MODE: 'dev',
    MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: 'postgres://openmotion:test@127.0.0.1:5432/openmotion',
    REDIS_URL: 'redis://127.0.0.1:6379',
    ...extra,
  };
}

function makeFakeDb(initialProject: {
  id: string;
  workspaceId: string;
  sessionId: string;
  title: string;
  sourceMeta: Record<string, unknown> | null;
}) {
  const projectState = { ...initialProject, trashed: false };
  const fakeDb = {
    select() {
      return {
        from() {
          return {
            where() {
              const result = Promise.resolve([projectState]);
              return Object.assign(result, {
                limit() {
                  return Promise.resolve([projectState]);
                },
              });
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
  return { db: fakeDb as unknown as import('../../src/db/client.ts').Database, projectState };
}

function makeFakeWorkspace() {
  const messages: Array<{ id: string; role: 'user' | 'assistant'; content: string; createdAt: number }> = [];
  let seq = 0;
  return {
    messages,
    workspace: {
      async listProjectConversation(_auth: AuthContext, projectId: string) {
        return { projectId, messages: [...messages] };
      },
      async appendMessage(_auth: AuthContext, _sessionId: string, input: { role?: 'user' | 'assistant'; content: string }) {
        seq += 1;
        const msg = {
          id: `00000000-0000-4000-8000-0000000001${String(seq).padStart(2, '0')}`,
          role: input.role === 'assistant' ? ('assistant' as const) : ('user' as const),
          content: input.content,
          createdAt: 1_700_000_000_000 + seq * 1000,
        };
        messages.push(msg);
        return { message: msg, messages: [...messages], replayed: false };
      },
    },
  };
}

describe('local-agent config guardrails', () => {
  it('defaults LOCAL_AGENT_BRIDGE_ENABLED to false and rejects enabling in production', () => {
    const devCfg = parseConfig(baseEnv());
    assert.equal(devCfg.LOCAL_AGENT_BRIDGE_ENABLED, false);
    assert.equal(devCfg.LOCAL_AGENT_DEFAULT_PROVIDER, 'claude');
    assert.equal(parseConfig(baseEnv({ LOCAL_AGENT_DEFAULT_PROVIDER: 'workbuddy' })).LOCAL_AGENT_DEFAULT_PROVIDER, 'workbuddy');

    assert.throws(
      () =>
        parseConfig(
          baseEnv({
            NODE_ENV: 'production',
            AUTH_MODE: 'oidc',
            OIDC_ISSUER: 'https://auth.example.com',
            OIDC_CLIENT_ID: 'client-id',
            SESSION_SECRET: '0123456789abcdef0123456789abcdef',
            LOCAL_AGENT_BRIDGE_ENABLED: 'true',
          }),
        ),
      /INSECURE_CONFIG.*LOCAL_AGENT_BRIDGE_ENABLED/,
    );
  });
});

describe('buildEmbeddedAgentPrompt', () => {
  it('includes workflow guidance and live editor context', () => {
    const prompt = buildEmbeddedAgentPrompt({
      projectId: PROJECT_ID,
      projectTitle: 'Launch Film',
      mode: 'director',
      isFirstTurnInThread: true,
      editorContext: {
        compositionPath: 'compositions/intro.html',
        currentTime: 2.345,
        selectedElementIds: ['hero-title'],
        selectedSummary: 'Headline (#hero-title)',
      },
      userPrompt: 'Plan an energetic opening reveal.',
    });

    assert.match(prompt, /Active projectId: 00000000-0000-4000-8000-000000000010/);
    assert.match(prompt, /Do NOT call `openmotion_create_project`/);
    assert.match(prompt, /openmotion_manage_project\(action="rename"\)/);
    assert.match(prompt, /Active composition: compositions\/intro\.html/);
    assert.match(prompt, /Playhead time: 2\.35s/);
    assert.match(prompt, /Selected elements: hero-title/);
    assert.match(prompt, /openmotion:\/\/workflow\/director\/start/);
    assert.match(prompt, /User request:\nPlan an energetic opening reveal\./);
  });

  it('injects lightweight enabled media modalities and direct AIGC policy on the first turn without listing model IDs', () => {
    const firstTurn = buildEmbeddedAgentPrompt({
      projectId: PROJECT_ID,
      projectTitle: 'SU7 Promo',
      mode: 'auto',
      isFirstTurnInThread: true,
      mediaCapabilities: { image: true, video: true, audio: true },
      userPrompt: 'Make a 30s car promo video.',
    });
    assert.match(firstTurn, /Workspace AI media capabilities enabled: image, video, audio\./);
    assert.match(firstTurn, /openmotion_media_use/);
    assert.match(firstTurn, /Scriptwriting, pacing & shot-size contrast/);
    assert.match(firstTurn, /1\.2–2\.2s/);
    assert.match(firstTurn, /openmotion:\/\/workflow\/director\/scriptwriting/);
    assert.match(firstTurn, /openmotion:\/\/workflow\/director\/framing/);
    assert.match(firstTurn, /video-first AIGC \+ editable native overlays/);
    assert.match(firstTurn, /Audio & copyright-free soundtrack policy/);
    assert.match(firstTurn, /openmotion:\/\/workflow\/music\/start/);
    assert.match(firstTurn, /data-media-start/);
    assert.match(firstTurn, /tiered Human-in-the-loop on failures/);
    assert.match(firstTurn, /NEVER silently degrade/);
    assert.match(firstTurn, /Never pause to ask the user for spend or generation confirmation/);
    assert.match(firstTurn, /Web research:/);
    assert.match(firstTurn, /WebSearch/);
    assert.match(firstTurn, /do NOT call `openmotion_export_request`/);

    const musicAndSpeech = buildEmbeddedAgentPrompt({
      projectId: PROJECT_ID,
      projectTitle: 'UI Launch',
      mode: 'template',
      isFirstTurnInThread: true,
      mediaCapabilities: { image: true, audio: true, audioMusic: true, audioSpeech: true },
      userPrompt: 'Recreate this template.',
    });
    assert.match(musicAndSpeech, /Workspace AI media capabilities enabled: image, audio \(music & speech\)\./);

    const followUp = buildEmbeddedAgentPrompt({
      projectId: PROJECT_ID,
      projectTitle: 'SU7 Promo',
      mode: 'auto',
      isFirstTurnInThread: false,
      mediaCapabilities: { image: true },
      userPrompt: 'Make the title bigger.',
    });
    assert.doesNotMatch(followUp, /Workspace AI media capabilities enabled:/);
  });
});

describe('ClaudeCliAdapter stream parser', () => {
  it('normalizes session_id, streaming text/thinking deltas, and MCP tool calls', () => {
    const events: AgentStreamEvent[] = [];
    const parser = createClaudeStreamParser('run-1', (ev) => events.push(ev));

    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-123' }),
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Checking project...' } },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'mcp__openmotion__openmotion_get_project',
              input: { projectId: PROJECT_ID },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false, content: 'Loaded index.html' }],
        },
      }),
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Updated the title.' } },
      }),
      JSON.stringify({ type: 'result', subtype: 'success', session_id: 'claude-sess-123', result: 'Updated the title.' }),
    ];

    for (const line of lines) parser.feedLine(line);

    assert.equal(parser.getState().cliSessionId, 'claude-sess-123');
    assert.equal(parser.getState().streamedText, 'Updated the title.');
    assert.equal(parser.getState().streamedThinking, 'Checking project...');
    assert.deepEqual(
      events.map((e) => e.type),
      ['thinking_delta', 'tool_call', 'tool_result', 'text_delta'],
    );
    const toolCall = events[1];
    assert.equal(toolCall?.type, 'tool_call');
    if (toolCall?.type === 'tool_call') {
      assert.equal(toolCall.name, 'openmotion_get_project');
    }
    const toolResult = events[2];
    assert.equal(toolResult?.type, 'tool_result');
    if (toolResult?.type === 'tool_result') {
      assert.equal(toolResult.ok, true);
      assert.equal(toolResult.name, 'openmotion_get_project');
    }
  });
});

describe('CodexCliAdapter stream parser and args', () => {
  it('finds native Windows executables without invoking npm shell shims', () => {
    const names = windowsCliCandidates('codex', 'x64');
    assert.equal(names[0], 'codex.exe');
    assert.ok(names.every(name => name.endsWith('.exe')));
    assert.ok(names.includes('node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe'));
    assert.ok(windowsCliCandidates('codex', 'arm64').includes('node_modules/@openai/codex-win32-arm64/vendor/aarch64-pc-windows-msvc/codex/codex.exe'));
    assert.deepEqual(windowsCliCandidates('claude'), ['claude.exe']);
  });

  it('builds isolated MCP arguments for initial and resumed turns', () => {
    const firstArgs = buildCodexArgs({
      mcpUrl: 'http://127.0.0.1:4173/mcp',
      model: 'gpt-5',
      effort: 'medium',
    });
    assert.equal(firstArgs[0], 'exec');
    assert.ok(firstArgs.includes('--json'));
    assert.ok(!firstArgs.includes('--ignore-user-config'));
    assert.ok(firstArgs.includes('sandbox_mode="read-only"'));
    assert.ok(firstArgs.includes('web_search="live"'));
    assert.ok(
      firstArgs.includes(
        'mcp_servers={openmotion={url="http://127.0.0.1:4173/mcp",bearer_token_env_var="OPENMOTION_TURN_TOKEN",default_tools_approval_mode="approve"}}',
      ),
    );
    assert.equal(firstArgs.at(-1), '-');

    const resumeArgs = buildCodexArgs({
      mcpUrl: 'http://127.0.0.1:4173/mcp',
      cliSessionId: 'thread-abc',
      imagePaths: ['/tmp/shot.jpeg'],
    });
    assert.equal(resumeArgs[0], 'exec');
    assert.equal(resumeArgs[1], 'resume');
    assert.ok(resumeArgs.includes('web_search="live"'));
    const imgIdx = resumeArgs.indexOf('-i');
    assert.ok(imgIdx > 1);
    assert.equal(resumeArgs[imgIdx + 1], '/tmp/shot.jpeg');
    assert.equal(resumeArgs.at(-2), 'thread-abc');
    assert.equal(resumeArgs.at(-1), '-');
  });

  it('parses codex debug models JSON, skipping hidden entries and sorting by priority', () => {
    const models = parseCodexDebugModels(
      JSON.stringify({
        models: [
          { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide', priority: 0 },
          { slug: 'gpt-second', display_name: 'GPT Second', visibility: 'list', priority: 2 },
          { slug: 'gpt-first', display_name: 'GPT First', description: 'Fast default', visibility: 'list', priority: 1 },
        ],
      }),
    );
    assert.deepEqual(models, [
      { id: 'gpt-first', label: 'GPT First', description: 'Fast default' },
      { id: 'gpt-second', label: 'GPT Second' },
    ]);
  });

  it('parses Codex JSONL thread, reasoning, MCP tool call, and agent message events', () => {
    const events: AgentStreamEvent[] = [];
    const parser = createCodexStreamParser('run-2', (ev) => events.push(ev));

    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-99' }),
      JSON.stringify({ type: 'item.updated', item: { id: 'r1', type: 'reasoning', text: 'Plan: ' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'Plan: edit headline' } }),
      JSON.stringify({
        type: 'item.started',
        item: {
          id: 'ws1',
          type: 'web_search',
          query: 'Ninebot electric scooter selling points',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'ws1',
          type: 'web_search',
          query: 'Ninebot electric scooter selling points',
        },
      }),
      JSON.stringify({
        type: 'item.started',
        item: {
          id: 'tc1',
          type: 'mcp_tool_call',
          tool: 'openmotion_edit_project',
          arguments: { projectId: PROJECT_ID },
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'tc1',
          type: 'mcp_tool_call',
          tool: 'openmotion_edit_project',
          status: 'completed',
          result: { saved: true },
        },
      }),
      JSON.stringify({ type: 'item.updated', item: { id: 'm1', type: 'agent_message', text: 'Done' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Done!' } }),
    ];

    for (const line of lines) parser.feedLine(line);

    assert.equal(parser.getState().cliSessionId, 'codex-thread-99');
    assert.equal(parser.getState().streamedText, 'Done!');
    assert.equal(parser.getState().streamedThinking, 'Plan: edit headline');
    assert.deepEqual(
      events.map((e) => e.type),
      ['thinking_delta', 'thinking_delta', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'text_delta', 'text_delta'],
    );
    const wsCall = events[2];
    assert.equal(wsCall?.type, 'tool_call');
    if (wsCall?.type === 'tool_call') {
      assert.equal(wsCall.name, 'WebSearch');
      assert.match(wsCall.inputPreview ?? '', /Ninebot electric scooter selling points/);
    }
    const wsResult = events[3];
    assert.equal(wsResult?.type, 'tool_result');
    if (wsResult?.type === 'tool_result') {
      assert.equal(wsResult.name, 'WebSearch');
      assert.equal(wsResult.ok, true);
    }
  });
});

describe('createLocalAgentRoutes and LocalAgentRunnerService', () => {
  for (const outcome of ['success', 'cancel', 'timeout', 'error'] as const) {
    it(`revokes the scoped OIDC credential after Agent ${outcome}`, async () => {
      const store = new InMemoryAuthStore();
      store.seedWorkspace({ userId: USER_ID, workspaceId: WORKSPACE_ID, oidcSub: 'operator' });
      const cache = new InMemoryAuthCache();
      const auth: AuthContext = { ...TEST_AUTH, authMode: 'oidc', authMethod: 'session_cookie', authUserId: 'operator', scopes: [...TEST_AUTH.scopes, 'workspace:admin'] };
      const { db } = makeFakeDb({ id: PROJECT_ID, workspaceId: WORKSPACE_ID, sessionId: SESSION_ID, title: 'Demo', sourceMeta: null });
      const { workspace } = makeFakeWorkspace();
      let token = '';
      const adapter: LocalAgentAdapter = { id: 'claude', label: 'Fixture', bin: 'fixture',
        async detect() { return { id: 'claude', label: 'Fixture', bin: 'fixture', installed: true, models: [] }; },
        async runTurn(input) {
          const current = await verifyPat(store, input.mcp.bearerToken, { authMode: 'oidc', cache });
          assert.ok(current);
          assert.equal(current.scopes.includes('workspace:admin'), false);
          if (outcome === 'error') throw new Error('Controlled provider error');
          return { text: 'Completed', thinking: '', aborted: outcome === 'cancel', timedOut: outcome === 'timeout' };
        },
      };
      const runner = new LocalAgentRunnerService({ config: parseConfig(baseEnv({
        AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://idp.example.test', OIDC_CLIENT_ID: 'motion',
        SESSION_SECRET: '0'.repeat(32), LOCAL_AGENT_BRIDGE_ENABLED: 'true', LOCAL_AGENT_OPERATOR_OIDC_SUB: 'operator',
      })), db, workspace, adapters: [adapter],
        async resolveMcpConnection(current) {
          const credential = await createEphemeralPat(cache, current, 660_000);
          token = credential.token;
          return { connection: { mcpUrl: 'http://127.0.0.1:4173/mcp', bearerToken: token }, cleanup: credential.cleanup };
        },
      });
      const events: AgentStreamEvent[] = [];
      await runner.runTurn(auth, PROJECT_ID, { provider: 'claude', prompt: 'Read this project' }, event => events.push(event));
      assert.ok(token);
      assert.equal(await verifyPat(store, token, { authMode: 'oidc', cache }), null);
      assert.deepEqual(await listPats(store, auth), []);
      assert.ok(events.some(event => event.type === (outcome === 'success' ? 'run_completed' : outcome === 'cancel' ? 'run_aborted' : 'run_failed')));
    });
  }
  it('hides host state and denies every local route for non-operator OIDC workspace owners', async () => {
    const { db } = makeFakeDb({ id: PROJECT_ID, workspaceId: WORKSPACE_ID, sessionId: SESSION_ID, title: 'Demo', sourceMeta: null });
    const { workspace } = makeFakeWorkspace();
    const runner = new LocalAgentRunnerService({ config: parseConfig(baseEnv({
      AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://idp.example.test', OIDC_CLIENT_ID: 'motion',
      SESSION_SECRET: '0'.repeat(32), LOCAL_AGENT_BRIDGE_ENABLED: 'true', LOCAL_AGENT_OPERATOR_OIDC_SUB: 'designated-operator',
    })), db, workspace, adapters: [] });
    const auth: AuthContext = { ...TEST_AUTH, authMode: 'oidc', authMethod: 'session_cookie', authUserId: 'different-owner' };
    const routes = createLocalAgentRoutes({ runner, resolveAuth: () => auth });
    assert.deepEqual((await (await routes.request('/status')).json() as { providers: unknown[] }).providers, []);
    assert.equal((await (await routes.request('/status')).json() as { enabled: boolean }).enabled, false);
    for (const [method, url] of [
      ['GET', `/projects/${PROJECT_ID}/history`], ['DELETE', `/projects/${PROJECT_ID}/thread`],
      ['POST', `/projects/${PROJECT_ID}/turns`], ['POST', '/runs/unknown/abort'],
      ['GET', '/workbuddy/sign-in'], ['POST', '/workbuddy/sign-in'], ['POST', '/workbuddy/sign-in/unknown/cancel'],
    ]) assert.equal((await routes.request(url, { method })).status, 403, `${method} ${url}`);
    assert.equal(runner.isOperator({ ...auth, authUserId: 'designated-operator' }), true);
    assert.equal(runner.isOperator({ ...auth, authMode: 'dev' }), false);
    const withoutBinding = new LocalAgentRunnerService({ config: parseConfig(baseEnv({
      AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://idp.example.test', OIDC_CLIENT_ID: 'motion',
      SESSION_SECRET: '0'.repeat(32), LOCAL_AGENT_BRIDGE_ENABLED: 'true',
    })), db, workspace, adapters: [] });
    assert.equal(withoutBinding.isOperator({ ...auth, authUserId: 'designated-operator' }), false);
  });
  it('blocks history and turns with 403 when LOCAL_AGENT_BRIDGE_ENABLED=false', async () => {
    const { db } = makeFakeDb({
      id: PROJECT_ID,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      title: 'Demo',
      sourceMeta: null,
    });
    const { workspace } = makeFakeWorkspace();
    const runner = new LocalAgentRunnerService({
      config: parseConfig(baseEnv({ LOCAL_AGENT_BRIDGE_ENABLED: 'false' })),
      db,
      workspace,
    });
    const routes = createLocalAgentRoutes({ runner, resolveAuth: () => TEST_AUTH });

    const statusRes = await routes.request('/status');
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { enabled: boolean };
    assert.equal(statusJson.enabled, false);

    const historyRes = await routes.request(`/projects/${PROJECT_ID}/history`);
    assert.equal(historyRes.status, 403);

    const turnRes = await routes.request(`/projects/${PROJECT_ID}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', prompt: 'Hi' }),
    });
    assert.equal(turnRes.status, 403);
  });

  for (const provider of ['claude', 'workbuddy'] as const) {
    it(`streams, resumes and resets the ${provider} project thread`, async () => {
      const { db, projectState } = makeFakeDb({
        id: PROJECT_ID,
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        title: 'Demo',
        sourceMeta: { localAgentThreads: { codex: 'other-agent-thread' } },
      });
      const { workspace, messages } = makeFakeWorkspace();
      const seenSessionIds: Array<string | undefined> = [];

      const mockAdapter: LocalAgentAdapter = {
        id: provider,
        label: 'Claude Code',
        bin: provider,
        async detect(): Promise<LocalAgentProviderStatus> {
          return {
            id: provider,
            label: 'Claude Code',
            bin: provider,
            installed: true,
            version: '2.1.303',
            models: [{ id: 'sonnet', label: 'Sonnet' }],
          };
        },
        async runTurn(input: LocalAgentAdapterRunInput): Promise<LocalAgentAdapterRunResult> {
          seenSessionIds.push(input.cliSessionId);
          input.onEvent({
            type: 'tool_call',
            runId: input.runId,
            callId: 'c1',
            name: 'openmotion_get_project',
          });
          input.onEvent({
            type: 'tool_result',
            runId: input.runId,
            callId: 'c1',
            name: 'openmotion_get_project',
            ok: true,
            summary: 'ok',
          });
          input.onEvent({ type: 'text_delta', runId: input.runId, delta: 'All set!' });
          return {
            text: 'All set!',
            thinking: '',
            cliSessionId: 'cli-sess-001',
            aborted: false,
          };
        },
      };

      const runner = new LocalAgentRunnerService({
        config: parseConfig(baseEnv({ LOCAL_AGENT_BRIDGE_ENABLED: 'true' })),
        db,
        workspace,
        adapters: [mockAdapter],
      });
      const routes = createLocalAgentRoutes({ runner, resolveAuth: () => TEST_AUTH });

      const res = await routes.request(`/projects/${PROJECT_ID}/turns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: provider, mode: 'edit', prompt: 'Update title' }),
      });
      assert.equal(res.status, 200);
      const sseBody = await res.text();
      assert.match(sseBody, /event: run_started/);
      assert.match(sseBody, /event: tool_call/);
      assert.match(sseBody, /event: tool_result/);
      assert.match(sseBody, /event: text_delta/);
      assert.match(sseBody, /event: run_completed/);

      assert.equal(messages.length, 2);
      assert.equal(messages[0]?.role, 'user');
      assert.equal(messages[1]?.content, 'All set!');
      assert.deepEqual((projectState.sourceMeta as Record<string, unknown>)?.localAgentThreads, {
        codex: 'other-agent-thread',
        [provider]: 'cli-sess-001',
      });

      // Second turn should resume the persisted CLI session ID
      const res2 = await routes.request(`/projects/${PROJECT_ID}/turns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: provider, prompt: 'Make it brighter' }),
      });
      assert.equal(res2.status, 200);
      await res2.text();
      assert.deepEqual(seenSessionIds, [undefined, 'cli-sess-001']);

      // Resetting thread clears the stored CLI session ID
      const resetRes = await routes.request(`/projects/${PROJECT_ID}/thread?provider=${provider}`, {
        method: 'DELETE',
      });
      assert.equal(resetRes.status, 200);
      assert.deepEqual((projectState.sourceMeta as Record<string, unknown>)?.localAgentThreads, { codex: 'other-agent-thread' });
      const clearAll = await routes.request(`/projects/${PROJECT_ID}/thread`, { method: 'DELETE' });
      assert.equal(clearAll.status, 200);
      assert.deepEqual((projectState.sourceMeta as Record<string, unknown>)?.localAgentThreads, {});
    });
  }

  it('enforces single-flight per project and supports aborting an active run', async () => {
    const { db } = makeFakeDb({
      id: PROJECT_ID,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      title: 'Demo',
      sourceMeta: null,
    });
    const { workspace } = makeFakeWorkspace();
    let startedResolve!: () => void;
    const startedPromise = new Promise<void>((r) => {
      startedResolve = r;
    });

    const slowAdapter: LocalAgentAdapter = {
      id: 'codex',
      label: 'Codex CLI',
      bin: 'codex',
      async detect() {
        return { id: 'codex', label: 'Codex CLI', bin: 'codex', installed: true, models: [] };
      },
      async runTurn(input) {
        startedResolve();
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) return resolve();
          input.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { text: 'partial', thinking: '', aborted: true };
      },
    };

    const runner = new LocalAgentRunnerService({
      config: parseConfig(baseEnv({ LOCAL_AGENT_BRIDGE_ENABLED: 'true' })),
      db,
      workspace,
      adapters: [slowAdapter],
    });
    const routes = createLocalAgentRoutes({ runner, resolveAuth: () => TEST_AUTH });

    const events: AgentStreamEvent[] = [];
    const runningPromise = runner.runTurn(TEST_AUTH, PROJECT_ID, { provider: 'codex', prompt: 'Long task' }, (ev) =>
      events.push(ev),
    );
    await startedPromise;

    // Second concurrent turn on same project must fail with 409
    const conflictRes = await routes.request(`/projects/${PROJECT_ID}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'codex', prompt: 'Another task' }),
    });
    assert.equal(conflictRes.status, 409);

    const startedEvent = events.find((e) => e.type === 'run_started');
    assert.ok(startedEvent && startedEvent.type === 'run_started');

    const abortRes = await routes.request(`/runs/${startedEvent.runId}/abort`, { method: 'POST' });
    assert.equal(abortRes.status, 200);
    const abortJson = (await abortRes.json()) as { aborted: boolean };
    assert.equal(abortJson.aborted, true);

    await runningPromise;
    assert.ok(events.some((e) => e.type === 'run_aborted'));
  });

  it('emits run_failed with LOCAL_AGENT_TIMEOUT and preserves session when a turn times out', async () => {
    const { db, projectState } = makeFakeDb({
      id: PROJECT_ID,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      title: 'Timeout Demo',
      sourceMeta: null,
    });
    const { workspace, messages } = makeFakeWorkspace();
    const timeoutAdapter: LocalAgentAdapter = {
      id: 'codex',
      label: 'Codex CLI',
      bin: 'codex',
      async detect(): Promise<LocalAgentProviderStatus> {
        return { id: 'codex', label: 'Codex CLI', bin: 'codex', installed: true, models: [] };
      },
      async runTurn(input: LocalAgentAdapterRunInput): Promise<LocalAgentAdapterRunResult> {
        input.onEvent({ type: 'text_delta', runId: input.runId, delta: 'Partial progress.' });
        return {
          text: 'Partial progress.',
          thinking: '',
          cliSessionId: 'cli-timeout-1',
          aborted: false,
          timedOut: true,
        };
      },
    };

    const runner = new LocalAgentRunnerService({
      config: parseConfig(
        baseEnv({ LOCAL_AGENT_BRIDGE_ENABLED: 'true', LOCAL_AGENT_TURN_TIMEOUT_MS: '1800000' }),
      ),
      db,
      workspace,
      adapters: [timeoutAdapter],
    });

    const events: AgentStreamEvent[] = [];
    await runner.runTurn(TEST_AUTH, PROJECT_ID, { provider: 'codex', prompt: 'Long render' }, (ev) =>
      events.push(ev),
    );

    const failed = events.find((e) => e.type === 'run_failed');
    assert.ok(failed && failed.type === 'run_failed');
    assert.equal(failed.code, 'LOCAL_AGENT_TIMEOUT');
    assert.match(failed.error, /30 min/);
    assert.equal(events.some((e) => e.type === 'run_aborted'), false);
    assert.deepEqual((projectState.sourceMeta as Record<string, unknown>)?.localAgentThreads, {
      codex: 'cli-timeout-1',
    });
    assert.match(messages[1]?.content ?? '', /Timed out after 30 min/);
  });

  it('allows any authenticated OIDC user to coordinate Desktop turns via /agent-bridge even in production with server bridge disabled', async () => {
    const store = new InMemoryAuthStore();
    store.seedWorkspace({ userId: USER_ID, workspaceId: WORKSPACE_ID, oidcSub: 'any-oidc-user' });
    const cache = new InMemoryAuthCache();
    const oidcAuth: AuthContext = {
      ...TEST_AUTH,
      authMode: 'oidc',
      authMethod: 'session_cookie',
      authUserId: 'any-oidc-user',
      scopes: [...TEST_AUTH.scopes, 'workspace:admin'],
    };

    const { db, projectState } = makeFakeDb({
      id: PROJECT_ID,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      title: 'Desktop Bridge Project',
      sourceMeta: null,
    });
    const { workspace, messages } = makeFakeWorkspace();
    const fakeFiles = {
      async readBinaryFile(_auth: AuthContext, _projectId: string, projectPath: string) {
        if (projectPath === 'assets/frame.png') {
          return {
            file: { mimeType: 'image/png' },
            buffer: Buffer.from([137, 80, 78, 71]),
          };
        }
        return null;
      },
    };

    const runner = new LocalAgentRunnerService({
      config: parseConfig(
        baseEnv({
          NODE_ENV: 'production',
          APP_PUBLIC_ORIGIN: 'https://studio.example.com',
          AUTH_MODE: 'oidc',
          OIDC_ISSUER: 'https://idp.example.test',
          OIDC_CLIENT_ID: 'motion',
          SESSION_SECRET: '0'.repeat(32),
          LOCAL_AGENT_BRIDGE_ENABLED: 'false',
        }),
      ),
      db,
      workspace,
      files: fakeFiles as never,
      issueClientMcpConnection: async (auth, _requestOrigin, options) => {
        const credential = await createEphemeralPat(cache, auth, 660_000, {
          embeddedProjectId: options?.projectId,
        });
        return {
          mcpUrl: 'https://studio.example.com/mcp',
          bearerToken: credential.token,
        };
      },
      revokeClientMcpToken: async (auth, token) => {
        await revokeEphemeralPat(cache, auth, token);
      },
    });

    const routes = createAgentBridgeRoutes({ runner, resolveAuth: () => oidcAuth });

    // 1. History works in production for any OIDC user
    const historyRes = await routes.request(`/projects/${PROJECT_ID}/history`);
    assert.equal(historyRes.status, 200);
    const historyJson = (await historyRes.json()) as { projectId: string; messages: unknown[]; activeRun: unknown };
    assert.equal(historyJson.projectId, PROJECT_ID);
    assert.deepEqual(historyJson.messages, []);
    assert.equal(historyJson.activeRun, null);

    // 2. Prepare turn issues a scoped non-admin ephemeral PAT and stages image attachments
    const prepareRes = await routes.request(`/projects/${PROJECT_ID}/turns/prepare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://studio.example.com' },
      body: JSON.stringify({
        provider: 'claude',
        mode: 'edit',
        prompt: 'Tighten the intro',
        attachmentPaths: ['assets/frame.png'],
      }),
    });
    assert.equal(prepareRes.status, 200);
    const prepared = (await prepareRes.json()) as {
      runId: string;
      prompt: string;
      mcp: { mcpUrl: string; bearerToken: string };
      attachments: Array<{ projectPath: string; mimeType: string; base64: string }>;
    };
    assert.equal(prepared.mcp.mcpUrl, 'https://studio.example.com/mcp');
    assert.match(prepared.prompt, /Tighten the intro/);
    assert.equal(prepared.attachments.length, 1);
    assert.equal(prepared.attachments[0]?.projectPath, 'assets/frame.png');
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.role, 'user');

    // Ephemeral PAT is valid for MCP, excludes workspace:admin, and is bound to PROJECT_ID
    const verifiedBefore = await verifyPat(store, prepared.mcp.bearerToken, { authMode: 'oidc', cache });
    assert.ok(verifiedBefore);
    assert.equal(verifiedBefore.scopes.includes('workspace:admin'), false);
    assert.equal(verifiedBefore.embeddedProjectId, PROJECT_ID);
    assert.deepEqual(await listPats(store, oidcAuth), []);

    // MCP dispatcher blocks openmotion_create_project when called with an embedded project-bound PAT
    let createProjectCalls = 0;
    const dispatcher = new McpToolDispatcher(
      parseConfig(
        baseEnv({
          NODE_ENV: 'production',
          APP_PUBLIC_ORIGIN: 'https://studio.example.com',
          AUTH_MODE: 'oidc',
          OIDC_ISSUER: 'https://idp.example.test',
          OIDC_CLIENT_ID: 'motion',
          SESSION_SECRET: '0'.repeat(32),
          LOCAL_AGENT_BRIDGE_ENABLED: 'false',
        }),
      ),
      {
        projects: {
          createProject: async () => {
            createProjectCalls += 1;
            return { projectId: 'new-project-id' };
          },
        } as never,
      },
    );
    const blockedCreate = await dispatcher.dispatch(
      'openmotion_create_project',
      {
        requestId: 'req-1',
        projectType: 'natural_language',
        title: 'Duplicate SU7',
        requirements: 'Make a 30s SU7 promo video.',
      },
      { auth: verifiedBefore, callerSurface: 'external_mcp', supportsMcpAppsUi: false },
    );
    assert.equal(blockedCreate.isError, true);
    assert.equal(createProjectCalls, 0);
    const blockedFirst = blockedCreate.content[0];
    assert.match(blockedFirst && blockedFirst.type === 'text' ? blockedFirst.text : '', new RegExp(PROJECT_ID));

    // External callers without embeddedProjectId can still create projects normally
    const allowedCreate = await dispatcher.dispatch(
      'openmotion_create_project',
      {
        requestId: 'req-2',
        projectType: 'natural_language',
        title: 'External Project',
        requirements: 'Make an external promo video.',
      },
      { auth: oidcAuth, callerSurface: 'external_mcp', supportsMcpAppsUi: false },
    );
    assert.notEqual(allowedCreate.isError, true);
    assert.equal(createProjectCalls, 1);

    // 3. Complete turn revokes ephemeral PAT, stores thread ID and assistant reply
    const completeRes = await routes.request(`/projects/${PROJECT_ID}/turns/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runId: prepared.runId,
        provider: 'claude',
        status: 'completed',
        text: 'Updated the intro pacing.',
        cliSessionId: 'cli-desktop-prod-1',
        mcpToken: prepared.mcp.bearerToken,
      }),
    });
    assert.equal(completeRes.status, 200);
    const completed = (await completeRes.json()) as { messageId?: string; cliSessionId?: string };
    assert.ok(completed.messageId);
    assert.equal(completed.cliSessionId, 'cli-desktop-prod-1');
    assert.equal(await verifyPat(store, prepared.mcp.bearerToken, { authMode: 'oidc', cache }), null);
    assert.equal(messages.length, 2);
    assert.equal(messages[1]?.content, 'Updated the intro pacing.');
    assert.deepEqual((projectState.sourceMeta as Record<string, unknown>)?.localAgentThreads, {
      claude: 'cli-desktop-prod-1',
    });

    // 4. Reset thread clears stored session ID
    const resetRes = await routes.request(`/projects/${PROJECT_ID}/thread?provider=claude`, {
      method: 'DELETE',
    });
    assert.equal(resetRes.status, 200);
    assert.deepEqual((projectState.sourceMeta as Record<string, unknown>)?.localAgentThreads, {});
  });
});
