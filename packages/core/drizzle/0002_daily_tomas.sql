CREATE TABLE "edges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"src_type" text NOT NULL,
	"src_id" text NOT NULL,
	"dst_type" text NOT NULL,
	"dst_id" text NOT NULL,
	"kind" text NOT NULL,
	"confidence" double precision NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "edges_confidence_chk" CHECK ("edges"."confidence" >= 0 AND "edges"."confidence" <= 1)
);
--> statement-breakpoint
CREATE TABLE "symbols" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"file_id" uuid NOT NULL,
	"name" text NOT NULL,
	"qualified_name" text NOT NULL,
	"kind" text NOT NULL,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"signature" text,
	"parent_symbol_id" uuid,
	"exported" boolean DEFAULT false NOT NULL,
	CONSTRAINT "symbols_line_range_chk" CHECK ("symbols"."start_line" >= 1 AND "symbols"."start_line" <= "symbols"."end_line")
);
--> statement-breakpoint
ALTER TABLE "edges" ADD CONSTRAINT "edges_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "symbols" ADD CONSTRAINT "symbols_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "symbols" ADD CONSTRAINT "symbols_parent_symbol_id_symbols_id_fk" FOREIGN KEY ("parent_symbol_id") REFERENCES "public"."symbols"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "edges_repo_id_kind_idx" ON "edges" USING btree ("repo_id","kind");--> statement-breakpoint
CREATE INDEX "edges_src_id_idx" ON "edges" USING btree ("src_id");--> statement-breakpoint
CREATE INDEX "edges_dst_id_idx" ON "edges" USING btree ("dst_id");--> statement-breakpoint
CREATE INDEX "symbols_file_id_idx" ON "symbols" USING btree ("file_id");