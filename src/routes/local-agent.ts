import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import {
  isAgentWorkflowMode,
  isLocalAgentProviderId,
  type AgentWorkflowMode,
  type LocalAgentEditorContext,
  type LocalAgentProviderId,
} from '../../shared/local-agent-chat.ts';
import type { AuthContext, PatScope, WorkspaceRole } from '../contracts/auth.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { LocalAgentRunnerService } from '../services/local-agent/index.ts';
import { WorkBuddySignInService } from '../services/local-agent/workbuddy-sign-in.ts';
import { assertAuthAccess } from '../studio/context.ts';
import type { ProductRouteVariables } from './projects.ts';

export interface LocalAgentRouterDeps {
  readonly runner: LocalAgentRunnerService;
  readonly workBuddySignIn?: WorkBuddySignInService;
  readonly resolveAuth?: (c: Context<{ Variables: ProductRouteVariables }>) => AuthContext | Promise<AuthContext>;
}

const READ_REQ = { scope: 'projects:read' } as const;
const WRITE_REQ = { scope: 'projects:write', minRole: 'editor' } as const;

async function requireAuth(
  c: Context<{ Variables: ProductRouteVariables }>,
  deps: LocalAgentRouterDeps,
  requirements: { scope: PatScope; minRole?: WorkspaceRole },
): Promise<AuthContext> {
  const auth = deps.resolveAuth ? await deps.resolveAuth(c) : c.get('auth');
  if (!auth) {
    throw new CloudError('UNAUTHORIZED', 'Authentication is required.', { status: 401, applied: false });
  }
  assertAuthAccess(auth, requirements);
  deps.runner.assertOperator(auth);
  return auth;
}

function parseEditorContext(raw: unknown): LocalAgentEditorContext | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const compositionPath =
    typeof obj.compositionPath === 'string' && obj.compositionPath.trim()
      ? obj.compositionPath.trim().slice(0, 256)
      : undefined;
  const currentTime =
    typeof obj.currentTime === 'number' && Number.isFinite(obj.currentTime) && obj.currentTime >= 0
      ? obj.currentTime
      : undefined;
  const selectedElementIds = Array.isArray(obj.selectedElementIds)
    ? obj.selectedElementIds
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().slice(0, 128))
        .slice(0, 20)
    : undefined;
  const selectedSummary =
    typeof obj.selectedSummary === 'string' && obj.selectedSummary.trim()
      ? obj.selectedSummary.trim().slice(0, 300)
      : undefined;

  if (!compositionPath && currentTime === undefined && !selectedElementIds?.length && !selectedSummary) {
    return undefined;
  }
  return {
    ...(compositionPath ? { compositionPath } : {}),
    ...(currentTime !== undefined ? { currentTime } : {}),
    ...(selectedElementIds?.length ? { selectedElementIds } : {}),
    ...(selectedSummary ? { selectedSummary } : {}),
  };
}

function parseAttachmentPaths(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().replace(/^\/+/, '');
    if (!normalized || normalized.length > 256 || normalized.includes('..') || normalized.includes('\0')) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= 8) break;
  }
  return out.length > 0 ? out : undefined;
}

function parseUseMemory(raw: unknown): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'boolean') return raw;
  throw new CloudError('INVALID_ARGUMENT', 'useMemory must be a boolean.', {
    status: 400,
    applied: false,
  });
}

export function createLocalAgentRoutes(deps: LocalAgentRouterDeps): Hono<{ Variables: ProductRouteVariables }> {
  const app = new Hono<{ Variables: ProductRouteVariables }>();
  const workBuddySignIn = deps.workBuddySignIn ?? new WorkBuddySignInService();

  async function signInOwner(c: Context<{ Variables: ProductRouteVariables }>) {
    const auth = await requireAuth(c, deps, { scope: 'projects:write', minRole: 'owner' });
    deps.runner.assertEnabled();
    return `${auth.workspaceId}:${auth.userId}`;
  }

  app.onError((err, c) => {
    if (isCloudError(err)) {
      return c.json(err.toJSON(), err.status as 400);
    }
    return c.json(
      { code: 'INTERNAL_ERROR', error: err instanceof Error ? err.message : 'Internal server error' },
      500,
    );
  });

  // GET /motion-api/local-agent/status
  app.get('/status', async (c) => {
    const auth = deps.resolveAuth ? await deps.resolveAuth(c) : c.get('auth');
    if (!auth) throw new CloudError('UNAUTHORIZED', 'Authentication is required.', { status: 401, applied: false });
    assertAuthAccess(auth, READ_REQ);
    if (!deps.runner.isOperator(auth)) return c.json(deps.runner.disabledStatus(), 200);
    const forceRefresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    const status = await deps.runner.getStatus({ forceRefresh });
    return c.json(status, 200);
  });

  app.get('/workbuddy/sign-in', async (c) => {
    const owner = await signInOwner(c);
    c.header('Cache-Control', 'no-store');
    return c.json(workBuddySignIn.current(owner));
  });

  app.post('/workbuddy/sign-in', async (c) => {
    const owner = await signInOwner(c);
    const status = await deps.runner.getStatus({ forceRefresh: true });
    const provider = status.providers.find((item) => item.id === 'workbuddy');
    if (!provider?.installed || provider.setupRequired) {
      throw new CloudError('INVALID_ARGUMENT', 'Install and open WorkBuddy on this computer, then refresh its status.', { status: 400, applied: false });
    }
    c.header('Cache-Control', 'no-store');
    return c.json(await workBuddySignIn.start(owner));
  });

  app.post('/workbuddy/sign-in/:id/cancel', async (c) => {
    const owner = await signInOwner(c);
    c.header('Cache-Control', 'no-store');
    return c.json(await workBuddySignIn.cancel(owner, c.req.param('id')));
  });

  // GET /motion-api/local-agent/projects/:projectId/history
  app.get('/projects/:projectId/history', async (c) => {
    const auth = await requireAuth(c, deps, READ_REQ);
    const projectId = c.req.param('projectId');
    const history = await deps.runner.getProjectHistory(auth, projectId);
    return c.json(history, 200);
  });

  // DELETE /motion-api/local-agent/projects/:projectId/thread
  app.delete('/projects/:projectId/thread', async (c) => {
    const auth = await requireAuth(c, deps, WRITE_REQ);
    const projectId = c.req.param('projectId');
    const providerParam = c.req.query('provider');
    let provider: LocalAgentProviderId | undefined;
    if (providerParam !== undefined && providerParam !== '') {
      if (!isLocalAgentProviderId(providerParam)) {
        throw new CloudError('INVALID_ARGUMENT', `Unsupported local agent provider: ${providerParam}`, {
          status: 400,
          applied: false,
        });
      }
      provider = providerParam;
    }
    const result = await deps.runner.resetProjectThread(auth, projectId, provider);
    return c.json(result, 200);
  });

  // POST /motion-api/local-agent/runs/:runId/abort
  app.post('/runs/:runId/abort', async (c) => {
    const auth = await requireAuth(c, deps, WRITE_REQ);
    const runId = c.req.param('runId');
    const aborted = deps.runner.abortRun(auth, runId);
    return c.json({ runId, aborted }, 200);
  });

  // POST /motion-api/local-agent/projects/:projectId/turns (SSE stream)
  app.post('/projects/:projectId/turns', async (c) => {
    const auth = await requireAuth(c, deps, WRITE_REQ);
    deps.runner.assertEnabled();

    const projectId = c.req.param('projectId');
    if (deps.runner.isProjectRunning(projectId)) {
      throw new CloudError(
        'REQUEST_ID_CONFLICT',
        'An agent turn is already running for this project. Wait for it to finish or abort it first.',
        { status: 409, applied: false },
      );
    }

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      throw new CloudError('INVALID_ARGUMENT', 'Request body must be a JSON object.', {
        status: 400,
        applied: false,
      });
    }

    if (!isLocalAgentProviderId(body.provider)) {
      throw new CloudError('INVALID_ARGUMENT', 'provider must be "claude", "codex", or "workbuddy".', {
        status: 400,
        applied: false,
      });
    }
    const provider: LocalAgentProviderId = body.provider;

    const rawMode = body.mode ?? 'auto';
    if (!isAgentWorkflowMode(rawMode)) {
      throw new CloudError('INVALID_ARGUMENT', 'mode must be one of "auto", "director", "edit", "template".', {
        status: 400,
        applied: false,
      });
    }
    const mode: AgentWorkflowMode = rawMode;

    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      throw new CloudError('INVALID_ARGUMENT', 'prompt is required.', { status: 400, applied: false });
    }
    if (prompt.length > 20_000) {
      throw new CloudError('INVALID_ARGUMENT', 'prompt exceeds 20,000 characters.', {
        status: 400,
        applied: false,
      });
    }

    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim().slice(0, 128) : undefined;
    const effort = typeof body.effort === 'string' && body.effort.trim() ? body.effort.trim().slice(0, 32) : undefined;
    const editorContext = parseEditorContext(body.editorContext);
    const attachmentPaths = parseAttachmentPaths(body.attachmentPaths);
    const useMemory = parseUseMemory(body.useMemory);

    c.header('Cache-Control', 'no-cache, no-transform');
    c.header('X-Accel-Buffering', 'no');

    return streamSSE(c, async (stream) => {
      const clientAbort = new AbortController();
      let closed = false;
      let writeChain = Promise.resolve();

      const enqueueWrite = (fn: () => Promise<unknown>) => {
        writeChain = writeChain.then(async () => {
          if (closed) return;
          try {
            await fn();
          } catch {
            closed = true;
            clientAbort.abort();
          }
        });
      };

      stream.onAbort(() => {
        closed = true;
        clientAbort.abort();
      });

      const keepalive = setInterval(() => {
        enqueueWrite(() => stream.write(': keepalive\n\n'));
      }, 15_000);

      try {
        await deps.runner.runTurn(
          auth,
          projectId,
          {
            provider,
            mode,
            prompt,
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            ...(editorContext ? { editorContext } : {}),
            ...(attachmentPaths ? { attachmentPaths } : {}),
            ...(useMemory !== undefined ? { useMemory } : {}),
          },
          (event) => {
            enqueueWrite(() =>
              stream.writeSSE({
                event: event.type,
                data: JSON.stringify(event),
              }),
            );
          },
          clientAbort.signal,
        );
        await writeChain;
      } finally {
        clearInterval(keepalive);
      }
    });
  });

  return app;
}

const VALID_COMPLETE_STATUSES = new Set(['completed', 'aborted', 'timed_out', 'failed'] as const);

async function requireAuthenticated(
  c: Context<{ Variables: ProductRouteVariables }>,
  deps: LocalAgentRouterDeps,
  requirements: { scope: PatScope; minRole?: WorkspaceRole },
): Promise<AuthContext> {
  const auth = deps.resolveAuth ? await deps.resolveAuth(c) : c.get('auth');
  if (!auth) {
    throw new CloudError('UNAUTHORIZED', 'Authentication is required.', { status: 401, applied: false });
  }
  assertAuthAccess(auth, requirements);
  return auth;
}

/**
 * Stateless turn-coordination routes for Desktop App local Agent execution.
 * Available to all authenticated OIDC and dev users across development, staging,
 * and production without enabling server-side CLI execution.
 */
export function createAgentBridgeRoutes(deps: LocalAgentRouterDeps): Hono<{ Variables: ProductRouteVariables }> {
  const app = new Hono<{ Variables: ProductRouteVariables }>();

  app.onError((err, c) => {
    if (isCloudError(err)) {
      return c.json(err.toJSON(), err.status as 400);
    }
    return c.json(
      { code: 'INTERNAL_ERROR', error: err instanceof Error ? err.message : 'Internal server error' },
      500,
    );
  });

  // GET /motion-api/agent-bridge/projects/:projectId/history
  app.get('/projects/:projectId/history', async (c) => {
    const auth = await requireAuthenticated(c, deps, READ_REQ);
    const projectId = c.req.param('projectId');
    const history = await deps.runner.getClientProjectHistory(auth, projectId);
    return c.json(history, 200);
  });

  // DELETE /motion-api/agent-bridge/projects/:projectId/thread
  app.delete('/projects/:projectId/thread', async (c) => {
    const auth = await requireAuthenticated(c, deps, WRITE_REQ);
    const projectId = c.req.param('projectId');
    const providerParam = c.req.query('provider');
    let provider: LocalAgentProviderId | undefined;
    if (providerParam !== undefined && providerParam !== '') {
      if (!isLocalAgentProviderId(providerParam)) {
        throw new CloudError('INVALID_ARGUMENT', `Unsupported local agent provider: ${providerParam}`, {
          status: 400,
          applied: false,
        });
      }
      provider = providerParam;
    }
    const result = await deps.runner.resetClientProjectThread(auth, projectId, provider);
    return c.json(result, 200);
  });

  // POST /motion-api/agent-bridge/projects/:projectId/turns/prepare
  app.post('/projects/:projectId/turns/prepare', async (c) => {
    const auth = await requireAuthenticated(c, deps, WRITE_REQ);
    const projectId = c.req.param('projectId');
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      throw new CloudError('INVALID_ARGUMENT', 'Request body must be a JSON object.', {
        status: 400,
        applied: false,
      });
    }
    if (!isLocalAgentProviderId(body.provider)) {
      throw new CloudError('INVALID_ARGUMENT', 'provider must be "claude", "codex", or "workbuddy".', {
        status: 400,
        applied: false,
      });
    }
    const rawMode = body.mode ?? 'auto';
    if (!isAgentWorkflowMode(rawMode)) {
      throw new CloudError('INVALID_ARGUMENT', 'mode must be one of "auto", "director", "edit", "template".', {
        status: 400,
        applied: false,
      });
    }
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      throw new CloudError('INVALID_ARGUMENT', 'prompt is required.', { status: 400, applied: false });
    }
    if (prompt.length > 20_000) {
      throw new CloudError('INVALID_ARGUMENT', 'prompt exceeds 20,000 characters.', {
        status: 400,
        applied: false,
      });
    }

    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim().slice(0, 128) : undefined;
    const effort = typeof body.effort === 'string' && body.effort.trim() ? body.effort.trim().slice(0, 32) : undefined;
    const editorContext = parseEditorContext(body.editorContext);
    const attachmentPaths = parseAttachmentPaths(body.attachmentPaths);
    const useMemory = parseUseMemory(body.useMemory);
    const requestOrigin = c.req.header('origin') ?? undefined;

    const prepared = await deps.runner.prepareClientTurn(
      auth,
      projectId,
      {
        provider: body.provider,
        mode: rawMode,
        prompt,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(editorContext ? { editorContext } : {}),
        ...(attachmentPaths ? { attachmentPaths } : {}),
        ...(useMemory !== undefined ? { useMemory } : {}),
      },
      { requestOrigin },
    );

    c.header('Cache-Control', 'no-store');
    return c.json(prepared, 200);
  });

  // POST /motion-api/agent-bridge/projects/:projectId/turns/complete
  app.post('/projects/:projectId/turns/complete', async (c) => {
    const auth = await requireAuthenticated(c, deps, WRITE_REQ);
    const projectId = c.req.param('projectId');
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      throw new CloudError('INVALID_ARGUMENT', 'Request body must be a JSON object.', {
        status: 400,
        applied: false,
      });
    }
    const runId = typeof body.runId === 'string' && body.runId.trim() ? body.runId.trim().slice(0, 128) : '';
    if (!runId) {
      throw new CloudError('INVALID_ARGUMENT', 'runId is required.', { status: 400, applied: false });
    }
    if (!isLocalAgentProviderId(body.provider)) {
      throw new CloudError('INVALID_ARGUMENT', 'provider must be "claude", "codex", or "workbuddy".', {
        status: 400,
        applied: false,
      });
    }
    const status = body.status;
    if (
      typeof status !== 'string' ||
      !VALID_COMPLETE_STATUSES.has(status as 'completed' | 'aborted' | 'timed_out' | 'failed')
    ) {
      throw new CloudError(
        'INVALID_ARGUMENT',
        'status must be one of "completed", "aborted", "timed_out", or "failed".',
        { status: 400, applied: false },
      );
    }

    const text = typeof body.text === 'string' ? body.text : undefined;
    const cliSessionId =
      typeof body.cliSessionId === 'string' && body.cliSessionId.trim()
        ? body.cliSessionId.trim().slice(0, 256)
        : undefined;
    const mcpToken =
      typeof body.mcpToken === 'string' && body.mcpToken.trim() ? body.mcpToken.trim() : undefined;
    const timeoutMs =
      typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) && body.timeoutMs > 0
        ? body.timeoutMs
        : undefined;
    const useMemory = parseUseMemory(body.useMemory);

    const result = await deps.runner.completeClientTurn(auth, projectId, {
      runId,
      provider: body.provider,
      status: status as 'completed' | 'aborted' | 'timed_out' | 'failed',
      ...(text !== undefined ? { text } : {}),
      ...(cliSessionId ? { cliSessionId } : {}),
      ...(mcpToken ? { mcpToken } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(useMemory !== undefined ? { useMemory } : {}),
    });

    c.header('Cache-Control', 'no-store');
    return c.json(result, 200);
  });

  return app;
}
