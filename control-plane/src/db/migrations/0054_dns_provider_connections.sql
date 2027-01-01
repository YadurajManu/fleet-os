CREATE TABLE "dns_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"created_by_user_id" uuid,
	"provider" text NOT NULL,
	"auth_kind" text NOT NULL,
	"provider_account_id" text,
	"provider_account_name" text,
	"encrypted_access_token" jsonb NOT NULL,
	"encrypted_refresh_token" jsonb,
	"token_expires_at" timestamp with time zone,
	"scopes" text,
	"status" text DEFAULT 'connected' NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dns_connections_provider_check" CHECK ("provider" IN ('cloudflare')),
	CONSTRAINT "dns_connections_auth_kind_check" CHECK ("auth_kind" IN ('oauth', 'api_token')),
	CONSTRAINT "dns_connections_status_check" CHECK ("status" IN ('connected', 'expired', 'revoked', 'error'))
);
--> statement-breakpoint
CREATE TABLE "domain_dns_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"domain_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"connection_id" uuid,
	"provider" text,
	"zone_id" text,
	"zone_name" text,
	"hostname" text NOT NULL,
	"state" text DEFAULT 'PENDING' NOT NULL,
	"ownership_verified" boolean DEFAULT false NOT NULL,
	"managed_records" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tls_status" text,
	"detected_provider" text,
	"last_verified_at" timestamp with time zone,
	"last_error" text,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"next_retry_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "domain_dns_configs_state_check" CHECK ("state" IN ('PENDING', 'DETECTING_PROVIDER', 'AWAITING_AUTHORIZATION', 'AUTHORIZED', 'AWAITING_CONFIRMATION', 'CONFIGURING_DNS', 'VERIFYING_OWNERSHIP', 'WAITING_FOR_PROPAGATION', 'CONFIGURING_INGRESS', 'PROVISIONING_TLS', 'ACTIVE', 'DEGRADED', 'FAILED', 'DISCONNECTED'))
);
--> statement-breakpoint
CREATE TABLE "dns_change_audits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"actor_user_id" uuid,
	"domain_id" uuid,
	"connection_id" uuid,
	"hostname" text NOT NULL,
	"operation" text NOT NULL,
	"provider_record_id" text,
	"previous" jsonb,
	"next" jsonb,
	"result" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dns_connections" ADD CONSTRAINT "dns_connections_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "domain_dns_configs" ADD CONSTRAINT "domain_dns_configs_domain_id_service_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."service_domains"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "domain_dns_configs" ADD CONSTRAINT "domain_dns_configs_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "domain_dns_configs" ADD CONSTRAINT "domain_dns_configs_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "domain_dns_configs" ADD CONSTRAINT "domain_dns_configs_connection_id_dns_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."dns_connections"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dns_change_audits" ADD CONSTRAINT "dns_change_audits_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "dns_connections_org_idx" ON "dns_connections" USING btree ("org_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "domain_dns_configs_domain_key" ON "domain_dns_configs" USING btree ("domain_id");
--> statement-breakpoint
CREATE INDEX "domain_dns_configs_state_idx" ON "domain_dns_configs" USING btree ("state","next_retry_at");
--> statement-breakpoint
CREATE INDEX "domain_dns_configs_org_idx" ON "domain_dns_configs" USING btree ("org_id");
--> statement-breakpoint
CREATE INDEX "dns_change_audits_org_idx" ON "dns_change_audits" USING btree ("org_id","created_at");
--> statement-breakpoint
CREATE INDEX "dns_change_audits_domain_idx" ON "dns_change_audits" USING btree ("domain_id");
