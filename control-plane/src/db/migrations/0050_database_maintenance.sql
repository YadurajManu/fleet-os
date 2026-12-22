CREATE TABLE "database_maintenance" (
	"database_id" uuid PRIMARY KEY NOT NULL,
	"interval_days" integer,
	"next_drill_at" timestamp with time zone,
	"drill_id" uuid,
	"drill_status" text,
	"drill_at" timestamp with time zone,
	"backup_id" uuid,
	"rotation" jsonb,
	"rotation_status" text,
	"rotated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "database_maintenance" ADD CONSTRAINT "database_maintenance_database_id_tenant_databases_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."tenant_databases"("id") ON DELETE cascade ON UPDATE no action;