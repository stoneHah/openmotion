import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import {
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_LINKED_ASSETS,
  MAX_MEMORY_TAG_CHARS,
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TITLE_CHARS,
  MEMORY_CATEGORIES,
  MEMORY_SCOPES,
  MEMORY_SOURCES,
  MEMORY_STATUSES,
  type MemoryCategory,
  type MemoryScope,
  type MemoryStatus,
} from '../../shared/memory.ts';
import type { AuthContext } from '../contracts/auth.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { MemoryService } from '../services/memory-service.ts';

export interface MemoryRoutesDeps {
  readonly memoryService: MemoryService;
  readonly getAuth?: (c: Context) => AuthContext | undefined;
}

const uuidSchema = z.string().uuid();
const tagsSchema = z
  .array(z.string().trim().min(1).max(MAX_MEMORY_TAG_CHARS))
  .max(MAX_MEMORY_TAGS);
const linkedAssetIdsSchema = z.array(uuidSchema).max(MAX_MEMORY_LINKED_ASSETS);

const createMemoryBodySchema = z.object({
  scope: z.enum(MEMORY_SCOPES),
  projectId: uuidSchema.nullable().optional(),
  category: z.enum(MEMORY_CATEGORIES),
  title: z.string().trim().min(1).max(MAX_MEMORY_TITLE_CHARS),
  content: z.string().trim().min(1).max(MAX_MEMORY_CONTENT_CHARS),
  tags: tagsSchema.optional(),
  linkedAssetIds: linkedAssetIdsSchema.optional(),
  pinned: z.boolean().optional(),
  importance: z.number().int().min(1).max(5).optional(),
  source: z.enum(MEMORY_SOURCES).optional(),
  sourceRunId: uuidSchema.nullable().optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
  proposeOnly: z.boolean().optional(),
});

const updateMemoryBodySchema = z
  .object({
    category: z.enum(MEMORY_CATEGORIES).optional(),
    title: z.string().trim().min(1).max(MAX_MEMORY_TITLE_CHARS).optional(),
    content: z.string().trim().min(1).max(MAX_MEMORY_CONTENT_CHARS).optional(),
    tags: tagsSchema.optional(),
    linkedAssetIds: linkedAssetIdsSchema.optional(),
    pinned: z.boolean().optional(),
    importance: z.number().int().min(1).max(5).optional(),
    status: z.enum(['active', 'disabled']).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided to update memory.',
  });

const reviewMemoryBodySchema = z.object({
  decision: z.enum(['approve', 'reject']),
  title: z.string().trim().min(1).max(MAX_MEMORY_TITLE_CHARS).optional(),
  content: z.string().trim().min(1).max(MAX_MEMORY_CONTENT_CHARS).optional(),
  category: z.enum(MEMORY_CATEGORIES).optional(),
  tags: tagsSchema.optional(),
  linkedAssetIds: linkedAssetIdsSchema.optional(),
  pinned: z.boolean().optional(),
  importance: z.number().int().min(1).max(5).optional(),
});

function resolveAuth(c: Context, deps: MemoryRoutesDeps): AuthContext {
  const ctx = deps.getAuth
    ? deps.getAuth(c)
    : ((c.get as (key: string) => unknown)('auth') as AuthContext | undefined);
  if (!ctx || !ctx.workspaceId || !ctx.userId) {
    throw new CloudError('UNAUTHORIZED', 'Authentication required', { status: 401, applied: false });
  }
  return ctx;
}

async function readJsonBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new CloudError('INVALID_ARGUMENT', 'Invalid JSON request body', { status: 400, applied: false });
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
      .join('; ');
    throw new CloudError('INVALID_ARGUMENT', message, { status: 400, applied: false });
  }
  return parsed.data;
}

function parseOptionalInt(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw new CloudError('INVALID_ARGUMENT', `${label} must be an integer`, { status: 400, applied: false });
  }
  return parsed;
}

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new CloudError('INVALID_ARGUMENT', `Invalid boolean query value: ${raw}`, {
    status: 400,
    applied: false,
  });
}

export function createMemoryRoutes(deps: MemoryRoutesDeps): Hono {
  const app = new Hono();
  const { memoryService } = deps;

  app.onError((error, c) => {
    if (isCloudError(error)) {
      return c.json(error.toJSON(), error.status as ContentfulStatusCode);
    }
    return c.json(
      {
        code: 'INTERNAL_ERROR',
        error: error instanceof Error ? error.message : 'Unexpected memory error',
      },
      500,
    );
  });

  // GET / — list memories + pendingCount
  app.get('/', async (c) => {
    const auth = resolveAuth(c, deps);
    const query = c.req.query();
    const rawScope = query.scope;
    const scope =
      rawScope && (rawScope === 'all' || (MEMORY_SCOPES as readonly string[]).includes(rawScope))
        ? (rawScope as MemoryScope | 'all')
        : rawScope
          ? (() => {
              throw new CloudError('INVALID_ARGUMENT', `Invalid scope: ${rawScope}`, {
                status: 400,
                applied: false,
              });
            })()
          : undefined;
    const rawCategory = query.category;
    const category =
      rawCategory && (MEMORY_CATEGORIES as readonly string[]).includes(rawCategory)
        ? (rawCategory as MemoryCategory)
        : rawCategory
          ? (() => {
              throw new CloudError('INVALID_ARGUMENT', `Invalid category: ${rawCategory}`, {
                status: 400,
                applied: false,
              });
            })()
          : undefined;
    const rawStatus = query.status;
    const status =
      rawStatus && (rawStatus === 'all' || (MEMORY_STATUSES as readonly string[]).includes(rawStatus))
        ? (rawStatus as MemoryStatus | 'all')
        : rawStatus
          ? (() => {
              throw new CloudError('INVALID_ARGUMENT', `Invalid status: ${rawStatus}`, {
                status: 400,
                applied: false,
              });
            })()
          : undefined;

    const result = await memoryService.listMemories(auth, {
      ...(scope ? { scope } : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(category ? { category } : {}),
      ...(status ? { status } : {}),
      ...(query.pinned !== undefined ? { pinned: parseOptionalBool(query.pinned) } : {}),
      ...(query.query !== undefined ? { query: query.query } : {}),
      ...(query.limit !== undefined ? { limit: parseOptionalInt(query.limit, 'limit') } : {}),
      ...(query.offset !== undefined ? { offset: parseOptionalInt(query.offset, 'offset') } : {}),
    });
    return c.json(result, 200);
  });

  // POST / — create memory or pending workspace proposal
  app.post('/', async (c) => {
    const auth = resolveAuth(c, deps);
    const body = await readJsonBody(c, createMemoryBodySchema);
    const memory = await memoryService.createMemory(auth, body);
    return c.json({ memory }, 201);
  });

  // GET /events — list memory events by projectId or runId
  app.get('/events', async (c) => {
    const auth = resolveAuth(c, deps);
    const query = c.req.query();
    const result = await memoryService.listMemoryEvents(auth, {
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(query.runId ? { runId: query.runId } : {}),
      ...(query.limit !== undefined ? { limit: parseOptionalInt(query.limit, 'limit') } : {}),
    });
    return c.json(result, 200);
  });

  // POST /events/:eventId/undo — undo a creation, proposal, or supersede event
  app.post('/events/:eventId/undo', async (c) => {
    const auth = resolveAuth(c, deps);
    const eventId = c.req.param('eventId');
    const result = await memoryService.undoMemoryEvent(auth, eventId);
    return c.json(result, 200);
  });

  // GET /:id — get single memory with hydrated linkedAssets
  app.get('/:id', async (c) => {
    const auth = resolveAuth(c, deps);
    const id = c.req.param('id');
    const memory = await memoryService.getMemory(auth, id);
    return c.json({ memory }, 200);
  });

  // PATCH /:id — update memory content, metadata, pin, enabled/disabled, or linked assets
  app.patch('/:id', async (c) => {
    const auth = resolveAuth(c, deps);
    const id = c.req.param('id');
    const body = await readJsonBody(c, updateMemoryBodySchema);
    const memory = await memoryService.updateMemory(auth, id, body);
    return c.json({ memory }, 200);
  });

  // DELETE /:id — delete memory
  app.delete('/:id', async (c) => {
    const auth = resolveAuth(c, deps);
    const id = c.req.param('id');
    const result = await memoryService.deleteMemory(auth, id);
    return c.json(result, 200);
  });

  // POST /:id/review — approve or reject a pending workspace memory proposal
  app.post('/:id/review', async (c) => {
    const auth = resolveAuth(c, deps);
    const id = c.req.param('id');
    const body = await readJsonBody(c, reviewMemoryBodySchema);
    const { decision, ...edits } = body;
    const memory = await memoryService.reviewPendingMemory(auth, id, decision, edits);
    return c.json({ memory }, 200);
  });

  // POST /:id/restore — restore a superseded memory back to active
  app.post('/:id/restore', async (c) => {
    const auth = resolveAuth(c, deps);
    const id = c.req.param('id');
    const result = await memoryService.restoreSupersededMemory(auth, id);
    return c.json(result, 200);
  });

  return app;
}
