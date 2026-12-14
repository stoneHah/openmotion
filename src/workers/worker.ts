import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { DelayedError, Worker, type Job } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { VERSION } from '../../shared/version.ts';
import { createCloudTracking, type CloudTrackingHandle } from '../cloud-tracking.ts';
import {
  QUEUE_NAMES,
  type BlobGcJobName,
  type MediaGenerateJobName,
  type MediaIngestJobName,
  type MemoryExtractJobName,
  type RenderExportJobName,
} from '../contracts/jobs.ts';
import type { StoragePort } from '../contracts/storage.ts';
import { createDbHandle, type Database } from '../db/client.ts';
import { asUpdate } from '../db/helpers.ts';
import { jobs } from '../db/schema/jobs.ts';
import type { AppConfig } from '../infra/config.ts';
import { createLogger, type Logger } from '../infra/logger.ts';
import {
  QueueService,
  hasWaitingUserRenderWork,
  validateBlobGcPayload,
  validateMediaGeneratePayload,
  validateMediaIngestPayload,
  validateMemoryExtractPayload,
  validateRenderExportPayload,
} from '../infra/queues.ts';
import { RedisEventBus, createRedisClient, jobChannel } from '../infra/redis.ts';
import { ShutdownCoordinator } from '../infra/shutdown.ts';
import { StorageService } from '../infra/storage.ts';
import { RedisCatalogFilmstripBakeState } from '../services/catalog-filmstrip-autobake.ts';
import { createTextEmbeddingService } from '../services/embedding-service.ts';
import { MemoryService } from '../services/memory-service.ts';
import { MockModelGateway } from '../services/mock-model-adapter.ts';
import { processBlobGcJob } from './blob-gc.ts';
import { processMemoryExtractJob } from './memory-extract.ts';
import {
  isMediaGenerateRateLimitedDelayedResult,
  processMediaGenerateJob,
  type GatewayCallContext,
  type GatewaySubmitInput,
  type GatewayTaskOutput,
  type GatewayTaskPollResult,
  type MediaGenerateRateLimitState,
  type PlatformModelGateway,
} from './media-generate.ts';
import { processMediaIngestJob } from './media-ingest.ts';
import {
  processRenderExportQueueJob,
  startRenderHealthHeartbeat,
  sweepStaleRenderTempDirs,
  type RenderHealthHeartbeatHandle,
} from './render-export.ts';

export interface WorkerRuntimeHandle {
  readonly role: 'media' | 'render';
  readonly workerId: string;
  readonly workers: readonly Worker[];
  readonly shutdown: ShutdownCoordinator;
  close(reason?: string): Promise<boolean>;
}

export interface StartWorkerRuntimeOptions {
  readonly config: AppConfig;
  readonly logger?: Logger;
  readonly workerId?: string;
  readonly modelGateway?: PlatformModelGateway;
  readonly createModelGateway?: (db: Database) => PlatformModelGateway;
  readonly cloudTracking?: CloudTrackingHandle;
  readonly shutdownCoordinator?: ShutdownCoordinator;
  readonly installSignals?: boolean;
  readonly onShutdownComplete?: (clean: boolean) => void;
}

const MINIMAL_MOCK_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

/**
 * Built-in fallback `PlatformModelGateway` used only when `startWorkerRuntime` is launched
 * without an externally injected gateway (e.g. standalone `MODEL_GATEWAY_MODE=mock` boot).
 * Wave 2C injects the full `OpenDesignModelGateway` / `MockModelGateway` from `auth-mcp-gateway`.
 */
function createFallbackWorkerModelGateway(config: AppConfig): PlatformModelGateway {
  if (config.MODEL_GATEWAY_MODE === 'mock') {
    const mockHelper = new MockModelGateway();
    return {
      providerId: 'opendesign',
      async listMediaModels() {
        return [];
      },
      async uploadReference(_ctx: GatewayCallContext, _input) {
        return { remoteAssetId: `mock_ref_${randomUUID().slice(0, 8)}` };
      },
      async submitTask(_ctx: GatewayCallContext, input: GatewaySubmitInput) {
        return { remoteTaskId: `mock_task_${input.jobId.slice(0, 8)}` };
      },
      async pollTask(_ctx: GatewayCallContext, input): Promise<GatewayTaskPollResult> {
        return {
          remoteTaskId: input.remoteTaskId,
          status: 'succeeded',
          outputs: [
            {
              inlineBytes: MINIMAL_MOCK_PNG,
              mimeType: 'image/png',
              sizeBytes: MINIMAL_MOCK_PNG.byteLength,
            },
          ],
        };
      },
      async downloadOutput(_ctx: GatewayCallContext, output: GatewayTaskOutput) {
        const bytes = output.inlineBytes ?? MINIMAL_MOCK_PNG;
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(bytes));
            controller.close();
          },
        });
      },
      completeJson(ctx, input) {
        return mockHelper.completeJson(ctx, input);
      },
    };
  }

  // Fail loudly if opendesign live mode runs without Wave 2C injecting OpenDesignModelGateway.
  return {
    providerId: 'opendesign',
    async listMediaModels() {
      throw new Error('MODEL_GATEWAY_UNWIRED: Inject OpenDesignModelGateway into startWorkerRuntime()');
    },
    async uploadReference() {
      throw new Error('MODEL_GATEWAY_UNWIRED: Inject OpenDesignModelGateway into startWorkerRuntime()');
    },
    async submitTask() {
      throw new Error('MODEL_GATEWAY_UNWIRED: Inject OpenDesignModelGateway into startWorkerRuntime()');
    },
    async pollTask() {
      throw new Error('MODEL_GATEWAY_UNWIRED: Inject OpenDesignModelGateway into startWorkerRuntime()');
    },
    async downloadOutput() {
      throw new Error('MODEL_GATEWAY_UNWIRED: Inject OpenDesignModelGateway into startWorkerRuntime()');
    },
  };
}

export function buildWorkerId(role: 'media' | 'render'): string {
  const host = os.hostname().replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 48) || 'worker';
  return `${role}-${host}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

export interface MediaWorkerDeps {
  readonly config: AppConfig;
  readonly db: Database;
  readonly storage: StoragePort;
  readonly eventBus: RedisEventBus;
  readonly queues: QueueService;
  readonly logger: Logger;
  readonly workerId: string;
  readonly modelGateway: PlatformModelGateway;
  readonly cloudTracking?: CloudTrackingHandle;
  readonly shutdown: ShutdownCoordinator;
}

function readMediaGenerateRateLimitState(rawData: unknown): MediaGenerateRateLimitState | undefined {
  if (!rawData || typeof rawData !== 'object') return undefined;
  const candidate = (rawData as { _rateLimitState?: unknown })._rateLimitState;
  if (!candidate || typeof candidate !== 'object') return undefined;
  const { attempt, firstAtMs } = candidate as { attempt?: unknown; firstAtMs?: unknown };
  if (
    typeof attempt === 'number' &&
    Number.isFinite(attempt) &&
    attempt > 0 &&
    typeof firstAtMs === 'number' &&
    Number.isFinite(firstAtMs) &&
    firstAtMs > 0
  ) {
    return { attempt: Math.floor(attempt), firstAtMs };
  }
  return undefined;
}

async function failOrphanedRateLimitedJob(
  db: Database,
  eventBus: Pick<RedisEventBus, 'publish'>,
  workspaceId: string,
  jobId: string,
  delayErr: unknown,
): Promise<void> {
  const now = new Date();
  const errorMessage =
    delayErr instanceof Error
      ? `Failed to requeue rate-limited generation job: ${delayErr.message}`
      : 'Failed to requeue rate-limited generation job';
  try {
    const updated = await db
      .update(jobs)
      .set(
        asUpdate(jobs, {
          state: 'failed',
          stage: 'failed',
          failureStage: 'generate',
          errorCode: 'rate_limited',
          errorMessage,
          terminalAt: now,
          updatedAt: now,
        }),
      )
      .where(
        and(
          eq(jobs.id, jobId),
          eq(jobs.workspaceId, workspaceId),
          eq(jobs.state, 'queued'),
          eq(jobs.stage, 'rate_limited_waiting'),
        ),
      )
      .returning({ id: jobs.id, projectId: jobs.projectId });
    if (updated.length > 0) {
      await eventBus
        .publish(jobChannel(jobId), {
          jobId,
          workspaceId,
          projectId: updated[0].projectId ?? null,
          kind: 'media_generate',
          state: 'failed',
          stage: 'failed',
          progress: 0,
          ts: now.getTime(),
          errorCode: 'rate_limited',
          errorMessage,
          remoteTerminal: false,
        })
        .catch(() => {});
    }
  } catch {
    // Best-effort cleanup if Redis delayed requeue fails.
  }
}

export async function runMediaGenerateQueueJob(
  deps: Pick<MediaWorkerDeps, 'db' | 'storage' | 'logger' | 'workerId' | 'modelGateway' | 'cloudTracking'> & {
    readonly eventBus: Pick<RedisEventBus, 'publish' | 'subscribe'>;
  },
  job: Pick<Job, 'id' | 'name' | 'data' | 'updateData' | 'moveToDelayed'>,
  token?: string,
): Promise<Record<string, unknown>> {
  const name = job.name as MediaGenerateJobName;
  const validated = validateMediaGeneratePayload(name, job.data);
  const rateLimitState = readMediaGenerateRateLimitState(job.data);
  const result = await processMediaGenerateJob(
    {
      db: deps.db,
      storage: deps.storage,
      eventBus: deps.eventBus,
      logger: deps.logger.child({ queue: QUEUE_NAMES.mediaGenerate, bullJobId: job.id, jobName: name }),
      workerId: deps.workerId,
      gateway: deps.modelGateway,
      cloudTracking: deps.cloudTracking,
      rateLimitState,
      rateLimitRetry: { enabled: Boolean(token) },
    },
    name,
    validated,
  );
  if (isMediaGenerateRateLimitedDelayedResult(result) && token) {
    try {
      const nextData =
        job.data && typeof job.data === 'object'
          ? { ...(job.data as Record<string, unknown>), _rateLimitState: result.rateLimitState }
          : { ...validated, _rateLimitState: result.rateLimitState };
      await job.updateData(nextData);
      await job.moveToDelayed(Date.now() + result.delayMs, token);
    } catch (delayErr) {
      await failOrphanedRateLimitedJob(deps.db, deps.eventBus, validated.workspaceId, validated.jobId, delayErr);
      throw delayErr;
    }
    throw new DelayedError();
  }
  return result;
}

/**
 * Start BullMQ consumers for `WORKER_ROLE=media`:
 * - `media-ingest` (`concurrency = config.MEDIA_CONCURRENCY`)
 * - `media-generate` (`concurrency = config.MEDIA_CONCURRENCY`, `attempts: 1`)
 * - `blob-gc` (`concurrency = 1`, repeatable schedulers)
 * - `memory-extract` (`concurrency = 2`, background Agent memory distillation)
 */
export async function startMediaWorker(deps: MediaWorkerDeps): Promise<Worker[]> {
  const { config, db, storage, eventBus, queues, logger, workerId, modelGateway, cloudTracking, shutdown } = deps;
  const concurrency = config.MEDIA_CONCURRENCY;

  const ingestConn = createRedisClient(config.REDIS_URL, 'bullmq');
  const generateConn = createRedisClient(config.REDIS_URL, 'bullmq');
  const gcConn = createRedisClient(config.REDIS_URL, 'bullmq');
  const memoryExtractConn = createRedisClient(config.REDIS_URL, 'bullmq');

  const embedding = createTextEmbeddingService(config);
  const memoryService = new MemoryService({ db, config, embedding, logger });

  const mediaIngestWorker = new Worker(
    QUEUE_NAMES.mediaIngest,
    async (job: Job) => {
      const name = job.name as MediaIngestJobName;
      const validated = validateMediaIngestPayload(name, job.data);
      return processMediaIngestJob(
        {
          db,
          storage,
          eventBus,
          queues,
          logger: logger.child({ queue: QUEUE_NAMES.mediaIngest, bullJobId: job.id, jobName: name }),
          workerId,
          allowDohFakeIpFallback: config.ALLOW_DOH_FAKEIP_FALLBACK,
        },
        name,
        validated,
      );
    },
    {
      connection: ingestConn,
      concurrency,
      lockDuration: 120_000,
    },
  );

  const mediaGenerateWorker = new Worker(
    QUEUE_NAMES.mediaGenerate,
    async (job: Job, token?: string) =>
      runMediaGenerateQueueJob(
        { db, storage, eventBus, logger, workerId, modelGateway, cloudTracking },
        job,
        token,
      ),
    {
      connection: generateConn,
      concurrency,
      lockDuration: 120_000,
    },
  );

  const blobGcWorker = new Worker(
    QUEUE_NAMES.blobGc,
    async (job: Job) => {
      const name = job.name as BlobGcJobName;
      const validated = validateBlobGcPayload(name, job.data);
      return processBlobGcJob(
        {
          db,
          storage,
          logger: logger.child({ queue: QUEUE_NAMES.blobGc, bullJobId: job.id, jobName: name }),
        },
        name,
        validated,
      );
    },
    {
      connection: gcConn,
      concurrency: 1,
      lockDuration: 120_000,
    },
  );

  const memoryExtractWorker = new Worker(
    QUEUE_NAMES.memoryExtract,
    async (job: Job) => {
      const name = job.name as MemoryExtractJobName;
      const validated = validateMemoryExtractPayload(name, job.data);
      return processMemoryExtractJob(
        {
          db,
          config,
          modelGateway,
          embedding,
          memoryService,
          logger: logger.child({ queue: QUEUE_NAMES.memoryExtract, bullJobId: job.id, jobName: name }),
        },
        validated,
      );
    },
    {
      connection: memoryExtractConn,
      concurrency: 2,
      lockDuration: 60_000,
    },
  );

  const allWorkers = [mediaIngestWorker, mediaGenerateWorker, blobGcWorker, memoryExtractWorker];
  for (const worker of allWorkers) {
    worker.on('failed', (job, error) => {
      logger.error('Media worker job failed', {
        queue: worker.name,
        bullJobId: job?.id,
        jobName: job?.name,
        error,
      });
    });
    worker.on('error', (error) => {
      logger.error('Media worker runtime error', { queue: worker.name, error });
    });
  }

  await queues.scheduleBlobGcRepeatable(config.BLOB_GC_GRACE_SECONDS);

  // Register LIFO drain hooks: close BullMQ workers cleanly before quitting Redis connections.
  shutdown.register('bullmq-media-connections', async () => {
    await Promise.allSettled([
      ingestConn.quit(),
      generateConn.quit(),
      gcConn.quit(),
      memoryExtractConn.quit(),
    ]);
  });
  shutdown.register('bullmq-media-workers', async () => {
    await Promise.allSettled(allWorkers.map((worker) => worker.close()));
  });

  logger.info('worker-media started', {
    workerId,
    concurrency,
    queues: [
      QUEUE_NAMES.mediaIngest,
      QUEUE_NAMES.mediaGenerate,
      QUEUE_NAMES.blobGc,
      QUEUE_NAMES.memoryExtract,
    ],
    blobGcGraceSeconds: config.BLOB_GC_GRACE_SECONDS,
  });

  return allWorkers;
}

export interface RenderWorkerDeps {
  readonly config: AppConfig;
  readonly db: Database;
  readonly storage: StoragePort;
  readonly eventBus: RedisEventBus;
  readonly queues?: Pick<QueueService, 'renderExport'>;
  readonly logger: Logger;
  readonly workerId: string;
  readonly cloudTracking?: CloudTrackingHandle;
  readonly shutdown: ShutdownCoordinator;
}

const CATALOG_BAKE_YIELD_DELAY_MS = 2_000;

function isYieldedCatalogBakeResult(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      'status' in value &&
      (value as { status?: unknown }).status === 'yielded',
  );
}

export function registerRenderWorkerShutdownHooks(params: {
  shutdown: ShutdownCoordinator;
  heartbeat: RenderHealthHeartbeatHandle;
  renderWorker: Pick<Worker, 'close'>;
  closeConnections: () => Promise<void>;
}): void {
  const { shutdown, heartbeat, renderWorker, closeConnections } = params;
  // Register LIFO drain hooks:
  // 1) Mark heartbeat draining and drain active renders cleanly via renderWorker.close()
  //    while keeping RenderWorkerHealth pulsing for the entire drain window.
  // 2) Stop heartbeat only after renderWorker.close() resolves.
  // 3) Quit BullMQ / bake-state Redis connections.
  shutdown.register('bullmq-render-connection', closeConnections);
  shutdown.register('render-health-heartbeat', () => {
    heartbeat.stop();
  });
  shutdown.register('bullmq-render-worker', async () => {
    heartbeat.setDraining(true);
    void heartbeat.pulse().catch(() => {});
    await renderWorker.close();
  });
}

/**
 * Start BullMQ consumer for `WORKER_ROLE=render`:
 * - Sweeps stale `/tmp/om-render-*`, `/tmp/om-thumb-*`, and `/tmp/om-filmstrip-*` directories left by prior crashes.
 * - Starts periodic Redis heartbeat on `om:workers:render:health`.
 * - Consumes `render-export` (`concurrency = config.RENDER_CONCURRENCY`, default 1, `attempts: 1`).
 * - Registers LIFO drain on `ShutdownCoordinator` so in-flight renders finish cleanly on `SIGTERM`.
 */
export async function startRenderWorker(deps: RenderWorkerDeps): Promise<{
  workers: Worker[];
  heartbeat: RenderHealthHeartbeatHandle;
}> {
  const { config, db, storage, eventBus, queues, logger, workerId, cloudTracking, shutdown } = deps;
  const concurrency = config.RENDER_CONCURRENCY;

  const swept = await sweepStaleRenderTempDirs(os.tmpdir(), logger);
  if (swept > 0) {
    logger.info('Swept stale ephemeral render temp directories', { count: swept });
  }

  const heartbeat = startRenderHealthHeartbeat({
    eventBus,
    logger,
    workerId,
    concurrency,
  });

  const renderConn = createRedisClient(config.REDIS_URL, 'bullmq');
  const bakeStateConn = createRedisClient(config.REDIS_URL, 'command');
  const bakeState = new RedisCatalogFilmstripBakeState(bakeStateConn);
  const shouldYieldCatalogBake = queues
    ? () => hasWaitingUserRenderWork(queues.renderExport)
    : undefined;
  let activeJobs = 0;

  const renderWorker = new Worker(
    QUEUE_NAMES.renderExport,
    async (job: Job, token?: string) => {
      const name = job.name as RenderExportJobName;
      const validated = validateRenderExportPayload(name, job.data);
      activeJobs += 1;
      heartbeat.setActiveJobs(activeJobs);
      void heartbeat.pulse().catch(() => {});
      try {
        const result = await processRenderExportQueueJob(
          {
            db,
            storage,
            eventBus,
            logger: logger.child({ queue: QUEUE_NAMES.renderExport, bullJobId: job.id, jobName: name }),
            workerId,
            cloudTracking,
            concurrency,
            captureWorkers: config.RENDER_CAPTURE_WORKERS,
            bakeState,
            shouldYieldCatalogBake,
          },
          name,
          validated,
        );
        if (name === 'bake_catalog_filmstrips' && isYieldedCatalogBakeResult(result) && token) {
          await job.moveToDelayed(Date.now() + CATALOG_BAKE_YIELD_DELAY_MS, token);
          throw new DelayedError();
        }
        return result;
      } finally {
        activeJobs = Math.max(0, activeJobs - 1);
        heartbeat.setActiveJobs(activeJobs);
        void heartbeat.pulse().catch(() => {});
      }
    },
    {
      connection: renderConn,
      concurrency,
      lockDuration: 120_000,
      stalledInterval: 30_000,
      maxStalledCount: 1,
    },
  );

  renderWorker.on('failed', (job, error) => {
    logger.error('Render worker job failed', {
      queue: QUEUE_NAMES.renderExport,
      bullJobId: job?.id,
      jobName: job?.name,
      error,
    });
  });
  renderWorker.on('error', (error) => {
    logger.error('Render worker runtime error', { queue: QUEUE_NAMES.renderExport, error });
  });

  registerRenderWorkerShutdownHooks({
    shutdown,
    heartbeat,
    renderWorker,
    closeConnections: async () => {
      await Promise.allSettled([renderConn.quit(), bakeStateConn.quit()]);
    },
  });

  logger.info('worker-render started', {
    workerId,
    concurrency,
    captureWorkers: config.RENDER_CAPTURE_WORKERS,
    queue: QUEUE_NAMES.renderExport,
  });

  return { workers: [renderWorker], heartbeat };
}

/**
 * Unified cloud worker runtime switched by `config.WORKER_ROLE` (`media` | `render`).
 * Connects DB, Storage, RedisEventBus, QueueService, installs graceful SIGTERM drain via
 * `ShutdownCoordinator`, and launches role-specific BullMQ workers.
 */
export async function startWorkerRuntime(options: StartWorkerRuntimeOptions): Promise<WorkerRuntimeHandle> {
  const { config } = options;
  if (config.WORKER_ROLE !== 'media' && config.WORKER_ROLE !== 'render') {
    throw new Error(
      `INVALID_WORKER_ROLE: src/entrypoints/worker.ts requires WORKER_ROLE=media or WORKER_ROLE=render (received "${config.WORKER_ROLE}")`,
    );
  }
  const role: 'media' | 'render' = config.WORKER_ROLE;
  const workerId = options.workerId ?? buildWorkerId(role);
  const logger =
    options.logger ??
    createLogger({
      level: config.LOG_LEVEL,
      bindings: { service: `worker-${role}`, role, workerId },
    });

  // Give render workers enough drain grace to finish an in-flight export (aligned with K8s 1800s grace).
  const shutdownTimeoutMs = role === 'render' ? 1_700_000 : 90_000;
  const shutdown =
    options.shutdownCoordinator ??
    new ShutdownCoordinator({
      logger,
      timeoutMs: shutdownTimeoutMs,
    });

  const dbHandle = createDbHandle({
    connectionString: config.DATABASE_URL,
    max: Math.min(config.PG_POOL_MAX, role === 'render' ? 5 : 15),
  });
  const presignCacheWindowSec = (config as { S3_PRESIGN_CACHE_WINDOW_SEC?: number })
    .S3_PRESIGN_CACHE_WINDOW_SEC;
  const storage = new StorageService({
    textRevisionDb: dbHandle.db,
    bucket: config.S3_BUCKET,
    region: config.S3_REGION,
    endpoint: config.S3_ENDPOINT,
    publicEndpoint: config.S3_PUBLIC_ENDPOINT,
    accessKeyId: config.S3_ACCESS_KEY_ID,
    secretAccessKey: config.S3_SECRET_ACCESS_KEY,
    forcePathStyle: config.S3_FORCE_PATH_STYLE,
    defaultPresignPutTtlSec: config.S3_PRESIGN_PUT_TTL_SEC,
    defaultPresignGetTtlSec: config.S3_PRESIGN_GET_TTL_SEC,
    ...(typeof presignCacheWindowSec === 'number'
      ? { defaultPresignCacheWindowSec: presignCacheWindowSec }
      : {}),
    publicOrigin: config.APP_PUBLIC_ORIGIN,
  });
  const eventBus = new RedisEventBus(config.REDIS_URL);
  const queues = new QueueService(config.REDIS_URL);
  const effectiveTrackingEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(config.OPENMOTION_TRACERT_SPM_A ? { OPENMOTION_TRACERT_SPM_A: config.OPENMOTION_TRACERT_SPM_A } : {}),
    ...(config.OPENMOTION_TRACERT_ENDPOINT ? { OPENMOTION_TRACERT_ENDPOINT: config.OPENMOTION_TRACERT_ENDPOINT } : {}),
  };
  const cloudTracking =
    options.cloudTracking ??
    createCloudTracking(VERSION, effectiveTrackingEnv, {
      serviceEntrypoint: role === 'media' ? 'worker-media' : 'worker-render',
    });

  // Register base infrastructure close hooks first (so LIFO shuts workers down -> flushes tracking -> closes DB/S3/Redis!).
  shutdown.register('db-pool', async () => {
    await dbHandle.close();
  });
  shutdown.register('storage-s3', () => {
    storage.close();
  });
  shutdown.register('redis-event-bus', async () => {
    await eventBus.close();
  });
  shutdown.register('bullmq-queues', async () => {
    await queues.close();
  });
  shutdown.register('cloud-tracking', () => cloudTracking.shutdown({ timeoutMs: 3000 }));

  if (options.installSignals !== false) {
    shutdown.installSignalHandlers(options.onShutdownComplete);
  }

  let workers: Worker[] = [];
  try {
    if (role === 'media') {
      const gateway =
        options.modelGateway ??
        options.createModelGateway?.(dbHandle.db) ??
        createFallbackWorkerModelGateway(config);
      workers = await startMediaWorker({
        config,
        db: dbHandle.db,
        storage,
        eventBus,
        queues,
        logger,
        workerId,
        modelGateway: gateway,
        cloudTracking,
        shutdown,
      });
    } else {
      const started = await startRenderWorker({
        config,
        db: dbHandle.db,
        storage,
        eventBus,
        queues,
        logger,
        workerId,
        cloudTracking,
        shutdown,
      });
      workers = started.workers;
    }
  } catch (error) {
    logger.error('Failed to boot worker runtime; cleaning up resources', { role, error });
    await shutdown.shutdown('startup_error');
    throw error;
  }

  return {
    role,
    workerId,
    workers,
    shutdown,
    close: (reason = 'manual_close') => shutdown.shutdown(reason),
  };
}
