ALTER TABLE "database_replications" ADD COLUMN "last_healthy_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "database_replications" ADD COLUMN "last_lag_bytes" bigint;--> statement-breakpoint
ALTER TABLE "database_replications" ADD COLUMN "failure_count" integer DEFAULT 0 NOT NULL;