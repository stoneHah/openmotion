# 语义化素材库索引、视频片段检索与 Agent 主动复用方案

## Goal Description

随着工作区素材库规模增长，当前基于 `name + prompt` 的简单子串检索无法理解用户上传的视觉画面，也不具备对单条视频内多镜头内容（例如一段 8 秒视频包含 3 个不同画面）的片段级检索能力；同时 Agent 在创作时默认不会主动检索全局素材库。

本方案构建一套**“片段级索引 + 完整素材返回 + 非破坏性时间线裁剪”**的端到端系统：

1. **基础设施与存储**：升级 PostgreSQL 为 `pgvector/pgvector:pg17`，为每个不可变素材版本（`asset_version`）建立全局索引表（`asset_version_indexes`）与视频片段时间轴表（`asset_version_segments`），支持 **PostgreSQL 全文/trgm + pgvector 语义向量混合检索**。
2. **后台纯视觉优先流水线**：
   - 用户本地上传的图片与视频入库后，后台异步通过 `ffmpeg` 镜头切换检测 + 保底时间抽帧（长视频硬性控帧数上限防爆 Token）交给 New API 多模态 VLM，输出整体摘要、标签及结构化镜头时间段；
   - AI 生成素材与音频素材默认直接基于 `name + prompt + metadata` 生成文本与向量索引，零额外 VLM 消耗（支持手动点击触发深度视觉分析）。
3. **Agent 主动搜库与非破坏性裁剪闭环**：
   - MCP `openmotion_assets_use` 新增 `action: "search"`，按相关度返回**完整父素材** + 命中的 `matchedSegments`（`startSec` / `endSec` / `keyframeSec` / `summary`）；
   - 引导 Agent 创作缺素材时主动 `search` → `read(timestamps=[keyframeSec])` 抽帧核验 → `import_to_project` **导入完整原素材** → 在时间线 HTML 中自动设置 `data-media-start` 与 `data-duration` 精准落到命中区间，用户随时可在剪辑器里拉长或微调。
4. **Studio 完整配套 UI**：素材库搜索与 `@` 联想弹窗接入混合语义搜索；素材详情页展示索引状态、可编辑摘要与标签、可点击跳转播放的镜头分段列表以及“重新分析”按钮。

```mermaid
flowchart TD
    Upload["用户上传图/视频 (media-ingest)"] -->|"source=upload, image/video"| QueueVLM["BullMQ asset-index (auto VLM)"]
    Gen["AI 生成素材 / 音频入库"] -->|"source=generated 或 audio"| QueueMeta["BullMQ asset-index (metadata_only)"]
    Manual["详情页点击「重新分析」 / 存量回填"] --> QueueVLM

    subgraph Worker["worker-media (AssetIndexWorker)"]
        QueueVLM --> Probe["ffprobe + ffmpeg 镜头切换检测 + 保底抽帧 (上限 24 帧)"]
        Probe --> VLM["PlatformModelGateway.analyzeVisualMedia (New API VLM)"]
        VLM --> Embed["PlatformModelGateway.embedTexts (New API Embeddings)"]
        QueueMeta --> Embed
        Embed --> DBWrite["事务写入 asset_version_indexes + asset_version_segments"]
    end

    subgraph Search["混合检索 (AssetSearchService)"]
        Query["用户搜索 / @联想 / Agent MCP search"] --> Vec["pgvector cosine 检索 (整条 + 片段)"]
        Query --> FTS["PostgreSQL pg_trgm + tsvector 检索"]
        Vec --> RRF["RRF 融合并按父素材聚合 (返回完整素材 + matchedSegments)"]
        FTS --> RRF
    end

    RRF --> Agent["Agent: read(keyframeSec) 核验 → import_to_project 完整素材 → data-media-start + data-duration 非破坏性裁剪"]
    RRF --> StudioUI["Studio UI: 素材库卡片 / @联想面板 / 详情页分段跳转播放"]
```

---

## User Review Required

> [!IMPORTANT]
> **PostgreSQL 镜像切换与扩展要求**：[deploy/docker-compose.yml](file:///Users/zhengqun/Code/ai/openmotion/deploy/docker-compose.yml) 需要将 `postgres:17-bookworm` 替换为 `pgvector/pgvector:pg17`（数据目录完全兼容 Postgres 17，不会丢失本地已有数据，但生产/K8s 部署需确保数据库实例已安装 `pgvector` 与 `pg_trgm` 扩展）。

> [!IMPORTANT]
> **New API 模型环境变量配置**：需在 `deploy/.env` 中配置 `NEW_API_VISION_MODEL`（如 `gpt-4o-mini` / `gemini-2.5-flash` / `qwen2.5-vl-72b-instruct`）与 `NEW_API_EMBEDDING_MODEL`（如 `text-embedding-3-small` / `bge-m3`），默认向量维度 `NEW_API_EMBEDDING_DIMENSIONS=1536`。当环境变量未配置时，系统会自动降级为纯文本/元数据检索，不会导致上传或搜索报错；`MODEL_GATEWAY_MODE=mock` 下提供确定性本地模拟实现。

> [!NOTE]
> **不自动覆盖用户原始文件名**：VLM 生成的画面摘要与标签保存在 `asset_version_indexes.summary / tags` 中用于检索与展示，不会擅自改写用户已有的 `assets.name`，避免打乱用户的既有命名习惯。

---

## Proposed Changes

### 1. 基础设施与数据库 Schema（PostgreSQL + pgvector）

#### [MODIFY] [docker-compose.yml](file:///Users/zhengqun/Code/ai/openmotion/deploy/docker-compose.yml)
- 将 `services.postgres.image` 从 `postgres:17-bookworm` 切换为 `pgvector/pgvector:pg17`。
- 将新增的 `ASSET_INDEX_*`、`NEW_API_VISION_MODEL`、`NEW_API_EMBEDDING_MODEL`、`NEW_API_EMBEDDING_DIMENSIONS` 透传给 `api` 与 `worker-media` 服务。

#### [MODIFY] [.env.example](file:///Users/zhengqun/Code/ai/openmotion/deploy/.env.example)
- 补充素材索引相关配置示例与注释：
  - `ASSET_INDEX_ENABLED=true`
  - `NEW_API_VISION_MODEL=`
  - `NEW_API_EMBEDDING_MODEL=`
  - `NEW_API_EMBEDDING_DIMENSIONS=1536`
  - `ASSET_INDEX_MAX_VIDEO_FRAMES=24`

#### [MODIFY] [config.ts](file:///Users/zhengqun/Code/ai/openmotion/src/infra/config.ts)
- 在 `envSchema` 中增加上述 5 个环境变量的 Zod 校验与合理默认值（`ASSET_INDEX_MAX_VIDEO_FRAMES` 限制范围 `4..64`，默认 `24`；`NEW_API_EMBEDDING_DIMENSIONS` 限制范围 `256..3072`，默认 `1536`）。

#### [NEW] [asset-indexes.ts](file:///Users/zhengqun/Code/ai/openmotion/src/db/schema/asset-indexes.ts)
- 定义自定义 Drizzle `vector` 列类型（支持固定维度 `1536`），并新建两张按不可变版本 `asset_version_id` 绑定的索引表：
  - `asset_version_indexes`：
    - `assetVersionId` (PK, FK -> `asset_versions.id` ON DELETE CASCADE)
    - `workspaceId` (FK -> `workspaces.id` ON DELETE CASCADE)
    - `assetId` (FK -> `assets.id` ON DELETE CASCADE)
    - `status`: `'pending' | 'indexing' | 'ready' | 'failed'`
    - `strategy`: `'vlm_visual' | 'metadata_only'`
    - `summary`: `text`
    - `tags`: `text[]` (default `'{}'`)
    - `visualStyle`: `varchar(120)`
    - `userEdited`: `boolean` (default `false`，保护用户手动修改不被自动回填覆盖)
    - `searchText`: `text`（归一化拼接文本，用于 `pg_trgm` 与 `tsvector`）
    - `embedding`: `vector(1536)`
    - `vlmModel`: `varchar(160)`、`embeddingModel`: `varchar(160)`、`frameCount`: `integer`、`errorMessage`: `text`
    - `indexedAt`、`createdAt`、`updatedAt`
  - `asset_version_segments`：
    - `id` (UUID PK)
    - `workspaceId`、`assetId`、`assetVersionId` (FK -> `asset_versions.id` ON DELETE CASCADE)
    - `segmentIndex`: `integer`
    - `startSec`: `doublePrecision`、`endSec`: `doublePrecision`、`keyframeSec`: `doublePrecision`
    - `summary`: `text`、`tags`: `text[]`、`shotType`: `varchar(64)`
    - `searchText`: `text`
    - `embedding`: `vector(1536)`
    - `createdAt`
- 在 `src/db/schema/index.ts` 导出新表。

#### [MODIFY] [jobs.ts](file:///Users/zhengqun/Code/ai/openmotion/src/db/schema/jobs.ts)
- 扩展 `chk_jobs_kind` 约束，加入 `'asset_index'`。

#### [NEW] [0007_asset_semantic_index.sql](file:///Users/zhengqun/Code/ai/openmotion/src/db/migrations/0007_asset_semantic_index.sql)
- 开启扩展：`CREATE EXTENSION IF NOT EXISTS vector;`、`CREATE EXTENSION IF NOT EXISTS pg_trgm;`。
- 创建 `asset_version_indexes` 与 `asset_version_segments` 表、外键、唯一/查询约束：
  - `idx_asset_version_indexes_ws_status (workspace_id, status)`
  - `idx_asset_version_indexes_trgm`（GIN `gin_trgm_ops` on `search_text`）
  - `idx_asset_version_indexes_fts`（GIN `to_tsvector('simple', search_text)`）
  - `idx_asset_version_indexes_vec`（HNSW `vector_cosine_ops` on `embedding` WHERE `embedding IS NOT NULL`）
  - `idx_asset_version_segments_version (asset_version_id, segment_index)`
  - `idx_asset_version_segments_trgm`（GIN `gin_trgm_ops` on `search_text`）
  - `idx_asset_version_segments_vec`（HNSW `vector_cosine_ops` on `embedding` WHERE `embedding IS NOT NULL`）
- 更新 `jobs` 表的 `chk_jobs_kind` 检查约束并同步 Drizzle migration journal（`src/db/migrations/meta/_journal.json`）。

---

### 2. 统一模型网关扩展（`PlatformModelGateway` + New API + Mock）

#### [MODIFY] [model-gateway.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/model-gateway.ts)
- 保持 `PlatformModelGateway` 边界不变，新增两个可选能力接口（避免路由/Worker 直连 New API）：
  ```ts
  export interface VisualAnalysisFrame {
    readonly timestampSec?: number;
    readonly mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
    readonly base64: string;
  }

  export interface VisualAnalysisSegmentResult {
    readonly startSec: number;
    readonly endSec: number;
    readonly keyframeSec: number;
    readonly summary: string;
    readonly tags: readonly string[];
    readonly shotType?: string;
  }

  export interface VisualAnalysisResult {
    readonly summary: string;
    readonly tags: readonly string[];
    readonly visualStyle?: string;
    readonly segments: readonly VisualAnalysisSegmentResult[];
    readonly model: string;
  }

  // PlatformModelGateway 新增方法：
  analyzeVisualMedia?(
    ctx: GatewayCallContext,
    input: {
      modality: 'image' | 'video';
      filename: string;
      durationSec?: number;
      width?: number;
      height?: number;
      frames: readonly VisualAnalysisFrame[];
      modelId?: string;
    },
  ): Promise<VisualAnalysisResult>;

  embedTexts?(
    ctx: GatewayCallContext,
    input: {
      texts: readonly string[];
      modelId?: string;
      dimensions?: number;
    },
  ): Promise<{ readonly embeddings: readonly number[][]; readonly model: string }>;
  ```

#### [MODIFY] [newapi-adapter.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/newapi-adapter.ts)
- 实现 `analyzeVisualMedia`：调用 New API `POST /v1/chat/completions`（使用 per-workspace/fallback Bearer token 与受信任的 private origin fetch），传入系统指令（要求输出严格 JSON，含中文与英文关键描述词以便跨语种检索）及带时间戳标签的多图 `image_url`（`data:image/jpeg;base64,...`），对返回 JSON 做健壮解析、时间范围裁剪（`0 <= startSec < endSec <= durationSec`）与兜底修复。
- 实现 `embedTexts`：调用 New API `POST /v1/embeddings`，自动按 batch（如每批 32 条）请求并校验向量长度与数值有限性。

#### [MODIFY] [mock-model-adapter.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/mock-model-adapter.ts)
- 实现确定性的 `analyzeVisualMedia` 与 `embedTexts`（基于文件名、帧时间戳和查询文本哈希生成稳定的片段与归一化向量），确保 CI 与本地 `MODEL_GATEWAY_MODE=mock` 下的完整回归测试。

---

### 3. 后台异步索引流水线（`worker-media` + 独立队列）

#### [MODIFY] [jobs.ts](file:///Users/zhengqun/Code/ai/openmotion/src/contracts/jobs.ts)
- 在 `QUEUE_NAMES` 新增 `assetIndex: 'asset-index'`（独立队列，防止大批量存量回填挤占实时上传与缩略图队列）。
- 在 `JOB_KINDS` 新增 `'asset_index'`。
- 定义 `assetIndexPayloadSchema`：
  ```ts
  export const assetIndexPayloadSchema = z.object({
    workspaceId: uuidSchema,
    assetId: uuidSchema,
    versionId: uuidSchema,
    mode: z.enum(['auto', 'metadata_only', 'force_vlm']).default('auto'),
    reason: z.enum(['upload', 'generate', 'metadata_edit', 'manual_reindex', 'backfill']),
  });
  ```

#### [MODIFY] [queues.ts](file:///Users/zhengqun/Code/ai/openmotion/src/infra/queues.ts)
- 注册 `asset-index` BullMQ 队列，提供 `enqueueAssetIndex(payload)`（以 `asset-index:${versionId}:${mode}` 做去重防抖，配置指数退避重试 3 次）和 payload 校验函数。

#### [NEW] [asset-index.ts](file:///Users/zhengqun/Code/ai/openmotion/src/workers/asset-index.ts)
- 实现 `processAssetIndexJob` 核心流水线：
  1. **状态锁定**：写入/更新 `asset_version_indexes` 为 `status = 'indexing'`；若 `reason === 'backfill'` 且 `user_edited === true`，跳过覆盖文本仅按需补算向量。
  2. **分支策略**：
     - **`mode === 'metadata_only'`（AI 生成素材、音频素材、或仅修改标签/名称）**：直接基于 `asset.name`、`version.prompt`、`version.model`、`audioKind`、人工 `summary`/`tags` 组装 `searchText`，跳过 VLM，仅调用 `embedTexts` 更新整条向量。
     - **`mode === 'auto'`（上传的图/视频）或 `'force_vlm'`（手动触发深度分析）**：
       - **图片**：从 S3 读取 CAS blob，用 `sharp` 缩放至长边 `<= 768px` JPEG → 调 `analyzeVisualMedia` → 生成整条 `summary`/`tags`/`visualStyle`（无 segments）。
       - **视频（核心多内容切片算法）**：
         1. 下载 blob 到临时目录（`finally` 清理）；
         2. 调用 `ffmpeg -i input -vf "select='gt(scene,0.28)',showinfo" -f null -` 检测硬切镜头边界；
         3. **保底采样 + 帧预算控制（上限 `ASSET_INDEX_MAX_VIDEO_FRAMES`，默认 24 帧）**：
            - 短视频（≤ 12s，如 8s 素材）：在所有镜头切点后 `+0.15s` 采样（避开转场模糊帧），同时对任意间隔 `> 2.0s` 的区间按 `~1.5s–2.0s` 保底补帧，确保渐变/一镜到底中的画面变化也被覆盖；
            - 中长视频（> 12s）：优先保留显著镜头切点，再将剩余帧预算均匀分配至全片，严格 `<= 24` 帧；
         4. 用 `ffmpeg` 将选中时间戳批量导出为短边 `<= 512px` JPEG；
         5. 一次调用 `analyzeVisualMedia` 输出整片摘要/标签 + 结构化 `segments`（`startSec`, `endSec`, `keyframeSec`, `summary`, `tags`, `shotType`）；服务端对时间戳做排序、去重、边界钳位与最小片长过滤（如 `>= 0.4s`）；
       - **批量向量化**：构造 `[assetSearchText, ...segmentSearchTexts]`，一次调用 `embedTexts`（若未配置 Embedding 模型则向量存 `null`，仍写入全文 `search_text`）。
  3. **原子落库**：单事务写入 `asset_version_indexes`（`status = 'ready'`）并替换该 `asset_version_id` 的 `asset_version_segments`；失败时记录 `status = 'failed'` 与脱敏后的 `error_message`。

#### [MODIFY] [worker.ts](file:///Users/zhengqun/Code/ai/openmotion/src/workers/worker.ts)
- 在 `role === 'media'` 的 worker 运行时中注册 `asset-index` 队列消费者（并发度 `concurrency: 3`，注入 `modelGateway`、`db`、`storage`）。

#### [MODIFY] [media-ingest.ts](file:///Users/zhengqun/Code/ai/openmotion/src/workers/media-ingest.ts)
- 当 `library_asset` 上传提交成功落库 `asset_versions` 后（仅 `ASSET_INDEX_ENABLED=true` 时）：
  - `modality === 'image' || modality === 'video'` → 入队 `enqueueAssetIndex({ mode: 'auto', reason: 'upload', ... })`；
  - `modality === 'audio'` → 入队 `enqueueAssetIndex({ mode: 'metadata_only', reason: 'upload', ... })`。

#### [MODIFY] [media-generate.ts](file:///Users/zhengqun/Code/ai/openmotion/src/workers/media-generate.ts)
- 当 AI 生成资产保存至素材库完成落库后，入队 `enqueueAssetIndex({ mode: 'metadata_only', reason: 'generate', ... })`（直接利用 `name + prompt`，不消耗 VLM Token）。

#### [NEW] [backfill-asset-index.ts](file:///Users/zhengqun/Code/ai/openmotion/scripts/backfill-asset-index.ts)
- 存量素材一键回填脚本：按工作区或全局扫描 `trashed = false` 且 `asset_version_indexes` 缺失（或指定 `--failed`）的当前版本，按 `source` 与 `modality` 自动选择 `auto` / `metadata_only` 分批入队。

---

### 4. 混合检索引擎与素材服务升级

#### [NEW] [asset-search-service.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/asset-search-service.ts)
- 实现 `AssetSearchService.searchAssets(auth, input)`：
  - **输入参数**：`query`（必填）、`modality`、`source`、`audioKind`、`minDurationSec`、`maxDurationSec`、`limit`（默认 20，最大 50）、`offset`。
  - **并行双路召回（严格过滤 `workspace_id = auth.workspaceId`、`assets.trashed = false` 且 `version_id = assets.current_version_id`）**：
    1. **关键词/全文路**：使用 `pg_trgm` `word_similarity` + `ILIKE` + `ts_rank_cd` 同时匹配 `assets.name`、`asset_version_indexes.search_text`、`asset_version_segments.search_text` 与 `asset_versions.prompt`。
    2. **语义向量路**（当 Embedding 可用时）：调用 `modelGateway.embedTexts([query])`，分别在 `asset_version_indexes.embedding`（Top 40）与 `asset_version_segments.embedding`（Top 60）执行 pgvector `<=>` 余弦距离召回。
  - **RRF 融合与父素材聚合**：
    - 使用 Reciprocal Rank Fusion（`k = 60`）合并关键词排名与向量排名；
    - 片段命中归并到其父 `assetId`，取该素材下得分最高的片段分与父素材自身分加权得出最终 `score`；
    - 每条结果返回完整 `LibraryAsset` + `index` 元信息 + `matchedSegments`（最多 Top 3 个最匹配时间段，按得分降序），确保调用方拿到**完整素材 + 精准时间段定位**。

#### [MODIFY] [asset-library-service.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/asset-library-service.ts)
- 在 `getAsset` / `listAssets` 组装 `LibraryAsset` DTO 时左连接读取 `asset_version_indexes`（含 `status`、`summary`、`tags`、`visualStyle`、`indexedAt`、`errorMessage`）；`getAsset` 额外返回按 `segmentIndex` 排序的 `segments` 列表。
- 在 `updateAsset` 改名后触发 `enqueueAssetIndex({ mode: 'metadata_only', reason: 'metadata_edit' })` 刷新 `search_text` 与向量。
- 新增 `updateAssetIndex(auth, assetId, versionId, { summary, tags })`（置 `userEdited = true` 并刷新向量）与 `requestAssetReindex(auth, assetId, versionId, { forceVlm: true })`。

#### [MODIFY] [asset-library.ts](file:///Users/zhengqun/Code/ai/openmotion/shared/asset-library.ts)
- 扩展前端/后端共享 DTO 类型：
  - `AssetIndexStatus = 'pending' | 'indexing' | 'ready' | 'failed'`
  - `AssetSegment = { id: string; segmentIndex: number; startSec: number; endSec: number; keyframeSec: number; summary: string; tags: string[]; shotType?: string; score?: number }`
  - `AssetIndexMeta = { status: AssetIndexStatus; strategy?: 'vlm_visual' | 'metadata_only'; summary?: string; tags: string[]; visualStyle?: string; userEdited?: boolean; indexedAt?: number; errorMessage?: string; segments?: AssetSegment[] }`
  - `AssetVersion` 增加可选字段 `index?: AssetIndexMeta`
  - `AssetSearchHit = { asset: LibraryAsset; score: number; matchReason: 'segment' | 'asset' | 'metadata'; matchedSegments: AssetSegment[] }`

---

### 5. MCP 搜索工具与 Agent 主动复用规范

#### [MODIFY] [asset-tools.ts](file:///Users/zhengqun/Code/ai/openmotion/shared/asset-tools.ts)
- 在 `openmotion_assets_use` 的 `action` enum 中新增 `'search'`，补充参数 `minDurationSec`、`maxDurationSec`，并在工具描述中明确告知 Agent：
  - `action="search"` 执行工作区素材库混合语义与镜头片段检索，返回完整素材及匹配的 `matchedSegments`（含 `startSec`/`endSec`/`keyframeSec`）；
  - 命中后应先用 `action="read"`（传入 `timestamps: [keyframeSec]`）抽帧确认，确认合适后调用 `import_to_project` 导入**完整素材**，在时间线用 `data-media-start` 与 `data-duration` 做非破坏性裁剪。

#### [MODIFY] [tool-dispatcher.ts](file:///Users/zhengqun/Code/ai/openmotion/src/mcp/tool-dispatcher.ts)
- `handleAssetsUse` 处理 `action === 'search'`（要求 `assets:read` scope），调用 `AssetSearchService.searchAssets` 并返回精简且高信息密度的结构化结果（含 `assetId`, `versionId`, `name`, `modality`, `durationSec`, `width`, `height`, `summary`, `tags`, `matchedSegments`）。

#### [MODIFY] [types.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/local-agent/types.ts)
- 在 `buildEmbeddedAgentPrompt` 的首轮上下文指令中增加：
  - 创作或修改视频需要实拍画面、产品图、Logo、背景或音频素材时，优先调用 `openmotion_assets_use(action="search", query=...)` 检查工作区素材库；命中后用 `action="read"` 核验对应时间点帧，合适则通过 `import_to_project` 导入完整素材，并在 HTML 时间线上以 `data-media-start` 与 `data-duration` 精准截取命中片段（保留完整源素材供用户随时在时间线拉长或微调）；仅当库中无合适素材时再提出 AIGC 生成或外部检索。

#### [MODIFY] [materials.md](file:///Users/zhengqun/Code/ai/openmotion/skills/openmotion-production/references/materials.md)
- 更新“先复用合适的已有素材”规则：明确将**工作区素材库语义检索（`openmotion_assets_use action="search"`）**纳入第一优先级，写清“搜完整素材 + 命中时间段 → `read` 核验 → `import_to_project` 导入完整文件 → 时间线 `data-media-start` + `data-duration` 非破坏性裁剪”的标准工作流。

---

### 6. Studio HTTP API 与前端完整配套 UI

#### [MODIFY] [assets.ts](file:///Users/zhengqun/Code/ai/openmotion/src/routes/assets.ts) & [api.ts](file:///Users/zhengqun/Code/ai/openmotion/src/entrypoints/api.ts)
- 暴露新动作（同时支持 `/motion-api/assets` action 分发和 REST 路由，遵循 `assets:read` / `assets:write` + editor 权限）：
  - `action: 'search'`（及 `GET /search`）：返回 `{ hits: AssetSearchHit[], total, mode: 'hybrid' | 'lexical' }`
  - `action: 'update_index'`（及 `PATCH /:assetId/versions/:versionId/index`）：手动更新摘要与标签
  - `action: 'reindex'`（及 `POST /:assetId/versions/:versionId/reindex`）：单条触发强制 VLM 深度分析
  - `POST /reindex-missing`：工作区存量未索引素材一键补建（防并发重复触发）

#### [MODIFY] [AssetsPage.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/motion/AssetsPage.tsx) & [AssetBrowser.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/motion/AssetBrowser.tsx)
- 当素材库搜索框有非空查询时，调用 `assetRequest({ action: 'search', query, modality, source, ... })` 并按相关度渲染命中的完整素材卡片；
- 卡片增加轻量状态提示：
  - 若 `version.index?.status === 'indexing' | 'pending'` 显示小型“索引中”徽标；
  - 若本次搜索命中了视频内部时间段，在卡片底部展示命中片段提示芯片（如 `0:02–0:05 · 产品特写`）；
- 搜索栏旁增加轻量的存量补建提示/触发入口（当存在未索引素材时按需展示）。

#### [MODIFY] [AssetDetailWorkspace.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/motion/AssetDetailWorkspace.tsx) & [AssetPreview](file:///Users/zhengqun/Code/ai/openmotion/studio/src/motion/AssetBrowser.tsx)
- 在详情页右侧信息区新增 **AI 内容索引** 模块（严格复用 `packages/design-system` tokens、不透明表面与 `open-design-ui` `Button` / `IconButton`，通过 `useToast` 提示保存与重分析反馈）：
  - 顶部显示索引状态（已索引 / 索引中 / 失败）与**重新分析**按钮（视频/图片支持触发深度视觉分析）；
  - 可内联编辑的**画面摘要**与**标签芯片**（增删标签后保存，调用 `action: 'update_index'`）；
  - **镜头分段列表**（仅视频有 `segments` 时显示）：按时间轴列出每段的 `startSec – endSec`、镜头类型、摘要与标签；点击某一段时，直接控制左侧 `<video>` 预览器的 `currentTime = segment.startSec` 并开始播放（且在播放到 `segment.endSec` 时高亮当前段）。

#### [MODIFY] [AssetMentionComposerTools.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/components/agent/AssetMentionComposerTools.tsx) & [AssetMentionComposerTools.css](file:///Users/zhengqun/Code/ai/openmotion/studio/src/components/agent/AssetMentionComposerTools.css)
- 当用户输入 `@关键词`（防抖 200ms）时，改为调用 `assetRequest({ action: 'search', query, limit: 20 })`（无关键词时保持 `list` 最近素材）；
- 在联想列表项副标题与侧边 `MentionPreviewCard` 中展示匹配到的片段摘要与时间点（如 `命中 0:02–0:05 · 航拍城市夜景`），悬浮预览视频时优先从 `matchedSegment.startSec` 起播；点击选中后仍插入**完整素材的行内胶囊**，保持与编辑器非破坏性裁剪一致。

#### [MODIFY] [messages.ts](file:///Users/zhengqun/Code/ai/openmotion/studio/src/i18n/messages.ts) & [locales/*.json](file:///Users/zhengqun/Code/ai/openmotion/studio/src/i18n/locales/zh-CN.json)
- 同步补充中英文及其他 locale 键（保持 10-locale key parity 通过 `npm run check`）。

---

## Verification Plan

### Automated Tests
1. **迁移与数据库索引测试**：
   - 运行迁移 `node --experimental-strip-types src/db/migrate.ts`，验证 `vector` / `pg_trgm` 扩展、`asset_version_indexes`、`asset_version_segments` 表及 HNSW / GIN 索引创建成功。
2. **核心单元测试（Vitest）**：
   - 新增 `tests/asset-index-worker.test.ts`：覆盖图片 VLM 分析、8 秒多镜头视频切段与保底采样、超长视频帧预算上限（`<= 24` 帧）、AI 生成素材走 `metadata_only` 跳过 VLM、人工编辑保护 `user_edited`、VLM/Embedding 未配置时的降级路径。
   - 新增 `tests/asset-search-service.test.ts`：覆盖关键词 + 向量 RRF 融合排序、8 秒视频命中内部第 2 段返回完整父素材 + `matchedSegments`、多租户 `workspace_id` 隔离、回收站素材排除、向量为空时降级纯文本检索。
   - 新增/更新 `tests/mcp-assets-search.test.ts`：验证 `openmotion_assets_use action="search"` schema 校验、权限检查（`assets:read`）和返回格式。
   - 更新 Studio 前端测试：`studio/src/motion/AssetDetailWorkspace.test.tsx`、`studio/src/motion/AssetsPage.test.tsx`、`studio/src/motion/MotionPromptHero.test.tsx`（覆盖语义搜索、镜头分段点击跳转 `video.currentTime`、标签编辑保存、重新分析与 `@` 语义联想）。
3. **全套仓库门禁检查**：
   - `npm run check`（包含 design tokens、组件导入规范、10-locale i18n 键一致性、TS strip syntax）
   - `npm run typecheck:studio`
   - `npm run build:studio`

### Manual Verification
1. **本地 Docker 环境重启与迁移**：
   - 启动升级后的 `pgvector/pgvector:pg17` Postgres、`api` 与 `worker-media`，配置 New API `NEW_API_VISION_MODEL` 与 `NEW_API_EMBEDDING_MODEL`。
2. **上传 8 秒多镜头测试视频**：
   - 在 `/assets` 页面上传一段 8 秒含 2–3 个不同画面的视频（使用无意义文件名如 `clip_001.mp4`）；
   - 观察后台 `asset-index` 完成后，打开该素材详情页，验证：AI 摘要准确、镜头分段列表正确拆出各段起止时间，点击任意一段左侧播放器精准跳转到该秒播放；修改一个自定义标签保存后刷新持久生效。
3. **验证语义搜索与 `@` 联想**：
   - 在素材库搜索框及首页/编辑器 `@` 输入框输入第 2 段画面的中文语义描述（不包含文件名），确认命中该完整视频并提示对应时间段。
4. **验证 Agent 自动搜库与时间线非破坏性裁剪**：
   - 新建项目，不手动 `@` 素材，直接向 Agent 提需求（描述刚才视频第 2 段的画面场景）；
   - 确认 Agent 自动调用 `openmotion_assets_use(action="search")` → `read` 核验帧 → `import_to_project` 导入完整素材 → 在时间线上生成带 `data-media-start` 与 `data-duration` 的 `<video>` 片段；在剪辑器中左右拖动该片段边缘，确认仍可无损拉出完整 8 秒原视频的前后画面。
