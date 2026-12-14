CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_memories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	"scope" varchar(16) NOT NULL,
	"owner_user_id" uuid REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	"project_id" uuid REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action,
	"category" varchar(32) NOT NULL,
	"title" varchar(160) NOT NULL,
	"content" text NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"linked_asset_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"pinned" boolean DEFAULT false NOT NULL,
	"importance" smallint DEFAULT 3 NOT NULL,
	"status" varchar(16) DEFAULT 'active' NOT NULL,
	"source" varchar(16) DEFAULT 'manual' NOT NULL,
	"source_run_id" uuid,
	"confidence" double precision,
	"superseded_by_id" uuid REFERENCES "public"."agent_memories"("id") ON DELETE set null ON UPDATE no action,
	"search_text" text NOT NULL,
	"embedding" vector(1024),
	"embedding_model" varchar(160),
	"created_by_user_id" uuid REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action,
	"approved_by_user_id" uuid REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action,
	"approved_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"use_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_agent_memories_scope" CHECK ("scope" IN ('workspace', 'user', 'project')),
	CONSTRAINT "chk_agent_memories_category" CHECK ("category" IN ('brand', 'product', 'preference', 'pitfall', 'project_decision')),
	CONSTRAINT "chk_agent_memories_status" CHECK ("status" IN ('active', 'pending', 'disabled', 'superseded', 'rejected')),
	CONSTRAINT "chk_agent_memories_source" CHECK ("source" IN ('manual', 'agent_tool', 'auto_extract')),
	CONSTRAINT "chk_agent_memories_importance" CHECK ("importance" >= 1 AND "importance" <= 5),
	CONSTRAINT "chk_agent_memories_confidence" CHECK ("confidence" IS NULL OR ("confidence" >= 0 AND "confidence" <= 1)),
	CONSTRAINT "chk_agent_memories_use_count" CHECK ("use_count" >= 0),
	CONSTRAINT "chk_agent_memories_scope_target" CHECK (
		("scope" = 'workspace' AND "owner_user_id" IS NULL AND "project_id" IS NULL)
		OR ("scope" = 'user' AND "owner_user_id" IS NOT NULL AND "project_id" IS NULL)
		OR ("scope" = 'project' AND "project_id" IS NOT NULL AND "owner_user_id" IS NULL)
	)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_memory_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	"memory_id" uuid REFERENCES "public"."agent_memories"("id") ON DELETE set null ON UPDATE no action,
	"project_id" uuid REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action,
	"run_id" uuid,
	"actor_user_id" uuid REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action,
	"event_type" varchar(24) NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_agent_memory_events_type" CHECK ("event_type" IN ('recalled', 'created', 'proposed', 'updated', 'superseded', 'approved', 'rejected', 'disabled', 'deleted'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_memories_ws_scope_status" ON "agent_memories" USING btree ("workspace_id", "scope", "status", "pinned" DESC, "importance" DESC, "updated_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_memories_user_active" ON "agent_memories" USING btree ("workspace_id", "owner_user_id", "pinned" DESC, "updated_at" DESC) WHERE ("scope" = 'user' AND "status" = 'active');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_memories_project_active" ON "agent_memories" USING btree ("workspace_id", "project_id", "pinned" DESC, "updated_at" DESC) WHERE ("scope" = 'project' AND "status" = 'active');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_memories_trgm" ON "agent_memories" USING gin ("search_text" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_memories_fts" ON "agent_memories" USING gin (to_tsvector('simple', "search_text"));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_memories_vec" ON "agent_memories" USING hnsw ("embedding" vector_cosine_ops) WHERE ("embedding" IS NOT NULL AND "status" = 'active');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_memory_events_run" ON "agent_memory_events" USING btree ("workspace_id", "run_id", "created_at" DESC) WHERE ("run_id" IS NOT NULL);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_memory_events_project" ON "agent_memory_events" USING btree ("workspace_id", "project_id", "created_at" DESC) WHERE ("project_id" IS NOT NULL);
