CREATE TABLE "deployment_crashes" (
	"deployment_id" uuid PRIMARY KEY NOT NULL,
	"container_id" text NOT NULL,
	"state" text,
	"exit_code" integer,
	"oom_killed" boolean DEFAULT false NOT NULL,
	"restarts" integer DEFAULT 0 NOT NULL,
	"health" text,
	"error" text,
	"memory_limit_mb" integer,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"logs" text DEFAULT '' NOT NULL,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deployment_crashes" ADD CONSTRAINT "deployment_crashes_deployment_id_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deployment_crashes_captured_idx" ON "deployment_crashes" USING btree ("captured_at");