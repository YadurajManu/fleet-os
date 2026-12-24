ALTER TYPE "public"."database_operation_kind" ADD VALUE 'replica';--> statement-breakpoint
ALTER TYPE "public"."database_operation_kind" ADD VALUE 'promote';--> statement-breakpoint
CREATE TABLE "database_replications" (
	"primary_id" uuid NOT NULL,
	"replica_id" uuid NOT NULL,
	"automatic_failover" boolean DEFAULT false NOT NULL,
	"last_failure_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "database_replications_primary_id_replica_id_pk" PRIMARY KEY("primary_id","replica_id"),
	CONSTRAINT "database_replications_replica_id_unique" UNIQUE("replica_id"),
	CONSTRAINT "database_replications_distinct_check" CHECK ("database_replications"."primary_id" <> "database_replications"."replica_id")
);
--> statement-breakpoint
ALTER TABLE "tenant_databases" ADD COLUMN "replica_of_id" uuid;--> statement-breakpoint
ALTER TABLE "database_replications" ADD CONSTRAINT "database_replications_primary_id_tenant_databases_id_fk" FOREIGN KEY ("primary_id") REFERENCES "public"."tenant_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_replications" ADD CONSTRAINT "database_replications_replica_id_tenant_databases_id_fk" FOREIGN KEY ("replica_id") REFERENCES "public"."tenant_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "database_replications_primary_idx" ON "database_replications" USING btree ("primary_id");