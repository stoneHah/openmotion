import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { isMain } from '../shared/entry.ts';
import { isUuid } from '../shared/project-validation.ts';
import { createDbHandle, type Database } from '../src/db/client.ts';
import { asUpdate } from '../src/db/helpers.ts';
import { agentMemories } from '../src/db/schema/memories.ts';
import { getConfig } from '../src/infra/config.ts';
import {
  createTextEmbeddingService,
  DEFAULT_EMBEDDING_BATCH_SIZE,
  MAX_EMBEDDING_BATCH_SIZE,
  type TextEmbeddingService,
} from '../src/services/embedding-service.ts';

export interface BackfillMemoryEmbeddingsOptions {
  readonly all?: boolean;
  readonly batchSize?: number;
  readonly workspaceId?: string;
  readonly dryRun?: boolean;
  readonly log?: (line: string) => void;
}

export interface BackfillMemoryEmbeddingsResult {
  readonly totalCandidates: number;
  readonly updatedCount: number;
  readonly failedCount: number;
  readonly model: string;
  readonly skipped: boolean;
}

export async function backfillMemoryEmbeddings(
  deps: {
    readonly db: Database;
    readonly embedding: TextEmbeddingService;
  },
  options: BackfillMemoryEmbeddingsOptions = {},
): Promise<BackfillMemoryEmbeddingsResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  if (!deps.embedding.enabled) {
    log('Text embedding service is disabled (EMBEDDING_BASE_URL is not configured and MODEL_GATEWAY_MODE != mock). Skipping backfill.');
    return {
      totalCandidates: 0,
      updatedCount: 0,
      failedCount: 0,
      model: '',
      skipped: true,
    };
  }

  const batchSize = Math.min(
    MAX_EMBEDDING_BATCH_SIZE,
    Math.max(1, Math.floor(options.batchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE)),
  );
  const conditions: SQL[] = [eq(agentMemories.status, 'active')];
  if (!options.all) {
    conditions.push(isNull(agentMemories.embedding));
  }
  if (options.workspaceId) {
    if (!isUuid(options.workspaceId)) {
      throw new Error(`Invalid --workspace-id UUID: ${options.workspaceId}`);
    }
    conditions.push(eq(agentMemories.workspaceId, options.workspaceId));
  }

  const rows = await deps.db
    .select({
      id: agentMemories.id,
      workspaceId: agentMemories.workspaceId,
      searchText: agentMemories.searchText,
    })
    .from(agentMemories)
    .where(and(...conditions));

  log(`Found ${rows.length} active memor${rows.length === 1 ? 'y' : 'ies'} to ${options.all ? 're-embed' : 'backfill'} using model "${deps.embedding.model}" (dim=${deps.embedding.dimensions}).`);

  if (rows.length === 0 || options.dryRun) {
    return {
      totalCandidates: rows.length,
      updatedCount: 0,
      failedCount: 0,
      model: deps.embedding.model,
      skipped: Boolean(options.dryRun),
    };
  }

  let updatedCount = 0;
  let failedCount = 0;
  let resolvedModel = deps.embedding.model;

  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    try {
      const result = await deps.embedding.embedTexts(batch.map((row) => row.searchText));
      resolvedModel = result.model || resolvedModel;
      for (let i = 0; i < batch.length; i += 1) {
        const row = batch[i];
        const vector = result.embeddings[i];
        await deps.db
          .update(agentMemories)
          .set(
            asUpdate(agentMemories, {
              embedding: vector,
              embeddingModel: resolvedModel,
            }),
          )
          .where(and(eq(agentMemories.workspaceId, row.workspaceId), eq(agentMemories.id, row.id)));
        updatedCount += 1;
      }
      log(`Backfilled ${Math.min(offset + batch.length, rows.length)}/${rows.length} memories...`);
    } catch (error) {
      failedCount += batch.length;
      log(
        `Failed embedding batch [${offset}..${offset + batch.length - 1}]: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  log(`Backfill complete: updated=${updatedCount}, failed=${failedCount}, model=${resolvedModel}.`);
  return {
    totalCandidates: rows.length,
    updatedCount,
    failedCount,
    model: resolvedModel,
    skipped: false,
  };
}

function parseCliArgs(argv: readonly string[]): BackfillMemoryEmbeddingsOptions {
  let all = false;
  let dryRun = false;
  let batchSize = DEFAULT_EMBEDDING_BATCH_SIZE;
  let workspaceId: string | undefined;

  for (const arg of argv) {
    if (arg === '--all') {
      all = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg.startsWith('--batch-size=')) {
      const parsed = Number.parseInt(arg.slice('--batch-size='.length), 10);
      if (Number.isFinite(parsed) && parsed > 0) batchSize = parsed;
    } else if (arg.startsWith('--workspace-id=')) {
      workspaceId = arg.slice('--workspace-id='.length).trim() || undefined;
    }
  }

  return { all, dryRun, batchSize, workspaceId };
}

if (isMain(import.meta.url)) {
  const options = parseCliArgs(process.argv.slice(2));
  const config = getConfig();
  const dbHandle = createDbHandle({ connectionString: config.DATABASE_URL, max: 4 });
  const embedding = createTextEmbeddingService(config);
  try {
    const summary = await backfillMemoryEmbeddings({ db: dbHandle.db, embedding }, options);
    if (summary.failedCount > 0) {
      process.exitCode = 1;
    }
  } finally {
    await dbHandle.close();
  }
}
