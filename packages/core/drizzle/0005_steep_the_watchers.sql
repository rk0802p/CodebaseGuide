ALTER TABLE "files" ADD COLUMN "parse_status" text;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "parse_error" text;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "parsed_content_hash" text;