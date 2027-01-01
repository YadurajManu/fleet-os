import { z } from 'zod'

/**
 * Fail fast and loudly on bad configuration. A control plane that boots with
 * a missing master key and only discovers it when someone stores a secret is
 * worse than one that refuses to start.
 */
const schema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters — generate with: openssl rand -base64 32'),
  SECRETS_MASTER_KEY: z
    .string()
    .min(1)
    .refine((v) => Buffer.from(v, 'base64').length === 32, {
      message: 'SECRETS_MASTER_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)',
    }),
  HEARTBEAT_INTERVAL_SEC: z.coerce.number().int().min(1).max(300).default(5),
  HEARTBEAT_MISS_THRESHOLD: z.coerce.number().int().min(1).max(20).default(3),
  /** Publicly reported to agents and diagnostics; set during release builds. */
  CONTROL_PLANE_VERSION: z.string().max(32).default('0.2.0'),
  FLEET_REVISION: z.string().max(64).default('unknown'),
  /**
   * Email delivery. Both are optional and only do anything together: without
   * them the control plane runs normally and alert rules with an email channel
   * log instead of sending, which is the right default for a self-hoster who
   * never wanted mail in the first place.
   */
  /* Explaining failed deploys.
   *
   * Operator-configured, not per fleet. Whoever runs the control plane holds
   * the key and pays for the calls; a user should not have to find a provider
   * and paste a credential to be told why their build broke. Absent means the
   * feature is simply off. */
  AI_API_KEY: z.string().optional(),
  AI_BASE_URL: z.string().url().refine(v => { const u = new URL(v); return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash && !u.pathname.endsWith('/chat/completions') }, 'Use an HTTP(S) API root without credentials, query parameters or /chat/completions').default('https://agentrouter.org/v1'),
  AI_MODEL: z.string().trim().min(1, 'Set AI_MODEL to an exact model ID from your provider').default('claude-sonnet-4-8'),
  /**
   * How many AI answers one person may generate per day, per feature.
   *
   * The operator holds the key and pays for the calls, so this is theirs to
   * set. Counted separately for each feature — a day spent reading failures
   * should not stop you generating a manifest — and per person, so one user
   * cannot exhaust a team's budget.
   */
  AI_DAILY_LIMIT: z.coerce.number().int().min(1).max(1000).default(20),

  RESEND_API_KEY: z.string().optional(),
  /** Envelope sender. Must be on a domain verified in Resend, or every send 403s. */
  MAIL_FROM: z.string().optional(),
  DATABASE_CONNECTOR_DIGEST: z.string().regex(/^sha256:[a-f0-9]{64}$/).or(z.literal('')).optional(),
  REGISTRY_URL: z.string().optional(),
  /** Optional read-only registry data mount for company Operations measurements. */
  OPS_REGISTRY_STORAGE_PATH: z.string().default(''),
  REGISTRY_CREDENTIALS: z.string().optional(),
  BUILDX_BUILDER: z.string().optional(),
  /**
   * Which builder serves which platform, as `linux/arm64=name,linux/amd64=name`.
   *
   * The control plane runs on amd64 and the fleet's nodes are mostly arm64, so
   * without this every arm64 image is produced by QEMU emulating an entire
   * Dockerfile — a `pip install` that takes forty seconds natively takes twenty
   * minutes, which is indistinguishable from a hang.
   *
   * Unset keeps today's behaviour exactly: one builder, whatever BUILDX_BUILDER
   * names, and QEMU for anything it cannot do natively.
   */
  BUILDX_PLATFORM_BUILDERS: z.string().optional(),
  /**
   * How much build cache to push back to the registry. "max" reuses the most
   * between builds; "min" uploads far less, which is what you want when the
   * registry is behind a proxy that caps request bodies — Cloudflare's free
   * plan rejects anything over 100MB. "off" disables the export.
   */
  BUILDX_CACHE_MODE: z.enum(['max', 'min', 'off']).default('max'),
  /** Root the build runner checks out repositories into. */
  BUILD_REGISTRY_URL: z.string().url().optional(),
  BUILD_MODE: z.enum(['agent', 'local']).default('agent'),
  ALLOW_QEMU_FALLBACK: z.enum(['true','false']).default('false').transform(v => v === 'true'),
  BUILD_WORKDIR: z.string().default('/tmp/fleet-os/builds'),
  /**
   * Where volume backups are stored. Deliberately not under BUILD_WORKDIR:
   * that is scratch space and gets cleaned, and a backup is the one thing here
   * that cannot be regenerated.
   */
  BACKUP_DIR: z.string().default('/var/lib/fleet-os/backups'),
  BUILD_TIMEOUT_MS: z.coerce.number().int().default(20 * 60_000),
  /** Differs between source (src/db/migrations) and the built image. */
  MIGRATIONS_DIR: z.string().default('src/db/migrations'),
  /** Served at /install, with this control plane's address substituted in. */
  INSTALL_SCRIPT_PATH: z.string().default('../scripts/install.sh'),
  /**
   * The public API origin agents use. Required when /install is also exposed
   * through a dashboard reverse proxy whose API lives under /api.
   */
  PUBLIC_API_URL: z.string().url().optional(),
  /** Cross-compiled agent binaries, served at /install/fleet-agent-<os>-<arch>. */
  AGENT_BIN_DIR: z.string().default('../agent/dist'),
  PORT: z.coerce.number().int().default(8080),
  /** Public edge. Separate listener from the API, which is not internet-facing. */
  INGRESS_PORT: z.coerce.number().int().default(8081),
  INGRESS_ENABLED: z.coerce.boolean().default(true),
  /** Zone for managed hostnames: <service>.<fleet>.<zone> */
  INGRESS_ZONE: z.string().default('fleetos.app'),
  /** Shared secret for git webhook signatures. Unset disables verification. */
  WEBHOOK_SECRET: z.string().min(16).optional(),
  /** App ID and Client ID are public identifiers; only the key is secret. */
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_CLIENT_ID: z.string().optional(),
  GITHUB_APP_CLIENT_SECRET: z.string().optional(),
  GITHUB_APP_PRIVATE_KEY_PATH: z.string().default('./github-app.pem'),
  /**
   * The App's URL slug, from https://github.com/apps/<slug>. Needed to send a
   * user into the install flow; without it they must find the App themselves
   * and the installation cannot be bound to their org automatically.
   */
  GITHUB_APP_SLUG: z.string().optional(),
  /**
   * Where to send a browser after GitHub redirects back from an install.
   * Falls back to the request's own origin, which is right for a control plane
   * serving the dashboard from the same host.
   */
  PUBLIC_DASHBOARD_URL: z.string().url().optional(),
  /**
   * Cloudflare OAuth client for automatic custom-domain DNS. All three must
   * be set together. Absent, the dashboard keeps the existing manual DNS flow.
   */
  CLOUDFLARE_OAUTH_CLIENT_ID: z.string().optional(),
  CLOUDFLARE_OAUTH_CLIENT_SECRET: z.string().optional(),
  CLOUDFLARE_OAUTH_REDIRECT_URI: z.string().url().optional(),
  CLOUDFLARE_OAUTH_SCOPES: z.string().default('zone.read dns.write offline_access'),
  /**
   * Optional dedicated key for DNS provider tokens. Falls back to
   * SECRETS_MASTER_KEY so an existing install can turn this on without a
   * second secret. Must be 32 bytes, base64, when set.
   */
  DNS_CREDENTIAL_ENCRYPTION_KEY: z
    .string()
    .optional()
    .refine((v) => !v || Buffer.from(v, 'base64').length === 32, {
      message: 'DNS_CREDENTIAL_ENCRYPTION_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)',
    }),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
})

export type Config = z.infer<typeof schema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env.AI_API_KEY?.trim() && !env.AI_MODEL?.trim()) throw new Error('Invalid control-plane configuration: set AI_MODEL explicitly for the configured AI provider. Run npm run ai:check after choosing a model.')
  const parsed = schema.safeParse({ ...env, AI_MODEL: env.AI_MODEL?.trim() || undefined })
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join('.')}: ${i.message}`)
      .join('\n')
    throw new Error(`Invalid control-plane configuration:\n${issues}`)
  }
  return parsed.data
}
