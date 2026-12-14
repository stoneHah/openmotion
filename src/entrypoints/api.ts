import { projectSourceReadUrl } from '../../shared/project-source-url.ts';
import { formatFileVersion } from '../studio/etag.ts';
import { readMcpProjectFile, type ProjectFileQuery } from '../mcp/project-file-read.ts';
import {
  createCloudTracking,
  parseBrowserClientHeaders,
  type CloudTrackingHandle,
  type CloudTrackingOptions,
} from '../cloud-tracking.ts';
import {
  CatalogFilmstripAutoBakeDispatcher,
  InMemoryCatalogFilmstripBakeState,
  RedisCatalogFilmstripBakeState,
  type CatalogFilmstripBakeStatePort,
} from '../services/catalog-filmstrip-autobake.ts';
import { PrismMotionCatalog } from '../services/prism-motion-catalog.ts';
import { commitCaptionCommand } from '../mcp/caption-mutations.ts';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HeadBucketCommand } from '@aws-sdk/client-s3';
import { serve, type ServerType } from '@hono/node-server';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { routePath } from 'hono/route';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Redis } from 'ioredis';
import {
  catalogEntry,
  catalogPoster,
  catalogShowcase,
  catalogStyleCover,
  readBrandCatalog,
} from '../../gateway/brand-catalog.ts';
import { publicDesignFiles, resolveDesignSystemFile } from '../../packages/design-system/index.js';
import {
  buildBrowserObservabilityConfig,
  injectRuntimeConfigIntoHtml,
} from '../../packages/observability/config.ts';
import { injectTrackingRuntimeConfigIntoHtml } from '../../shared/tracking-runtime-config.ts';
import { commitProjectEdit } from '../services/project-edit.ts';
import type { CanvasFit, CanvasRatio } from '../../shared/composition-canvas.ts';
import type { AudioKind } from '../../shared/audio-kind.ts';
import {
  buildCloudIntegrationInfo,
  integrationConfig,
  integrationHost,
} from '../../shared/integration.ts';
import { loadLibrarySkills, skillNextStep } from '../../shared/library-skill-catalog.ts';
import { cloudPhase1Tools, phase1McpCapabilities } from '../../shared/phase1-tools.ts';
import { MAX_GENERATION_PROMPT_LENGTH } from '../../shared/asset-limits.ts';
import { cloudProjectArchiveDownloadInstructions } from '../../shared/project-archive.ts';
import { isUuid, validateStableRequestId } from '../../shared/project-validation.ts';
import { loadCaptionSourceOperations } from '../../shared/transcript-captions.ts';
import { VERSION } from '../../shared/version.ts';
import { editorProjectIdFromPath, isEditorSpaPath, isNotFoundSpaPath } from '../../shared/spa-routes.ts';
import {
  providerSettingsPreview,
  sessionPath,
  templateLibraryPreview,
} from '../../shared/workspace-url.ts';
import { CLOUD_P1_FEATURES } from '../../shared/cloud-features.ts';
import {
  AmrIdentityClient,
  InMemoryAuthCache,
  OidcService,
  amrIdentityClientFromAppConfig,
  buildOAuth21Config,
  createAuthMiddleware,
  createAuthRoutes,
  createDevTenantProvisioner,
  createEphemeralPat,
  revokeEphemeralPat,
  createPgAuthStore,
  createRedisAuthCache,
  getAuthContext,
  oidcConfigFromAppConfig,
  type AuthEnv,
  type AuthKeyValueCache,
  type AuthMiddlewareDeps,
  type AuthStore,
} from '../auth/index.ts';
import { resolveOptionalTrackingAuth } from '../auth/middleware.ts';
import {
  PREVIEW_TOKEN_QUERY_PARAM,
  buildPreviewAuthContext,
  extractPreviewToken,
  previewAssetBase,
  resolvePreviewTokenSecret,
  signPreviewToken,
  verifyPreviewToken,
} from '../auth/preview-token.ts';
import { PREVIEW_BRIDGE_ASSET_RE, PREVIEW_BRIDGE_PATH } from '../studio/engine/preview-bridge.ts';
import { BROWSER_EXPORT_VENDOR_PATH } from '../studio/routes/preview.ts';
import { isAssetLease, renewAssetLease, resolveAssetWorkspace } from '../auth/preview-asset-lease.ts';
import { hasMinRole, hasScope, requireProgrammaticEdit, type AuthContext } from '../contracts/auth.ts';
import { CloudError, featureDeferredP2, isCloudError } from '../contracts/errors.ts';
import type { StoragePort } from '../contracts/storage.ts';
import { createDbHandle, type Database, type DbHandle } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import { jobs } from '../db/schema/jobs.ts';
import { projects } from '../db/schema/projects.ts';
import { getConfig, type AppConfig } from '../infra/config.ts';
import { createLogger, type Logger } from '../infra/logger.ts';
import { QueueService } from '../infra/queues.ts';
import {
  workspaceCatalogChannel,
  HotTextCache,
  RateLimiter,
  RedisEventBus,
  cancelChannel,
  createRedisClient,
} from '../infra/redis.ts';
import { ShutdownCoordinator } from '../infra/shutdown.ts';
import { StorageService, resolveCorsAllowedOrigins } from '../infra/storage.ts';
import {
  CloudImportAssetsService,
  InMemoryMcpSessionStore,
  McpToolDispatcher,
  RedisMcpSessionStore,
  createMcpHttpRoutes,
  createPgImportAssetsStore,
  type McpDomainPorts,
  type McpEventBusPort,
  type McpSessionStore,
} from '../mcp/index.ts';
import { createAccountRoutes } from '../routes/account.ts';
import { createArchivesRouter } from '../routes/archives.ts';
import { createAssetRoutes } from '../routes/assets.ts';
import { createCatalogRoutes } from '../routes/catalog.ts';
import { createExportRoutes } from '../routes/exports.ts';
import { createGameCatalogRoutes } from '../routes/games.ts';
import { createAgentBridgeRoutes, createLocalAgentRoutes } from '../routes/local-agent.ts';
import { createMemoryRoutes } from '../routes/memories.ts';
import { createModelRoutes, type MediaJobPort } from '../routes/models.ts';
import { createBillingRoutes } from '../routes/billing.ts';
import { createOnboardingRoutes } from '../routes/onboarding.ts';
import { renderCloudInstallGuide } from '../services/cloud-onboarding.ts';
import { createProjectsRouter } from '../routes/projects.ts';
import { createSessionsRouter } from '../routes/sessions.ts';
import { AssetLibraryService } from '../services/asset-library-service.ts';
import { AssetNamesService } from '../services/asset-names-service.ts';
import { CatalogService } from '../services/catalog-service.ts';
import { ExportService } from '../services/export-service.ts';
import { GameAssetSearchService } from '../services/game-asset-search-service.ts';
import { GameCatalogService } from '../services/game-catalog-service.ts';
import { LocalAgentRunnerService } from '../services/local-agent/index.ts';
import { createTextEmbeddingService, type TextEmbeddingService } from '../services/embedding-service.ts';
import { MemorySearchService } from '../services/memory-search-service.ts';
import { MemoryService } from '../services/memory-service.ts';
import {
  createPlatformModelGateway,
  gatewayCallContextFromAuth,
  GATEWAY_ERROR_MESSAGES,
  type PlatformModelGateway,
} from '../services/model-gateway.ts';
import { createNewApiProvisionerFromConfig } from '../services/newapi-provisioner.ts';
import { NewApiBillingService } from '../services/newapi-billing.ts';
import { ProjectArchiveService } from '../services/project-archive-service.ts';
import { createOrCloneProject } from '../services/project-creation.ts';
import {
  ProjectFilesService,
  normalizeSafeProjectPath,
  loadProjectOrThrow,
  type HotTextCachePort,
  type ProjectFileOp,
} from '../services/project-files-service.ts';
import { VersionHistoryService } from '../services/version-history-service.ts';
import { WelcomeBootstrapService } from '../services/welcome-bootstrap.ts';
import { WorkRoundsService } from '../services/work-rounds-service.ts';
import { WorkspaceService } from '../services/workspace-service.ts';
import {
  createDisklessStudioApp,
  type DisklessStudioDeps,
  type StudioEventBusPort,
  type StudioQueuesPort,
} from '../studio/index.ts';

const DEFAULT_RUNTIME_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAX_ACTIVE_MEDIA_GENERATIONS = 20;
const WELCOME_CACHE_LIMIT = 10_000;
const PREVIEW_PROJECT_PATH_RE = /^\/api\/projects\/([^/]+)\/preview(?:\/.*)?$/;
const PREVIEW_FONT_VIEWER_ID = '00000000-0000-4000-8000-000000000000';

export function resolveApiCorsAllowedOrigins(
  config: Pick<AppConfig, 'APP_PUBLIC_ORIGIN' | 'PREVIEW_PUBLIC_ORIGIN'>,
): string[] {
  return resolveCorsAllowedOrigins(
    config.APP_PUBLIC_ORIGIN,
    config.PREVIEW_PUBLIC_ORIGIN ? [config.PREVIEW_PUBLIC_ORIGIN] : [],
  );
}

function normalizeCspOrigin(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || /[\s;,"'\x00-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Main-document security headers required by Google Identity Services (GIS) One Tap + FedCM.
 * Enforces the `identity-credentials-get` Permissions-Policy and
 * `Cross-Origin-Opener-Policy: same-origin-allow-popups` (never `same-origin`). The document CSP
 * (GIS script/style/frame/connect allowances) is report-only: Studio still embeds third-party
 * frames (for example external playable games) that this allowlist does not cover yet, and GIS
 * itself does not need a CSP. Enforce it only after every embedded frame source is listed.
 */
export function buildStudioDocumentSecurityHeaders(
  options: { previewOrigin?: string | null; gamePlayOrigin?: string | null; storagePublicOrigin?: string | null } = {},
): Record<string, string> {
  const preview = normalizeCspOrigin(options.previewOrigin) ?? '';
  const gamePlay = normalizeCspOrigin(options.gamePlayOrigin) ?? '';
  const storageOrigin = normalizeCspOrigin(options.storagePublicOrigin) ?? '';
  const uniqueSources = (sources: string[]) => [...new Set(sources.filter(Boolean))].join(' ');
  const frameSrc = uniqueSources(["'self'", 'blob:', 'https://accounts.google.com/gsi/', preview, gamePlay]);
  const connectSrc = uniqueSources([
    "'self'",
    'https://accounts.google.com/gsi/',
    'http://127.0.0.1:*',
    'http://localhost:*',
    'https:',
    'wss:',
    preview,
    storageOrigin,
  ]);
  const imgSrc = uniqueSources(["'self'", 'data:', 'blob:', 'https:', storageOrigin]);
  const mediaSrc = uniqueSources(["'self'", 'data:', 'blob:', 'https:', storageOrigin]);
  const fontSrc = uniqueSources(["'self'", 'data:', 'https:', storageOrigin]);
  return {
    'Content-Security-Policy-Report-Only': [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/client",
      "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
      `frame-src ${frameSrc}`,
      `connect-src ${connectSrc}`,
      `img-src ${imgSrc}`,
      `media-src ${mediaSrc}`,
      `font-src ${fontSrc}`,
      "worker-src 'self' blob:",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
    'Permissions-Policy': 'identity-credentials-get=(self "https://accounts.google.com")',
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
  };
}

function resolveIncomingRequestHost(request: Request, trustProxyHops: number): string {
  if (trustProxyHops > 0) {
    const forwardedHost = request.headers.get('x-forwarded-host');
    if (forwardedHost) {
      const first = forwardedHost.split(',')[0]?.trim().toLowerCase();
      if (first) return first;
    }
  }
  const hostHeader = request.headers.get('host')?.trim().toLowerCase();
  if (hostHeader) return hostHeader;
  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    return '';
  }
}

function normalizeHostForOrigin(rawHost: string, expectedOrigin: URL): string {
  const lower = rawHost.trim().toLowerCase();
  if (expectedOrigin.protocol === 'https:' && lower.endsWith(':443')) {
    return lower.slice(0, -4);
  }
  if (expectedOrigin.protocol === 'http:' && lower.endsWith(':80')) {
    return lower.slice(0, -3);
  }
  return lower;
}

function applyIsolatedPreviewHeaders(
  response: Response,
  appOrigin: string,
  allowedCorsOrigins: ReadonlySet<string>,
  requestOrigin: string | null,
): Response {
  const apply = (headers: Headers): void => {
    headers.set('Content-Security-Policy', `frame-ancestors 'self' ${appOrigin};`);
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Origin-Agent-Cluster', '?1');
    headers.delete('Set-Cookie');
    if (requestOrigin && allowedCorsOrigins.has(requestOrigin)) {
      headers.set('Access-Control-Allow-Origin', requestOrigin);
      const existingVary = headers.get('Vary');
      if (!existingVary) {
        headers.set('Vary', 'Origin');
      } else if (!existingVary.toLowerCase().includes('origin')) {
        headers.set('Vary', `${existingVary}, Origin`);
      }
    }
  };

  try {
    apply(response.headers);
    return response;
  } catch {
    const clonedHeaders = new Headers(response.headers);
    apply(clonedHeaders);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: clonedHeaders,
    });
  }
}

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.m4a': 'audio/mp4',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const ACTIVE_JOB_STATES = ['queued', 'running', 'cancelling'] as const;

export type ApiQueuesPort = StudioQueuesPort &
  Pick<QueueService, 'enqueueMediaIngest' | 'enqueueMediaGenerate' | 'enqueueRenderExport' | 'renderExport'> &
  Partial<Pick<QueueService, 'enqueueMemoryExtract'>>;

export type ApiEventBusPort = StudioEventBusPort &
  McpEventBusPort & {
    checkHealth?: () => Promise<boolean>;
  };

export interface CreateApiAppDeps {
  readonly config: AppConfig;
  readonly db: Database;
  readonly storage: StoragePort;
  readonly queues: ApiQueuesPort;
  readonly eventBus: ApiEventBusPort;
  readonly hotTextCache?: HotTextCachePort;
  readonly catalogFilmstripBakeState?: CatalogFilmstripBakeStatePort;
  readonly rateLimiter?: RateLimiter;
  readonly authStore?: AuthStore;
  readonly authCache?: AuthKeyValueCache;
  readonly oidc?: OidcService;
  readonly amrIdentity?: AmrIdentityClient;
  readonly gateway?: PlatformModelGateway;
  readonly mcpSessionStore?: McpSessionStore;
  readonly welcomeBootstrap?: WelcomeBootstrapService;
  readonly disableWelcomeBootstrap?: boolean;
  readonly requireBearerOnDevMcp?: boolean;
  readonly logger?: Logger;
  readonly trackingEnv?: NodeJS.ProcessEnv;
  readonly trackingOptions?: CloudTrackingOptions;
  readonly runtimeRoot?: string;
  readonly fontsDir?: string;
  readonly gameCatalog?: GameCatalogService;
  readonly gameAssetSearch?: GameAssetSearchService;
  readonly gameAssetSearchFetcher?: typeof fetch;
  readonly localAgentRunner?: LocalAgentRunnerService;
  readonly embedding?: TextEmbeddingService;
  readonly memory?: MemoryService;
  readonly memorySearch?: MemorySearchService;
  readonly checkDbHealth?: () => Promise<boolean>;
  readonly checkRedisHealth?: () => Promise<boolean>;
  readonly checkStorageHealth?: () => Promise<boolean>;
}

export interface ApiAppServices {
  readonly authStore: AuthStore;
  readonly gateway: PlatformModelGateway;
  readonly catalog: CatalogService;
  readonly gameCatalog: GameCatalogService;
  readonly gameAssetSearch: GameAssetSearchService;
  readonly welcomeBootstrap: WelcomeBootstrapService;
  readonly files: ProjectFilesService;
  readonly history: VersionHistoryService;
  readonly workspace: WorkspaceService;
  readonly assetNames: AssetNamesService;
  readonly workRounds: WorkRoundsService;
  readonly archives: ProjectArchiveService;
  readonly assets: AssetLibraryService;
  readonly exports: ExportService;
  readonly importAssets: CloudImportAssetsService;
  readonly mediaJobs: MediaJobPort;
  readonly mcpDispatcher: McpToolDispatcher;
  readonly localAgentRunner: LocalAgentRunnerService;
  readonly embedding: TextEmbeddingService;
  readonly memory: MemoryService;
  readonly memorySearch: MemorySearchService;
}

export interface ApiServerHandle {
  readonly app: Hono<AuthEnv>;
  readonly services: ApiAppServices;
  readonly server: ServerType;
  readonly shutdown: ShutdownCoordinator;
  readonly port: number;
  readonly host: string;
  close(reason?: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Read-Only Static Asset Helpers (Design System, Studio SPA, MCP UI, GSAP)
// ---------------------------------------------------------------------------

function resolveSafeSubpath(rootDir: string, relativePath: string): string | null {
  const cleaned = relativePath.replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\\') || /[\x00-\x1f]/.test(cleaned)) {
    return null;
  }
  const parts = cleaned.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    return null;
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, cleaned);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    return null;
  }
  return resolvedTarget;
}

function matchesIfNoneMatch(headerValue: string | null | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (trimmed === '*') return true;
  const normalizedTarget = etag.replace(/^W\//i, '');
  return trimmed.split(',').some((candidate) => {
    const token = candidate.trim();
    return token === etag || token.replace(/^W\//i, '') === normalizedTarget;
  });
}

async function readStaticResponse(
  filePath: string,
  options: {
    cacheControl?: string;
    corsAll?: boolean;
    headOnly?: boolean;
    etag?: boolean;
    ifNoneMatch?: string | null;
  } = {},
): Promise<Response | null> {
  const mimeType = STATIC_MIME_TYPES[path.extname(filePath).toLowerCase()];
  if (!mimeType) return null;
  try {
    const bytes = await readFile(filePath);
    const headers = new Headers({
      'Content-Type': mimeType,
      'Content-Length': String(bytes.byteLength),
      'X-Content-Type-Options': 'nosniff',
    });
    if (options.cacheControl) headers.set('Cache-Control', options.cacheControl);
    if (options.corsAll) headers.set('Access-Control-Allow-Origin', '*');
    if (options.etag) {
      const etag = `"sha256:${createHash('sha256').update(bytes).digest('hex')}"`;
      headers.set('ETag', etag);
      if (matchesIfNoneMatch(options.ifNoneMatch, etag)) {
        headers.delete('Content-Type');
        headers.delete('Content-Length');
        return new Response(null, { status: 304, headers });
      }
    }
    return new Response(options.headOnly ? null : new Uint8Array(bytes), {
      status: 200,
      headers,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Pure read-only static handler for `/design-system/*`, `/web/design-system/*`,
 * `/favicon.svg`, `/editor-assets/*`, `/guide-assets/*`, `/web/catalog/*`,
 * `/web/inline-video.html`, `/mcp-ui/template-recommendations/*`, and `/api/vendor/gsap/*`.
 */
export async function serveStaticAsset(
  pathname: string,
  runtimeRoot = DEFAULT_RUNTIME_ROOT,
  headOnly = false,
  options: { allowSourcemaps?: boolean; ifNoneMatch?: string | null } = {},
): Promise<Response | null> {
  if (options.allowSourcemaps === false && pathname.toLowerCase().endsWith('.map')) {
    return null;
  }

  // 1. Design system package assets (supports both `/design-system/*` and `/web/design-system/*`).
  const designFile = resolveDesignSystemFile(pathname);
  if (designFile) {
    const target = resolveSafeSubpath(path.join(runtimeRoot, 'packages/design-system'), designFile);
    if (!target) return null;
    const isFont = /\.(?:ttf|woff2?)$/i.test(designFile);
    return readStaticResponse(target, {
      corsAll: isFont,
      cacheControl: isFont
        ? 'public, max-age=86400, stale-while-revalidate=604800'
        : 'public, max-age=3600, stale-while-revalidate=86400',
      etag: true,
      ifNoneMatch: options.ifNoneMatch,
      headOnly,
    });
  }

  // 2. Favicon
  if (pathname === '/favicon.svg') {
    return readStaticResponse(path.join(runtimeRoot, 'packages/design-system/brand/favicon.svg'), {
      cacheControl: 'public, max-age=3600, stale-while-revalidate=86400',
      etag: true,
      ifNoneMatch: options.ifNoneMatch,
      headOnly,
    });
  }

  // 3. Built Studio assets
  if (/^\/editor-assets\/[a-zA-Z0-9_.-]+$/.test(pathname) || /^\/guide-assets\/viewer\.(js|css)$/.test(pathname)) {
    const target = resolveSafeSubpath(path.join(runtimeRoot, 'studio/build'), pathname);
    if (!target) return null;
    const response = await readStaticResponse(target, {
      cacheControl: 'public, max-age=31536000, immutable',
      headOnly,
    });
    if (response) return response;
    return new Response('Studio bundle asset not found. Run npm run build:studio.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  // 4. Web catalog static metadata & covers + inline-video player assets
  if (
    /^\/web\/catalog\/(?:hyperframes|template-frames|provenance|covers)\.json$/.test(pathname) ||
    /^\/web\/catalog\/(?:template-frames|covers)\/[a-f0-9]{24}\.(?:jpg|webp)$/.test(pathname) ||
    pathname === '/web/inline-video.html' ||
    pathname === '/web/inline-video.css' ||
    pathname === '/web/inline-video.js' ||
    pathname === '/web/inline-video-notices.txt' ||
    pathname === '/web/final-video-component.js'
  ) {
    const target = resolveSafeSubpath(runtimeRoot, pathname);
    if (!target) return null;
    return readStaticResponse(target, { cacheControl: 'public, max-age=300', headOnly });
  }

  // 5. MCP Apps template-recommendations bundle
  if (pathname.startsWith('/mcp-ui/template-recommendations/')) {
    const sub = pathname.slice('/mcp-ui/template-recommendations/'.length);
    if (/^(?:build|assets|project-previews)\//.test(sub) || sub === 'inline.fragment.html') {
      const target = resolveSafeSubpath(path.join(runtimeRoot, 'mcp-ui/template-recommendations'), sub);
      if (!target) return null;
      return readStaticResponse(target, { cacheControl: 'public, max-age=3600', headOnly });
    }
  }

  return null;
}

async function readGsapFile(runtimeRoot: string, fileName = 'gsap.min.js'): Promise<Buffer | null> {
  if (!/^[a-zA-Z0-9._-]+$/.test(fileName) || fileName.includes('..')) return null;
  try {
    const req = createRequire(path.resolve(runtimeRoot, 'package.json'));
    const gsapRoot = path.dirname(req.resolve('gsap/package.json'));
    const target = resolveSafeSubpath(path.join(gsapRoot, 'dist'), fileName);
    if (!target) return null;
    return await readFile(target);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Media Generation Job Port (PG `jobs` + BullMQ `media-generate` + Cancel Bus)
// ---------------------------------------------------------------------------

function createCloudMediaJobsPort(deps: {
  db: Database;
  queues: Pick<QueueService, 'enqueueMediaGenerate'>;
  eventBus: Pick<RedisEventBus, 'publish'>;
  assets: AssetLibraryService;
  cloudTracking?: CloudTrackingHandle;
}): MediaJobPort & {
  handleMediaAction(auth: AuthContext, args: Record<string, unknown>): Promise<Record<string, unknown>>;
} {
  // OpenDesign settles a failed audio task once. Rows saved before audio failures recorded remoteTerminal still
  // carry the old message asking the user to check the original task.
  const settledAudioFailure = (row: typeof jobs.$inferSelect) => row.errorCode === 'audio_outcome_unknown';
  const serializeJob = (row: typeof jobs.$inferSelect): Record<string, unknown> => {
    const input = (row.inputPayload ?? {}) as Record<string, unknown>;
    const result = (row.resultJson ?? {}) as Record<string, unknown>;
    const modality =
      input.modality === 'image' || input.modality === 'video' || input.modality === 'audio'
        ? input.modality
        : 'image';
    const mode =
      typeof input.mode === 'string' && input.mode
        ? input.mode
        : modality === 'video'
          ? 'text-to-video'
          : modality === 'audio'
            ? 'text-to-audio'
            : 'text-to-image';
    const modelId = typeof input.modelId === 'string' ? input.modelId : 'unknown';
    const fullModelId = modelId.startsWith('opendesign:') ? modelId : `opendesign:${modelId}`;
    const resultLibraryAssets = Array.isArray(result.libraryAssets)
      ? result.libraryAssets.flatMap((entry) => {
          if (!entry || typeof entry !== 'object') return [];
          const item = entry as Record<string, unknown>;
          return typeof item.assetId === 'string' && typeof item.versionId === 'string'
            ? [{ assetId: item.assetId, versionId: item.versionId }]
            : [];
        })
      : [];
    const libraryAssets =
      resultLibraryAssets.length > 0
        ? resultLibraryAssets
        : typeof result.assetId === 'string' && typeof result.versionId === 'string'
          ? [{ assetId: result.assetId, versionId: result.versionId }]
          : [];
    return {
      id: row.id,
      jobId: row.id,
      workspaceId: row.workspaceId,
      projectId: row.projectId ?? null,
      kind: row.kind,
      state: row.state,
      stage: row.stage ?? row.state,
      phase: row.stage ?? row.state,
      progress: Number(row.progress ?? 0),
      provider: 'opendesign',
      modality,
      mode,
      modelId,
      model: {
        id: fullModelId,
        provider: 'opendesign',
        modelId,
        label: modelId,
        modality,
        source: 'live',
        mode,
      },
      prompt: typeof input.prompt === 'string' ? input.prompt : '',
      parameters:
        input.parameters && typeof input.parameters === 'object' && !Array.isArray(input.parameters)
          ? (input.parameters as Record<string, unknown>)
          : {},
      requestHash: row.requestHash ?? '',
      idempotencyKey: row.idempotencyKey ?? row.requestId ?? undefined,
      saveToLibrary: true,
      assets: [],
      libraryAssets,
      remoteId: row.remoteId ?? null,
      remoteTerminal: Boolean(row.remoteTerminal) || settledAudioFailure(row),
      savePending: row.savePending,
      ...(row.failureStage ? { failureStage: row.failureStage } : {}),
      requestId: row.requestId ?? null,
      ...(row.resultJson ? { result } : {}),
      ...(typeof result.assetId === 'string' ? { assetId: result.assetId } : {}),
      ...(typeof result.versionId === 'string' ? { versionId: result.versionId } : {}),
      ...(row.errorCode ? { errorCode: row.errorCode } : {}),
      ...(settledAudioFailure(row)
        ? { error: GATEWAY_ERROR_MESSAGES.audio_outcome_unknown }
        : row.errorMessage ? { error: row.errorMessage } : {}),
      createdAt: row.createdAt.getTime(),
      updatedAt: row.updatedAt.getTime(),
      ...(row.startedAt ? { startedAt: row.startedAt.getTime() } : {}),
      ...(row.terminalAt ? { terminalAt: row.terminalAt.toISOString() } : {}),
    };
  };

  const submitGeneration = async (
    auth: AuthContext,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const modality = input.modality;
    if (modality !== 'image' && modality !== 'video' && modality !== 'audio') {
      throw new CloudError('INVALID_ARGUMENT', 'modality must be image, video, or audio', {
        status: 400,
        applied: false,
      });
    }
    const actorUserId = auth.appUserId ?? auth.userId;
    const rawModel = typeof input.model === 'string' ? input.model.trim() : typeof input.modelId === 'string' ? input.modelId.trim() : '';
    const modelId = rawModel ? rawModel.replace(/^opendesign:/, '') : '';
    deps.cloudTracking?.trackMediaGenerationRequested({
      modality,
      ...(modelId ? { modelId } : {}),
      provider: 'opendesign',
      userId: actorUserId,
    });
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt || prompt.length > MAX_GENERATION_PROMPT_LENGTH) {
      deps.cloudTracking?.trackMediaGenerationRejected({
        modality,
        errorCode: 'INVALID_PROMPT',
        ...(modelId ? { modelId } : {}),
        provider: 'opendesign',
        userId: actorUserId,
      });
      throw new CloudError('INVALID_ARGUMENT', `prompt must contain 1-${MAX_GENERATION_PROMPT_LENGTH} characters`, {
        status: 400,
        applied: false,
      });
    }
    if (!modelId) {
      deps.cloudTracking?.trackMediaGenerationRejected({
        modality,
        errorCode: 'MISSING_MODEL',
        provider: 'opendesign',
        userId: actorUserId,
      });
      throw new CloudError('INVALID_ARGUMENT', 'model is required', { status: 400, applied: false });
    }
    const mode =
      input.mode === 'text-to-image' ||
      input.mode === 'text-to-video' ||
      input.mode === 'text-to-audio' ||
      input.mode === 'text-to-speech'
        ? input.mode
        : modality === 'image'
          ? 'text-to-image'
          : modality === 'video'
            ? 'text-to-video'
            : 'text-to-audio';

    const requestId =
      typeof input.requestId === 'string' && input.requestId.trim()
        ? validateStableRequestId(input.requestId)
        : randomUUID();
    const projectId = typeof input.projectId === 'string' && isUuid(input.projectId) ? input.projectId : null;
    if (projectId && auth.authMethod === 'oauth_bearer') {
      await loadProjectOrThrow(deps.db, auth.workspaceId, projectId, { allowTrashed: false, auth });
    }
    const assetName =
      typeof input.name === 'string' && input.name.trim()
        ? input.name.trim().slice(0, 200)
        : prompt.slice(0, 80);
    const parameters =
      input.parameters && typeof input.parameters === 'object' && !Array.isArray(input.parameters)
        ? (input.parameters as Record<string, unknown>)
        : {};

    const rawRefs = Array.isArray(input.references) ? input.references : [];
    const resolvedRefs =
      rawRefs.length > 0
        ? await deps.assets.resolveReferences(
            auth,
            rawRefs
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
              .map((r) => ({
                assetId: String(r.assetId ?? ''),
                versionId: String(r.versionId ?? ''),
                role:
                  r.role === 'first_frame' || r.role === 'last_frame' || r.role === 'reference'
                    ? r.role
                    : undefined,
              })),
          )
        : [];

    const requestHash = createHash('sha256')
      .update(JSON.stringify({ modality, mode, modelId, prompt, parameters, projectId, resolvedRefs }))
      .digest('hex');

    // Check existing idempotency key first
    const [existing] = await deps.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.workspaceId, auth.workspaceId),
          eq(jobs.kind, 'media_generate'),
          eq(jobs.idempotencyKey, requestId),
        ),
      )
      .limit(1);

    if (existing) {
      if (existing.requestHash && existing.requestHash !== requestHash) {
        deps.cloudTracking?.trackMediaGenerationRejected({
          modality,
          errorCode: 'REQUEST_ID_CONFLICT',
          modelId,
          provider: 'opendesign',
          userId: actorUserId,
        });
        throw new CloudError(
          'REQUEST_ID_CONFLICT',
          'requestId was already used for a different generation request',
          { status: 409, applied: false },
        );
      }
      return { job: serializeJob(existing), replayed: true };
    }

    const activeRows = await deps.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.workspaceId, auth.workspaceId),
          eq(jobs.kind, 'media_generate'),
          inArray(jobs.state, [...ACTIVE_JOB_STATES]),
        ),
      );
    if (activeRows.length >= MAX_ACTIVE_MEDIA_GENERATIONS) {
      deps.cloudTracking?.trackMediaGenerationRejected({
        modality,
        errorCode: 'RATE_LIMITED',
        modelId,
        provider: 'opendesign',
        userId: actorUserId,
      });
      throw new CloudError(
        'RATE_LIMITED',
        `Workspace already has ${MAX_ACTIVE_MEDIA_GENERATIONS} active media generation jobs.`,
        { status: 429, applied: false },
      );
    }

    const jobId = randomUUID();
    const inputPayload: Record<string, unknown> = {
      modality,
      mode,
      modelId,
      prompt,
      parameters,
      assetName,
      ...(typeof input.assetId === 'string' && isUuid(input.assetId) ? { assetId: input.assetId } : {}),
      ...(typeof input.parentVersionId === 'string' && isUuid(input.parentVersionId)
        ? { parentVersionId: input.parentVersionId }
        : {}),
      references: resolvedRefs,
      ...(auth.externalWorkspaceId ? { externalWorkspaceId: auth.externalWorkspaceId } : {}),
      externalUserId: auth.authUserId ?? auth.userId,
      ...(auth.appUserId ? { appUserId: auth.appUserId } : {}),
      ...(auth.amrWorkspaceMemberId ? { amrWorkspaceMemberId: auth.amrWorkspaceMemberId } : {}),
      ...(auth.amrWorkspaceRole ? { amrWorkspaceRole: auth.amrWorkspaceRole } : {}),
      ...(auth.amrWorkspaceLifecycleState
        ? { amrWorkspaceLifecycleState: auth.amrWorkspaceLifecycleState }
        : {}),
    };

    const [inserted] = await deps.db
      .insert(jobs)
      .values(
        asInsert(jobs, {
          id: jobId,
          workspaceId: auth.workspaceId,
          projectId,
          kind: 'media_generate',
          state: 'queued',
          stage: 'queued',
          requestId,
          idempotencyKey: requestId,
          requestHash,
          inputPayload,
        }),
      )
      .returning();

    try {
      await deps.queues.enqueueMediaGenerate('generate_media', {
        jobId,
        workspaceId: auth.workspaceId,
      });
    } catch (error) {
      await deps.db
        .update(jobs)
        .set(
          asUpdate(jobs, {
            state: 'failed',
            stage: 'failed',
            failureStage: 'enqueue',
            errorCode: 'QUEUE_ENQUEUE_FAILED',
            errorMessage: error instanceof Error ? error.message.slice(0, 500) : 'Failed to enqueue media generation',
            terminalAt: sql`now()`,
            updatedAt: sql`now()`,
          }),
        )
        .where(and(eq(jobs.workspaceId, auth.workspaceId), eq(jobs.id, jobId)));
      deps.cloudTracking?.trackMediaGenerationRejected({
        modality,
        errorCode: 'QUEUE_ENQUEUE_FAILED',
        modelId,
        provider: 'opendesign',
        userId: actorUserId,
      });
      throw new CloudError('SERVICE_UNAVAILABLE', 'Could not enqueue media generation job', {
        status: 503,
        applied: false,
      });
    }

    deps.cloudTracking?.trackMediaGenerationSubmitted({
      modality,
      jobId,
      modelId,
      provider: 'opendesign',
      userId: actorUserId,
    });
    return { job: serializeJob(inserted), replayed: false };
  };

  const listJobs = async (
    auth: AuthContext,
    query: { projectId?: string; limit?: number; offset?: number },
  ): Promise<Record<string, unknown>> => {
    const limit = Math.min(Math.max(1, query.limit ?? 50), 100);
    const offset = Math.max(0, query.offset ?? 0);
    const rawProjectId = typeof query.projectId === 'string' ? query.projectId.trim() : '';

    if (auth.authMethod === 'oauth_bearer') {
      if (rawProjectId) {
        if (!isUuid(rawProjectId)) {
          return { jobs: [], total: 0, offset, limit };
        }
        await loadProjectOrThrow(deps.db, auth.workspaceId, rawProjectId, { allowTrashed: true, auth });
        const rows = await deps.db
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.workspaceId, auth.workspaceId),
              eq(jobs.kind, 'media_generate'),
              eq(jobs.projectId, rawProjectId),
            ),
          )
          .orderBy(desc(jobs.createdAt))
          .limit(limit)
          .offset(offset);
        return {
          jobs: rows.map(serializeJob),
          total: rows.length,
          offset,
          limit,
        };
      }

      const accessibleProjects = await deps.db
        .select({ id: projects.id, ownerUserId: projects.ownerUserId })
        .from(projects)
        .where(eq(projects.workspaceId, auth.workspaceId));

      const accessibleProjectIds = accessibleProjects
        .filter((project) => !project.ownerUserId || project.ownerUserId === auth.userId)
        .map((project) => project.id);
      if (accessibleProjectIds.length === 0) {
        return { jobs: [], total: 0, offset, limit };
      }

      const rows = await deps.db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.workspaceId, auth.workspaceId),
            eq(jobs.kind, 'media_generate'),
            inArray(jobs.projectId, accessibleProjectIds),
          ),
        )
        .orderBy(desc(jobs.createdAt))
        .limit(limit)
        .offset(offset);

      return {
        jobs: rows.map(serializeJob),
        total: rows.length,
        offset,
        limit,
      };
    }

    const predicate =
      rawProjectId && isUuid(rawProjectId)
        ? and(
            eq(jobs.workspaceId, auth.workspaceId),
            eq(jobs.kind, 'media_generate'),
            eq(jobs.projectId, rawProjectId),
          )
        : and(eq(jobs.workspaceId, auth.workspaceId), eq(jobs.kind, 'media_generate'));

    const rows = await deps.db
      .select()
      .from(jobs)
      .where(predicate)
      .orderBy(desc(jobs.createdAt))
      .limit(limit)
      .offset(offset);

    return {
      jobs: rows.map(serializeJob),
      total: rows.length,
      offset,
      limit,
    };
  };

  const getJob = async (auth: AuthContext, jobId: string): Promise<Record<string, unknown>> => {
    if (!isUuid(jobId)) {
      throw new CloudError('NOT_FOUND', `Media job '${jobId}' not found`, { status: 404, applied: false });
    }
    const [row] = await deps.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.workspaceId, auth.workspaceId), eq(jobs.id, jobId), eq(jobs.kind, 'media_generate')))
      .limit(1);
    if (!row) {
      throw new CloudError('NOT_FOUND', `Media job '${jobId}' not found`, { status: 404, applied: false });
    }
    if (row.projectId && auth.authMethod === 'oauth_bearer') {
      await loadProjectOrThrow(deps.db, auth.workspaceId, row.projectId, { allowTrashed: true, auth });
    }
    return { job: serializeJob(row) };
  };

  const cancelJob = async (auth: AuthContext, jobId: string): Promise<Record<string, unknown>> => {
    if (!isUuid(jobId)) {
      throw new CloudError('NOT_FOUND', `Media job '${jobId}' not found`, { status: 404, applied: false });
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const [existing] = await deps.db
        .select()
        .from(jobs)
        .where(and(eq(jobs.workspaceId, auth.workspaceId), eq(jobs.id, jobId), eq(jobs.kind, 'media_generate')))
        .limit(1);
      if (!existing) {
        throw new CloudError('NOT_FOUND', `Media job '${jobId}' not found`, { status: 404, applied: false });
      }
      if (existing.projectId && auth.authMethod === 'oauth_bearer') {
        await loadProjectOrThrow(deps.db, auth.workspaceId, existing.projectId, { allowTrashed: true, auth });
      }
      if (['completed', 'failed', 'cancelled'].includes(existing.state)) {
        return { job: serializeJob(existing) };
      }
      if (existing.state === 'cancelling') {
        await deps.eventBus.publish(cancelChannel(jobId), {
          jobId,
          workspaceId: auth.workspaceId,
          requestedAt: Date.now(),
        });
        return { job: serializeJob(existing) };
      }
      const nextState = existing.state === 'queued' ? 'cancelled' : 'cancelling';
      const [updated] = await deps.db
        .update(jobs)
        .set(
          asUpdate(jobs, {
            state: nextState,
            stage: nextState,
            ...(nextState === 'cancelled' ? { savePending: false, terminalAt: sql`now()` } : {}),
            updatedAt: sql`now()`,
          }),
        )
        .where(
          and(
            eq(jobs.workspaceId, auth.workspaceId),
            eq(jobs.id, jobId),
            eq(jobs.kind, 'media_generate'),
            eq(jobs.state, existing.state),
          ),
        )
        .returning();

      if (updated) {
        await deps.eventBus.publish(cancelChannel(jobId), {
          jobId,
          workspaceId: auth.workspaceId,
          requestedAt: Date.now(),
        });
        return { job: serializeJob(updated) };
      }
    }
    const [latest] = await deps.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.workspaceId, auth.workspaceId), eq(jobs.id, jobId), eq(jobs.kind, 'media_generate')))
      .limit(1);
    if (!latest) {
      throw new CloudError('NOT_FOUND', `Media job '${jobId}' not found`, { status: 404, applied: false });
    }
    return { job: serializeJob(latest) };
  };

  const resumeJob = async (
    auth: AuthContext,
    jobId: string,
    requestId: string,
  ): Promise<Record<string, unknown>> => {
    validateStableRequestId(requestId);
    if (!isUuid(jobId)) {
      throw new CloudError('NOT_FOUND', `Media job '${jobId}' not found`, { status: 404, applied: false });
    }
    const [existing] = await deps.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.workspaceId, auth.workspaceId), eq(jobs.id, jobId), eq(jobs.kind, 'media_generate')))
      .limit(1);
    if (!existing) {
      throw new CloudError('NOT_FOUND', `Media job '${jobId}' not found`, { status: 404, applied: false });
    }
    if (existing.projectId && auth.authMethod === 'oauth_bearer') {
      await loadProjectOrThrow(deps.db, auth.workspaceId, existing.projectId, { allowTrashed: true, auth });
    }
    if (existing.state !== 'failed') {
      throw new CloudError(
        'INVALID_ARGUMENT',
        'This task is not in a failed state and cannot be resumed. Check its latest status.',
        { status: 409, applied: false },
      );
    }
    if (existing.savePending) {
      throw new CloudError(
        'INVALID_ARGUMENT',
        'This task already finished and is waiting to be saved. Use retry_save to retry saving the existing result.',
        { status: 409, applied: false },
      );
    }
    if (existing.remoteTerminal || settledAudioFailure(existing)) {
      throw new CloudError(
        'INVALID_ARGUMENT',
        'This task can no longer be checked. Generate again to create a new request.',
        { status: 409, applied: false },
      );
    }
    if (!existing.remoteId) {
      throw new CloudError(
        'INVALID_ARGUMENT',
        'This task has no remote task to check. Check its latest status before retrying.',
        { status: 409, applied: false },
      );
    }

    const [updated] = await deps.db
      .update(jobs)
      .set(
        asUpdate(jobs, {
          state: 'queued',
          stage: 'resuming',
          failureStage: null,
          errorCode: null,
          errorMessage: null,
          terminalAt: null,
          updatedAt: sql`now()`,
        }),
      )
      .where(and(eq(jobs.workspaceId, auth.workspaceId), eq(jobs.id, jobId)))
      .returning();

    await deps.queues.enqueueMediaGenerate(
      'resume_generation',
      {
        jobId,
        workspaceId: auth.workspaceId,
        remoteId: existing.remoteId,
      },
      { jobId: `${jobId}__resume__${requestId}` },
    );

    return { job: serializeJob(updated ?? existing) };
  };

  const retrySaveJob = async (
    auth: AuthContext,
    jobId: string,
    requestId: string,
  ): Promise<Record<string, unknown>> => {
    try {
      validateStableRequestId(requestId);
    } catch {
      throw new CloudError(
        'INVALID_ARGUMENT',
        requestId.trim().length === 0
          ? 'requestId is required for retry_save'
          : 'Valid stable requestId is required for retry_save',
        { status: 400, applied: false },
      );
    }
    if (!isUuid(jobId)) {
      throw new CloudError('NOT_FOUND', `Media job '${jobId}' not found`, { status: 404, applied: false });
    }
    const [existing] = await deps.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.workspaceId, auth.workspaceId), eq(jobs.id, jobId), eq(jobs.kind, 'media_generate')))
      .limit(1);
    if (!existing) {
      throw new CloudError('NOT_FOUND', `Media job '${jobId}' not found`, { status: 404, applied: false });
    }
    if (existing.projectId && auth.authMethod === 'oauth_bearer') {
      await loadProjectOrThrow(deps.db, auth.workspaceId, existing.projectId, { allowTrashed: true, auth });
    }
    const readRetrySaveRequestId = (row: typeof jobs.$inferSelect): string | null => {
      const result = row.resultJson;
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        const value = (result as Record<string, unknown>).retrySaveRequestId;
        if (typeof value === 'string' && value.length > 0) return value;
      }
      return null;
    };
    const buildRetrySaveQueueJobId = (row: typeof jobs.$inferSelect): string =>
      `${jobId}__retry_save__${row.claimToken ?? 'init'}__${requestId}`;

    if (
      existing.state === 'queued' &&
      existing.stage === 'saving' &&
      existing.savePending &&
      existing.remoteId &&
      readRetrySaveRequestId(existing) === requestId
    ) {
      await deps.queues.enqueueMediaGenerate(
        'retry_save_generation',
        { jobId, workspaceId: auth.workspaceId },
        { jobId: buildRetrySaveQueueJobId(existing) },
      );
      return { job: serializeJob(existing) };
    }
    if (!existing.savePending || !existing.remoteId || existing.state !== 'failed') {
      throw new CloudError('INVALID_ARGUMENT', 'Media job does not have a pending save to retry.', {
        status: 409,
        applied: false,
      });
    }
    const existingResultJson =
      existing.resultJson && typeof existing.resultJson === 'object' && !Array.isArray(existing.resultJson)
        ? (existing.resultJson as Record<string, unknown>)
        : {};
    const [updated] = await deps.db
      .update(jobs)
      .set(
        asUpdate(jobs, {
          state: 'queued',
          stage: 'saving',
          failureStage: null,
          errorCode: null,
          errorMessage: null,
          resultJson: { ...existingResultJson, retrySaveRequestId: requestId },
          terminalAt: null,
          updatedAt: sql`now()`,
        }),
      )
      .where(
        and(
          eq(jobs.workspaceId, auth.workspaceId),
          eq(jobs.id, jobId),
          eq(jobs.kind, 'media_generate'),
          eq(jobs.state, 'failed'),
          eq(jobs.savePending, true),
          isNotNull(jobs.remoteId),
        ),
      )
      .returning();
    if (!updated) {
      const [current] = await deps.db
        .select()
        .from(jobs)
        .where(and(eq(jobs.workspaceId, auth.workspaceId), eq(jobs.id, jobId), eq(jobs.kind, 'media_generate')))
        .limit(1);
      if (
        current &&
        current.state === 'queued' &&
        current.stage === 'saving' &&
        current.savePending &&
        current.remoteId &&
        readRetrySaveRequestId(current) === requestId
      ) {
        await deps.queues.enqueueMediaGenerate(
          'retry_save_generation',
          { jobId, workspaceId: auth.workspaceId },
          { jobId: buildRetrySaveQueueJobId(current) },
        );
        return { job: serializeJob(current) };
      }
      throw new CloudError('INVALID_ARGUMENT', 'Media job does not have a pending save to retry.', {
        status: 409,
        applied: false,
      });
    }
    try {
      await deps.queues.enqueueMediaGenerate(
        'retry_save_generation',
        { jobId, workspaceId: auth.workspaceId },
        { jobId: buildRetrySaveQueueJobId(updated) },
      );
    } catch (error) {
      await deps.db
        .update(jobs)
        .set(
          asUpdate(jobs, {
            state: 'failed',
            stage: existing.stage ?? 'failed',
            failureStage: existing.failureStage ?? 'saving',
            savePending: true,
            errorCode: existing.errorCode,
            errorMessage: existing.errorMessage,
            resultJson: existing.resultJson ?? null,
            terminalAt: existing.terminalAt ?? sql`now()`,
            updatedAt: sql`now()`,
          }),
        )
        .where(
          and(
            eq(jobs.workspaceId, auth.workspaceId),
            eq(jobs.id, jobId),
            eq(jobs.state, 'queued'),
            eq(jobs.stage, 'saving'),
          ),
        )
        .catch(() => {});
      throw error;
    }
    return { job: serializeJob(updated) };
  };

  const handleMediaAction = async (
    auth: AuthContext,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const action = String(args.action ?? '');
    switch (action) {
      case 'generate':
        return submitGeneration(auth, args);
      case 'jobs':
        return listJobs(auth, {
          projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
          offset: typeof args.offset === 'number' ? args.offset : undefined,
        });
      case 'status':
        return getJob(auth, String(args.jobId ?? ''));
      case 'cancel':
        return cancelJob(auth, String(args.jobId ?? ''));
      case 'resume':
        return resumeJob(auth, String(args.jobId ?? ''), String(args.requestId ?? ''));
      case 'retry_save':
        return retrySaveJob(auth, String(args.jobId ?? ''), String(args.requestId ?? ''));
      default:
        throw new CloudError('INVALID_ARGUMENT', `Unsupported media action '${action}'`, {
          status: 400,
          applied: false,
        });
    }
  };

  return {
    submitGeneration,
    listJobs,
    getJob,
    cancelJob,
    resumeJob,
    handleMediaAction,
  };
}

// ---------------------------------------------------------------------------
// Complete `McpDomainPorts` Adapter Wiring All 22 Registered `openmotion_*` Tools
// ---------------------------------------------------------------------------

function buildProjectPreviewHandoff(
  publicOrigin: string,
  project: { id: string; sessionId: string; revision: string; currentVersionId: string | null },
  options: { embedded?: boolean; presentation?: string } = {},
) {
  const origin = publicOrigin.replace(/\/$/, '');
  const embedded = options.embedded !== false;
  const previewUrl = origin + sessionPath(project.sessionId, project.id, { openArtifact: true, embedded });
  const sessionUrl = origin + sessionPath(project.sessionId, project.id, { openArtifact: true, embedded: false });
  const presentation = options.presentation ?? 'foreground';
  const background = presentation === 'background';

  return {
    previewUrl,
    sessionUrl,
    previewHandoff: {
      target: 'project',
      projectId: project.id,
      sessionId: project.sessionId,
      revision: project.revision,
      versionId: project.currentVersionId,
      previewUrl,
      sessionUrl,
      placement: 'right',
      reuseExistingTab: true,
      presentation,
      focusPolicy: background
        ? 'background'
        : presentation === 'now'
          ? 'switch_to_calling_chat'
          : 'preserve_current_chat',
      state: background ? 'background' : 'pending',
      openedByHost: false,
      hostActionRequired: !background,
      nextAction: background
        ? null
        : {
            kind: 'tool',
            tool: 'openmotion_open_preview',
            arguments: { projectId: project.id },
          },
      instructions:
        'Follow openmotion://workflow/production/native before delivering. Open previewUrl in the host browser or present the verified export.',
    },
  };
}

function createMcpDomainPorts(deps: {
  db: Database;
  storage: StoragePort;
  config: AppConfig;
  runtimeRoot: string;
  authStore: AuthStore;
  workspace: WorkspaceService;
  files: ProjectFilesService;
  history: VersionHistoryService;
  catalog: CatalogService;
  gameCatalog: GameCatalogService;
  gameAssetSearch: GameAssetSearchService;
  assets: AssetLibraryService;
  exports: ExportService;
  workRounds: WorkRoundsService;
  assetNames: AssetNamesService;
  archives: ProjectArchiveService;
  importAssets: CloudImportAssetsService;
  gateway: PlatformModelGateway;
  memory: MemoryService;
  memorySearch: MemorySearchService;
  mediaJobs: MediaJobPort & {
    handleMediaAction(auth: AuthContext, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  cloudTracking?: CloudTrackingHandle;
}): McpDomainPorts {
  let editCli: Promise<{ url: string; sha256: string } | undefined> | undefined;
  function localEditCli() {
    if (!deps.files.textPatchWrites) return;
    return editCli ??= readFile(path.join(deps.runtimeRoot, 'studio/build/edit-core-sha256'), 'utf8').then(sha256 => {
      if (/^[a-f0-9]{64}$/.test(sha256)) return {
        sha256, url: new URL('/editor-assets/openmotion-edit-' + sha256 + '.cjs', deps.config.APP_PUBLIC_ORIGIN).href,
      };
    }).catch(() => undefined);
  }
  let cachedCaptionOps: Awaited<ReturnType<typeof loadCaptionSourceOperations>> | null = null;
  let canvasOps: ReturnType<typeof import('../../shared/composition-canvas-source.ts').loadCanvasSourceOperations> | undefined;
  const getCaptionOps = async () => {
    if (!cachedCaptionOps) {
      cachedCaptionOps = await loadCaptionSourceOperations(deps.runtimeRoot);
    }
    return cachedCaptionOps;
  };

  return {
    componentFiles: deps.files,
    projects: {
      async getProject(auth, args) {
        const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
        if (args.file && !projectId) throw new CloudError('INVALID_ARGUMENT', 'A file read requires an explicit projectId.', { status: 400 });
        if (args.inspect && (!projectId || args.file || args.workId || args.exportJobId)) {
          throw new CloudError('INVALID_ARGUMENT', 'Inspect one composition in an explicit project.', { status: 400 });
        }
        if (!projectId) {
          const catalog = await deps.workspace.getCatalog(auth);
          const list = args.trashed === true ? catalog.trashedProjects : catalog.projects;
          const pageSize = 5;
          let offset = 0;
          if (typeof args.cursor === 'string' && args.cursor.trim()) {
            const parsed = Number.parseInt(args.cursor, 10);
            if (Number.isSafeInteger(parsed) && parsed >= 0) offset = parsed;
          }
          const slice = list.slice(offset, offset + pageSize);
          const nextCursor = offset + pageSize < list.length ? String(offset + pageSize) : null;
          return {
            workspaceId: auth.workspaceId,
            activeId: catalog.activeId,
            trashed: args.trashed === true,
            total: list.length,
            projects: slice,
            nextCursor,
          };
        }

        let project = await deps.workspace.getProject(auth, projectId, { allowTrashed: true });
        if (typeof args.expectedRevision === 'string' && project.revision !== args.expectedRevision) {
          throw new CloudError('VERSION_CONFLICT', 'Project revision does not match expectedRevision', {
            status: 409,
            applied: false,
            details: { currentRevision: project.revision, currentVersionId: project.currentVersionId },
          });
        }

        if (args.inspect) {
          const query = args.inspect as { compositionPath: string; offset?: number; limit?: number };
          const path = normalizeSafeProjectPath(query.compositionPath);
          if (!/\.html?$/i.test(path)) throw new CloudError('INVALID_ARGUMENT', 'Inspect an HTML composition.', { status: 400 });
          const file = await deps.files.readTextFile(auth, projectId, path);
          if (!file) throw new CloudError('NOT_FOUND', 'Composition not found.', { status: 404 });
          // Check after capturing the file so the returned edit guards describe that source.
          const current = await deps.workspace.getProject(auth, projectId, { allowTrashed: true });
          if (current.revision !== project.revision || current.currentVersionId !== project.currentVersionId) {
            throw new CloudError('VERSION_CONFLICT', 'The project changed during inspection. Read it again.', { status: 409 });
          }
          const { inspectComposition } = await import('../../packages/edit-core/inspect.ts');
          return { projectId, revision: current.revision, currentVersionId: current.currentVersionId, fileVersion: file.version,
            ...await inspectComposition(file.content, path, query.offset, query.limit) };
        }

        const query = args.file as ProjectFileQuery | undefined;
        const fileContent = query ? await readMcpProjectFile({
          db: deps.db, files: deps.files, storage: deps.storage, expiresInSec: deps.config.S3_PRESIGN_GET_TTL_SEC,
        }, auth, projectId, query) : undefined;
        // Capture edit guards from the same point in time as a live file read.
        if (query && !query.atProjectVersion && !query.atFileVersion) {
          const head = await deps.workspace.getProject(auth, projectId, { allowTrashed: true });
          if (head.revision !== project.revision) {
            throw new CloudError('VERSION_CONFLICT', 'Project changed during the read; retry to capture the latest file.', { status: 409 });
          }
          project = head; // A retained export or pagination snapshot can advance the version ID with identical bytes.
        }
        const projectState = {
          projectId, sessionId: project.sessionId, project, revision: project.revision,
          currentVersionId: project.currentVersionId,
          version: { versionId: project.currentVersionId, versionNumber: project.currentVersionNumber },
        };
        let exportJob: Record<string, unknown> | undefined;
        if (typeof args.exportJobId === 'string') {
          const job = await deps.exports.getExport(auth, args.exportJobId);
          let downloadUrl: string | undefined;
          if (job.state === 'completed') {
            const presigned = await deps.exports
              .presignExportFile(auth, job.id, { disposition: 'inline' })
              .catch(() => null);
            downloadUrl = presigned?.url;
          }
          exportJob = { ...job, ...(downloadUrl ? { downloadUrl } : {}) };
        }

        let inlineWork: Record<string, unknown> | undefined;
        if (typeof args.workId === 'string') {
          const round = await deps.workRounds.get(auth, project.id, args.workId);
          if (!round) {
            throw new CloudError('NOT_FOUND', `Work round '${args.workId}' not found`, {
              status: 404,
              applied: false,
            });
          }
          let videoUrl: string | undefined;
          let playable = false;
          if (round.jobId) {
            const job = await deps.exports.getExport(auth, round.jobId).catch(() => null);
            if (job && job.state === 'completed') {
              playable = true;
              if (args.includeVideo === true) {
                const presigned = await deps.exports
                  .presignExportFile(auth, job.id, { disposition: 'inline' })
                  .catch(() => null);
                videoUrl = presigned?.url;
              }
            }
          }
          inlineWork = {
            ...round,
            playable,
            ...(playable ? { state: 'completed' } : {}),
            ...(videoUrl ? { videoUrl } : {}),
          };
        }

        if (fileContent) return { ...projectState, file: fileContent, ...(exportJob && { exportJob }), ...(inlineWork && { inlineWork }) };
        const allFiles = await deps.files.listFiles(auth, projectId);
        const assetNames = await deps.assetNames.readAssetNames(auth, projectId, { paths: allFiles.map(f => f.path) });
        return {
          ...projectState,
          localEditCli: await localEditCli(),
          files: allFiles.map((f) => ({
            path: f.path,
            size: f.sizeBytes,
            hash: f.sha256,
            fileVersion: formatFileVersion(f.blobScope, f.sha256),
            mimeType: f.mimeType,
            isText: f.isText,
          })),
          assetNames: assetNames.assetNames,
          namingLanguage: assetNames.namingLanguage,
          ...(exportJob ? { exportJob } : {}),
          ...(inlineWork ? { inlineWork } : {}),
        };
      },

      async createProject(auth, args) {
        const projectType = String(args.projectType ?? 'natural_language') as
          | 'natural_language'
          | 'template'
          | 'reference_video';
        const requestId = String(args.requestId ?? '');
        const title = typeof args.title === 'string' ? args.title : undefined;
        const templateId = typeof args.templateId === 'string' ? args.templateId : undefined;
        const requirements = typeof args.requirements === 'string' ? args.requirements : undefined;
        const namingLanguage = typeof args.namingLanguage === 'string' ? args.namingLanguage : undefined;
        const sessionId = typeof args.sessionId === 'string' && isUuid(args.sessionId) ? args.sessionId : undefined;

        const result = await createOrCloneProject(
          { workspace: deps.workspace, catalog: deps.catalog, cloudTracking: deps.cloudTracking },
          auth,
          {
            title,
            templateId,
            projectType,
            requirements,
            namingLanguage,
            sessionId,
            requestId,
            sourceMeta:
              args.referenceVideoId || args.referenceUrl
                ? {
                    ...(args.referenceVideoId ? { referenceVideoId: args.referenceVideoId } : {}),
                    ...(args.referenceUrl ? { referenceUrl: args.referenceUrl } : {}),
                  }
                : null,
          },
        );

        return {
          projectId: result.projectId,
          sessionId: result.sessionId,
          title: result.title,
          ...(result.templateId ? { templateId: result.templateId } : {}),
          revision: result.revision,
          version: {
            versionId: result.versionId,
            versionNumber: result.versionNumber,
          },
          replayed: result.replayed,
          ...buildProjectPreviewHandoff(deps.config.APP_PUBLIC_ORIGIN, {
            id: result.projectId,
            sessionId: result.sessionId,
            revision: result.revision,
            currentVersionId: result.versionId,
          }),
        };
      },

      async editProject(auth, args) {
        if (args.canvas !== undefined || args.edit !== undefined) requireProgrammaticEdit(auth);
        const projectId = String(args.projectId ?? '');
        const requestId = String(args.requestId ?? '');
        const expectedRevision = String(args.expectedRevision ?? '');
        const expectedVersionId = String(args.expectedVersionId ?? '');
        const ops: ProjectFileOp[] = [];

        const prepared = args.textEdits !== undefined;
        if ((prepared || args.edit !== undefined) && ((prepared && args.edit !== undefined) ||
            ['files', 'canvas', 'assetNames', 'requirements', 'namingLanguage'].some(key => args[key] !== undefined))) {
          throw new CloudError('INVALID_ARGUMENT', 'Submit one editing command or one prepared edit separately from file and metadata changes.', { status: 400 });
        }
        if (prepared && !deps.files.textPatchWrites) {
          throw new CloudError('INVALID_ARGUMENT', 'This deployment accepts semantic commands in edit.', { status: 400, applied: false });
        }

        if (Array.isArray(args.files)) {
          for (const item of args.files) {
            if (item && typeof item === 'object') {
              const rec = item as { path: string; content: string };
              ops.push({
                op: 'upsert_text',
                path: rec.path,
                content: rec.content,
                stampHfIds: rec.path.endsWith('.html'),
              });
            }
          }
        }

        if (args.canvas && typeof args.canvas === 'object') {
          const canvas = args.canvas as { compositionPath: string; ratio: CanvasRatio; fit: CanvasFit };
          const existing = await deps.files.readTextFile(auth, projectId, canvas.compositionPath);
          if (!existing) {
            throw new CloudError('NOT_FOUND', `Composition '${canvas.compositionPath}' not found`, {
              status: 404,
              applied: false,
            });
          }
          const { compositionCanvasSource } = await import('../../packages/edit-core/composition-canvas.ts');
          const { loadCanvasSourceOperations } = await import('../../shared/composition-canvas-source.ts');
          const reframed = compositionCanvasSource(existing.content, await (canvasOps ??= loadCanvasSourceOperations(deps.runtimeRoot)), canvas);
          ops.push({
            op: 'upsert_text',
            path: canvas.compositionPath,
            content: reframed.content,
            stampHfIds: true,
          });
        }

        let committed = null;
        if (prepared) {
          committed = await deps.files.commitTextEdits(auth, projectId, args.textEdits,
            { source: 'agent', requestId, observedProject: { expectedRevision, expectedVersionId } });
        } else if (args.edit !== undefined) {
          committed = await commitProjectEdit(deps.files, auth, projectId, args.edit, requestId,
            { source: 'agent', expectedRevision, expectedVersionId });
        } else if (ops.length > 0 || args.requirements !== undefined || args.namingLanguage !== undefined) {
          committed = await deps.files.commitChanges(auth, {
            projectId,
            ops,
            expectedRevision,
            expectedVersionId,
            requestId,
            idempotencyScope: 'phase1:motion_edit_project',
            source: 'agent',
            summary: typeof args.summary === 'string' ? args.summary : ops.length ? undefined : 'Updated project settings',
            actorKind: 'agent',
            projectUpdates: {
              ...(typeof args.requirements === 'string' ? { requirements: args.requirements } : {}),
              ...(typeof args.namingLanguage === 'string' ? { namingLanguage: args.namingLanguage } : {}),
            },
          });
        } else if (expectedRevision !== undefined || expectedVersionId !== undefined) {
          // Enforce optimistic concurrency even on metadata-only (`assetNames`) or no-op edits.
          const current = await deps.workspace.getProject(auth, projectId);
          if (expectedRevision !== undefined && current.revision !== expectedRevision) {
            throw new CloudError(
              'VERSION_CONFLICT',
              `Revision conflict: expected ${expectedRevision}, current is ${current.revision}.`,
              {
                status: 409,
                applied: false,
                details: {
                  expectedRevision,
                  currentRevision: current.revision,
                  currentVersionId: current.currentVersionId,
                },
              },
            );
          }
          if (expectedVersionId !== undefined && current.currentVersionId !== expectedVersionId) {
            throw new CloudError(
              'VERSION_CONFLICT',
              `Version conflict: expected ${expectedVersionId}, current is ${current.currentVersionId ?? 'none'}.`,
              {
                status: 409,
                applied: false,
                details: {
                  expectedVersionId,
                  currentVersionId: current.currentVersionId,
                  currentRevision: current.revision,
                },
              },
            );
          }
        }

        let assetNamesResult: { revision: string; versionId: string | null } | null = null;
        if (Array.isArray(args.assetNames) && args.assetNames.length > 0) {
          assetNamesResult = await deps.assetNames.updateAssetNames(auth, projectId, {
            assetNames: args.assetNames as Array<{ path: string; name: string }>,
            namingLanguage: typeof args.namingLanguage === 'string' ? args.namingLanguage : undefined,
            expectedRevision: committed ? committed.revision : expectedRevision,
            requestId: `${requestId}:asset-names`,
          });
        }

        const latest = await deps.workspace.getProject(auth, projectId);
        // A retried command points to the committed version even after subsequent edits.
        const project = (prepared || args.edit) && committed ? { ...latest, revision: committed.revision,
          currentVersionId: committed.versionId, currentVersionNumber: committed.versionNumber } : latest;
        return {
          projectId: project.id,
          sessionId: project.sessionId,
          revision: assetNamesResult?.revision ?? committed?.revision ?? project.revision,
          version: {
            versionId: assetNamesResult?.versionId ?? committed?.versionId ?? project.currentVersionId,
            versionNumber: project.currentVersionNumber,
          },
          ...(args.edit !== undefined && { rebased: committed?.commandResult?.rebased === true }),
          changedFiles: committed?.changedPaths ?? (assetNamesResult ? ['motion-assets.json'] : []),
          replayed: committed?.replayed ?? false,
          ...buildProjectPreviewHandoff(deps.config.APP_PUBLIC_ORIGIN, project, {
            presentation: typeof args.presentation === 'string' ? args.presentation : undefined,
          }),
        };
      },

      async openPreview(auth, args) {
        const origin = deps.config.APP_PUBLIC_ORIGIN.replace(/\/$/, '');
        if (args.target === 'templates') {
          return templateLibraryPreview(origin, {
            embedded: typeof args.embedded === 'boolean' ? args.embedded : undefined,
            presentation: typeof args.presentation === 'string' ? args.presentation : undefined,
          });
        }
        if (args.target === 'providers') {
          return providerSettingsPreview(origin, {
            embedded: typeof args.embedded === 'boolean' ? args.embedded : undefined,
            presentation: typeof args.presentation === 'string' ? args.presentation : undefined,
            entry: typeof args.entry === 'string' ? args.entry : undefined,
            modelProvidersEnabled: CLOUD_P1_FEATURES.modelProviders,
          });
        }

        const action = typeof args.action === 'string' ? args.action : 'open';
        const projectId = typeof args.projectId === 'string' ? args.projectId : '';
        if (!projectId) {
          const catalog = await deps.workspace.getCatalog(auth);
          if (!catalog.activeId) {
            throw new CloudError('PROJECT_NOT_FOUND', 'No active project in workspace; specify projectId', {
              status: 404,
              applied: false,
            });
          }
          const active = await deps.workspace.getProject(auth, catalog.activeId);
          return {
            projectId: active.id,
            sessionId: active.sessionId,
            revision: active.revision,
            versionId: active.currentVersionId,
            ...buildProjectPreviewHandoff(origin, active, {
              embedded: typeof args.embedded === 'boolean' ? args.embedded : undefined,
              presentation: typeof args.presentation === 'string' ? args.presentation : undefined,
            }),
          };
        }

        if (action === 'begin') {
          const round = await deps.workRounds.create(auth, {
            projectId,
            mode: args.mode === 'create' ? 'create' : 'modify',
          });
          return { projectId, workId: round.id, workRound: round };
        }
        if (action === 'complete_generation') {
          const workId = String(args.workId ?? '');
          const round = await deps.workRounds.markSaved(auth, projectId, workId, {
            versionId: typeof args.expectedVersionId === 'string' ? args.expectedVersionId : undefined,
            revision: typeof args.expectedRevision === 'string' ? args.expectedRevision : undefined,
          });
          return { projectId, workId: round.id, workRound: round };
        }
        if (action === 'record_display') {
          const display = (args.display ?? {}) as Record<string, unknown>;
          return (await deps.workspace.recordPreviewDisplay(auth, projectId, display)) as unknown as Record<string, unknown>;
        }
        if (action === 'record_review') {
          const review = (args.review ?? {}) as Record<string, unknown>;
          return (await deps.workspace.recordReview(auth, projectId, review)) as unknown as Record<string, unknown>;
        }

        const selected = await deps.workspace.selectProject(auth, projectId);
        return {
          projectId: selected.id,
          sessionId: selected.sessionId,
          revision: selected.revision,
          versionId: selected.currentVersionId,
          ...buildProjectPreviewHandoff(origin, selected, {
            embedded: typeof args.embedded === 'boolean' ? args.embedded : undefined,
            presentation: typeof args.presentation === 'string' ? args.presentation : undefined,
          }),
        };
      },

      async manageProject(auth, args) {
        const action = String(args.action ?? '');
        const projectId = String(args.projectId ?? '');
        if (action === 'duplicate') {
          const dup = await deps.archives.duplicateProject(auth, projectId, {
            title: typeof args.title === 'string' ? args.title : undefined,
            requestId: typeof args.requestId === 'string' ? args.requestId : undefined,
          });
          return dup as unknown as Record<string, unknown>;
        }
        if (action === 'info') {
          const project = await deps.workspace.getProject(auth, projectId, { allowTrashed: true });
          return {
            projectId: project.id,
            title: project.title,
            trashed: project.trashed,
            revision: project.revision,
            location: { available: false, reason: 'cloud' },
            project,
          };
        }
        const res = await deps.workspace.manageProject(auth, {
          action: action as 'rename' | 'trash' | 'restore' | 'delete' | 'reveal' | 'comments',
          projectId,
          title: typeof args.title === 'string' ? args.title : undefined,
          expectedTitle: typeof args.expectedTitle === 'string' ? args.expectedTitle : undefined,
          requestId: typeof args.requestId === 'string' ? args.requestId : undefined,
        });
        return res as unknown as Record<string, unknown>;
      },
    },

    versions: {
      async listVersions(auth, args) {
        const projectId = String(args.projectId ?? '');
        const cursorRaw = typeof args.cursor === 'string' ? Number.parseInt(args.cursor, 10) : undefined;
        const page = await deps.history.listVersions(auth, projectId, {
          limit: 5,
          cursorVersionNumber: cursorRaw && Number.isSafeInteger(cursorRaw) ? cursorRaw : undefined,
        });
        return page as unknown as Record<string, unknown>;
      },

      async restoreVersion(auth, args) {
        const projectId = String(args.projectId ?? '');
        const restored = await deps.history.restoreVersion(auth, projectId, {
          targetVersionId: String(args.versionId ?? ''),
          expectedRevision: String(args.expectedRevision ?? ''),
          expectedVersionId: String(args.expectedVersionId ?? ''),
          requestId: String(args.requestId ?? ''),
          actorKind: 'agent',
        });
        const project = await deps.workspace.getProject(auth, projectId);
        return {
          ...restored,
          version: {
            versionId: restored.versionId,
            versionNumber: restored.versionNumber,
          },
          ...buildProjectPreviewHandoff(deps.config.APP_PUBLIC_ORIGIN, project, {
            presentation: typeof args.presentation === 'string' ? args.presentation : undefined,
          }),
        };
      },
    },

    exports: {
      async exportRequest(auth, args) {
        const projectId = String(args.projectId ?? '');
        if (args.action === 'record_review') {
          const review = (args.review ?? {}) as Record<string, unknown>;
          return (await deps.workspace.recordReview(auth, projectId, review)) as unknown as Record<string, unknown>;
        }
        const started = await deps.exports.startExport(auth, projectId, {
          expectedRevision: typeof args.expectedRevision === 'string' ? args.expectedRevision : undefined,
          expectedVersionId: typeof args.versionId === 'string' ? args.versionId : undefined,
          requestId: String(args.requestId ?? ''),
          compositionPath: typeof args.compositionPath === 'string' ? args.compositionPath : undefined,
          workId: typeof args.workId === 'string' ? args.workId : undefined,
          exportRoute: 'mcp',
          phase1: true,
        });
        return started as unknown as Record<string, unknown>;
      },

      async exportCancel(auth, args) {
        const job = await deps.exports.cancelExport(auth, String(args.jobId ?? ''));
        return { projectId: args.projectId, job };
      },
    },

    catalog: {
      async listTemplates(_auth, _args) {
        return deps.catalog.listAllTemplates();
      },

      async getTemplate(_auth, args) {
        const detail = await deps.catalog.getTemplate(String(args.templateId ?? ''));
        return detail as unknown as Record<string, unknown>;
      },

      async listSkills(_auth, _args) {
        const skills = await loadLibrarySkills(deps.runtimeRoot, false);
        const skillVersion = createHash('sha256')
          .update(JSON.stringify(skills.map((s) => ({ id: s.id, files: s.files }))))
          .digest('hex')
          .slice(0, 16);
        return {
          source: 'library-skills',
          skillVersion,
          total: skills.length,
          skills: skills.map(({ instructions: _inst, ...summary }) => summary),
        };
      },

      async getSkill(_auth, args) {
        const skillId = String(args.skillId ?? '');
        const skills = await loadLibrarySkills(deps.runtimeRoot, false);
        const found = skills.find((s) => s.id === skillId);
        if (!found) {
          throw new CloudError('NOT_FOUND', `Library skill '${skillId}' not found`, {
            status: 404,
            applied: false,
          });
        }
        return {
          ...found,
          nextStep: skillNextStep,
          motionDocument: { path: 'SKILL.md', content: found.instructions },
        };
      },
    },

    gameCatalog: {
      async handleCatalog(_auth, args) {
        const rawAction = typeof args.action === 'string' ? args.action : undefined;
        const action =
          rawAction ??
          (typeof args.id === 'string' && args.id
            ? 'get_template'
            : typeof args.kitId === 'string' && args.kitId
              ? 'get_kit'
              : 'list_templates');

        if (action === 'list_templates' || action === 'list') {
          const result = await deps.gameCatalog.listTemplates({
            q: typeof args.q === 'string' ? args.q : undefined,
            query: typeof args.query === 'string' ? args.query : undefined,
            genre: typeof args.genre === 'string' ? args.genre : undefined,
            style: typeof args.style === 'string' ? args.style : undefined,
            setting: typeof args.setting === 'string' ? args.setting : undefined,
            orientation: typeof args.orientation === 'string' ? args.orientation : undefined,
            tag: typeof args.tag === 'string' ? args.tag : undefined,
            topEarning: args.topEarning === true,
            offset: typeof args.offset === 'number' ? args.offset : 0,
            limit: typeof args.limit === 'number' ? args.limit : 50,
          });
          return {
            action: 'list_templates',
            ...result,
            templates: result.games,
          };
        }

        if (action === 'get_template' || action === 'get') {
          const id = typeof args.id === 'string' ? args.id.trim() : '';
          if (!id) {
            throw new CloudError('INVALID_ARGUMENT', 'id is required for action=get_template', {
              status: 400,
              applied: false,
            });
          }
          const template = await deps.gameCatalog.getTemplate(id);
          return {
            action: 'get_template',
            template,
            ...template,
            playOrigin: deps.gameCatalog.playOrigin,
            localWorkflowHint: template.bundleUrl
              ? `Official OpenGame catalog starter archive for local study, baseline preview, and in-place remixing. Download bundleUrl (${template.bundleUrl}), verify sha256 (${template.bundleSha256}), unzip into a local directory, and start a local HTTP server (e.g. python3 -m http.server) for instant play before applying edits in place — do not discard the archive or substitute a scratch-built game.`
              : template.playUrl
                ? `Open playUrl (${template.playUrl}) or scaffold from the official kits via opendesign_catalog(kind="kits", action="list", studio="game").`
                : 'Scaffold from the official kits via opendesign_catalog(kind="kits", action="list", studio="game").',
          };
        }

        if (action === 'list_kits') {
          const kits = await deps.gameCatalog.listKits();
          return {
            action: 'list_kits',
            total: kits.length,
            kits,
          };
        }

        if (action === 'get_kit') {
          const kitId = typeof args.kitId === 'string' ? args.kitId.trim() : '';
          if (!kitId) {
            throw new CloudError('INVALID_ARGUMENT', 'kitId is required for action=get_kit', {
              status: 400,
              applied: false,
            });
          }
          if (typeof args.path === 'string' && args.path.trim()) {
            const file = await deps.gameCatalog.readKitTextFile(kitId, args.path.trim());
            return { action: 'get_kit', ...file };
          }
          const kit = await deps.gameCatalog.getKit(kitId);
          return { action: 'get_kit', kit, ...kit };
        }

        throw new CloudError('INVALID_ARGUMENT', `Unsupported game catalog action '${action}'`, {
          status: 400,
          applied: false,
        });
      },
    },

    gameAssetSearch: {
      async searchAssets(_auth, args) {
        const result = await deps.gameAssetSearch.search({
          dimension: args.dimension,
          query: args.query,
          kind: args.kind,
          provider: args.provider,
          limit: args.limit,
          offset: args.offset,
          cursor: args.cursor,
        });
        return result as unknown as Record<string, unknown>;
      },
    },

    assets: {
      async handleAssetsUse(auth, args) {
        const action = String(args.action ?? '');

        if (action === 'scenario') {
          throw featureDeferredP2('scenario_workflows');
        }

        if (action === 'transcript') {
          const transcript = (args.transcript ?? {}) as Record<string, unknown>;
          const command = String(transcript.command ?? '');
          // Only native caption commands operate on a composition. ASR jobs and transcript documents are deferred.
          if (!command.startsWith('caption_')) throw featureDeferredP2(`transcript.${command || 'unknown'}`);
          const projectId = String(transcript.projectId ?? args.projectId ?? '');
          const compositionPath = String(transcript.compositionPath ?? 'index.html');
          if (!projectId) {
            throw new CloudError('INVALID_ARGUMENT', 'projectId is required for transcript operations', {
              status: 400,
              applied: false,
            });
          }
          const captionOps = await getCaptionOps();
          if (command === 'caption_add' || command === 'caption_update' || command === 'caption_toggle') {
            requireProgrammaticEdit(auth);
            return commitCaptionCommand(deps.files, auth, captionOps, projectId, compositionPath, command, transcript);
          }
          const current = await deps.files.readTextFile(auth, projectId, compositionPath);
          if (!current) {
            throw new CloudError('NOT_FOUND', `Composition '${compositionPath}' not found`, {
              status: 404,
              applied: false,
            });
          }
          if (command === 'caption_tracks') {
            return { projectId, compositionPath, tracks: captionOps.captionTracks(current.content) };
          }
          if (command === 'caption_export') {
            const format = transcript.format === 'vtt' ? 'vtt' : 'srt';
            const trackId = typeof transcript.transcriptId === 'string' ? transcript.transcriptId : undefined;
            const exported = captionOps.exportCaptionSource(current.content, format, trackId);
            return { projectId, compositionPath, format, ...exported };
          }
          throw featureDeferredP2(`transcript.${command || 'unknown'}`);
        }

        if (action === 'list') {
          const list = await deps.assets.listAssets(auth, {
            modality: typeof args.modality === 'string' ? (args.modality as 'image' | 'video' | 'audio') : undefined,
            audioKind: args.audioKind as AudioKind | undefined,
            source: typeof args.source === 'string' ? (args.source as 'upload' | 'generated') : undefined,
            query: typeof args.query === 'string' ? args.query : undefined,
            sort:
              args.sort === 'newest' || args.sort === 'oldest' || args.sort === 'name'
                ? args.sort
                : undefined,
            trash: args.trash === true,
            offset: typeof args.offset === 'number' ? args.offset : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          });
          return list as unknown as Record<string, unknown>;
        }

        if (action === 'get') {
          const detail = await deps.assets.getAsset(
            auth,
            String(args.assetId ?? ''),
            typeof args.versionId === 'string' ? args.versionId : undefined,
          );
          return detail as unknown as Record<string, unknown>;
        }

        if (action === 'update') {
          const changes =
            args.changes && typeof args.changes === 'object' && !Array.isArray(args.changes)
              ? (args.changes as { name?: string; trashed?: boolean; currentVersionId?: string })
              : {};
          const asset = await deps.assets.updateAsset(auth, String(args.assetId ?? ''), {
            ...(changes.name !== undefined ? { name: changes.name } : {}),
            ...(changes.trashed !== undefined ? { trashed: changes.trashed } : {}),
            ...(changes.currentVersionId !== undefined ? { currentVersionId: changes.currentVersionId } : {}),
          });
          return { asset };
        }

        if (action === 'import_to_project') {
          const projectId = String(args.projectId ?? '');
          const requestId = String(args.requestId ?? randomUUID());
          const assetId = String(args.assetId ?? '');
          const versionId = String(args.versionId ?? '');
          const imported = await deps.importAssets.importItems(auth, {
            projectId,
            requestId,
            items: [
              {
                itemId: `library-${assetId}-${versionId}`,
                source: { kind: 'library_asset', assetId, versionId },
                ...(typeof args.name === 'string' && args.name.trim() ? { name: args.name.trim() } : {}),
              },
            ],
          });
          return imported as unknown as Record<string, unknown>;
        }

        if (action === 'rename') {
          const asset = await deps.assets.updateAsset(auth, String(args.assetId ?? ''), {
            name: String(args.name ?? ''),
          });
          return { asset };
        }

        if (action === 'trash' || action === 'restore') {
          const asset = await deps.assets.updateAsset(auth, String(args.assetId ?? ''), {
            trashed: action === 'trash',
          });
          return { asset };
        }

        if (action === 'delete') {
          const res = await deps.assets.deleteAsset(auth, String(args.assetId ?? ''), { permanent: true });
          return res as unknown as Record<string, unknown>;
        }

        if (action === 'delete_version') {
          const res = await deps.assets.deleteAssetVersion(
            auth,
            String(args.assetId ?? ''),
            String(args.versionId ?? ''),
          );
          return res as unknown as Record<string, unknown>;
        }

        if (['generate', 'jobs', 'status', 'cancel', 'resume', 'retry_save'].includes(action)) {
          return deps.mediaJobs.handleMediaAction(auth, args);
        }

        if (action === 'read') {
          const assetId = String(args.assetId ?? '');
          const versionId = String(args.versionId ?? '');
          const presigned = await deps.assets.presignAssetVersionGet(
            auth,
            { assetId, versionId },
            { allowTrash: true },
          );
          return {
            assetId,
            versionId,
            mimeType: presigned.metadata.mimeType,
            bytes: presigned.metadata.sizeBytes,
            sha256: presigned.metadata.sha256,
            url: presigned.url,
            metadata: presigned.metadata.metadata,
          };
        }

        throw new CloudError('INVALID_ARGUMENT', `Unsupported asset action '${action}'`, {
          status: 400,
          applied: false,
        });
      },
    },

    archive: {
      async handleProjectArchive(auth, args) {
        const result = await deps.archives.exportProjects(auth, {
          requestId: args.requestId as string,
          projectIds: args.projectIds as string[] | undefined,
          all: args.all === true,
          expectedRevisions: args.expectedRevisions as Record<string, string> | undefined,
        });
        return { ...result, downloadInstructions: cloudProjectArchiveDownloadInstructions };
      },
    },

    mediaJobs: deps.mediaJobs,
    importAssets: deps.importAssets,
    gateway: deps.gateway,
    memory: deps.memory,
    memorySearch: deps.memorySearch,
    async getWorkspaceDefaultModels(workspaceId) {
      const ws = await deps.authStore.findWorkspaceById(workspaceId);
      return (ws?.defaultModels ?? {}) as Record<string, string | undefined>;
    },
  };
}

// ---------------------------------------------------------------------------
// Main Stateless Hono `api` App Factory (Testable Without Opening Sockets)
// ---------------------------------------------------------------------------

export function createApiApp(deps: CreateApiAppDeps): {
  app: Hono<AuthEnv>;
  services: ApiAppServices;
  cloudTracking: CloudTrackingHandle;
} {
  const { config, db, storage, queues, eventBus } = deps;
  const logger = deps.logger ?? createLogger({ level: config.LOG_LEVEL, bindings: { service: 'api', role: 'api' } });
  const runtimeRoot = deps.runtimeRoot ?? DEFAULT_RUNTIME_ROOT;
  const authStore = deps.authStore ?? createPgAuthStore(db);
  const authCache = deps.authCache ?? new InMemoryAuthCache();
  const oidc =
    deps.oidc ??
    (config.AUTH_MODE === 'oidc' ? new OidcService({ ...oidcConfigFromAppConfig(config), logger }, authCache) : undefined);
  const oauth21 = buildOAuth21Config(config);
  const newApiProvisioner = createNewApiProvisionerFromConfig(config, { db, logger });
  const billing = new NewApiBillingService({
    baseUrl: config.MODEL_GATEWAY_MODE === 'newapi' ? config.NEW_API_BASE_URL : undefined,
    adminToken: config.MODEL_GATEWAY_MODE === 'newapi' ? config.NEW_API_ADMIN_TOKEN : undefined,
    ensureWorkspaceUser: async (workspaceId, signal) => {
      if (!newApiProvisioner) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'New API provisioning is not configured', {
          status: 503,
        });
      }
      const credential = await newApiProvisioner.provisionWorkspace({ workspaceId, signal });
      return { externalUserId: credential.externalUserId };
    },
  });
  const gateway =
    deps.gateway ??
    createPlatformModelGateway(config, {
      opendesign: { cache: authCache },
      newapi: {
        cache: authCache,
        ...(newApiProvisioner
          ? { resolveApiKey: (ctx) => newApiProvisioner.resolveApiKey(ctx) }
          : {}),
      },
    });

  const catalogFilmstripAutoBake =
    config.PRISM_CONTENT_ENV && config.CATALOG_FILMSTRIP_AUTO_BAKE
      ? new CatalogFilmstripAutoBakeDispatcher({
          queues,
          state: deps.catalogFilmstripBakeState ?? new InMemoryCatalogFilmstripBakeState(),
          logger,
        })
      : undefined;

  const catalog = new CatalogService({
    prismCatalog: config.PRISM_CONTENT_ENV ? new PrismMotionCatalog(config.PRISM_CONTENT_ENV, {
      publicOrigin: config.PRISM_PUBLIC_ORIGIN,
      onRefreshError: error => logger.warn('Prism catalog refresh failed', { error }),
      onPublicationChanged: catalogFilmstripAutoBake
        ? (templates, catalogVersion) =>
            catalogFilmstripAutoBake.scheduleForPublication(templates, catalogVersion)
        : undefined,
    }) : undefined,
    db,
    storage,
    textCache: deps.hotTextCache instanceof HotTextCache ? deps.hotTextCache : undefined,
    logger,
    presignGetTtlSec: config.S3_PRESIGN_GET_TTL_SEC,
  });
  const welcomeBootstrap = deps.welcomeBootstrap ?? new WelcomeBootstrapService({ db, catalog, logger });
  const gameCatalog =
    deps.gameCatalog ??
    new GameCatalogService({
      runtimeRoot,
      publicOrigin: config.APP_PUBLIC_ORIGIN,
      gamePlayPublicOrigin: config.GAME_PLAY_PUBLIC_ORIGIN,
    });
  const gameAssetSearch =
    deps.gameAssetSearch ??
    new GameAssetSearchService({
      fetcher: deps.gameAssetSearchFetcher,
    });

  const files = new ProjectFilesService({
    textPatchWrites: config.TEXT_PATCH_WRITES,
    db,
    storage,
    hotTextCache: deps.hotTextCache,
    eventBus,
    historyCoalesceWindowMs: config.HISTORY_COALESCE_WINDOW_MS,
  });
  const history = new VersionHistoryService({
    db,
    storage,
    hotTextCache: deps.hotTextCache,
    eventBus,
    historyCoalesceWindowMs: config.HISTORY_COALESCE_WINDOW_MS,
  });
  const workspace = new WorkspaceService({
    onCatalogChange: workspaceId => {
      void eventBus.publish(workspaceCatalogChannel(workspaceId), { type: 'catalog-changed' }).catch(() => {});
    },
    db,
    storage,
    files,
    hotTextCache: deps.hotTextCache,
  });
  const effectiveTrackingEnv: NodeJS.ProcessEnv = {
    ...(deps.trackingEnv ?? process.env),
    ...(config.OPENMOTION_TRACERT_SPM_A ? { OPENMOTION_TRACERT_SPM_A: config.OPENMOTION_TRACERT_SPM_A } : {}),
    ...(config.OPENMOTION_TRACERT_ENDPOINT ? { OPENMOTION_TRACERT_ENDPOINT: config.OPENMOTION_TRACERT_ENDPOINT } : {}),
  };
  const cloudTracking = createCloudTracking(VERSION, effectiveTrackingEnv, deps.trackingOptions);

  const assetNames = new AssetNamesService({ db, files });
  const workRounds = new WorkRoundsService(db, { cloudTracking });
  const archives = new ProjectArchiveService({ db, storage, workspace, files, publicOrigin: config.APP_PUBLIC_ORIGIN });
  const assets = new AssetLibraryService({
    db,
    storage,
    queues,
    eventBus,
    presignPutTtlSec: config.S3_PRESIGN_PUT_TTL_SEC,
    presignGetTtlSec: config.S3_PRESIGN_GET_TTL_SEC,
  });
  const exportsService = new ExportService({
    db,
    storage,
    queues,
    eventBus,
    presignGetTtlSec: config.S3_PRESIGN_GET_TTL_SEC,
    cloudTracking,
  });
  const importAssets = new CloudImportAssetsService({
    store: createPgImportAssetsStore(db),
    storage,
    queues,
    eventBus,
    config,
  });
  const mediaJobs = createCloudMediaJobsPort({ db, queues, eventBus, assets, cloudTracking });
  const embedding = deps.embedding ?? createTextEmbeddingService(config);
  const memory = deps.memory ?? new MemoryService({ db, config, embedding, logger });
  const memorySearch = deps.memorySearch ?? new MemorySearchService({ db, config, embedding, logger });

  const mcpDispatcher = new McpToolDispatcher(
    config,
    createMcpDomainPorts({
      db, storage,
      config,
      runtimeRoot,
      authStore,
      workspace,
      files,
      history,
      catalog,
      gameCatalog,
      gameAssetSearch,
      assets,
      exports: exportsService,
      workRounds,
      assetNames,
      archives,
      importAssets,
      gateway,
      memory,
      memorySearch,
      mediaJobs,
      cloudTracking,
    }),
    { cloudTracking },
  );

  const localAgentRunner =
    deps.localAgentRunner ??
    new LocalAgentRunnerService({
      config,
      db: deps.db,
      workspace,
      files,
      memory,
      memorySearch,
      ...(deps.queues.enqueueMemoryExtract
        ? {
            enqueueMemoryExtract: (payload) => deps.queues.enqueueMemoryExtract!(payload),
          }
        : {}),
      logger,
      resolveMcpConnection: async (auth, options) => {
        const credential = await createEphemeralPat(
          authCache,
          auth,
          Math.min(config.LOCAL_AGENT_TURN_TIMEOUT_MS + 60_000, 1_860_000),
          { embeddedProjectId: options?.projectId },
        );
        return {
          connection: { mcpUrl: `http://127.0.0.1:${config.PORT}/mcp`, bearerToken: credential.token },
          cleanup: credential.cleanup,
        };
      },
      issueClientMcpConnection: async (auth, requestOrigin, options) => {
        const credential = await createEphemeralPat(
          authCache,
          auth,
          Math.min(config.LOCAL_AGENT_TURN_TIMEOUT_MS + 60_000, 1_860_000),
          { embeddedProjectId: options?.projectId },
        );
        const configuredOrigin = config.APP_PUBLIC_ORIGIN?.trim() || `http://127.0.0.1:${config.PORT}`;
        let baseOrigin = configuredOrigin;
        if (requestOrigin?.trim()) {
          try {
            const configured = new URL(configuredOrigin);
            const requested = new URL(requestOrigin.trim());
            const isLoopback = (host: string) => host === '127.0.0.1' || host === 'localhost';
            if (
              requested.origin === configured.origin ||
              (requested.protocol === configured.protocol &&
                requested.port === configured.port &&
                isLoopback(requested.hostname) &&
                isLoopback(configured.hostname))
            ) {
              baseOrigin = requested.origin;
            }
          } catch {
            // keep configured origin
          }
        }
        return {
          mcpUrl: new URL('/mcp', baseOrigin).href,
          bearerToken: credential.token,
        };
      },
      revokeClientMcpToken: async (auth, token) => {
        await revokeEphemeralPat(authCache, auth, token);
      },
      inspectMediaCapabilities: async auth => {
        const models = await gateway.listMediaModels(gatewayCallContextFromAuth(auth));
        const audioMusic = models.some(model => model.modality === 'audio' && model.mode === 'text-to-audio');
        const audioSpeech = models.some(model => model.modality === 'audio' && model.mode === 'text-to-speech');
        return {
          image: models.some(model => model.modality === 'image'),
          video: models.some(model => model.modality === 'video'),
          audio: models.some(model => model.modality === 'audio'),
          audioMusic,
          audioSpeech,
        };
      },
    });

  const services: ApiAppServices = {
    authStore,
    gateway,
    catalog,
    gameCatalog,
    gameAssetSearch,
    welcomeBootstrap,
    files,
    history,
    workspace,
    assetNames,
    workRounds,
    archives,
    assets,
    exports: exportsService,
    importAssets,
    mediaJobs,
    mcpDispatcher,
    localAgentRunner,
    embedding,
    memory,
    memorySearch,
  };

  const amrIdentity =
    deps.amrIdentity ??
    (config.AUTH_MODE === 'oidc' ? amrIdentityClientFromAppConfig(config, authCache, logger) : undefined);

  const authDeps: AuthMiddlewareDeps = {
    config,
    store: authStore,
    cache: authCache,
    oidc,
    oauth21,
    amrIdentity,
    requireBearerOnDevMcp: deps.requireBearerOnDevMcp,
  };
  const authMiddleware = createAuthMiddleware(authDeps);

  // Bounded per-process cache of workspaces confirmed welcome-bootstrapped in PG.
  const bootstrappedWorkspaces = new Set<string>();
  const ensureWelcomeOnce = async (auth: AuthContext): Promise<void> => {
    if (deps.disableWelcomeBootstrap) return;
    if (bootstrappedWorkspaces.has(auth.workspaceId)) return;
    try {
      await welcomeBootstrap.ensureWelcomeProject(auth);
      if (bootstrappedWorkspaces.size >= WELCOME_CACHE_LIMIT) {
        bootstrappedWorkspaces.clear();
      }
      bootstrappedWorkspaces.add(auth.workspaceId);
    } catch (error) {
      if (
        isCloudError(error) &&
        (error.code === 'NOT_FOUND' ||
          error.code === 'TEMPLATE_NOT_COPYABLE' ||
          error.code === 'TEMPLATE_MEDIA_UNAVAILABLE')
      ) {
        logger.warn('Welcome template not yet synced in catalog; skipping first-access bootstrap', {
          workspaceId: auth.workspaceId,
          code: error.code,
        });
        return;
      }
      logger.warn('First-access welcome bootstrap failed (non-fatal)', {
        workspaceId: auth.workspaceId,
        error,
      });
    }
  };

  const appOriginUrl = new URL(config.APP_PUBLIC_ORIGIN);
  const previewOriginUrl = config.PREVIEW_PUBLIC_ORIGIN ? new URL(config.PREVIEW_PUBLIC_ORIGIN) : null;
  const gamePlayOriginUrl = config.GAME_PLAY_PUBLIC_ORIGIN ? new URL(config.GAME_PLAY_PUBLIC_ORIGIN) : null;
  const redirectFromHosts = new Set(
    (config.APP_REDIRECT_FROM_HOSTS ?? '')
      .split(',')
      .map((host) => normalizeHostForOrigin(host, appOriginUrl))
      .filter((host) => host.length > 0 && host !== appOriginUrl.host.toLowerCase()),
  );
  const previewHostIsolationEnabled = Boolean(
    previewOriginUrl && previewOriginUrl.host.toLowerCase() !== appOriginUrl.host.toLowerCase(),
  );
  const corsAllowedOrigins = resolveApiCorsAllowedOrigins(config);
  const corsAllowedOriginSet = new Set(corsAllowedOrigins);
  const previewTokenSecret = resolvePreviewTokenSecret(config);
  const previewHostRequests = new WeakSet<Request>();

  const authWithWelcome = async (c: Context<AuthEnv>, next: () => Promise<void>) => {
    if (previewHostRequests.has(c.req.raw)) {
      await next();
      return;
    }
    let ranNext = false;
    const response = await authMiddleware(c, async () => {
      const auth = c.get('auth');
      if (auth) {
        await ensureWelcomeOnce(auth);
      }
      ranNext = true;
      await next();
    });
    if (!ranNext && response) return response;
  };

  const fontsAuthMiddleware = async (c: Context<AuthEnv>, next: () => Promise<void>) => {
    if (previewHostRequests.has(c.req.raw)) {
      await next();
      return;
    }
    return authMiddleware(c, next);
  };

  const app = new Hono<AuthEnv>();

  app.onError((error, c) => {
    const auth = c.get('auth') as AuthContext | undefined;
    if (isCloudError(error)) {
      return c.json(error.toJSON(), error.status as ContentfulStatusCode);
    }
    logger.error('Unhandled API error', {
      error,
      method: c.req.method,
      path: c.req.path,
      ...(auth ? { userId: auth.userId, workspaceId: auth.workspaceId, authMethod: auth.authMethod } : {}),
      ...(auth?.clientId ? { clientId: auth.clientId } : {}),
    });
    return c.json({ code: 'INTERNAL_ERROR', error: 'Internal server error' }, 500);
  });

  // Structured audit/access log for API, Auth, OAuth & MCP traffic (spec §验收 2).
  app.use('*', async (c, next) => {
    const path = c.req.path;
    const isAuditedRoute =
      path.startsWith('/motion-api/') ||
      path.startsWith('/api/') ||
      path === '/mcp' ||
      path.startsWith('/mcp/') ||
      path.startsWith('/auth/') ||
      path.startsWith('/oauth/');
    if (!isAuditedRoute || path.startsWith('/api/health')) {
      await next();
      return;
    }
    const startedAt = Date.now();
    await next();
    const auth = c.get('auth') as AuthContext | undefined;
    logger.info('HTTP request completed', {
      method: c.req.method,
      path: routePath(c),
      status: c.res.status,
      durationMs: Date.now() - startedAt,
      ...(auth
        ? {
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            authMethod: auth.authMethod,
            ...(auth.entry ? { entry: auth.entry } : {}),
            ...(auth.clientId ? { clientId: auth.clientId } : {}),
          }
        : {}),
    });
  });

  // -------------------------------------------------------------------------
  // 0a. Legacy Host 301 Redirect Middleware (`APP_REDIRECT_FROM_HOSTS`, e.g. `app.` -> `apps.`)
  // -------------------------------------------------------------------------
  if (redirectFromHosts.size > 0) {
    app.use('*', async (c, next) => {
      const requestUrl = new URL(c.req.url);
      if (requestUrl.pathname.startsWith('/api/health')) {
        await next();
        return;
      }
      const incomingHost = normalizeHostForOrigin(
        resolveIncomingRequestHost(c.req.raw, config.TRUST_PROXY_HOPS),
        appOriginUrl,
      );
      if (incomingHost && redirectFromHosts.has(incomingHost)) {
        // Build from the configured origin and assign path/query separately so a network-path
        // reference such as `//attacker.example/x` can never replace the destination origin.
        const destination = new URL(appOriginUrl.origin);
        destination.pathname = requestUrl.pathname.replace(/^\/{2,}/, '/');
        destination.search = requestUrl.search;
        // 301 lets clients turn POST into GET and drop the body; 308 keeps API and MCP writes intact.
        const method = c.req.method.toUpperCase();
        return new Response(null, {
          status: method === 'GET' || method === 'HEAD' ? 301 : 308,
          headers: {
            Location: destination.href,
            'Cache-Control': 'public, max-age=300',
            Vary: 'Host',
          },
        });
      }
      await next();
    });
  }

  // -------------------------------------------------------------------------
  // 0. Cookie-less Preview Subdomain Isolation Middleware (c5)
  //    Active whenever PREVIEW_PUBLIC_ORIGIN is configured on a distinct host.
  //    Never reads or sets session cookies; blocks all API/Auth/MCP/mutating routes.
  // -------------------------------------------------------------------------
  app.use('*', async (c, next) => {
    if (!previewHostIsolationEnabled || !previewOriginUrl) {
      await next();
      return;
    }

    const incomingHost = resolveIncomingRequestHost(c.req.raw, config.TRUST_PROXY_HOPS);
    if (normalizeHostForOrigin(incomingHost, previewOriginUrl) !== previewOriginUrl.host.toLowerCase()) {
      await next();
      return;
    }

    const requestOrigin = c.req.header('origin')?.trim() || null;
    const method = c.req.method.toUpperCase();
    const pathname = new URL(c.req.url).pathname;

    const rejectIsolated = (message: string) =>
      applyIsolatedPreviewHeaders(
        c.json({ code: 'PREVIEW_ORIGIN_ISOLATED', error: message, applied: false }, 403),
        appOriginUrl.origin,
        corsAllowedOriginSet,
        requestOrigin,
      );

    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      return rejectIsolated(`Method ${method} is blocked on the isolated preview origin.`);
    }

    const isPublicPreviewAsset =
      pathname === '/api/health/live' ||
      pathname === '/api/runtime.js' ||
      pathname === PREVIEW_BRIDGE_PATH || PREVIEW_BRIDGE_ASSET_RE.test(pathname) ||
      pathname === '/api/vendor/snapdom.js' ||
      pathname === BROWSER_EXPORT_VENDOR_PATH ||
      pathname.startsWith('/api/vendor/gsap/');
    const isReadOnlyFontAsset = pathname === '/api/fonts' || pathname.startsWith('/api/fonts/');
    const projectPreviewMatch = PREVIEW_PROJECT_PATH_RE.exec(pathname);

    if (!isPublicPreviewAsset && !isReadOnlyFontAsset && !projectPreviewMatch) {
      return rejectIsolated(`Route ${pathname} is blocked on the isolated preview origin.`);
    }

    if (method === 'OPTIONS') {
      return applyIsolatedPreviewHeaders(
        new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
            'Access-Control-Allow-Headers': 'X-OpenMotion-Preview-Token, Range, If-None-Match',
            'Access-Control-Max-Age': '600',
          },
        }),
        appOriginUrl.origin,
        corsAllowedOriginSet,
        requestOrigin,
      );
    }

    if (projectPreviewMatch) {
      let projectId: string;
      try {
        projectId = decodeURIComponent(projectPreviewMatch[1]);
      } catch {
        return applyIsolatedPreviewHeaders(
          c.json({ code: 'INVALID_PATH', error: 'Malformed projectId in preview path.', applied: false }, 400),
          appOriginUrl.origin,
          corsAllowedOriginSet,
          requestOrigin,
        );
      }

      const pathCredential = /^\/api\/projects\/[^/]+\/preview\/~assets\/([^/]+)\//.exec(pathname)?.[1];
      const credential = pathCredential ?? extractPreviewToken(c.req.raw);
      const signed = verifyPreviewToken(credential, previewTokenSecret, { expectedProjectId: projectId });
      const workspaceId = isAssetLease(pathCredential)
        ? await resolveAssetWorkspace(authCache, projectId, pathCredential)
        : signed?.wid;
      if (!workspaceId || !credential) {
        return applyIsolatedPreviewHeaders(
          c.json(
            {
              code: 'UNAUTHORIZED',
              error: 'Valid project-scoped preview token is required on the isolated preview origin.',
              applied: false,
            },
            401,
          ),
          appOriginUrl.origin,
          corsAllowedOriginSet,
          requestOrigin,
        );
      }

      c.set('previewAssetBase', previewAssetBase(previewOriginUrl.origin, projectId, signed?.assetLease ?? credential));
      c.set('auth', buildPreviewAuthContext({ wid: workspaceId, pid: projectId }, config.AUTH_MODE));
      previewHostRequests.add(c.req.raw);
    } else if (isReadOnlyFontAsset) {
      // Baked container fonts & Google Font CSS proxy carry no tenant secrets; never read session cookies.
      c.set('auth', {
        workspaceId: PREVIEW_FONT_VIEWER_ID,
        userId: PREVIEW_FONT_VIEWER_ID,
        role: 'viewer',
        scopes: ['projects:read'],
        authMode: config.AUTH_MODE,
        authMethod: 'preview_token',
        displayName: 'Preview Font Reader',
      });
      previewHostRequests.add(c.req.raw);
    }

    await next();
    c.res = applyIsolatedPreviewHeaders(c.res, appOriginUrl.origin, corsAllowedOriginSet, requestOrigin);
  });

  // -------------------------------------------------------------------------
  // 1. Unauthenticated Health Probes (`/api/health/live`, `/api/health/ready`, `/api/health`)
  // -------------------------------------------------------------------------

  const checkReadiness = async () => {
    const errors: string[] = [];
    const checkPg = async (): Promise<boolean> => {
      try {
        if (deps.checkDbHealth) return await deps.checkDbHealth();
        await db.execute(sql`SELECT 1`);
        return true;
      } catch (error) {
        errors.push(`postgres: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    };
    const checkRedis = async (): Promise<boolean> => {
      try {
        if (deps.checkRedisHealth) return await deps.checkRedisHealth();
        if (eventBus.checkHealth) return await eventBus.checkHealth();
        return true;
      } catch (error) {
        errors.push(`redis: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    };
    const checkS3 = async (): Promise<boolean> => {
      try {
        if (deps.checkStorageHealth) return await deps.checkStorageHealth();
        if (storage instanceof StorageService) {
          await storage.internalClient.send(new HeadBucketCommand({ Bucket: storage.bucket }));
          return true;
        }
        await storage.headObject('catalog/blobs/' + '0'.repeat(64));
        return true;
      } catch (error) {
        errors.push(`storage: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    };

    const [postgres, redis, s3] = await Promise.all([checkPg(), checkRedis(), checkS3()]);
    const ok = postgres && redis && s3;
    return {
      ok,
      status: ok ? 'ready' : 'not_ready',
      version: VERSION,
      checks: { postgres, redis, storage: s3 },
      ...(errors.length > 0 ? { errors } : {}),
    };
  };

  app.get('/api/health/live', (c) => {
    return c.json({ ok: true, status: 'live', service: 'api', version: VERSION, ts: Date.now() }, 200);
  });

  app.get('/api/health/ready', async (c) => {
    const report = await checkReadiness();
    return c.json(report, report.ok ? 200 : 503);
  });

  app.get('/api/health', async (c) => {
    const report = await checkReadiness();
    return c.json(
      {
        ...report,
        mcp: phase1McpCapabilities,
      },
      report.ok ? 200 : 503,
    );
  });

  app.get('/motion-api/health', async (c) => {
    const report = await checkReadiness();
    return c.json(
      {
        ...report,
        mcp: phase1McpCapabilities,
      },
      report.ok ? 200 : 503,
    );
  });

  // -------------------------------------------------------------------------
  // 2. Auth & OAuth 2.1 Routes (`/auth/*`, `/.well-known/*`, `/oauth/*`, `/motion-api/tokens*`)
  // -------------------------------------------------------------------------

  app.route(
    '/',
    createAuthRoutes({
      ...authDeps,
      cloudTracking,
      ...(newApiProvisioner
        ? {
            onWorkspaceAuthenticated: (info) => {
              void newApiProvisioner.provisionWorkspace(info).catch((err) => {
                logger.warn('Eager New API workspace provisioning failed; will retry on first model call', {
                  workspaceId: info.workspaceId,
                  error: err,
                });
              });
            },
          }
        : {}),
    }),
  );

  // -------------------------------------------------------------------------
  // 3. Streamable HTTP MCP (`/mcp` — Strict Bearer-Only Auth + 10 MiB Limit)
  // -------------------------------------------------------------------------

  const mcpSessionStore = deps.mcpSessionStore ?? new InMemoryMcpSessionStore();
  app.route(
    '/',
    createMcpHttpRoutes({
      config,
      auth: authDeps,
      dispatcher: mcpDispatcher,
      sessionStore: mcpSessionStore,
      eventBus,
      rateLimiter: deps.rateLimiter,
    }),
  );

  // -------------------------------------------------------------------------
  // 4. Static Design System, Studio Assets, MCP UI & Read-Only Vendor GSAP
  // -------------------------------------------------------------------------

  const allowSourcemaps = config.NODE_ENV !== 'production';
  const browserObservabilityConfig = buildBrowserObservabilityConfig({
    dsn: config.SENTRY_WEB_DSN,
    environment: config.SENTRY_ENVIRONMENT ?? config.NODE_ENV,
    release: config.SENTRY_RELEASE ?? `openmotion@${VERSION}`,
    tracesSampleRate: config.SENTRY_TRACES_SAMPLE_RATE,
    previewOrigin: previewHostIsolationEnabled && previewOriginUrl ? previewOriginUrl.origin : null,
    appVersion: VERSION,
    deploymentMode: 'cloud-container',
  });

  const handleStaticPath = async (c: Context) => {
    const response = await serveStaticAsset(
      new URL(c.req.url).pathname,
      runtimeRoot,
      c.req.method === 'HEAD',
      { allowSourcemaps, ifNoneMatch: c.req.header('if-none-match') },
    );
    if (response) return response;
    return c.notFound();
  };

  app.get('/design-system', handleStaticPath);
  app.get('/design-system/*', handleStaticPath);
  app.get('/web/design-system/*', handleStaticPath);
  app.get('/favicon.svg', handleStaticPath);
  app.get('/editor-assets/*', handleStaticPath);
  app.get('/guide-assets/*', handleStaticPath);
  app.get('/web/catalog/*', handleStaticPath);
  app.get('/web/inline-video.html', handleStaticPath);
  app.get('/web/inline-video.css', handleStaticPath);
  app.get('/web/inline-video.js', handleStaticPath);
  app.get('/web/inline-video-notices.txt', handleStaticPath);
  app.get('/web/final-video-component.js', handleStaticPath);
  app.get('/mcp-ui/template-recommendations/*', handleStaticPath);

  // Public cloud install guide (`/install.md`) and stateless onboarding endpoints (`/api/onboarding/*`).
  app.route('/', createOnboardingRoutes({ config, runtimeRoot }));

  // -------------------------------------------------------------------------
  // 5. Template Catalog Routes (Mounted at BOTH `/api` and `/motion-api`)
  //    Read-only catalog discovery is public; clone/open require authenticated workspace.
  // -------------------------------------------------------------------------

  app.use('/api/templates/:id/clone', authWithWelcome);
  app.use('/api/templates/:id/open', authWithWelcome);
  app.use('/motion-api/templates/:id/clone', authWithWelcome);
  app.use('/motion-api/templates/:id/open', authWithWelcome);

  app.route('/api', createCatalogRoutes({ catalog, logger, basePath: '' }));
  app.route('/motion-api', createCatalogRoutes({ catalog, logger, basePath: '' }));

  // -------------------------------------------------------------------------
  // 5b. Public Read-Only Game Catalog & Official Kits (Guest-Accessible, Zero 401/500)
  //     Mounted at BOTH `/api/games` and `/motion-api/games`. Mutating requests fall
  //     through to Section 8 (`501 FEATURE_DEFERRED_P2`).
  // -------------------------------------------------------------------------

  const gameCatalogRoutes = createGameCatalogRoutes({ gameCatalog, logger });
  app.route('/api/games', gameCatalogRoutes);
  app.route('/motion-api/games', gameCatalogRoutes);

  // -------------------------------------------------------------------------
  // 6. Authenticated Cloud Integration, Runtime, Connect & Telemetry Endpoints
  // -------------------------------------------------------------------------

  const buildIntegrationPayload = (auth?: AuthContext) =>
    buildCloudIntegrationInfo({
      publicOrigin: config.APP_PUBLIC_ORIGIN,
      gamePlayOrigin: config.GAME_PLAY_PUBLIC_ORIGIN,
      version: VERSION,
      ...(auth ? { workspaceId: auth.workspaceId } : {}),
      authMode: config.AUTH_MODE,
      oauth2Enabled: true,
      patEnabled: true,
      authorizationServerUrl: oauth21.issuer,
      resourceMetadataUrl: oauth21.resourceMetadataUrl,
      tools: cloudPhase1Tools(config.APP_PUBLIC_ORIGIN).map(tool => ({ name: tool.name, description: tool.description })),
    });

  app.get('/motion-api/integration', authWithWelcome, (c) => {
    return c.json(buildIntegrationPayload(getAuthContext(c)));
  });
  app.get('/api/integration', authWithWelcome, (c) => {
    return c.json(buildIntegrationPayload(getAuthContext(c)));
  });
  // Public read-only cloud MCP discovery (no workspaceId or private user data) so guests on
  // `/mcp-setup` still receive the deployment's Streamable HTTP endpoint and `/install.md` guide.
  app.get('/connect/integration', (c) => {
    return c.json(buildIntegrationPayload(), 200, {
      'Cache-Control': 'public, max-age=60',
    });
  });

  app.get('/connect/config', (c) => {
    const info = buildIntegrationPayload();
    const host = integrationHost(c.req.query('host') ?? null);
    const configFile = integrationConfig(info, host);
    return new Response(configFile.text, {
      status: 200,
      headers: {
        'Content-Type': configFile.contentType,
        'Content-Disposition': `attachment; filename="${configFile.filename}"`,
        'Cache-Control': 'public, max-age=60',
      },
    });
  });

  // Backwards-compatible `/connect/guide` entry:
  // - Browser HTML navigation redirects to the interactive `/mcp-setup` page.
  // - Agent / CLI / non-HTML requests receive the public origin-bound `/install.md` guide directly
  //   without requiring authentication so legacy handoff links still install cleanly.
  app.get('/connect/guide', async (c) => {
    const accept = (c.req.header('accept') ?? '').toLowerCase();
    const prefersHtml =
      accept.includes('text/html') &&
      !accept.includes('text/markdown') &&
      !accept.includes('text/plain');
    if (prefersHtml) {
      const rawHost = c.req.query('host');
      const target = rawHost
        ? `/mcp-setup?host=${encodeURIComponent(integrationHost(rawHost))}`
        : '/mcp-setup';
      c.header('Vary', 'Accept');
      c.header('Cache-Control', 'no-store');
      return c.redirect(target, 302);
    }
    const markdown = await renderCloudInstallGuide({
      runtimeRoot,
      publicOrigin: config.APP_PUBLIC_ORIGIN,
    });
    return new Response(markdown, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Cache-Control': 'public, max-age=60',
        Vary: 'Accept',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.get('/motion-api/runtime', authMiddleware, (c) => {
    return c.json({
      ready: true,
      managed: false,
      mode: 'cloud-container',
      capabilities: { media: true, export: true },
    });
  });

  const localTrackingHits = new Map<string, { count: number; resetAt: number }>();
  const TRACKING_RATE_LIMIT_PER_MIN = 60;
  const TRACKING_GLOBAL_LIMIT_PER_MIN = 1200;
  const consumeLocalWindow = (key: string, limit: number): boolean => {
    const now = Date.now();
    if (localTrackingHits.size > 4096) {
      for (const [k, v] of localTrackingHits) {
        if (now >= v.resetAt) localTrackingHits.delete(k);
      }
      if (localTrackingHits.size > 4096) localTrackingHits.clear();
    }
    const entry = localTrackingHits.get(key);
    if (!entry || now >= entry.resetAt) {
      localTrackingHits.set(key, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (entry.count >= limit) return false;
    entry.count += 1;
    return true;
  };
  const checkTrackingRateLimit = async (rawIp: string): Promise<boolean> => {
    const ip = rawIp.trim() || 'unknown';
    const ipHash = createHash('sha256').update(ip).digest('hex').slice(0, 24);
    if (deps.rateLimiter) {
      try {
        const [perIp, globalBudget] = await Promise.all([
          deps.rateLimiter.consume(`tracking:${ipHash}`, TRACKING_RATE_LIMIT_PER_MIN, 60_000),
          deps.rateLimiter.consume('tracking:global', TRACKING_GLOBAL_LIMIT_PER_MIN, 60_000),
        ]);
        return perIp.allowed && globalBudget.allowed;
      } catch {
        // Fall through to process-local bounded counter if Redis is briefly unavailable.
      }
    }
    return consumeLocalWindow(ipHash, TRACKING_RATE_LIMIT_PER_MIN) && consumeLocalWindow('__global__', TRACKING_GLOBAL_LIMIT_PER_MIN);
  };

  app.get('/motion-api/tracking', (c) => {
    return c.json(cloudTracking.browserConfig());
  });
  app.post('/motion-api/tracking', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const contentType = (c.req.header('content-type') ?? '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return c.json({ error: 'Content-Type must be application/json' }, 415);
    }
    const secFetchSite = (c.req.header('sec-fetch-site') ?? '').trim().toLowerCase();
    if (secFetchSite !== 'same-origin') {
      return c.json({ error: 'Same-origin browser fetch required' }, 403);
    }
    const originHeader = c.req.header('origin');
    if (originHeader) {
      const requestOrigin = new URL(c.req.url).origin;
      const expectedOrigin = config.APP_PUBLIC_ORIGIN ? new URL(config.APP_PUBLIC_ORIGIN).origin : requestOrigin;
      if (originHeader !== expectedOrigin && originHeader !== requestOrigin) {
        return c.json({ error: 'Cross-origin tracking rejected' }, 403);
      }
    }
    const resolveClientIp = (): string => {
      if (config.TRUST_PROXY_HOPS > 0) {
        const forwarded = c.req.header('x-forwarded-for');
        if (forwarded) {
          const hops = forwarded
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean);
          if (hops.length > 0) {
            return hops[Math.max(0, hops.length - config.TRUST_PROXY_HOPS)] ?? 'local';
          }
        }
        const realIp = c.req.header('x-real-ip')?.trim();
        if (realIp) return realIp;
      }
      return 'local';
    };
    if (!(await checkTrackingRateLimit(resolveClientIp()))) {
      return c.json({ error: 'Too many tracking requests' }, 429);
    }
    if (!cloudTracking.isPosthogEnabled()) {
      return c.json({ ok: true, accepted: false }, 202);
    }
    const body = await c.req.json().catch(() => null);
    const optionalAuth = await resolveOptionalTrackingAuth(authDeps, c.req.raw);
    const rawDeviceId =
      (body && typeof body === 'object' && !Array.isArray(body)
        ? (body as { device_id?: unknown }).device_id
        : undefined) ?? c.req.header('x-openmotion-device-id');
    const browserClient = parseBrowserClientHeaders(
      c.req.header('user-agent'),
      c.req.header('accept-language'),
    );
    const acceptedCount = cloudTracking.acceptBrowserBatch(body, {
      userId: optionalAuth ? (optionalAuth.appUserId ?? optionalAuth.userId) : null,
      deviceId: typeof rawDeviceId === 'string' ? rawDeviceId : null,
      ...browserClient,
    });
    return c.json({ ok: true, accepted: acceptedCount > 0, acceptedCount }, 202);
  });
  const trackingPreferencesPayload = () => {
    const enabled = cloudTracking.isEnabled();
    return {
      enabled,
      preference: enabled,
      locked: true,
      reason: enabled ? ('deployment' as const) : ('environment' as const),
    };
  };
  app.get('/motion-api/tracking/preferences', authMiddleware, (c) => {
    return c.json(trackingPreferencesPayload());
  });
  app.put('/motion-api/tracking/preferences', authMiddleware, (c) => {
    return c.json(trackingPreferencesPayload());
  });
  app.post('/motion-api/tracking/preferences', authMiddleware, (c) => {
    return c.json(trackingPreferencesPayload());
  });
  app.post('/motion-api/diagnostics', authMiddleware, (c) => {
    return c.json({ ok: true, mode: 'cloud-container', version: VERSION });
  });
  app.post('/motion-api/diagnostics/events', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const secFetchSite = (c.req.header('sec-fetch-site') ?? '').trim().toLowerCase();
    if (secFetchSite !== 'same-origin') {
      const optionalAuth = await resolveOptionalTrackingAuth(authDeps, c.req.raw);
      if (!optionalAuth) {
        return c.json({ error: 'Authentication required' }, 401);
      }
    }
    return c.json({ ok: true }, 202);
  });

  // POST /motion-api/phase1/call — Studio bridge delegating directly to the canonical MCP tool dispatcher.
  app.post('/motion-api/phase1/call', authWithWelcome, async (c) => {
    const auth = getAuthContext(c);
    let body: { name?: unknown; arguments?: unknown };
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Body must be a JSON object');
      }
      body = parsed as { name?: unknown; arguments?: unknown };
    } catch {
      throw new CloudError('INVALID_ARGUMENT', 'Request body must be a JSON object with name and optional arguments', {
        status: 400,
        applied: false,
      });
    }

    if (typeof body.name !== 'string' || !body.name.trim()) {
      throw new CloudError('INVALID_ARGUMENT', 'Tool name is required', { status: 400, applied: false });
    }

    const result = await mcpDispatcher.dispatch(body.name, body.arguments ?? {}, {
      auth,
      supportsMcpAppsUi: false,
      skipMcpToolTracking: true,
    });

    const firstContent = result.content?.[0];
    const firstText = firstContent?.type === 'text' ? firstContent.text : undefined;

    if (result.isError) {
      const structuredError = (result.structuredContent as { error?: Record<string, unknown> } | undefined)?.error;
      const rawStatus = typeof structuredError?.status === 'number' ? structuredError.status : 400;
      const status = (rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 400) as ContentfulStatusCode;
      const code = typeof structuredError?.code === 'string' ? structuredError.code : 'TOOL_FAILED';
      const message =
        typeof structuredError?.message === 'string'
          ? structuredError.message
          : firstText || 'Tool execution failed';
      return c.json(
        {
          code,
          error: message,
          message,
          applied: structuredError?.applied ?? false,
          ...(structuredError?.details ? { details: structuredError.details } : {}),
        },
        status,
      );
    }

    if (result.structuredContent !== undefined) {
      return c.json(result.structuredContent, 200);
    }
    if (typeof firstText === 'string' && firstText.trim()) {
      try {
        return c.json(JSON.parse(firstText), 200);
      } catch {
        return c.json({ ok: true, text: firstText }, 200);
      }
    }
    return c.json({ ok: true }, 200);
  });

  // GET /motion-api/generations & POST /motion-api/generations/:id/cancel — Studio media generation polling/cancel aliases.
  app.get('/motion-api/generations', authWithWelcome, async (c) => {
    const auth = getAuthContext(c);
    if (!hasScope(auth, 'assets:read')) {
      throw new CloudError('INSUFFICIENT_SCOPE', 'Missing required scope: assets:read', {
        status: 403,
        applied: false,
      });
    }
    const projectId = c.req.query('projectId') || undefined;
    const limitRaw = c.req.query('limit');
    const offsetRaw = c.req.query('offset');
    const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : undefined;
    const offset = offsetRaw !== undefined ? Number.parseInt(offsetRaw, 10) : undefined;
    const list = await mediaJobs.listJobs(auth, {
      projectId,
      limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
      offset: offset !== undefined && Number.isFinite(offset) ? offset : undefined,
    });
    return c.json(list, 200);
  });

  app.post('/motion-api/generations/:id/cancel', authWithWelcome, async (c) => {
    const auth = getAuthContext(c);
    if (!hasScope(auth, 'media:generate')) {
      throw new CloudError('INSUFFICIENT_SCOPE', 'Missing required scope: media:generate', {
        status: 403,
        applied: false,
      });
    }
    if (!hasMinRole(auth, 'editor')) {
      throw new CloudError('FORBIDDEN', 'Workspace editor role or higher is required', {
        status: 403,
        applied: false,
      });
    }
    const jobId = c.req.param('id') ?? '';
    const result = await mediaJobs.cancelJob(auth, jobId);
    return c.json(result, 200);
  });

  // -------------------------------------------------------------------------
  // 7. Authenticated Product Routes (`/motion-api/*`)
  // -------------------------------------------------------------------------

  // Note: In Hono, `/prefix/*` matches both `/prefix` and `/prefix/...`, so register once per prefix.
  app.use('/motion-api/projects/*', authWithWelcome);
  app.use('/motion-api/project/*', authWithWelcome);
  app.use('/motion-api/preview/*', authWithWelcome);
  app.use('/motion-api/sessions/*', authWithWelcome);
  app.use('/motion-api/project-archives/*', authWithWelcome);
  app.use('/motion-api/assets/*', authWithWelcome);
  app.use('/motion-api/exports/*', authWithWelcome);
  app.use('/motion-api/render/*', authWithWelcome);
  app.use('/motion-api/models/*', async (c, next) => {
    const isPublicCatalogRead =
      c.req.method === 'GET' &&
      (c.req.path === '/motion-api/models/catalog' ||
        c.req.path === '/motion-api/models/status');
    if (isPublicCatalogRead && config.AUTH_MODE === 'oidc') {
      const hasAuthHeader = c.req.header('authorization') !== undefined;
      const cookieHeader = c.req.header('cookie') ?? '';
      const hasSessionCookie = /(?:^|;\s*)om_session=/.test(cookieHeader);
      if (!hasAuthHeader && !hasSessionCookie) {
        return next();
      }
    }
    return authWithWelcome(c, next);
  });
  app.use('/motion-api/account/*', authWithWelcome);
  app.use('/motion-api/local-agent/*', authWithWelcome);
  app.use('/motion-api/billing/*', authWithWelcome);
  app.use('/motion-api/agent-bridge/*', authWithWelcome);
  app.use('/motion-api/memories/*', authWithWelcome);

  app.route(
    '/',
    createProjectsRouter({
      workspace,
      files,
      history,
      assetNames,
      workRounds,
      archives,
      catalog,
      exports: exportsService,
      authStore,
      cloudTracking,
    }),
  );
  app.route('/', createSessionsRouter({ workspace, catalog, exports: exportsService, cloudTracking }));
  app.route('/', createArchivesRouter({ archives }));
  app.route('/motion-api/assets', createAssetRoutes({ assetService: assets }));
  app.route('/motion-api', createExportRoutes({ exportService: exportsService }));
  app.route(
    '/motion-api/models',
    createModelRoutes({ gateway, authStore, mediaJobs, consoleUrl: config.OPENDESIGN_CONSOLE_URL }),
  );
  app.route('/motion-api/billing', createBillingRoutes({ billing }));
  app.route(
    '/motion-api/account',
    createAccountRoutes({
      config,
      authStore,
      gateway,
      cache: authCache,
      upgradeHandoffEnabled: Boolean(
        config.AUTH_MODE === 'oidc' && authDeps.amrIdentity?.isOneTapConfigured(),
      ),
    }),
  );
  app.route('/motion-api/local-agent', createLocalAgentRoutes({ runner: localAgentRunner }));
  app.route('/motion-api/agent-bridge', createAgentBridgeRoutes({ runner: localAgentRunner }));
  app.route('/motion-api/memories', createMemoryRoutes({ memoryService: memory }));

  // -------------------------------------------------------------------------
  // 8. Explicit P2 Deferred Routes (`501 FEATURE_DEFERRED_P2`)
  //    Static read-only Brand Kit catalog JSON/SVG remains accessible with zero disk writes.
  // -------------------------------------------------------------------------

  const sendDeferredP2 = (feature: string) => (c: Context) => {
    return c.json(featureDeferredP2(feature).toJSON(), 501);
  };

  app.all('/motion-api/design', authMiddleware, sendDeferredP2('design_studio'));
  app.all('/motion-api/design/*', authMiddleware, sendDeferredP2('design_studio'));
  app.all('/motion-api/games', authMiddleware, sendDeferredP2('game_studio'));
  app.all('/motion-api/games/*', authMiddleware, sendDeferredP2('game_studio'));
  app.all('/motion-api/scenarios', authMiddleware, sendDeferredP2('scenario_workflows'));
  app.all('/motion-api/scenarios/*', authMiddleware, sendDeferredP2('scenario_workflows'));

  app.get('/motion-api/brand-kits/catalog', async (c) => {
    try {
      const brandCatalog = await readBrandCatalog();
      return c.json(brandCatalog, 200);
    } catch {
      return c.json({ schemaVersion: 1, repository: '', revision: '', entries: [] }, 200);
    }
  });

  app.get('/motion-api/brand-kits/catalog/assets/gsap.min.js', async (c) => {
    const bytes = await readGsapFile(runtimeRoot, 'gsap.min.js');
    if (!bytes) return c.notFound();
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=86400, immutable',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.get('/motion-api/brand-kits/catalog/:id/:asset', async (c) => {
    const id = c.req.param('id');
    const asset = c.req.param('asset');
    if (asset === 'import') {
      return c.json(featureDeferredP2('brand_kit_website_capture').toJSON(), 501);
    }
    try {
      const entry = await catalogEntry(id);
      if (asset === 'style-cover.svg' || asset === 'cover') {
        return new Response(catalogStyleCover(entry), {
          status: 200,
          headers: {
            'Content-Type': 'image/svg+xml',
            'Cache-Control': 'public, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "sandbox; default-src 'none'",
          },
        });
      }
      if (asset === 'poster.svg') {
        return new Response(catalogPoster(entry), {
          status: 200,
          headers: {
            'Content-Type': 'image/svg+xml',
            'Cache-Control': 'public, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "sandbox; default-src 'none'",
          },
        });
      }
      if (asset === 'showcase') {
        const nonce = randomUUID().replace(/-/g, '');
        return new Response(catalogShowcase(entry, c.req.query('detail') === '1', nonce), {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`,
          },
        });
      }
      return c.notFound();
    } catch {
      return c.notFound();
    }
  });

  app.all('/motion-api/brand-kits', authMiddleware, sendDeferredP2('brand_kit_website_capture'));
  app.all('/motion-api/brand-kits/*', authMiddleware, sendDeferredP2('brand_kit_website_capture'));

  const handleTranscriptsRoute = sendDeferredP2('transcription');
  app.all('/motion-api/transcripts', authMiddleware, handleTranscriptsRoute);
  app.all('/motion-api/transcripts/*', authMiddleware, handleTranscriptsRoute);
  app.all('/motion-api/projects/:id/transcripts', authMiddleware, handleTranscriptsRoute);
  app.all('/motion-api/projects/:id/transcripts/*', authMiddleware, handleTranscriptsRoute);

  app.all('/motion-api/review-comments', authMiddleware, sendDeferredP2('review_comments'));
  app.all('/motion-api/review-comments/*', authMiddleware, sendDeferredP2('review_comments'));
  app.all('/motion-api/projects/:id/review-comments', authMiddleware, sendDeferredP2('review_comments'));
  app.all('/motion-api/projects/:id/review-comments/*', authMiddleware, sendDeferredP2('review_comments'));

  // -------------------------------------------------------------------------
  // 9. Diskless Studio Hono Router (`src/studio/index.ts`)
  //    Authenticated for tenant/project/render/font/event/env endpoints;
  //    `/api/runtime.js`, `/api/vendor/*`, `/__hyperframes_config` remain readable.
  // -------------------------------------------------------------------------

  app.use('/api/projects/*', authWithWelcome);
  if (previewHostIsolationEnabled && previewOriginUrl) {
    app.use('/api/projects/:id/*', async (c, next) => {
      if (previewHostRequests.has(c.req.raw) || (c.req.method !== 'GET' && c.req.method !== 'HEAD')) {
        return next();
      }

      // HTML/SVG and historical blobs remain readable for the editor. If a
      // browser navigates to raw file content, it gets an inert, opaque document.
      c.header('Content-Security-Policy', "sandbox; script-src 'none'; form-action 'none'");
      c.header('X-Content-Type-Options', 'nosniff');
      const source = new URL(c.req.url);
      const isPreviewDocument = /^\/api\/projects\/[^/]+\/preview(?:\/?|\/comp\/.*)$/.test(source.pathname);
      if (!isPreviewDocument || c.req.header('sec-fetch-mode') !== 'navigate') return next();

      // A preview iframe on a sibling host must never mint a token by framing
      // the main host with the user's same-site session cookie.
      const site = c.req.header('sec-fetch-site');
      if (site !== 'same-origin' && site !== 'none') {
        return c.json({ error: 'Open this preview from Studio.' }, 403);
      }
      const auth = getAuthContext(c);
      if (!hasScope(auth, 'projects:read')) return c.json({ error: 'Project read access required.' }, 403);
      const projectId = c.req.param('id');
      await workspace.getProject(auth, projectId, { allowTrashed: true });
      const signed = signPreviewToken({
        workspaceId: auth.workspaceId, projectId, ttlSec: config.PREVIEW_TOKEN_TTL_SEC,
      }, previewTokenSecret);
      const target = new URL(source.pathname + source.search, previewOriginUrl.origin);
      target.searchParams.set(PREVIEW_TOKEN_QUERY_PARAM, signed.token);
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      return c.redirect(target.href, 302);
    });
  }
  app.use('/api/render/*', authWithWelcome);
  app.use('/api/media-jobs/*', authWithWelcome);
  app.use('/api/fonts/*', fontsAuthMiddleware);
  app.use('/api/events', authWithWelcome);
  app.use('/api/environment/ffmpeg', authMiddleware);
  app.use('/api/open-in-desktop', authMiddleware);
  app.use('/api/assets/global', authMiddleware);
  app.use('/api/registry/blocks', authMiddleware);

  // POST /api/projects/:id/preview-token — Mint short-lived project-scoped HS256 token on the main origin
  // so Studio / clients can open cookie-less isolated preview URLs on PREVIEW_PUBLIC_ORIGIN (c5).
  app.post('/api/projects/:id/preview-token', async (c) => {
    const auth = getAuthContext(c);
    if (!hasScope(auth, 'projects:read')) {
      throw new CloudError('INSUFFICIENT_SCOPE', 'Missing required scope: projects:read', {
        status: 403,
        applied: false,
      });
    }
    const projectId = c.req.param('id') ?? '';
    await workspace.getProject(auth, projectId, { allowTrashed: true });

    const body = await c.req.text();
    let requested: unknown;
    if (body) {
      try {
        requested = JSON.parse(body)?.assetLease;
      } catch {
        return c.json({ error: 'Invalid preview token request.' }, 400);
      }
    }
    let assetLease: string | undefined;
    if (requested === true || isAssetLease(requested)) {
      assetLease = await renewAssetLease(authCache, auth.workspaceId, projectId, requested, config.PREVIEW_TOKEN_TTL_SEC);
    } else if (requested !== undefined) {
      return c.json({ error: 'Invalid preview asset lease.' }, 400);
    }
    const signed = signPreviewToken(
      {
        workspaceId: auth.workspaceId,
        assetLease,
        projectId,
        ttlSec: config.PREVIEW_TOKEN_TTL_SEC,
      },
      previewTokenSecret,
    );
    const previewOrigin = previewOriginUrl ? previewOriginUrl.origin : null;
    const targetOrigin = previewOrigin ?? appOriginUrl.origin;
    const previewUrl = `${targetOrigin}/api/projects/${encodeURIComponent(projectId)}/preview?${PREVIEW_TOKEN_QUERY_PARAM}=${encodeURIComponent(signed.token)}`;

    c.header('Cache-Control', 'no-store');
    return c.json(
      {
        token: signed.token,
        expiresAt: signed.expiresAt,
        ...(assetLease && { assetLease }),
        previewOrigin,
        previewUrl,
      },
      200,
    );
  });

  const detectedFontsDir =
    deps.fontsDir ?? (existsSync('/app/fonts') ? '/app/fonts' : undefined);

  const studioDeps: DisklessStudioDeps & { readonly previewOrigin: string | null } = {
    db,
    storage,
    hotTextCache: deps.hotTextCache,
    eventBus,
    queues,
    workspace,
    files,
    history,
    assetNames,
    workRounds,
    cloudTracking,
    fontsDir: detectedFontsDir,
    runtimeRoot,
    studioVersion: VERSION,
    previewOrigin: previewOriginUrl ? previewOriginUrl.origin : null,
    studioOrigin: appOriginUrl.origin,
  };
  const studioApp = createDisklessStudioApp(studioDeps);
  app.route('/', studioApp);

  // -------------------------------------------------------------------------
  // 10. Built Studio SPA Static Assets & `index.html` Fallback (Non-API Routes)
  // -------------------------------------------------------------------------

  const isReservedApiPrefix = (pathname: string): boolean =>
    pathname === '/mcp' ||
    pathname.startsWith('/api/') ||
    pathname === '/api' ||
    pathname.startsWith('/motion-api/') ||
    pathname === '/motion-api' ||
    pathname.startsWith('/auth/') ||
    pathname.startsWith('/oauth/') ||
    pathname.startsWith('/.well-known/') ||
    pathname === '/__hyperframes_config';

  // Legacy `/game` shortcut redirects cleanly to `/studios/game` while preserving subpath and query string.
  const redirectLegacyGameRoute = (c: Context) => {
    const requestUrl = new URL(c.req.url);
    const tail = requestUrl.pathname.slice('/game'.length);
    const targetPath = `/studios/game${tail}${requestUrl.search}`;
    c.header('Cache-Control', 'public, max-age=300');
    return c.redirect(targetPath, 301);
  };
  app.get('/game', redirectLegacyGameRoute);
  app.get('/game/*', redirectLegacyGameRoute);

  app.get('*', async (c) => {
    const requestUrl = new URL(c.req.url);
    const pathname = requestUrl.pathname;
    if (isReservedApiPrefix(pathname)) {
      return c.json({ code: 'NOT_FOUND', error: `Route not found: ${pathname}` }, 404);
    }

    const headOnly = c.req.method === 'HEAD';
    const studioBuildDir = path.join(runtimeRoot, 'studio/build');

    // Attempt exact static file under studio/build first (e.g. /assets/*, /manifest.json).
    if (pathname !== '/' && pathname !== '/index.html' && path.extname(pathname)) {
      if (!allowSourcemaps && pathname.toLowerCase().endsWith('.map')) {
        return c.notFound();
      }
      const resolved = resolveSafeSubpath(studioBuildDir, pathname);
      if (resolved) {
        const asset = await readStaticResponse(resolved, {
          cacheControl: 'public, max-age=3600',
          headOnly,
        });
        if (asset) return asset;
      }
      return c.notFound();
    }

    const notFoundRoute = isNotFoundSpaPath(pathname, requestUrl.search);

    // SPA index.html fallback for client-side routes, with runtime observability config injected when enabled.
    // Unknown routes still serve the Studio shell so the browser renders the dedicated 404 page,
    // while returning an authentic HTTP 404 status code.
    try {
      const rawHtml = await readFile(path.join(studioBuildDir, 'index.html'), 'utf8');
      const renderedHtml = injectTrackingRuntimeConfigIntoHtml(
        injectRuntimeConfigIntoHtml(rawHtml, browserObservabilityConfig),
        cloudTracking.browserConfig(),
      );
      const preconnectHints = [
        '<link rel="preconnect" href="https://r.open-design.ai" crossorigin>',
        ...(previewHostIsolationEnabled && previewOriginUrl
          ? [`<link rel="preconnect" href="${previewOriginUrl.origin}" crossorigin>`]
          : []),
        ...(gamePlayOriginUrl
          ? [`<link rel="preconnect" href="${gamePlayOriginUrl.origin}" crossorigin>`]
          : []),
      ].join('');
      const previewOriginMeta = previewHostIsolationEnabled && previewOriginUrl
        ? `<meta name="openmotion-preview-origin" content="${previewOriginUrl.origin}">`
        : '';
      const gamePlayOriginMeta = gamePlayOriginUrl
        ? `<meta name="openmotion-game-play-origin" content="${gamePlayOriginUrl.origin}">`
        : '';
      const escapeMetaAttr = (value: string) =>
        value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      const consoleUrlMeta = `<meta name="openmotion-console-url" content="${escapeMetaAttr(config.OPENDESIGN_CONSOLE_URL)}">`;
      const pricingUrlMeta = config.OPENDESIGN_PRICING_URL
        ? `<meta name="openmotion-pricing-url" content="${escapeMetaAttr(config.OPENDESIGN_PRICING_URL)}">`
        : '';
      // Only a direct, explicit project open needs the editor inventory and root source.
      // The normal authenticated GETs consume these navigation-scoped browser preloads.
      const projectId = editorProjectIdFromPath(pathname) ?? requestUrl.searchParams.get('project');
      const sessionId = requestUrl.searchParams.get('session');
      const projectHints = isEditorSpaPath(pathname, requestUrl.search) && isUuid(projectId)
        && (!sessionId || isUuid(sessionId)) && requestUrl.searchParams.get('templates') !== '1'
        ? `<link rel="preload" as="fetch" crossorigin data-editor-bootstrap href="/api/projects/${projectId}?view=editor" fetchpriority="high"><link rel="preload" as="fetch" crossorigin data-editor-bootstrap href="${projectSourceReadUrl(projectId, 'index.html')}">`
        : '';
      const studioHtml = renderedHtml.replace('</head>',
        `${preconnectHints}${projectHints}<meta name="openmotion-runtime" content="cloud-diskless" data-editor-open="1" data-file-source="query"><meta name="openmotion-oidc-silent-signin" content="${amrIdentity ? 'enabled' : 'disabled'}">${previewOriginMeta}${gamePlayOriginMeta}${consoleUrlMeta}${pricingUrlMeta}</head>`);
      const bytes = Buffer.from(studioHtml, 'utf8');
      const etag = `"sha256:${createHash('sha256').update(bytes).digest('hex')}"`;
      const originAgentClusterHeaders: Record<string, string> = previewHostIsolationEnabled
        ? { 'Origin-Agent-Cluster': '?1' }
        : {};
      const documentSecurityHeaders = buildStudioDocumentSecurityHeaders({
        previewOrigin: previewHostIsolationEnabled && previewOriginUrl ? previewOriginUrl.origin : null,
        gamePlayOrigin: gamePlayOriginUrl ? gamePlayOriginUrl.origin : null,
        storagePublicOrigin: normalizeCspOrigin(config.S3_PUBLIC_ENDPOINT ?? config.S3_ENDPOINT),
      });
      if (!notFoundRoute && c.req.header('if-none-match')?.trim() === etag) {
        return new Response(null, {
          status: 304,
          headers: {
            ...documentSecurityHeaders,
            ETag: etag,
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
            ...originAgentClusterHeaders,
          },
        });
      }
      return new Response(headOnly ? null : bytes, {
        status: notFoundRoute ? 404 : 200,
        headers: {
          ...documentSecurityHeaders,
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(bytes.byteLength),
          ...(notFoundRoute ? { 'Cache-Control': 'no-store' } : { ETag: etag, 'Cache-Control': 'no-cache' }),
          'X-Content-Type-Options': 'nosniff',
          ...originAgentClusterHeaders,
        },
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    if (notFoundRoute) {
      return new Response('Page not found.', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    return new Response('OpenMotion Studio has not been built yet. Run npm run build:studio.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  });

  return { app, services, cloudTracking };
}

// ---------------------------------------------------------------------------
// Production / Dev Runtime Server Bootstrap & Graceful Shutdown
// ---------------------------------------------------------------------------

export interface StartApiServerOptions {
  readonly config?: AppConfig;
  readonly logger?: Logger;
  readonly installSignals?: boolean;
  readonly onShutdownComplete?: (clean: boolean) => void;
}

export async function startApiServer(options: StartApiServerOptions = {}): Promise<ApiServerHandle> {
  const config = options.config ?? getConfig();
  const logger =
    options.logger ??
    createLogger({ level: config.LOG_LEVEL, bindings: { service: 'api', role: config.WORKER_ROLE } });

  const shutdown = new ShutdownCoordinator({ logger, timeoutMs: 30_000 });

  const dbHandle: DbHandle = createDbHandle({
    connectionString: config.DATABASE_URL,
    max: config.PG_POOL_MAX,
  });
  shutdown.register('postgres', () => dbHandle.close());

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
    publicOrigin: config.APP_PUBLIC_ORIGIN,
  });
  shutdown.register('storage', () => {
    storage.close();
  });

  const redisCmd: Redis = createRedisClient(config.REDIS_URL, 'command');
  shutdown.register('redis-cmd', async () => {
    await redisCmd.quit();
  });

  const redisCache: Redis =
    config.REDIS_CACHE_URL && config.REDIS_CACHE_URL !== config.REDIS_URL
      ? createRedisClient(config.REDIS_CACHE_URL, 'command')
      : redisCmd;
  if (redisCache !== redisCmd) {
    shutdown.register('redis-cache', async () => {
      await redisCache.quit();
    });
  }

  const eventBus = new RedisEventBus(config.REDIS_URL);
  shutdown.register('redis-event-bus', () => eventBus.close());

  const queues = new QueueService(config.REDIS_URL);
  shutdown.register('bullmq-queues', () => queues.close());

  const hotTextCache = new HotTextCache(redisCache, config.REDIS_CACHE_TTL_SEC);
  const catalogFilmstripBakeState = new RedisCatalogFilmstripBakeState(redisCmd);
  const rateLimiter = new RateLimiter(redisCmd);
  const authStore = createPgAuthStore(dbHandle.db);
  const authCache = createRedisAuthCache(redisCmd);
  const mcpSessionStore = new RedisMcpSessionStore(redisCmd);

  const { app, services, cloudTracking } = createApiApp({
    config,
    db: dbHandle.db,
    storage,
    queues,
    eventBus,
    hotTextCache,
    catalogFilmstripBakeState,
    rateLimiter,
    authStore,
    authCache,
    mcpSessionStore,
    logger,
    checkDbHealth: () => dbHandle.checkHealth(),
    checkRedisHealth: async () => (await redisCmd.ping()) === 'PONG',
  });
  shutdown.register('cloud-tracking', () => cloudTracking.shutdown({ timeoutMs: 3000 }));
  shutdown.register('local-agent-runner', () => {
    services.localAgentRunner.abortAll();
  });

  // In AUTH_MODE=dev, eagerly provision the dev tenant & welcome project (non-fatal if catalog isn't synced yet).
  if (config.AUTH_MODE === 'dev') {
    try {
      const provisionDev = createDevTenantProvisioner(authStore, config);
      const devAuth = await provisionDev();
      await services.welcomeBootstrap.ensureWelcomeProject(devAuth).catch((error) => {
        logger.warn('Startup dev welcome bootstrap skipped', { error });
      });
    } catch (error) {
      if (isCloudError(error) && error.code === 'FORBIDDEN') throw error;
      logger.warn('Startup dev tenant pre-provisioning skipped', { error });
    }
  }

  const server = await new Promise<ServerType>((resolve, reject) => {
    let resolved = false;
    const instance = serve(
      {
        fetch: app.fetch,
        hostname: config.BIND_HOST,
        port: config.PORT,
      },
      () => {
        resolved = true;
        resolve(instance);
      },
    );
    instance.once('error', (error) => {
      if (!resolved) reject(error);
    });
  });

  shutdown.register('http-server', async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  // Periodic cleanup of anonymous DCR OAuth clients that never exchanged a token (spec §6.6).
  if (config.AUTH_MODE === 'oidc' && config.MCP_OAUTH_MODE === 'proxy') {
    const DCR_CLEANUP_INTERVAL_MS = 60 * 60_000;
    const DCR_UNUSED_MAX_AGE_MS = 24 * 60 * 60_000;
    const runCleanup = async () => {
      try {
        const deleted = await authStore.cleanupUnusedOAuthClients(new Date(Date.now() - DCR_UNUSED_MAX_AGE_MS));
        if (deleted > 0) {
          logger.info('Swept unused anonymous DCR OAuth clients', { deleted });
        }
      } catch (error) {
        logger.warn('Unused DCR OAuth client sweep failed', { error });
      }
    };
    const cleanupTimer = setInterval(() => {
      void runCleanup();
    }, DCR_CLEANUP_INTERVAL_MS);
    cleanupTimer.unref();
    shutdown.register('oauth-dcr-cleanup', () => {
      clearInterval(cleanupTimer);
    });
  }

  if (options.installSignals !== false) {
    shutdown.installSignalHandlers(options.onShutdownComplete);
  }

  const corsAllowedOrigins = resolveApiCorsAllowedOrigins(config);

  logger.info('OpenMotion cloud API server listening', {
    host: config.BIND_HOST,
    port: config.PORT,
    publicOrigin: config.APP_PUBLIC_ORIGIN,
    previewOrigin: config.PREVIEW_PUBLIC_ORIGIN ?? null,
    corsAllowedOrigins,
    historyCoalesceWindowMs: config.HISTORY_COALESCE_WINDOW_MS,
    s3PresignCacheWindowSec: config.S3_PRESIGN_CACHE_WINDOW_SEC,
    authMode: config.AUTH_MODE,
    modelGatewayMode: config.MODEL_GATEWAY_MODE,
    sentryWebEnabled: Boolean(config.SENTRY_WEB_DSN),
    tracertEnabled: cloudTracking.isTracertEnabled(),
    version: VERSION,
    designSystemFiles: publicDesignFiles.length,
  });

  return {
    app,
    services,
    server,
    shutdown,
    port: config.PORT,
    host: config.BIND_HOST,
    close: (reason = 'manual') => shutdown.shutdown(reason),
  };
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectEntry()) {
  startApiServer({ installSignals: true }).catch((error) => {
    const logger = createLogger({ level: 'error', bindings: { service: 'api-entrypoint' } });
    logger.error('Fatal API server startup failure', { error });
    process.exit(1);
  });
}
