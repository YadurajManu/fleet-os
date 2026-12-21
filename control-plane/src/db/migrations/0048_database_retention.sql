ALTER TYPE "public"."database_backup_state" ADD VALUE 'expired';--> statement-breakpoint
ALTER TABLE "database_backup_schedules" ADD COLUMN "retention_days" integer;--> statement-breakpoint
ALTER TABLE "database_backups" ADD COLUMN "scheduled" boolean DEFAULT false NOT NULL;