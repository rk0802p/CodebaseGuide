CREATE TABLE "flows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"entrypoint_symbol_id" uuid,
	"label" text NOT NULL,
	"sha" text NOT NULL,
	"data" jsonb NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "git_stats" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"churn_commits" integer DEFAULT 0 NOT NULL,
	"distinct_authors" integer DEFAULT 0 NOT NULL,
	"last_changed_at" timestamp with time zone,
	"co_change" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"stage" text DEFAULT 'queued' NOT NULL,
	"progress_pct" integer DEFAULT 0 NOT NULL,
	"message" text,
	"error_code" text,
	"error_message" text,
	"partial" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_progress_pct_chk" CHECK ("jobs"."progress_pct" >= 0 AND "jobs"."progress_pct" <= 100)
);
--> statement-breakpoint
CREATE TABLE "llm_cache" (
	"cache_key" text PRIMARY KEY NOT NULL,
	"prompt_version" text NOT NULL,
	"model_class" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"response_text" text NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "progress" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"tour_id" uuid NOT NULL,
	"completed_stop_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"current_stop_index" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "summaries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"prompt_version" text NOT NULL,
	"input_hash" text NOT NULL,
	"model_class" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"content" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tours" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"audience" text NOT NULL,
	"goal" text DEFAULT '' NOT NULL,
	"sha" text NOT NULL,
	"data" jsonb NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "flows" ADD CONSTRAINT "flows_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flows" ADD CONSTRAINT "flows_entrypoint_symbol_id_symbols_id_fk" FOREIGN KEY ("entrypoint_symbol_id") REFERENCES "public"."symbols"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_stats" ADD CONSTRAINT "git_stats_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_stats" ADD CONSTRAINT "git_stats_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "progress" ADD CONSTRAINT "progress_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "progress" ADD CONSTRAINT "progress_tour_id_tours_id_fk" FOREIGN KEY ("tour_id") REFERENCES "public"."tours"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "summaries" ADD CONSTRAINT "summaries_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tours" ADD CONSTRAINT "tours_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "flows_repo_id_idx" ON "flows" USING btree ("repo_id");--> statement-breakpoint
CREATE UNIQUE INDEX "git_stats_repo_file_uidx" ON "git_stats" USING btree ("repo_id","file_id");--> statement-breakpoint
CREATE INDEX "jobs_repo_id_idx" ON "jobs" USING btree ("repo_id");--> statement-breakpoint
CREATE UNIQUE INDEX "progress_repo_tour_uidx" ON "progress" USING btree ("repo_id","tour_id");--> statement-breakpoint
CREATE UNIQUE INDEX "summaries_target_version_uidx" ON "summaries" USING btree ("target_type","target_id","prompt_version");--> statement-breakpoint
CREATE INDEX "summaries_repo_id_idx" ON "summaries" USING btree ("repo_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tours_repo_audience_goal_sha_uidx" ON "tours" USING btree ("repo_id","audience","goal","sha");