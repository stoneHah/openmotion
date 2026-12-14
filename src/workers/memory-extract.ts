import { and, desc, eq, inArray, or } from 'drizzle-orm';
import { z } from 'zod';
import {
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_LINKED_ASSETS,
  MAX_MEMORY_TAG_CHARS,
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TITLE_CHARS,
  MEMORY_CATEGORIES,
  MEMORY_SCOPES,
  type MemoryCategory,
  type MemoryScope,
} from '../../shared/memory.ts';
import { isUuid } from '../../shared/project-validation.ts';
import { PAT_SCOPES, type AuthContext } from '../contracts/auth.ts';
import { isCloudError } from '../contracts/errors.ts';
import type { MemoryExtractPayloadMap } from '../contracts/jobs.ts';
import type { Database } from '../db/client.ts';
import { agentMemories, agentMemoryEvents, type AgentMemoryRow } from '../db/schema/memories.ts';
import { sessionMessages } from '../db/schema/projects.ts';
import type { AppConfig } from '../infra/config.ts';
import type { Logger } from '../infra/logger.ts';
import type { TextEmbeddingService } from '../services/embedding-service.ts';
import { MemoryService } from '../services/memory-service.ts';
import type { GatewayCallContext, PlatformModelGateway } from '../services/model-gateway.ts';

export const MIN_EXTRACTION_CONFIDENCE = 0.75;
export const MAX_EXTRACTED_MEMORIES_PER_TURN = 3;
export const HIGH_SIMILARITY_DEDUPE_THRESHOLD = 0.9;
export const CONFLICT_SUPERSEDE_THRESHOLD = 0.78;
export const SAME_RUN_DUPLICATE_THRESHOLD = 0.85;
const RECENT_MESSAGES_LIMIT = 6;
const EXISTING_MEMORIES_LIMIT = 30;
const SAME_RUN_MCP_LOOKBACK_MS = 10 * 60_000;

const LOW_INFO_EXACT_PATTERNS = new Set([
  'ok',
  'okay',
  'yes',
  'yep',
  'yeah',
  'sure',
  'continue',
  'go',
  'go on',
  'go ahead',
  'proceed',
  'next',
  'done',
  'export',
  'render',
  'save',
  'undo',
  'redo',
  'cancel',
  'stop',
  'retry',
  'thanks',
  'thank you',
  'thx',
  'lgtm',
  'nice',
  'great',
  'cool',
  'good',
  'sounds good',
  'looks good',
  'approve',
  '继续',
  '好的',
  '好',
  '行',
  '可以',
  '收到',
  '明白',
  '知道了',
  '谢谢',
  '感谢',
  '导出',
  '渲染',
  '保存',
  '撤销',
  '重做',
  '取消',
  '停止',
  '重试',
  '确认',
  '是的',
  '对',
  '嗯',
  '嗯嗯',
  '挺好',
  '不错',
  '没问题',
  '下一步',
]);

export const extractedMemoryOperationSchema = z.object({
  op: z.enum(['add', 'supersede']).default('add'),
  scope: z.enum(MEMORY_SCOPES),
  category: z.enum(MEMORY_CATEGORIES),
  title: z.string().trim().min(1).max(MAX_MEMORY_TITLE_CHARS),
  content: z.string().trim().min(1).max(MAX_MEMORY_CONTENT_CHARS),
  tags: z
    .array(z.string().trim().min(1).max(MAX_MEMORY_TAG_CHARS))
    .max(MAX_MEMORY_TAGS)
    .optional()
    .default([]),
  importance: z.coerce.number().int().min(1).max(5).optional().default(3),
  confidence: z.coerce.number().min(0).max(1),
  targetMemoryId: z.string().uuid().optional().nullable(),
  linkedAssetIds: z.array(z.string().uuid()).max(MAX_MEMORY_LINKED_ASSETS).optional().default([]),
  reason: z.string().trim().max(400).optional(),
});

export type ExtractedMemoryOperation = z.infer<typeof extractedMemoryOperationSchema>;

const extractionEnvelopeSchema = z.object({
  operations: z.array(z.unknown()).default([]),
});

export interface MemoryExtractWorkerDeps {
  readonly db: Database;
  readonly config: Pick<
    AppConfig,
    'MEMORY_ENABLED' | 'MEMORY_EXTRACTION_ENABLED' | 'NEW_API_MEMORY_MODEL' | 'MEMORY_CORE_MAX_CHARS'
  >;
  readonly modelGateway: Pick<PlatformModelGateway, 'completeJson'>;
  readonly embedding?: TextEmbeddingService;
  readonly memoryService?: MemoryService;
  readonly logger?: Logger;
  readonly now?: () => Date;
}

export interface MemoryExtractJobResult {
  readonly status: 'completed' | 'skipped';
  readonly reason?: string;
  readonly model?: string;
  readonly extractedCount: number;
  readonly persistedCount: number;
  readonly createdIds: readonly string[];
  readonly supersededIds: readonly string[];
  readonly proposedIds: readonly string[];
  readonly skippedLowConfidence: number;
  readonly skippedSameRunDuplicate: number;
  readonly skippedHighSimilarity: number;
}

const EXTRACTION_SYSTEM_PROMPT = `You are a strict memory distillation engine for an AI video creation studio (OpenMotion).
Analyze the recent conversation and existing active memories, then return ONLY durable, reusable knowledge worth remembering in future turns or projects.

Return a single JSON object matching this exact schema:
{
  "operations": [
    {
      "op": "add" | "supersede",
      "scope": "workspace" | "user" | "project",
      "category": "brand" | "product" | "preference" | "pitfall" | "project_decision",
      "title": "Short clear title (<= 160 chars)",
      "content": "Concise actionable rule, preference, brand fact, or project decision",
      "tags": ["tag1", "tag2"],
      "importance": 1..5,
      "confidence": 0.0..1.0,
      "targetMemoryId": "existing UUID when op is supersede, otherwise omit",
      "reason": "Brief rationale for saving or replacing"
    }
  ]
}

Rules:
1. Extract at most 3 high-value items. If the turn has no durable preference, brand rule, pitfall, or project decision, return {"operations": []}.
2. Ignore one-off editing commands (e.g. "move title 20px left", "export mp4", "try again").
3. Scope selection:
   - "workspace": shared brand guidelines, company slogans, product facts, compliance rules, team-wide visual rules.
   - "user": personal editing pacing, caption style, voiceover/music preferences, personal pitfalls to avoid across projects.
   - "project": creative decisions, script consensus, character/visual anchors, or rejected directions specific to this project.
4. Use op="supersede" with targetMemoryId ONLY when the user explicitly updates, contradicts, or replaces an existing memory in the same scope.
5. Never duplicate an existing memory that already captures the same rule.
6. Set confidence < 0.75 whenever unsure; only use >= 0.75 for clear, explicit user-stated rules or decisions.`;

function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .trim();
}

function extractComparisonTokens(text: string): Set<string> {
  const normalized = text.toLowerCase().trim();
  const tokens = new Set<string>();
  const words = normalized.match(/[a-z0-9_]{2,}/g) ?? [];
  for (const w of words) {
    tokens.add(`w:${w}`);
  }
  const cjkRuns = normalized.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(`c:${run}`);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.add(`c2:${run.slice(i, i + 2)}`);
    }
  }
  return tokens;
}

/**
 * Computes cosine similarity between two equal-length vectors in `[-1, 1]`.
 */
export function computeCosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom <= 0) return 0;
  return dot / denom;
}

/**
 * Fallback lexical similarity (Dice coefficient over Latin words + CJK bigrams) in `[0, 1]`
 * used when embeddings are unavailable or not yet computed.
 */
export function computeLexicalSimilarity(a: string, b: string): number {
  const normA = normalizeForComparison(a);
  const normB = normalizeForComparison(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const setA = extractComparisonTokens(a);
  const setB = extractComparisonTokens(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  return (2 * intersection) / (setA.size + setB.size);
}

/**
 * Returns true when a user message is too short or low-information to justify an LLM extraction call.
 */
export function isLowInformationUserMessage(rawText: string): boolean {
  const stripped = rawText
    .replace(/\[Attached[^\]]*\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return true;

  const withoutPunct = stripped
    .toLowerCase()
    .replace(/^[`"'“”‘’(\[{]+|[`"'“”‘’)\]}!?.。！？~～…，,、;；:：]+$/g, '')
    .trim();
  if (!withoutPunct) return true;
  if (LOW_INFO_EXACT_PATTERNS.has(withoutPunct)) return true;

  const cjkChars = withoutPunct.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) ?? [];
  if (cjkChars.length > 0) {
    return withoutPunct.length < 6;
  }

  const latinWords = withoutPunct.match(/[a-z0-9]+/g) ?? [];
  return withoutPunct.length < 12 || latinWords.length < 3;
}

export function parseExtractionOperations(rawData: unknown): ExtractedMemoryOperation[] {
  const envelope = extractionEnvelopeSchema.safeParse(rawData);
  if (!envelope.success) return [];
  const valid: ExtractedMemoryOperation[] = [];
  for (const item of envelope.data.operations) {
    const parsed = extractedMemoryOperationSchema.safeParse(item);
    if (parsed.success) {
      valid.push(parsed.data);
    }
  }
  return valid;
}

interface ActiveMemoryCandidate {
  id: string;
  scope: MemoryScope;
  category: MemoryCategory;
  title: string;
  content: string;
  searchText: string;
  embedding: number[] | null;
}

interface SameRunWrittenRef {
  scope: MemoryScope | null;
  title: string;
  content: string;
  searchText: string;
  embedding: number[] | null;
}

function buildCandidateSearchText(op: Pick<ExtractedMemoryOperation, 'title' | 'content' | 'tags' | 'category'>): string {
  return [op.title, op.content, op.tags.join(' '), op.category]
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n');
}

function buildExtractionUserPrompt(
  existing: readonly ActiveMemoryCandidate[],
  messages: ReadonlyArray<{ readonly role: string; readonly content: string }>,
): string {
  const sections: string[] = [];

  if (existing.length > 0) {
    const lines = existing.map(
      (mem) =>
        `- [id=${mem.id} scope=${mem.scope} category=${mem.category}] ${mem.title}: ${mem.content.replace(/\s+/g, ' ').slice(0, 260)}`,
    );
    sections.push(`[Existing Active Memories]\n${lines.join('\n')}`);
  } else {
    sections.push('[Existing Active Memories]\n(none)');
  }

  const convoLines = messages.map((msg) => {
    const label = msg.role === 'assistant' ? 'ASSISTANT' : 'USER';
    return `${label}: ${msg.content.trim().slice(0, 1200)}`;
  });
  sections.push(`[Recent Conversation]\n${convoLines.join('\n\n')}`);

  return sections.join('\n\n');
}

function similarityBetween(
  textA: string,
  vecA: readonly number[] | null,
  textB: string,
  vecB: readonly number[] | null,
): number {
  if (vecA && vecB && vecA.length > 0 && vecA.length === vecB.length) {
    return computeCosineSimilarity(vecA, vecB);
  }
  return computeLexicalSimilarity(textA, textB);
}

function isSameText(a: string, b: string): boolean {
  const normA = normalizeForComparison(a);
  const normB = normalizeForComparison(b);
  return Boolean(normA && normA === normB);
}

function emptyResult(
  status: 'completed' | 'skipped',
  reason?: string,
  model?: string,
): MemoryExtractJobResult {
  return {
    status,
    ...(reason ? { reason } : {}),
    ...(model ? { model } : {}),
    extractedCount: 0,
    persistedCount: 0,
    createdIds: [],
    supersededIds: [],
    proposedIds: [],
    skippedLowConfidence: 0,
    skippedSameRunDuplicate: 0,
    skippedHighSimilarity: 0,
  };
}

/**
 * Background BullMQ job processor (`memory-extract` queue) that distills durable memories
 * from a completed Agent turn with strict anti-noise, deduplication, soft-archiving, and
 * workspace approval governance.
 */
export async function processMemoryExtractJob(
  deps: MemoryExtractWorkerDeps,
  payload: MemoryExtractPayloadMap['extract_turn_memories'],
): Promise<MemoryExtractJobResult> {
  const nowFn = deps.now ?? (() => new Date());

  // 1. Pre-gates: zero-cost skip when disabled or unconfigured.
  if (deps.config.MEMORY_ENABLED === false) {
    return emptyResult('skipped', 'memory_disabled');
  }
  if (deps.config.MEMORY_EXTRACTION_ENABLED === false) {
    return emptyResult('skipped', 'extraction_disabled');
  }
  const memoryModel = deps.config.NEW_API_MEMORY_MODEL?.trim();
  if (!memoryModel) {
    return emptyResult('skipped', 'model_unconfigured');
  }
  if (typeof deps.modelGateway.completeJson !== 'function') {
    return emptyResult('skipped', 'gateway_unsupported');
  }

  // 2. Load recent conversation messages and filter low-information turns before any LLM call.
  const recentDesc = await deps.db
    .select({
      role: sessionMessages.role,
      content: sessionMessages.content,
      createdAt: sessionMessages.createdAt,
    })
    .from(sessionMessages)
    .where(
      and(
        eq(sessionMessages.workspaceId, payload.workspaceId),
        eq(sessionMessages.sessionId, payload.sessionId),
      ),
    )
    .orderBy(desc(sessionMessages.createdAt))
    .limit(RECENT_MESSAGES_LIMIT);

  if (recentDesc.length === 0) {
    return emptyResult('skipped', 'no_messages');
  }

  const recentMessages = [...recentDesc].reverse();
  const latestUser = [...recentMessages].reverse().find((m) => m.role === 'user');
  if (!latestUser) {
    return emptyResult('skipped', 'no_user_message');
  }
  if (isLowInformationUserMessage(latestUser.content)) {
    return emptyResult('skipped', 'low_information_turn');
  }

  // 3. Load existing active memories visible to this (workspace, user, project) tuple.
  const existingRows = await deps.db
    .select()
    .from(agentMemories)
    .where(
      and(
        eq(agentMemories.workspaceId, payload.workspaceId),
        eq(agentMemories.status, 'active'),
        or(
          eq(agentMemories.scope, 'workspace'),
          and(eq(agentMemories.scope, 'user'), eq(agentMemories.ownerUserId, payload.userId))!,
          and(eq(agentMemories.scope, 'project'), eq(agentMemories.projectId, payload.projectId))!,
        )!,
      ),
    )
    .orderBy(desc(agentMemories.pinned), desc(agentMemories.importance), desc(agentMemories.updatedAt))
    .limit(EXISTING_MEMORIES_LIMIT);

  const activePool: ActiveMemoryCandidate[] = existingRows.map((row: AgentMemoryRow) => ({
    id: row.id,
    scope: row.scope,
    category: row.category,
    title: row.title,
    content: row.content,
    searchText: row.searchText,
    embedding: Array.isArray(row.embedding) && row.embedding.length > 0 ? row.embedding : null,
  }));

  // 4. Load memories already written during this run (e.g. explicitly via MCP `openmotion_memory`).
  const turnStartMs =
    latestUser.createdAt instanceof Date
      ? latestUser.createdAt.getTime() - 5_000
      : nowFn().getTime() - SAME_RUN_MCP_LOOKBACK_MS;

  const recentEvents = await deps.db
    .select()
    .from(agentMemoryEvents)
    .where(
      and(
        eq(agentMemoryEvents.workspaceId, payload.workspaceId),
        inArray(agentMemoryEvents.eventType, ['created', 'proposed', 'superseded', 'updated']),
      ),
    )
    .orderBy(desc(agentMemoryEvents.createdAt))
    .limit(40);

  const sameRunEvents = recentEvents.filter((ev) => {
    if (ev.runId && ev.runId === payload.runId) {
      return true;
    }
    const source = ev.summary && typeof ev.summary === 'object' ? ev.summary.source : undefined;
    if (
      source === 'agent_tool' &&
      ev.actorUserId === payload.userId &&
      ev.createdAt instanceof Date &&
      ev.createdAt.getTime() >= turnStartMs
    ) {
      return true;
    }
    return false;
  });

  const sameRunMemoryIds = [
    ...new Set(
      sameRunEvents
        .map((ev) => ev.memoryId)
        .filter((id): id is string => typeof id === 'string' && isUuid(id)),
    ),
  ];

  const sameRunMemById = new Map<string, AgentMemoryRow>();
  if (sameRunMemoryIds.length > 0) {
    const rows = await deps.db
      .select()
      .from(agentMemories)
      .where(
        and(
          eq(agentMemories.workspaceId, payload.workspaceId),
          inArray(agentMemories.id, sameRunMemoryIds),
        ),
      );
    for (const row of rows) {
      sameRunMemById.set(row.id, row);
    }
  }

  const sameRunRefs: SameRunWrittenRef[] = [];
  for (const ev of sameRunEvents) {
    const row = ev.memoryId ? sameRunMemById.get(ev.memoryId) : undefined;
    if (row) {
      sameRunRefs.push({
        scope: row.scope,
        title: row.title,
        content: row.content,
        searchText: row.searchText,
        embedding: Array.isArray(row.embedding) && row.embedding.length > 0 ? row.embedding : null,
      });
    } else {
      const summaryTitle = typeof ev.summary?.title === 'string' ? ev.summary.title.trim() : '';
      const summaryContent = typeof ev.summary?.content === 'string' ? ev.summary.content.trim() : '';
      const rawScope = ev.summary?.scope;
      const scope =
        rawScope === 'workspace' || rawScope === 'user' || rawScope === 'project' ? rawScope : null;
      if (summaryTitle || summaryContent) {
        sameRunRefs.push({
          scope,
          title: summaryTitle,
          content: summaryContent || summaryTitle,
          searchText: `${summaryTitle}\n${summaryContent}`.trim(),
          embedding: null,
        });
      }
    }
  }

  // 5. Invoke PlatformModelGateway.completeJson with strict prompt.
  const gatewayCtx: GatewayCallContext = {
    workspaceId: payload.workspaceId,
    idempotencyKey: `memext__${payload.projectId}__${payload.runId}`,
  };
  const userPrompt = buildExtractionUserPrompt(activePool, recentMessages);
  const completion = await deps.modelGateway.completeJson(gatewayCtx, {
    systemPrompt: EXTRACTION_SYSTEM_PROMPT,
    userPrompt,
    modelId: memoryModel,
    temperature: 0.1,
    maxTokens: 1500,
  });

  const parsedOps = parseExtractionOperations(completion.data);
  if (parsedOps.length === 0) {
    return emptyResult('completed', 'no_durable_memories', completion.model);
  }

  // 6. Confidence gate (< 0.75 dropped).
  let skippedLowConfidence = 0;
  const qualifiedOps: ExtractedMemoryOperation[] = [];
  for (const op of parsedOps) {
    if (op.confidence < MIN_EXTRACTION_CONFIDENCE) {
      skippedLowConfidence += 1;
      continue;
    }
    qualifiedOps.push(op);
  }

  if (qualifiedOps.length === 0) {
    return {
      ...emptyResult('completed', 'all_low_confidence', completion.model),
      extractedCount: parsedOps.length,
      skippedLowConfidence,
    };
  }

  // 7. Compute embeddings in a single batch (if embedding service is enabled) for semantic dedupe.
  const candidateSearchTexts = qualifiedOps.map((op) => buildCandidateSearchText(op));
  const candidateVectors: Array<number[] | null> = qualifiedOps.map(() => null);

  if (deps.embedding?.enabled) {
    const textsToEmbed: string[] = [...candidateSearchTexts];
    const sameRunMissingIdx: number[] = [];
    for (let i = 0; i < sameRunRefs.length; i += 1) {
      if (!sameRunRefs[i].embedding && sameRunRefs[i].searchText) {
        sameRunMissingIdx.push(i);
        textsToEmbed.push(sameRunRefs[i].searchText);
      }
    }
    const activeMissingIdx: number[] = [];
    for (let i = 0; i < activePool.length; i += 1) {
      if (!activePool[i].embedding && activePool[i].searchText) {
        activeMissingIdx.push(i);
        textsToEmbed.push(activePool[i].searchText);
      }
    }

    try {
      const embedded = await deps.embedding.embedTexts(textsToEmbed);
      let cursor = 0;
      for (let i = 0; i < candidateSearchTexts.length; i += 1) {
        candidateVectors[i] = embedded.embeddings[cursor] ?? null;
        cursor += 1;
      }
      for (const idx of sameRunMissingIdx) {
        sameRunRefs[idx].embedding = embedded.embeddings[cursor] ?? null;
        cursor += 1;
      }
      for (const idx of activeMissingIdx) {
        activePool[idx].embedding = embedded.embeddings[cursor] ?? null;
        cursor += 1;
      }
    } catch (error) {
      deps.logger?.warn('Memory extraction embedding pre-check degraded to lexical similarity', {
        projectId: payload.projectId,
        runId: payload.runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 8. Persist up to MAX_EXTRACTED_MEMORIES_PER_TURN (3) with dedupe, supersede, and governance rules.
  const memoryService =
    deps.memoryService ??
    new MemoryService({
      db: deps.db,
      config: deps.config,
      embedding: deps.embedding,
      logger: deps.logger,
      now: nowFn,
    });

  const auth: AuthContext = {
    workspaceId: payload.workspaceId,
    userId: payload.userId,
    role: payload.userRole,
    scopes: [...PAT_SCOPES],
    authMode: 'dev',
    authMethod: 'session_cookie',
  };

  const createdIds: string[] = [];
  const supersededIds: string[] = [];
  const proposedIds: string[] = [];
  let skippedSameRunDuplicate = 0;
  let skippedHighSimilarity = 0;
  let persistedCount = 0;

  for (let i = 0; i < qualifiedOps.length; i += 1) {
    if (persistedCount >= MAX_EXTRACTED_MEMORIES_PER_TURN) break;

    const op = qualifiedOps[i];
    const searchText = candidateSearchTexts[i];
    const candidateVec = candidateVectors[i];

    // Check 1: Skip entries semantically redundant with an explicit MCP write in the same runId.
    const isSameRunDup = sameRunRefs.some((ref) => {
      if (ref.scope && ref.scope !== op.scope) return false;
      if (isSameText(op.title, ref.title) || isSameText(op.content, ref.content)) return true;
      const sim = similarityBetween(searchText, candidateVec, ref.searchText, ref.embedding);
      if (candidateVec && ref.embedding) {
        return sim >= SAME_RUN_DUPLICATE_THRESHOLD;
      }
      return sim >= 0.72;
    });
    if (isSameRunDup) {
      skippedSameRunDuplicate += 1;
      continue;
    }

    // Check 2: Compare against existing active memories in the same scope.
    const sameScopeActive = activePool.filter((mem) => mem.scope === op.scope);
    let bestMatch: ActiveMemoryCandidate | null = null;
    let bestSim = -1;
    for (const existing of sameScopeActive) {
      const sim = similarityBetween(searchText, candidateVec, existing.searchText, existing.embedding);
      if (sim > bestSim) {
        bestSim = sim;
        bestMatch = existing;
      }
    }

    const explicitTarget =
      op.op === 'supersede' && op.targetMemoryId
        ? sameScopeActive.find((mem) => mem.id === op.targetMemoryId) ?? null
        : null;

    const exactContentMatch = Boolean(
      bestMatch && (isSameText(op.content, bestMatch.content) || isSameText(searchText, bestMatch.searchText)),
    );

    if (op.op === 'add' && (exactContentMatch || bestSim >= HIGH_SIMILARITY_DEDUPE_THRESHOLD)) {
      skippedHighSimilarity += 1;
      continue;
    }
    if (op.op === 'supersede' && exactContentMatch) {
      skippedHighSimilarity += 1;
      continue;
    }

    // Governance: workspace auto-extraction ALWAYS enters pending review queue regardless of actor role.
    if (op.scope === 'workspace') {
      if (payload.userRole === 'viewer') continue;
      const replacesMemoryId =
        explicitTarget?.id ??
        (bestMatch && bestSim >= CONFLICT_SUPERSEDE_THRESHOLD ? bestMatch.id : null);

      const created = await persistWithSafeAssets(() =>
        memoryService.createMemory(auth, {
          scope: 'workspace',
          category: op.category,
          title: op.title,
          content: op.content,
          tags: op.tags,
          linkedAssetIds: op.linkedAssetIds,
          importance: op.importance,
          source: 'auto_extract',
          sourceRunId: payload.runId,
          confidence: op.confidence,
          proposeOnly: true,
          eventProjectId: payload.projectId,
          replacesMemoryId,
          proposalReason: op.reason,
        }),
        () =>
          memoryService.createMemory(auth, {
            scope: 'workspace',
            category: op.category,
            title: op.title,
            content: op.content,
            tags: op.tags,
            linkedAssetIds: [],
            importance: op.importance,
            source: 'auto_extract',
            sourceRunId: payload.runId,
            confidence: op.confidence,
            proposeOnly: true,
            eventProjectId: payload.projectId,
            replacesMemoryId,
            proposalReason: op.reason,
          }),
      );
      proposedIds.push(created.id);
      persistedCount += 1;
      sameRunRefs.push({
        scope: 'workspace',
        title: created.title,
        content: created.content,
        searchText,
        embedding: candidateVec,
      });
      continue;
    }

    if (op.scope === 'project' && payload.userRole === 'viewer') {
      continue;
    }

    // `user` and `project` scopes activate immediately, soft-archiving conflicting memories via supersedeMemory.
    const supersedeTarget =
      explicitTarget ??
      (op.op === 'supersede' && bestMatch && bestSim >= 0.55
        ? bestMatch
        : op.op === 'add' &&
            bestMatch &&
            bestSim >= CONFLICT_SUPERSEDE_THRESHOLD &&
            bestSim < HIGH_SIMILARITY_DEDUPE_THRESHOLD
          ? bestMatch
          : null);

    if (supersedeTarget) {
      const superseded = await persistWithSafeAssets(
        () =>
          memoryService.supersedeMemory(auth, supersedeTarget.id, {
            category: op.category,
            title: op.title,
            content: op.content,
            tags: op.tags,
            linkedAssetIds: op.linkedAssetIds,
            importance: op.importance,
            source: 'auto_extract',
            sourceRunId: payload.runId,
            confidence: op.confidence,
            eventProjectId: payload.projectId,
          }),
        () =>
          memoryService.supersedeMemory(auth, supersedeTarget.id, {
            category: op.category,
            title: op.title,
            content: op.content,
            tags: op.tags,
            linkedAssetIds: [],
            importance: op.importance,
            source: 'auto_extract',
            sourceRunId: payload.runId,
            confidence: op.confidence,
            eventProjectId: payload.projectId,
          }),
      );
      createdIds.push(superseded.memory.id);
      supersededIds.push(superseded.supersededMemoryId);
      persistedCount += 1;

      const idx = activePool.findIndex((item) => item.id === supersedeTarget.id);
      const nextEntry: ActiveMemoryCandidate = {
        id: superseded.memory.id,
        scope: superseded.memory.scope,
        category: superseded.memory.category,
        title: superseded.memory.title,
        content: superseded.memory.content,
        searchText,
        embedding: candidateVec,
      };
      if (idx >= 0) {
        activePool[idx] = nextEntry;
      } else {
        activePool.push(nextEntry);
      }
      continue;
    }

    const created = await persistWithSafeAssets(
      () =>
        memoryService.createMemory(auth, {
          scope: op.scope,
          projectId: op.scope === 'project' ? payload.projectId : null,
          category: op.category,
          title: op.title,
          content: op.content,
          tags: op.tags,
          linkedAssetIds: op.linkedAssetIds,
          importance: op.importance,
          source: 'auto_extract',
          sourceRunId: payload.runId,
          confidence: op.confidence,
          eventProjectId: payload.projectId,
          proposalReason: op.reason,
        }),
      () =>
        memoryService.createMemory(auth, {
          scope: op.scope,
          projectId: op.scope === 'project' ? payload.projectId : null,
          category: op.category,
          title: op.title,
          content: op.content,
          tags: op.tags,
          linkedAssetIds: [],
          importance: op.importance,
          source: 'auto_extract',
          sourceRunId: payload.runId,
          confidence: op.confidence,
          eventProjectId: payload.projectId,
          proposalReason: op.reason,
        }),
    );

    createdIds.push(created.id);
    persistedCount += 1;
    activePool.push({
      id: created.id,
      scope: created.scope,
      category: created.category,
      title: created.title,
      content: created.content,
      searchText,
      embedding: candidateVec,
    });
  }

  return {
    status: 'completed',
    model: completion.model,
    extractedCount: parsedOps.length,
    persistedCount,
    createdIds,
    supersededIds,
    proposedIds,
    skippedLowConfidence,
    skippedSameRunDuplicate,
    skippedHighSimilarity,
  };
}

async function persistWithSafeAssets<T>(
  primary: () => Promise<T>,
  fallbackWithoutAssets: () => Promise<T>,
): Promise<T> {
  try {
    return await primary();
  } catch (error) {
    if (
      isCloudError(error) &&
      error.code === 'INVALID_ARGUMENT' &&
      error.message.includes('linkedAssetIds')
    ) {
      return fallbackWithoutAssets();
    }
    throw error;
  }
}
