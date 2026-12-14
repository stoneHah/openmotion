# OpenMotion Agent 三层记忆系统实施方案

## Goal Description

为 OpenMotion 构建一套面向 AI 视频创作场景的**三层结构化 Agent 记忆系统**，解决当前多项目、多轮迭代、切换本地 CLI（Claude Code / Codex / WorkBuddy）或跨外部 MCP 客户端时，品牌规范、个人剪辑偏好、常用素材资产与项目创作共识反复丢失的问题。

核心设计目标与已对齐的架构决策：

1. **三层作用域与严格隐私隔离**：
   - **`workspace`（工作区共享记忆）**：品牌规范、视觉标准、产品卖点、合规禁用词、固定片头片尾/LOGO 资产。全工作区成员可读，仅 `owner` / `admin` 可直接修改与审批提案，`editor` 可提交待确认提案。
   - **`user`（个人偏好记忆）**：按 `(workspace_id, user_id)` 严格隔离（防止跨团队/跨客户串台），沉淀个人剪辑节奏、叙事风格、偏好模型与避坑规则；除本人外工作区管理员也不可读写。
   - **`project`（项目级记忆）**：跟随项目 RBAC，记录当前片子的脚本共识、视觉基调、角色一致性锚点与已否定方案，重置对话或切换 CLI 后依然延续。
2. **结构化条目 + 视频素材库资产挂载**：
   - 每条记忆包含 `category`（`brand` / `product` / `preference` / `pitfall` / `project_decision`）、`title`、`content`、`tags`、`pinned`、`importance` 与 `linkedAssetIds`（关联工作区素材库资产，如 LOGO、片尾视频、角色参考图），Agent 召回时直接拿到 `assetId` / `versionId` / `name` / `modality`，可直接通过 `openmotion_assets_use` 导入复用。
3. **双通道写入 + 分级防污染治理**：
   - **通道一**：Studio UI 手动管理 + Agent 通过 MCP 工具 `openmotion_memory` 主动读写。
   - **通道二**：每轮对话完成后，可选触发 BullMQ `memory-extract` 异步任务，调用 New API 轻量 LLM 静默提炼隐性偏好与项目决策（未配置模型时自动降级为通道一）。
   - **分级生效与软归档**：`user` / `project` 级自动生效并在语义冲突时以 `superseded_by_id` 软归档旧记忆（不硬删、可追溯撤回）；`workspace` 级自动提炼或 `editor` 提议进入 `pending` 待确认队列，由 `owner` / `admin` 审批后生效。
4. **分层混合召回与注入（内嵌 Agent + 外部 MCP 一体化）**：
   - **首轮核心注入**：在 `buildEmbeddedAgentPrompt` 首轮上下文中按 Token 预算（约 1200–1500 tokens）注入置顶记忆、核心品牌规范、个人偏好与当前项目决策摘要。
   - **每轮增量召回**：后续轮次基于当前 `userPrompt` 执行混合检索，仅将高相关且本线程未注入过的长尾记忆增量注入（带超时兜底与 `useMemory` 临时关闭开关）。
   - **外部 MCP 兼容**：提供 `openmotion_memory` 工具与 `openmotion://memory/context` 资源，并在 MCP Server `instructions` 中引导外部客户端开局读取。
5. **与语义素材库共底座的混合检索（本地独立 Embedding 服务）**：
   - 升级 PostgreSQL 镜像为 `pgvector/pgvector:pg17`（向量维度统一采用 `vector(1024)`，原生适配 `Qwen3-Embedding-0.6B` / `bge-m3` 等主流开源中英模型，同时兼容云端模型 1024 维输出）；
   - 将 Embedding 服务与 New API 完全解耦：在 `docker-compose.yml` 中提供独立轻量 CPU Sidecar 容器（`embedding`，暴露内网标准 `/v1/embeddings`），由共享的 `TextEmbeddingService` 调用并与 `pg_trgm` / `tsvector` 执行 RRF 混合检索；未配置 `EMBEDDING_BASE_URL` 时无缝降级为纯文本/标签/置顶检索。
6. **分阶段可独立验收落地（M1 → M2 → M3）**：
   - **M1**：数据表与迁移、核心 CRUD + RBAC + 资产关联校验、HTTP API、MCP 工具与资源、首轮核心注入、设置页记忆管理。
   - **M2**：本地 Embedding Sidecar + `TextEmbeddingService` + `pgvector` RRF 混合检索、每轮增量召回与防重、`useMemory` 开关、Agent 侧栏快捷记忆抽屉与对话内轻量回显。
   - **M3**：`completeJson` + BullMQ `memory-extract` 后台异步提炼、语义冲突软归档合并、工作区 `pending` 审批流与一键撤回。

```mermaid
flowchart TD
    subgraph Write["双通道写入与分级治理"]
        UI["Studio UI 手动增删改 / 置顶 / 挂载资产"] --> Svc["MemoryService (RBAC + 资产校验)"]
        MCPWrite["Agent 调用 openmotion_memory(save/update/propose)"] --> Svc
        TurnEnd["completeClientTurn / runTurn 结束"] -->|"useMemory=true 且配置提炼模型"| Queue["BullMQ: memory-extract"]
        Queue --> Worker["worker-media (MemoryExtractWorker)"]
        Worker --> LLM["PlatformModelGateway.completeJson (New API)"]
        LLM -->|"user/project"| Svc
        LLM -->|"workspace 提案"| Pending["status = pending 待审批队列"]
        Svc -->|"冲突更新"| Supersede["旧条目 status=superseded + superseded_by_id"]
        Svc --> Embed["TextEmbeddingService (本地 Embedding Sidecar)"]
    end

    subgraph Store["PostgreSQL (pgvector + pg_trgm)"]
        MemTable["agent_memories (workspace / user / project + vector(1024) + search_text)"]
        EventTable["agent_memory_events (recall / created / updated / superseded / approved)"]
    end

    Embed --> MemTable
    Pending --> MemTable
    Svc --> EventTable

    subgraph Recall["分层混合召回与注入"]
        FirstTurn["首轮 prepareClientTurn / runTurn"] --> Core["Core Memory Block (置顶 + 高优核心，控 ~1500 tokens)"]
        NextTurn["后续轮次 userPrompt"] --> Hybrid["MemorySearchService (pgvector + pg_trgm/tsvector RRF)"]
        Hybrid -->|"过滤已注入 ID + 阈值过滤"| Inc["Incremental Relevant Memories"]
        ExtMCP["外部 MCP 客户端"] --> McpRes["openmotion://memory/context + openmotion_memory(search/list)"]
        Core --> Prompt["buildEmbeddedAgentPrompt"]
        Inc --> Prompt
        MemTable --> Core
        MemTable --> Hybrid
        MemTable --> McpRes
    end

    subgraph Studio["Studio 双入口 UI"]
        Settings["SettingsCenter -> Memory (个人 / 工作区 / 待审批)"]
        Sidebar["AgentSidebarPanel 快捷抽屉 + 本轮不启用开关"]
        ChatPill["对话内轻量折叠回显 (已参考 N 条 / 新记住 M 条 / 一键撤回)"]
    end

    EventTable --> ChatPill
    MemTable --> Settings
    MemTable --> Sidebar
```

---

## User Review Required

> [!IMPORTANT]
> **PostgreSQL 镜像切换与扩展兼容**：[deploy/docker-compose.yml](file:///Users/zhengqun/Code/ai/openmotion/deploy/docker-compose.yml) 将 `postgres:17-bookworm` 切换为 `pgvector/pgvector:pg17`（底层同为 PostgreSQL 17，数据卷完全兼容，不丢失本地数据）。生产环境需确保 PostgreSQL 实例已安装 `pgvector` 与 `pg_trgm` 扩展。迁移文件使用幂等 `CREATE EXTENSION IF NOT EXISTS`，与 [2026-12-10-semantic-asset-search-and-segments.md](file:///Users/zhengqun/Code/ai/openmotion/docs/plans/2026-12-10-semantic-asset-search-and-segments.md) 互不冲突、可任意先后合并。

> [!IMPORTANT]
> **独立本地 Embedding 服务（解耦 New API）与模型环境变量**：
> - **Embedding 完全不依赖 New API 配置**：在 [deploy/docker-compose.yml](file:///Users/zhengqun/Code/ai/openmotion/deploy/docker-compose.yml) 中新增独立轻量 CPU Sidecar 容器 `embedding`（推荐 `llama.cpp` server 跑 `Qwen3-Embedding-0.6B-Q8_0.gguf` 或 `bge-m3`，常驻内存约 0.8–1.2 GB、零 GPU、由 `api` 与 `worker-media` 共用），通过独立环境变量 `EMBEDDING_BASE_URL`（如 `http://embedding:8080`）、`EMBEDDING_MODEL`、`EMBEDDING_API_KEY`（内网可留空）、`EMBEDDING_DIMENSIONS=1024` 接入；未配置 `EMBEDDING_BASE_URL` 时自动降级为 `pg_trgm + tsvector` 全文检索。
> - **M3 后台异步提炼**：沿用 New API 轻量文本模型配置 `NEW_API_MEMORY_MODEL`（如 `gpt-4o-mini` / `gemini-2.5-flash` / `qwen-plus`）；未配置时自动跳过后台提炼，不影响手动管理与 Agent 通过 MCP 主动读写记忆。

> [!NOTE]
> **与 Desktop Local Agent 拓扑保持完全一致**：所有记忆存储、检索、审批和提示词组装全部保留在无状态自部署后端（`/motion-api/memories/*`、`/motion-api/agent-bridge/*` 与 `/mcp`），Electron 桌面端零数据库依赖、不新增本地持久化状态，且遵循 `AGENTS.md` 中 `packages/local-agent-runner/` 零 DB/Hono/Electron 导入边界。

---

## Proposed Changes

以下按三个可独立交付、独立验证的里程碑（**M1 → M2 → M3**）组织所有文件改动与关键契约。

---

### Milestone 1（M1）：三层数据底座、核心 CRUD/RBAC、MCP 集成、首轮核心注入与设置页管理

#### 1.1 共享契约与配置

##### [NEW] [memory.ts](file:///Users/zhengqun/Code/ai/openmotion/shared/memory.ts)
- 定义前后端与 MCP 共享的纯 TypeScript 类型与常量（零后端依赖）：
  ```ts
  export const MEMORY_SCOPES = ['workspace', 'user', 'project'] as const;
  export type MemoryScope = (typeof MEMORY_SCOPES)[number];

  export const MEMORY_CATEGORIES = [
    'brand',
    'product',
    'preference',
    'pitfall',
    'project_decision',
  ] as const;
  export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

  export const MEMORY_STATUSES = [
    'active',
    'pending',
    'disabled',
    'superseded',
    'rejected',
  ] as const;
  export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

  export const MEMORY_SOURCES = ['manual', 'agent_tool', 'auto_extract'] as const;
  export type MemorySource = (typeof MEMORY_SOURCES)[number];

  export interface MemoryLinkedAsset {
    readonly assetId: string;
    readonly versionId: string | null;
    readonly name: string;
    readonly modality: 'image' | 'video' | 'audio';
    readonly missing?: boolean;
  }

  export interface MemoryRecord {
    readonly id: string;
    readonly workspaceId: string;
    readonly scope: MemoryScope;
    readonly ownerUserId: string | null;
    readonly projectId: string | null;
    readonly category: MemoryCategory;
    readonly title: string;
    readonly content: string;
    readonly tags: readonly string[];
    readonly linkedAssetIds: readonly string[];
    readonly linkedAssets?: readonly MemoryLinkedAsset[];
    readonly pinned: boolean;
    readonly importance: number; // 1..5
    readonly status: MemoryStatus;
    readonly source: MemorySource;
    readonly sourceRunId: string | null;
    readonly confidence: number | null;
    readonly supersededById: string | null;
    readonly createdByUserId: string | null;
    readonly approvedByUserId: string | null;
    readonly approvedAt: string | null;
    readonly lastUsedAt: string | null;
    readonly useCount: number;
    readonly createdAt: string;
    readonly updatedAt: string;
  }

  export interface RecalledMemorySummary {
    readonly id: string;
    readonly scope: MemoryScope;
    readonly category: MemoryCategory;
    readonly title: string;
    readonly pinned: boolean;
    readonly reason: 'core_pinned' | 'core_priority' | 'semantic_match';
  }
  ```

##### [MODIFY] [config.ts](file:///Users/zhengqun/Code/ai/openmotion/src/infra/config.ts)
- 在 `envSchema` 中增加记忆模块与本地 Embedding 配置及 Zod 校验：
  - `MEMORY_ENABLED`: boolean，默认 `true`
  - `MEMORY_EXTRACTION_ENABLED`: boolean，默认 `true`
  - `MEMORY_CORE_MAX_CHARS`: integer（`1000..12000`），默认 `4500`
  - `MEMORY_RECALL_TIMEOUT_MS`: integer（`200..5000`），默认 `1500`
  - `EMBEDDING_BASE_URL`: optional string（指向本地 Sidecar 如 `http://embedding:8080` 或任意兼容 `/v1/embeddings` 的服务，空字符串视作未启用向量检索）
  - `EMBEDDING_API_KEY`: optional string（内网 Sidecar 可留空）
  - `EMBEDDING_MODEL`: optional string（如 `Qwen3-Embedding-0.6B` / `bge-m3`）
  - `EMBEDDING_DIMENSIONS`: integer（`256..3072`），默认 `1024`
  - `NEW_API_MEMORY_MODEL`: optional string（仅用于 M3 后台异步提炼，空字符串视作未配置）

##### [MODIFY] [docker-compose.yml](file:///Users/zhengqun/Code/ai/openmotion/deploy/docker-compose.yml) & [deploy/.env.example](file:///Users/zhengqun/Code/ai/openmotion/deploy/.env.example)
- `services.postgres.image` 从 `postgres:17-bookworm` 切换为 `pgvector/pgvector:pg17`。
- 新增独立轻量本地 `embedding` 服务（使用 `profiles: ["local-embedding"]` 或默认启用可配，基于 `ghcr.io/ggml-org/llama.cpp:server` 以纯 CPU `--embeddings` 模式加载挂载目录/卷中的 `Qwen3-Embedding-0.6B-Q8_0.gguf` 或 `bge-m3`，仅监听 Docker 内网 `:8080` 不暴露公网端口，配合内存限额与健康检查），供 `api` 与 `worker-media` 共用一份模型权重，后续语义素材库也可直接复用。
- 将上述 `MEMORY_*`、`EMBEDDING_*` 与 `NEW_API_MEMORY_MODEL` 环境变量透传给 `api` 与 `worker-media`。

---

#### 1.2 数据库 Schema 与迁移（PostgreSQL + pgvector）

##### [NEW] [memories.ts](file:///Users/zhengqun/Code/ai/openmotion/src/db/schema/memories.ts)
- 定义 Drizzle 自定义 `vector` 列类型（`customType` 映射到 `vector(1024)`，原生兼容 `Qwen3-Embedding-0.6B` / `bge-m3` 与云端 1024 维模型），并新增两张表：
  1. **`agent_memories`**：
     - `id`: `uuid` PK
     - `workspaceId`: `uuid` NOT NULL FK -> `workspaces.id` ON DELETE CASCADE
     - `scope`: `varchar(16)` NOT NULL (`'workspace' | 'user' | 'project'`)
     - `ownerUserId`: `uuid` FK -> `users.id` ON DELETE CASCADE（仅 `scope = 'user'` 时非空）
     - `projectId`: `uuid` FK -> `projects.id` ON DELETE CASCADE（仅 `scope = 'project'` 时非空）
     - `category`: `varchar(32)` NOT NULL
     - `title`: `varchar(160)` NOT NULL
     - `content`: `text` NOT NULL
     - `tags`: `text[]` NOT NULL DEFAULT `'{}'`
     - `linkedAssetIds`: `uuid[]` NOT NULL DEFAULT `'{}'`
     - `pinned`: `boolean` NOT NULL DEFAULT `false`
     - `importance`: `smallint` NOT NULL DEFAULT `3`（CHECK `1..5`）
     - `status`: `varchar(16)` NOT NULL DEFAULT `'active'`
     - `source`: `varchar(16)` NOT NULL DEFAULT `'manual'`
     - `sourceRunId`: `uuid`（来源对话 runId，便于追踪与单轮回显）
     - `confidence`: `doublePrecision`（自动提炼置信度 `0..1`）
     - `supersededById`: `uuid`（自引用 FK -> `agent_memories.id` ON DELETE SET NULL）
     - `searchText`: `text` NOT NULL（由 `title + content + tags + category` 归一化拼接，供 `pg_trgm` 与 `tsvector` 索引）
     - `embedding`: `vector(1024)`（可空，M2 写入）
     - `embeddingModel`: `varchar(160)`
     - `createdByUserId`: `uuid` FK -> `users.id` ON DELETE SET NULL
     - `approvedByUserId`: `uuid` FK -> `users.id` ON DELETE SET NULL
     - `approvedAt`: `timestamptz`
     - `lastUsedAt`: `timestamptz`
     - `useCount`: `integer` NOT NULL DEFAULT `0`
     - `createdAt` / `updatedAt`: `timestamptz` NOT NULL DEFAULT NOW()
     - **作用域一致性 CHECK 约束**：
       ```sql
       (scope = 'workspace' AND owner_user_id IS NULL AND project_id IS NULL)
       OR (scope = 'user' AND owner_user_id IS NOT NULL AND project_id IS NULL)
       OR (scope = 'project' AND project_id IS NOT NULL AND owner_user_id IS NULL)
       ```
  2. **`agent_memory_events`**：
     - `id`: `uuid` PK
     - `workspaceId`: `uuid` NOT NULL FK -> `workspaces.id` ON DELETE CASCADE
     - `memoryId`: `uuid` FK -> `agent_memories.id` ON DELETE SET NULL
     - `projectId`: `uuid` FK -> `projects.id` ON DELETE CASCADE
     - `runId`: `uuid`（关联单次 Agent 对话轮次）
     - `actorUserId`: `uuid` FK -> `users.id` ON DELETE SET NULL
     - `eventType`: `varchar(24)` NOT NULL (`'recalled' | 'created' | 'proposed' | 'updated' | 'superseded' | 'approved' | 'rejected' | 'disabled' | 'deleted'`)
     - `summary`: `jsonb` NOT NULL DEFAULT `'{}'`（记录 title/scope/category/reason，避免删条目后回显丢失上下文）
     - `createdAt`: `timestamptz` NOT NULL DEFAULT NOW()

##### [MODIFY] [index.ts](file:///Users/zhengqun/Code/ai/openmotion/src/db/schema/index.ts)
- 导出 `export * from './memories.ts';`。

##### [NEW] [0007_agent_memories.sql](file:///Users/zhengqun/Code/ai/openmotion/src/db/migrations/0007_agent_memories.sql) & [MODIFY] [_journal.json](file:///Users/zhengqun/Code/ai/openmotion/src/db/migrations/meta/_journal.json)
- 幂等开启扩展：`CREATE EXTENSION IF NOT EXISTS vector;`、`CREATE EXTENSION IF NOT EXISTS pg_trgm;`。
- 创建 `agent_memories` 与 `agent_memory_events` 表及所有索引：
  - `idx_agent_memories_ws_scope_status (workspace_id, scope, status, pinned DESC, importance DESC, updated_at DESC)`
  - `idx_agent_memories_user_active (workspace_id, owner_user_id, pinned DESC, updated_at DESC) WHERE scope = 'user' AND status = 'active'`
  - `idx_agent_memories_project_active (workspace_id, project_id, pinned DESC, updated_at DESC) WHERE scope = 'project' AND status = 'active'`
  - `idx_agent_memories_trgm`（GIN `gin_trgm_ops` on `search_text`）
  - `idx_agent_memories_fts`（GIN `to_tsvector('simple', search_text)`）
  - `idx_agent_memories_vec`（HNSW `vector_cosine_ops` on `embedding` `WHERE embedding IS NOT NULL AND status = 'active'`）
  - `idx_agent_memory_events_run (workspace_id, run_id, created_at DESC) WHERE run_id IS NOT NULL`
  - `idx_agent_memory_events_project (workspace_id, project_id, created_at DESC) WHERE project_id IS NOT NULL`

---

#### 1.3 记忆核心服务（RBAC、资产关联与 Core Prompt 拼装）

##### [NEW] [memory-service.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/memory-service.ts)
- 实现 `MemoryService`，统一承载所有读写权限、资产校验与上下文渲染逻辑：
  - **严格 RBAC 矩阵**：
    | Scope | Read | Create Active / Edit / Delete / Pin | Create Pending Proposal | Approve / Reject Pending |
    | :--- | :--- | :--- | :--- | :--- |
    | `workspace` | 工作区任意角色 (`viewer`+) | 仅 `owner` / `admin` | `editor`+（含自动提炼） | 仅 `owner` / `admin` |
    | `user` | 仅 `ownerUserId === auth.userId` 且同 `workspaceId` | 仅本人 (`ownerUserId === auth.userId`) | N/A（本人直接生效） | N/A |
    | `project` | `loadProjectOrThrow(..., projects:read)` | `loadProjectOrThrow(..., projects:write + editor+)` | N/A（直接生效） | N/A |
  - **防跨租户资产引用校验**：写入/更新 `linkedAssetIds`（单条上限 5 个）时，查询 `assets` 表确认所有 ID 均属于 `auth.workspaceId` 且 `trashed = false`，否则抛 `INVALID_ARGUMENT`；读取与召回时批量 JOIN `assets` + `asset_versions` 补齐 `linkedAssets`（若资产后续被删除，优雅标记 `missing: true` 而不报错）。
  - **容量与字段保护**：
    - `title` ≤ 160 字符，`content` ≤ 2000 字符，`tags` ≤ 12 个（单项 ≤ 40 字符）。
    - 每作用域软上限保护（默认 `workspace`: 200、`user`: 200、`project`: 100 条 `active` 记忆），防止无限膨胀。
  - **核心方法**：
    - `listMemories(auth, filter)`（支持 `scope`、`projectId`、`category`、`status`、`pinned`、`query`、`limit`、`offset`）
    - `getMemory(auth, memoryId)`
    - `createMemory(auth, input)`（自动按角色与来源决定 `active` 还是 `pending`，自动写 `agent_memory_events`）
    - `updateMemory(auth, memoryId, patch)`
    - `supersedeMemory(auth, targetId, replacementInput)`（原子事务：新建条目并将旧条目设为 `status = 'superseded', supersededById = newId`）
    - `reviewPendingMemory(auth, memoryId, decision: 'approve' | 'reject', edits?)`（仅 `owner` / `admin`）
    - `undoMemoryEvent(auth, eventId)`（支持一键撤销自动写入或恢复被 `superseded` 的旧版本）
    - `deleteMemory(auth, memoryId)`（硬删并记录 `deleted` 事件）
    - `buildCoreMemoryContext(auth, { projectId, maxChars })`：
      - 按固定优先级选出高价值常驻记忆：`project` 置顶 → `workspace` 置顶 → `user` 置顶 → `project` 高重要性最近决策 → `workspace` 高重要性品牌规范 → `user` 高重要性偏好；
      - 严格在 `maxChars`（默认 4500 字符 ≈ 1200–1500 tokens）内截断，渲染为结构化 Markdown 块，并附带关联资产的 `assetId` / `name` / `modality` 提示；
      - 返回 `{ promptBlock: string; recalled: RecalledMemorySummary[]; memoryIds: string[] }`。

---

#### 1.4 REST API 路由与 MCP 工具/资源

##### [NEW] [memories.ts](file:///Users/zhengqun/Code/ai/openmotion/src/routes/memories.ts)
- 挂载到 `/motion-api/memories`（在 [api.ts](file:///Users/zhengqun/Code/ai/openmotion/src/entrypoints/api.ts) 中接入 `authMiddleware`）：
  - `GET /motion-api/memories`：按 `scope` / `projectId` / `category` / `status` / `query` 列表查询，同时返回 `pendingCount`（供前端小红点展示）。
  - `POST /motion-api/memories`：创建记忆或提案（Zod 严格校验）。
  - `GET /motion-api/memories/:id`：获取单条详情（含 `supersededById` 链及 `linkedAssets`）。
  - `PATCH /motion-api/memories/:id`：编辑内容、标签、置顶、启用/禁用、挂载资产。
  - `DELETE /motion-api/memories/:id`：删除记忆。
  - `POST /motion-api/memories/:id/review`：`owner` / `admin` 审批工作区 `pending` 提案（`{ decision: 'approve' | 'reject', title?, content?, category?, tags?, pinned? }`）。
  - `GET /motion-api/memories/events`：按 `projectId` 或 `runId` 查询某轮对话的记忆召回/写入事件（供对话内回显组件消费）。
  - `POST /motion-api/memories/events/:eventId/undo`：一键撤销某次自动写入/覆盖。

##### [MODIFY] [phase1-tools.ts](file:///Users/zhengqun/Code/ai/openmotion/shared/phase1-tools.ts) & [tool-dispatcher.ts](file:///Users/zhengqun/Code/ai/openmotion/src/mcp/tool-dispatcher.ts) & [resources.ts](file:///Users/zhengqun/Code/ai/openmotion/src/mcp/resources.ts) & [server.ts](file:///Users/zhengqun/Code/ai/openmotion/src/mcp/server.ts)
- **新增 MCP 工具 `openmotion_memory`**：
  - `action`: `'list' | 'search' | 'save' | 'update' | 'delete' | 'propose'`
  - 参数：`scope`（默认 `user` 或按上下文选择）、`projectId`（缺省自动取 `boundProjectId`）、`category`、`title`、`content`、`tags`、`linkedAssetIds`、`pinned`、`importance`、`query`、`memoryId`、`limit`。
  - 描述清晰引导 Agent：当用户表达持久偏好、品牌/产品规范、避坑规则或项目核心决策时调用 `save`（若当前用户对 `workspace` 无管理员权限，服务端自动转为 `pending` 提案并在返回结果中明确告知 Agent “已提交为待团队管理员确认的记忆提案”）。
- **新增 MCP 资源 `openmotion://memory/context`**：
  - 在 `resources.ts` 中注册并在 `server.ts` 中透传 `auth` + `boundProjectId` 给 `readCloudMcpResource`；
  - 读取时调用 `memoryService.buildCoreMemoryContext`，返回面向外部 MCP 客户端（Claude Desktop / Cursor / Codex CLI）的 Markdown 记忆上下文，同时在 MCP Server `instructions` 中补充一句引导：开始新任务前优先读取 `openmotion://memory/context`。

---

#### 1.5 首轮上下文注入（兼容纯 Node `packages/local-agent-runner`）

##### [MODIFY] [types.ts](file:///Users/zhengqun/Code/ai/openmotion/packages/local-agent-runner/types.ts)
- 在 `EmbeddedPromptContext` 中新增纯数据可选字段（不引入任何 DB/Service 依赖）：
  ```ts
  readonly memoryContext?: string;
  readonly relevantMemoriesContext?: string;
  ```
- 在 `buildEmbeddedAgentPrompt` 中：
  - 当 `isFirstTurnInThread && ctx.memoryContext` 时，注入 `[Workspace, User & Project Memory]` 区块，并加一句简明使用指引（遵循其中品牌与个人规则；关联的 `assetId` 可直接用 `openmotion_assets_use(action="import_to_project")` 复用；发现新的长期偏好或品牌规范时可调用 `openmotion_memory` 保存）；
  - 当非首轮且存在 `ctx.relevantMemoriesContext`（M2 启用）时，注入 `[Relevant Memories for This Turn]` 紧凑区块。

##### [MODIFY] [runner-service.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/local-agent/runner-service.ts)
- 在 `LocalAgentRunnerDeps` 中注入可选的 `memory?: MemoryService` 与 `memorySearch?: MemorySearchService`。
- 在 `prepareClientTurn` 与 `runTurn` 中：
  - 当 `request.useMemory !== false` 且 `isFirstTurnInThread` 时，调用 `memory.buildCoreMemoryContext(auth, { projectId: project.id })`，将结果拼入 `buildEmbeddedAgentPrompt`，记录本轮 `recalled` 事件与已注入 ID 集合（写入 `project.sourceMeta.localAgentInjectedMemoryIds[provider]`），并在 `ClientPreparedTurn` 返回 `recalledMemories` 供 Studio 实时展示。
  - 在 `resetProjectThreadInternal` 重置线程时，同步清理对应 `provider` 的 `localAgentInjectedMemoryIds`。

---

#### 1.6 Studio 设置页「记忆管理」（M1 基础 UI）

##### [MODIFY] [workspacePageRouting.ts](file:///Users/zhengqun/Code/ai/openmotion/studio/src/motion/workspacePageRouting.ts) & [settingsMeta.ts](file:///Users/zhengqun/Code/ai/openmotion/studio/src/motion/settingsMeta.ts) & [SettingsCenter.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/motion/SettingsCenter.tsx)
- 在 `settingsSections` 新增 `'memory'`，在 `SettingsCenter` 导航栏挂接「记忆 / Memory」入口（带 `pendingCount` 徽标）。

##### [NEW] [memoryClient.ts](file:///Users/zhengqun/Code/ai/openmotion/studio/src/motion/memoryClient.ts) & [MemorySettings.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/motion/MemorySettings.tsx) & [MemoryEditorModal.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/motion/MemoryEditorModal.tsx)
- 严格遵循 `packages/design-system` 语义 Token、实心不透明表面（无 `backdrop-filter`）、`open-design-ui` 的 `Button` / `IconButton`、`useToast` + `StudioToastViewport` 与 `useI18n()`：
  - Tab 切换：**个人偏好（Personal）** / **工作区共享（Workspace）** / **待确认提案（Pending Review）**。
  - 搜索框 + 分类筛选下拉（非模态锚定 `Menu`）+ 置顶/禁用开关 + 关联素材缩略卡片展示。
  - `MemoryEditorModal` 支持新增/编辑标题、分类、正文、标签、重要度、置顶开关，并复用现有 `AssetPicker` 挂载最多 5 个工作区素材库资产。

---

### Milestone 2（M2）：本地 Embedding 服务、`pgvector` 混合检索、每轮增量召回、侧栏记忆抽屉与对话内回显

#### 2.1 独立共享 `TextEmbeddingService`（直连本地 Sidecar，完全解耦 New API）

##### [NEW] [embedding-service.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/embedding-service.ts)
- 提供统一的文本向量化服务接口 `TextEmbeddingService`（同时可供后续语义素材库计划直接复用，避免将本地 Embedding 强绑定到 `NewApiModelGateway`）：
  ```ts
  export interface TextEmbeddingService {
    readonly enabled: boolean;
    readonly model: string;
    readonly dimensions: number;
    embedTexts(
      texts: readonly string[],
      options?: { signal?: AbortSignal },
    ): Promise<{ readonly embeddings: readonly number[][]; readonly model: string }>;
  }
  ```
- **三种运行模式**：
  1. **本地/独立 HTTP 模式（生产默认）**：当 `EMBEDDING_BASE_URL` 已配置时，直接请求 `${EMBEDDING_BASE_URL}/v1/embeddings`（显式受信任的私有内网 origin，不削弱用户外部 URL 的 SSRF 防护；若配置了 `EMBEDDING_API_KEY` 则附带 `Authorization: Bearer`），自动分批（如每批 16–32 条）、校验返回向量维度与 `EMBEDDING_DIMENSIONS`（1024）一致且数值有限，并在输出层按需做 L2 归一化。
  2. **Mock 模式（`MODEL_GATEWAY_MODE=mock`）**：基于确定性文本 n-gram 哈希生成 1024 维单位归一化向量，保证本地开发与 CI 集成测试零外部依赖、结果可复现。
  3. **未配置降级模式**：当 `EMBEDDING_BASE_URL` 未配置且非 mock 时，`enabled = false`，检索层自动平滑退回 `pg_trgm + tsvector` 全文检索，不报错。

---

#### 2.2 混合检索引擎与每轮增量召回

##### [NEW] [memory-search-service.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/memory-search-service.ts)
- 实现 `MemorySearchService.searchMemories(auth, input)`：
  - **作用域过滤**：严格限定 `workspace_id = auth.workspaceId`、`status = 'active'`，并仅允许访问 `(scope = 'workspace') OR (scope = 'user' AND owner_user_id = auth.userId) OR (scope = 'project' AND project_id = input.projectId)`。
  - **双路并行召回 + RRF 融合（`k = 60`）**：
    1. **关键词/全文路**：`pg_trgm` `word_similarity` + `ILIKE` + `ts_rank_cd(to_tsvector('simple', search_text), plainto_tsquery('simple', query))`；
    2. **语义向量路**（当 `embeddingService.enabled === true` 时）：调用本地 `embeddingService.embedTexts([query])`，执行 `embedding <=> $queryVec` Top-30 余弦距离召回；
    3. **综合打分**：`rrfScore * importanceWeight * scopeBoost`（当前项目 > 个人偏好 > 工作区通用），并过滤低于相关性阈值的噪音结果。
  - **自动降级与超时保护**：调用 `embeddingService.embedTexts` 若失败或超过 `MEMORY_RECALL_TIMEOUT_MS`（1500ms），自动静默降级到关键词路，绝不阻塞 Agent 正常对话。
- 在 `MemoryService.createMemory` / `updateMemory` 时，异步/非阻塞计算并回填 `embedding`（失败不影响写入成功，支持回填脚本补算）。

##### [MODIFY] [local-agent-chat.ts](file:///Users/zhengqun/Code/ai/openmotion/shared/local-agent-chat.ts) & [local-agent.ts](file:///Users/zhengqun/Code/ai/openmotion/src/routes/local-agent.ts) & [runner-service.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/local-agent/runner-service.ts)
- `LocalAgentTurnRequest` 新增可选字段 `useMemory?: boolean`（默认 `true`），并在 `/motion-api/local-agent/projects/:projectId/turns` 与 `/motion-api/agent-bridge/projects/:projectId/turns/prepare` 中校验透传。
- `ClientPreparedTurn` 与 `AgentStreamEvent`（`run_started` / 新增 `memory_recalled` / `memory_saved` 事件）携带精简的 `recalledMemories: RecalledMemorySummary[]`。
- **后续轮次增量召回**：在 `prepareClientTurn` / `runTurn` 中，若 `useMemory !== false` 且 `!isFirstTurnInThread`，用 `cleanPrompt` 调用 `memorySearch.searchMemories`（排除本线程 `localAgentInjectedMemoryIds[provider]` 中已注入过的 ID，最多取 Top 5、上限 1800 字符），命中则写入 `relevantMemoriesContext` 并追加已注入 ID、记录 `recalled` 事件、更新 `useCount` / `lastUsedAt`。

---

#### 2.3 Studio Agent 侧栏快捷记忆抽屉与对话内轻量回显

##### [NEW] [AgentMemoryDrawer.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/components/agent/AgentMemoryDrawer.tsx) & [AgentMemoryFeedbackPill.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/components/agent/AgentMemoryFeedbackPill.tsx)
- **`AgentMemoryDrawer`**：嵌入 [AgentSidebarPanel.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/components/agent/AgentSidebarPanel.tsx) 顶部工具栏按钮（实心非模态 Popover/侧滑抽屉，使用设计系统 Token）：
  - 顶部提供 **本次对话启用记忆** 开关（对应 `useMemory`，关闭时呈“无痕模式”提示，既不注入记忆也不触发后台提炼）；
  - 分组展示当前生效的 **本项目记忆**、**个人核心记忆**、**工作区核心记忆**；
  - 支持快捷新增本项目/个人记忆、一键置顶/禁用、以及跳转到设置页完整记忆管理。
- **`AgentMemoryFeedbackPill`**：挂在对话消息气泡上下方的紧凑折叠药丸（默认单行不占位）：
  - 召回提示：`已参考 3 条记忆`（展开后列出标题与层级标签，点击可跳转编辑）；
  - 写入提示：`已记住 1 条新记忆` / `已提交 1 条工作区记忆待审批`（展开后提供 **编辑** / **撤销** / 管理员 **立即采纳** 快捷操作）。

##### [MODIFY] [agentPanelStore.ts](file:///Users/zhengqun/Code/ai/openmotion/studio/src/components/agent/agentPanelStore.ts) & [localAgentClient.ts](file:///Users/zhengqun/Code/ai/openmotion/studio/src/components/agent/localAgentClient.ts) & [AgentSidebarPanel.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/components/agent/AgentSidebarPanel.tsx)
- 在 `agentPanelStore` 维护 per-project `useMemory` 开关与每条消息关联的 `memoryEvents`（从 `prepareClientTurn` / SSE 事件以及 `/motion-api/memories/events` 同步）。

---

### Milestone 3（M3）：后台异步提炼、语义冲突软归档与工作区审批流

#### 3.1 `PlatformModelGateway.completeJson`（轻量结构化文本调用）

##### [MODIFY] [model-gateway.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/model-gateway.ts) & [newapi-adapter.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/newapi-adapter.ts) & [mock-model-adapter.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/mock-model-adapter.ts)
- 在 `PlatformModelGateway` 新增可选方法：
  ```ts
  completeJson?<T = Record<string, unknown>>(
    ctx: GatewayCallContext,
    input: {
      systemPrompt: string;
      userPrompt: string;
      modelId?: string;
      temperature?: number;
      maxTokens?: number;
    },
  ): Promise<{ readonly data: T; readonly model: string }>;
  ```
- `NewApiModelGateway.completeJson`：调用 New API `POST /v1/chat/completions`（带 JSON 提取与容错解析，兼容不支持 `response_format: json_object` 的上游模型）。
- `MockModelGateway.completeJson`：提供确定性规则模拟返回，便于 CI 覆盖自动提炼、冲突 `supersede` 与 `workspace` 待审批分支。

---

#### 3.2 BullMQ 独立队列与后台异步提炼 Worker

##### [MODIFY] [jobs.ts](file:///Users/zhengqun/Code/ai/openmotion/src/contracts/jobs.ts) & [queues.ts](file:///Users/zhengqun/Code/ai/openmotion/src/infra/queues.ts) & [worker.ts](file:///Users/zhengqun/Code/ai/openmotion/src/workers/worker.ts)
- 在 `QUEUE_NAMES` 新增 `memoryExtract: 'memory-extract'`（独立队列，避免影响实时媒体上传与导出渲染；自定义 jobId 严格使用 `__` 分隔如 `memext__${projectId}__${runId}`，遵循 BullMQ v5 约束；重试 2 次指数退避）。
- 定义 `memoryExtractPayloadSchema`：
  ```ts
  export const memoryExtractPayloadSchema = z.object({
    workspaceId: uuidSchema,
    userId: uuidSchema,
    userRole: z.enum(['owner', 'admin', 'editor', 'viewer']),
    projectId: uuidSchema,
    sessionId: uuidSchema,
    runId: uuidSchema,
  });
  ```
- 在 `worker.ts` 的 `role === 'media'` 运行时注册 `memory-extract` 消费者（`concurrency: 2`）。

##### [NEW] [memory-extract.ts](file:///Users/zhengqun/Code/ai/openmotion/src/workers/memory-extract.ts)
- 实现 `processMemoryExtractJob` 核心流水线：
  1. **前置门控与防刷过滤**：
     - 校验 `MEMORY_ENABLED && MEMORY_EXTRACTION_ENABLED && NEW_API_MEMORY_MODEL` 且 `modelGateway.completeJson` 可用；
     - 拉取该 `sessionId` 最近 4–6 条 `session_messages`；若最新一轮用户输入过短或属于无信息量指令（如“继续”“好的”“导出”），直接跳过零消耗退出；
     - 跳过本 `runId` 已由 Agent 通过 `openmotion_memory` 刚显式写入的同语义条目（通过 `agent_memory_events` 查重）。
  2. **拉取候选已有记忆**：取当前 `project` / `user` / `workspace` 下最相关的现有 `active` 记忆摘要（最多 30 条）连同对话片段交给 `completeJson`。
  3. **严格结构化抽取 Prompt & Zod 校验**：
     - 输出 `operations: Array<{ op: 'add' | 'supersede'; scope: 'workspace' | 'user' | 'project'; category; title; content; tags; importance; confidence; targetMemoryId?; linkedAssetIds?; reason }>`；
     - 过滤 `confidence < 0.75` 的低置信度条目，单轮最多落库 3 条，防止噪音泛滥。
  4. **分级治理与语义去重落库**：
     - **相似度预检**：对每条候选计算 embedding（若可用），在同作用域内查找 cosine similarity `>= 0.90` 的已有 `active` 条目；若高度重复则跳过（或仅更新 `updatedAt`），若存在矛盾且模型给出 `supersede`（或 similarity 在 `0.78..0.90` 且内容更新），执行 `supersedeMemory` 软归档旧条目；
     - **`user` & `project`**：直接以 `status = 'active', source = 'auto_extract'` 落库；
     - **`workspace`**：无论触发者是什么角色，后台自动提炼一律以 `status = 'pending', source = 'auto_extract'` 进入团队待确认队列（防静默污染团队规范）；
     - 写入 `agent_memory_events` 记录 `sourceRunId = runId`，前端通过已有轮询/事件刷新展示“新记住 / 待审批”反馈药丸。

##### [MODIFY] [runner-service.ts](file:///Users/zhengqun/Code/ai/openmotion/src/services/local-agent/runner-service.ts)
- 在 `completeClientTurn` 与 `runTurn` 正常完成（`status === 'completed'`）且该轮 `useMemory !== false` 时，调用 `queues.enqueueMemoryExtract(...)` 非阻塞入队（记录 `useMemory` 到 `activeRun` 或短时 Redis/内存映射中以供 `completeClientTurn` 读取）。

##### [NEW] [backfill-memory-embeddings.ts](file:///Users/zhengqun/Code/ai/openmotion/scripts/backfill-memory-embeddings.ts)
- 存量记忆向量补算脚本：当部署环境后续启用本地 Embedding Sidecar 或更换 `EMBEDDING_MODEL` 时，一键批量补算所有 `status = 'active'` 且 `embedding IS NULL`（或指定 `--all`）记忆的向量。

---

#### 3.3 工作区审批流与撤回 UI 完善

##### [MODIFY] [MemorySettings.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/motion/MemorySettings.tsx) & [AgentMemoryFeedbackPill.tsx](file:///Users/zhengqun/Code/ai/openmotion/studio/src/components/agent/AgentMemoryFeedbackPill.tsx)
- 在 `MemorySettings`「待确认提案」Tab 中支持 `owner` / `admin` 查看提案来源（哪位成员 / 哪个项目 / 自动提炼还是 Agent 提议）、对比拟替换的旧条目（若有）、**直接采纳**、**编辑后采纳** 或 **拒绝**。
- 在「历史/已替代」折叠视图中展示 `superseded` 链条，支持一键恢复旧版本。
- 对话内回显药丸支持一键调用 `POST /motion-api/memories/events/:eventId/undo` 撤回误提炼条目，并通过 `useToast` 给予轻量浮动反馈。

---

## Verification Plan

每个里程碑完成后执行对应边界的自动化检查与手工回归，全部通过后再进入下一阶段。

### Automated Tests

1. **数据库迁移与幂等性验证（真实 PostgreSQL `pgvector/pgvector:pg17`）**：
   - 在空库与已有 `0006` 数据的存量库上分别运行两次 `node --experimental-strip-types src/db/migrate.ts`，验证 `0007_agent_memories.sql` 幂等、CHECK 约束、GIN/HNSW 索引创建正常。
2. **后端核心单测与集成测试（Vitest / Node test runner）**：
   - `tests/memory-service.test.ts`：覆盖三层作用域 RBAC 隔离矩阵（含跨工作区/同工作区不同用户隐私越权拒绝、`editor` 写 `workspace` 自动转 `pending`、`owner`/`admin` 审批与拒绝、非法/跨工作区 `linkedAssetIds` 拒绝、`supersede` 软归档与 `undo` 恢复）。
   - `tests/memory-search-service.test.ts`：覆盖 `MODEL_GATEWAY_MODE=mock` 下 `pgvector` + `pg_trgm/tsvector` RRF 混合排序、未配置 Embedding 模型时的纯文本降级、超时兜底不阻塞。
   - `tests/memory-mcp-and-injection.test.ts`：覆盖 `openmotion_memory` 全部 action、`openmotion://memory/context` 资源读取、`buildEmbeddedAgentPrompt` 首轮核心注入字符预算截断、后续轮次增量召回已注入 ID 去重、`useMemory=false` 无痕跳过。
   - `tests/memory-extract-worker.test.ts`：覆盖低信息量短对话过滤、置信度阈值过滤、`user`/`project` 自动生效与 `supersede`、`workspace` 强制进 `pending`、与同轮 MCP 显式写入的去重。
3. **项目级全量检查**：
   - 运行 `npm run check`
   - 运行 `npm run typecheck:studio`
   - 运行 `npm run build:studio`
   - 运行 `npm run design:check`（确保新增 Studio 组件无违规原生 `<button>`、无硬编码颜色与无 `backdrop-filter`）
   - 运行新增前端组件测试：`studio/src/motion/MemorySettings.test.tsx` 与 `studio/src/components/agent/AgentMemoryDrawer.test.tsx`

### Manual Verification

1. **三层隔离与资产关联**：
   - 使用两个不同用户（如 `owner` 与 `editor`）登录同一工作区：验证 `owner` 在设置页创建带 LOGO 资产引用的 `workspace` 记忆后，双方新建项目的 Agent 首轮对话均可看到该品牌规范与资产 ID 并能自动导入 LOGO；验证双方各自创建的 `user` 记忆互相不可见。
2. **双通道写入与审批闭环**：
   - 在编辑器 Agent 侧栏输入“记住我以后产品片都喜欢快节奏 1.5s 切镜，不要用居中字幕”，确认 Agent 调用 `openmotion_memory` 保存为 `user` 记忆并在对话中显示轻量写入回显，点击「撤销」可回滚；
   - 以 `editor` 身份在对话中提到新的品牌 Slogan，确认后台异步提炼后在 `workspace`「待确认提案」Tab 出现提案卡片，切回 `owner` 点击「编辑并采纳」后正式生效。
3. **跨对话 / 切换 CLI 延续性与无痕开关**：
   - 在同一项目重置 CLI 线程或从 Claude 切换到 Codex，确认项目级决策记忆与个人/团队核心记忆仍在新首轮被注入；
   - 在侧栏记忆抽屉关闭「本次对话启用记忆」，发送测试消息，确认请求未注入记忆且后台不触发提炼任务。
4. **外部 MCP 客户端与明暗主题验证**：
   - 通过外部 MCP 客户端连接 `/mcp`，验证 `resources/read("openmotion://memory/context")` 与 `tools/call("openmotion_memory")` 正常；
   - 在 Studio 亮色与暗色主题、窄屏布局下检查设置页「记忆管理」、侧栏记忆抽屉与对话内回显药丸的视觉层级与 Toast 交互。
