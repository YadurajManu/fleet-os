import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { relations, sql } from 'drizzle-orm'
import type { SealedSecret } from '../lib/crypto.js'
export * from './status-schema.js'

/* ── enums ─────────────────────────────────────────────────────────
   Kept as real Postgres enums rather than text + a check constraint:
   the scheduler reads these on every placement decision and an
   invalid value there is a correctness bug, not a validation nicety. */

export const orgRole = pgEnum('org_role', ['owner', 'admin', 'deployer', 'viewer'])
export const nodeStatus = pgEnum('node_status', ['online', 'offline', 'cordoned', 'draining'])
export const reliabilityTier = pgEnum('reliability_tier', ['opportunistic', 'standard', 'high'])
export const placementPolicy = pgEnum('placement_policy', ['pinned', 'preferred', 'flexible'])
export const reclaimPolicy = pgEnum('reclaim_policy', ['eager', 'idle', 'manual'])
export const backupStatus = pgEnum('backup_status', ['pending', 'running', 'complete', 'failed'])
export const restoreStatus = pgEnum('restore_status', ['pending', 'running', 'complete', 'failed'])

export const deploymentStatus = pgEnum('deployment_status', [
  'queued',
  'building',
  'pushing',
  'scheduling',
  'deploying',
  'running',
  'failed',
  // PRD 6.4: a pinned service on a downed node. Deliberately not 'failed' —
  // it did not crash, it is being held on purpose, and the dashboard has to
  // be able to say which.
  'pinned_unavailable',
  'rolled_back',
  'superseded',
])
export const placementReason = pgEnum('placement_reason', [
  'initial',
  'manual',
  'failover',
  'reclaim',
  'drain',
  'redeploy',
])
export const alertChannel = pgEnum('alert_channel', ['webhook', 'email', 'discord', 'slack', 'push'])
export const plan = pgEnum('plan', ['free', 'fleet', 'self_hosted'])

/* ── identity ──────────────────────────────────────────────────── */

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    passwordHash: text('password_hash'),
    totpSecret: text('totp_secret'), // PRD 7.8 — optional 2FA
    githubId: text('github_id'),
    githubUsername: text('github_username'),
    avatarUrl: text('avatar_url'),
    /** Null until the address is confirmed. Accounts predating this are backfilled. */
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    emailEveryLogin: boolean('email_every_login').notNull().default(false),
    emailOnLogout: boolean('email_on_logout').notNull().default(false),
    /** When the owner asked. Kept separate so "requested but not confirmed" is visible. */
    deletionRequestedAt: timestamp('deletion_requested_at', { withTimezone: true }),
    /** Set once confirmed. Until this passes, the account works normally and can be reclaimed. */
    deletionScheduledFor: timestamp('deletion_scheduled_for', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('users_email_key').on(t.email),
    uniqueIndex('users_github_id_key').on(t.githubId),
  ]
)

/** Separate from customer org roles. Granted only by a database operator. */
export const platformOperators = pgTable('platform_operators', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
})

export const platformIncidents = pgTable('platform_incidents', {
  id: uuid('id').primaryKey().defaultRandom(),
  signalKey: text('signal_key').notNull().unique(),
  kind: text('kind').notNull(),
  targetId: uuid('target_id'),
  title: text('title').notNull(),
  status: text('status').notNull().default('open'),
  openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
  lastObservedAt: timestamp('last_observed_at', { withTimezone: true }).notNull().defaultNow(),
  evidenceAt: timestamp('evidence_at', { withTimezone: true }).notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  assignedTo: uuid('assigned_to').references(() => users.id, { onDelete: 'set null' }),
}, t => [index('platform_incidents_status_idx').on(t.status, t.lastObservedAt)])
export const platformIncidentEvents = pgTable('platform_incident_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  incidentId: uuid('incident_id').notNull().references(() => platformIncidents.id, { onDelete: 'cascade' }),
  actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
  action: text('action').notNull(),
  note: text('note'),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
}, t => [index('platform_incident_events_incident_idx').on(t.incidentId, t.at)])
export const platformAccessEvents = pgTable('platform_access_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
  action: text('action').notNull(),
  targetId: uuid('target_id'),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
}, t => [index('platform_access_events_at_idx').on(t.at)])

/**
 * Single-use, short-lived tokens for password reset and email verification.
 * Only the sha256 of the token is stored: the plaintext lives in the email and
 * nowhere else, so this table is not a set of working reset links.
 */
export const authTokens = pgTable(
  'auth_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    purpose: text('purpose').$type<'password_reset' | 'email_verify' | 'account_delete'>().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('auth_tokens_hash_key').on(t.tokenHash)]
)

/**
 * One row per user per remembered device. Used to decide whether a sign-in is
 * new and therefore worth telling the account owner about.
 */
export const authSessions = pgTable(
  'auth_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Browser family + OS family only. Versions change too often to be signal. */
    deviceHash: text('device_hash').notNull(),
    userAgent: text('user_agent'),
    ip: text('ip'),
    country: text('country'),
    firstSeen: timestamp('first_seen', { withTimezone: true }).notNull().defaultNow(),
    lastSeen: timestamp('last_seen', { withTimezone: true }).notNull().defaultNow(),
    loginCount: integer('login_count').notNull().default(1),
  },
  (t) => [uniqueIndex('auth_sessions_user_device_key').on(t.userId, t.deviceHash)]
)

export const orgs = pgTable('orgs', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  plan: plan('plan').notNull().default('free'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const orgMembers = pgTable(
  'org_members',
  {
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: orgRole('role').notNull().default('viewer'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('org_members_pk').on(t.orgId, t.userId),
    index('org_members_user_idx').on(t.userId),
  ]
)

/* ── fleet topology ────────────────────────────────────────────── */

export const fleets = pgTable(
  'fleets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    defaultReclaimPolicy: reclaimPolicy('default_reclaim_policy').notNull().default('idle'),
    // PRD 9 / open question 12: these are per-fleet because home networks
    // differ enough that one global default will be wrong for someone.
    heartbeatIntervalSec: integer('heartbeat_interval_sec').notNull().default(5),
    heartbeatMissThreshold: integer('heartbeat_miss_threshold').notNull().default(3),
    // Opt-in, per fleet: an agent may replace itself with the build the
    // control plane serves. Off by default, because on-by-default means one
    // bad build reaches every node everywhere at once.
    agentAutoUpgrade: boolean('agent_auto_upgrade').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('fleets_org_name_key').on(t.orgId, t.name)]
)

export const nodes = pgTable(
  'nodes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fleetId: uuid('fleet_id')
      .notNull()
      .references(() => fleets.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),

    // capability, reported by the agent at registration (FR-2)
    arch: text('arch').notNull(),
    platform: text('platform'),
    variant: text('variant'),
    engineKind: text('engine_kind'),
    effectiveCpu: real('effective_cpu'),
    effectiveMemBytes: bigint('effective_mem_bytes', { mode: 'number' }),
    reliabilityScore: real('reliability_score').notNull().default(0.5),
    canBuild: boolean('can_build').notNull().default(false),
    buildTargets: boolean('build_targets').notNull().default(false),
    buildCpuMillis: boolean('build_cpu_millis').notNull().default(false),
    buildMemoryBytes: bigint('build_memory_bytes', { mode: 'number' }).notNull().default(2147483648),
    taskRun: boolean('task_run').notNull().default(false),
    databaseCapabilities: text('database_capabilities').array().notNull().default([]),
    platforms: text('platforms').array().notNull().default([]),
    maxConcurrentBuilds: integer('max_concurrent_builds').notNull().default(1),
    buildDiskBytes: bigint('build_disk_bytes', { mode: 'number' }).notNull().default(21474836480),
    buildDiskReserveBytes: bigint('build_disk_reserve_bytes', { mode: 'number' }).notNull().default(0),
    buildCacheFreeBytes: bigint('build_cache_free_bytes', { mode: 'number' }).notNull().default(0),
    os: text('os').notNull().default('linux'),
    cpuCores: integer('cpu_cores').notNull(),
    ramMb: integer('ram_mb').notNull(),
    diskMb: integer('disk_mb').notNull(),
    hasGpu: boolean('has_gpu').notNull().default(false),
    connectivity: text('connectivity').notNull().default('nat'),

    reliabilityTier: reliabilityTier('reliability_tier').notNull().default('standard'),
    tags: text('tags').array().notNull().default([]),

    status: nodeStatus('status').notNull().default('offline'),
    lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true }),
    meshPubkey: text('mesh_pubkey'),

    // Where the ingress proxy can actually reach this node. Until the mesh
    // lands (Phase 4b) this must be directly routable from the control plane;
    // afterwards it becomes the node's mesh address.
    advertiseAddr: text('advertise_addr'),

    // hashed, never stored in the clear (§10)
    agentTokenHash: text('agent_token_hash').notNull(),
    agentVersion: text('agent_version'),
    /** Null inherits the fleet policy; explicit values allow a canary or pause. */
    agentAutoUpgrade: boolean('agent_auto_upgrade'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('nodes_fleet_name_key').on(t.fleetId, t.name),
    index('nodes_fleet_status_idx').on(t.fleetId, t.status),
  ]
)

/** Short-lived, single-use pairing tokens (§7 pairing flow step 1). */
export const pairingTokens = pgTable(
  'pairing_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fleetId: uuid('fleet_id')
      .notNull()
      .references(() => fleets.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    issuedByUserId: uuid('issued_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    consumedByNodeId: uuid('consumed_by_node_id'),
    replacementNodeId: uuid('replacement_node_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('pairing_tokens_hash_key').on(t.tokenHash)]
)

/**
 * A repository deliberately connected to one fleet. This is distinct from a
 * service's repoUrl: it lets a first push create services from fleet.yaml,
 * and retains the selected GitHub account, branch and manifest location.
 */
/**
 * Which org owns which GitHub App installation.
 *
 * The App's installation list is global to the App, so without this every
 * signed-up user could reach every other account's private repositories. An
 * installation is claimed exactly once, by the org that completed the install
 * flow, and every GitHub lookup is filtered through the claims of the caller's
 * own org.
 */
export const githubInstallations = pgTable(
  'github_installations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    installationId: text('installation_id').notNull(),
    account: text('account').notNull(),
    accountType: text('account_type').notNull().default('User'),
    connectedByUserId: uuid('connected_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** Set while GitHub has suspended the installation; cleared on unsuspend. */
    suspendedAt: timestamp('suspended_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('github_installations_installation_key').on(t.installationId),
    index('github_installations_org_idx').on(t.orgId),
  ]
)

export const githubRepositories = pgTable(
  'github_repositories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fleetId: uuid('fleet_id')
      .notNull()
      .references(() => fleets.id, { onDelete: 'cascade' }),
    installationId: text('installation_id'),
    account: text('account').notNull(),
    fullName: text('full_name').notNull(),
    cloneUrl: text('clone_url').notNull(),
    defaultBranch: text('default_branch').notNull(),
    branch: text('branch').notNull(),
    manifestPath: text('manifest_path').notNull().default('fleet.yaml'),
    isPrivate: boolean('is_private').notNull().default(false),
    previewEnabled: boolean('preview_enabled').notNull().default(false),
    previewLimit: integer('preview_limit').notNull().default(3),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('github_repositories_fleet_full_name_key').on(t.fleetId, t.fullName),
    index('github_repositories_fleet_idx').on(t.fleetId),
  ]
)

/* ── workloads ─────────────────────────────────────────────────── */

export const services = pgTable(
  'services',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fleetId: uuid('fleet_id')
      .notNull()
      .references(() => fleets.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /**
     * The manifest this service came from. A fleet.yaml describes a stack, and
     * without this the stack is lost the moment it is applied — four related
     * services become four unrelated rows next to somebody else's.
     *
     * Also what scopes the orphan warning: "no longer in fleet.yaml" is only
     * meaningful about the manifest being applied.
     */
    project: text('project').notNull().default('default'),

    repoUrl: text('repo_url'),
    buildContext: text('build_context'),
    buildDockerfile: text('build_dockerfile').notNull().default('Dockerfile'),
    buildTarget: text('build_target'),
    buildArgs: jsonb('build_args').$type<Record<string, string>>().notNull().default({}),
    buildSecretRefs: text('build_secret_refs').array().notNull().default([]),
    image: text('image'), // set instead of buildContext for prebuilt images

    placementPolicy: placementPolicy('placement_policy').notNull().default('flexible'),
    pinnedNodeId: uuid('pinned_node_id').references(() => nodes.id, { onDelete: 'set null' }),

    // hard constraints consumed by the scheduler (§8 filter step)
    requestRamMb: integer('request_ram_mb').notNull().default(256),
    requestCpu: text('request_cpu').notNull().default('0.25'),
    requiresGpu: boolean('requires_gpu').notNull().default(false),
    minReliabilityTier: reliabilityTier('min_reliability_tier').notNull().default('opportunistic'),
    compatibleArches: text('compatible_arches').array().notNull().default([]),
    platforms: jsonb('platforms').$type<'auto' | string[]>().notNull().default(sql`'"auto"'::jsonb`),
    placementArch: text('placement_arch'),
    allowEmulation: boolean('allow_emulation').notNull().default(false),
    imagePlatforms: text('image_platforms').array().notNull().default([]),

    affinity: text('affinity').array().notNull().default([]),
    preferredNodeIds: uuid('preferred_node_ids').array().notNull().default([]),
    antiAffinity: text('anti_affinity').array().notNull().default([]),

    persistentVolume: boolean('persistent_volume').notNull().default(false),
    volumeName: text('volume_name'),
    /**
     * Where the volume is mounted inside the container. The image decides this
     * — Postgres wants /var/lib/postgresql/data — so a single hardcoded /data
     * mounted the volume somewhere the process never writes.
     */
    volumePath: text('volume_path'),
    replicas: integer('replicas').notNull().default(1),
    /**
     * How often to back this service's volume up unasked, e.g. "daily".
     * Null means never, which is what every service meant before backups
     * existed.
     */
    backupSchedule: text('backup_schedule'),

    healthCheckPath: text('health_check_path').default('/'),
    healthIntervalSec: integer('health_interval_sec').notNull().default(15),
    healthTimeoutSec: integer('health_timeout_sec').notNull().default(5),
    /** For images with no shell to probe with. */
    healthDisabled: boolean('health_disabled').notNull().default(false),
    /**
     * What the node found when it asked this service which paths it answers.
     *
     * Only ever populated for a service that declares no health check, because
     * that is the only case where the answer is unknown. `fleet init` writes
     * "Add one once you know a path that returns 2xx" into every manifest it
     * generates -- a research task handed to a reader, about a program the node
     * is already running. This is that research, done once and kept.
     *
     * An empty array is a result, not an absence: it means every candidate was
     * tried and none answered, which is true of a backend serving under a route
     * prefix and is exactly what a manifest should record rather than guess at.
     */
    discoveredHealth: jsonb('discovered_health').$type<Array<{ path: string; status: number; bytes: number }>>(),
    discoveredHealthAt: timestamp('discovered_health_at', { withTimezone: true }),
    /**
     * The most memory this service has been seen using, in megabytes.
     *
     * The peak and not the average, because that is the statistic a
     * reservation is made of: a reservation below the peak is an OOM kill, and
     * one far above it is capacity the scheduler plans around and never uses.
     * A spike that raises this is therefore conservative in the safe direction.
     *
     * Kept as a running maximum rather than a time series. The question is
     * "what does this need", which is one number, and a samples table would be
     * a row per service per five seconds for ever to answer it.
     */
    observedRamPeakMb: integer('observed_ram_peak_mb'),
    /**
     * When the current observation began -- set at promotion, because the peak
     * belongs to the release that produced it. A new image is a new program,
     * and its predecessor's appetite says nothing about it.
     *
     * Also what makes the reading refusable: an observation four minutes old
     * is not a basis for a reservation, and `fleet tune` needs to know the
     * difference between "it peaks at 60MB" and "it has peaked at 60MB so far
     * today".
     */
    observedRamSince: timestamp('observed_ram_since', { withTimezone: true }),
    /**
     * Plain configuration from the manifest's `env:` block. Not sensitive by
     * definition — anything that is belongs in `secrets` and is referenced by
     * name from `secretRefs`.
     */
    env: jsonb('env').$type<Record<string, string>>().notNull().default({}),
    /**
     * Secret names this service needs, from the manifest's `secrets:` list.
     * Only the names live here; the values are resolved from the secret store
     * at deploy time and never stored on the service row.
     */
    secretRefs: text('secret_refs').array().notNull().default([]),
    /** The port the container listens on inside itself. */
    containerPort: integer('container_port').notNull().default(8080),
    /** User-supplied hostname, e.g. web.yourdomain.dev. */
    domain: text('domain'),
    /**
     * Managed hostname, e.g. web-homelab-7efe4c.fleetos.app. Null for internal
     * services, which are deliberately not addressable from outside the node.
     */
    hostname: text('hostname'),
    /**
     * Reachable only by other services, by name, on the node's fleet network.
     * No published host port, no managed hostname, no ingress route — which is
     * what a database wants and what every service used to get anyway.
     */
    internal: boolean('internal').notNull().default(false),
    reclaimPolicy: reclaimPolicy('reclaim_policy'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Identity is (fleet, project, name). Two projects in one fleet may both
    // have a "backend"; before this they could not, and the second apply
    // silently took over the first's row.
    uniqueIndex('services_fleet_project_name_key').on(t.fleetId, t.project, t.name),
    // Two services answering the same hostname is a routing coin-flip, so
    // the database refuses it rather than the proxy guessing.
    uniqueIndex('services_hostname_key').on(t.hostname),
    uniqueIndex('services_domain_key').on(t.domain),
    index('services_fleet_project_idx').on(t.fleetId, t.project),
  ]
)

/** Additional public names. The generated hostname stays on services forever. */
export const serviceDomains = pgTable('service_domains', {
  id: uuid('id').primaryKey().defaultRandom(),
  serviceId: uuid('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  host: text('host').notNull(),
  kind: text('kind').notNull(), // managed_alias | custom
  source: text('source').notNull(), // api | manifest | legacy
  challenge: text('challenge'),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  redirectCode: integer('redirect_code'),
  certificateExpiresAt: timestamp('certificate_expires_at', { withTimezone: true }),
  tlsVerifiedAt: timestamp('tls_verified_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('service_domains_host_key').on(t.host),
  index('service_domains_service_idx').on(t.serviceId),
])

/** Org-scoped DNS provider credentials. Tokens never leave the control plane. */
export const dnsConnections = pgTable('dns_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
  createdByUserId: uuid('created_by_user_id'),
  provider: text('provider').notNull(),
  authKind: text('auth_kind').notNull(), // oauth | api_token
  providerAccountId: text('provider_account_id'),
  providerAccountName: text('provider_account_name'),
  encryptedAccessToken: jsonb('encrypted_access_token').$type<SealedSecret>().notNull(),
  encryptedRefreshToken: jsonb('encrypted_refresh_token').$type<SealedSecret>(),
  tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true }),
  scopes: text('scopes'),
  status: text('status').notNull().default('connected'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('dns_connections_org_idx').on(t.orgId),
])

/** Automatic DNS provisioning for one custom domain. Manual domains have no row. */
export const domainDnsConfigs = pgTable('domain_dns_configs', {
  id: uuid('id').primaryKey().defaultRandom(),
  domainId: uuid('domain_id').notNull().references(() => serviceDomains.id, { onDelete: 'cascade' }),
  serviceId: uuid('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
  connectionId: uuid('connection_id').references(() => dnsConnections.id, { onDelete: 'set null' }),
  provider: text('provider'),
  zoneId: text('zone_id'),
  zoneName: text('zone_name'),
  hostname: text('hostname').notNull(),
  state: text('state').notNull().default('PENDING'),
  ownershipVerified: boolean('ownership_verified').notNull().default(false),
  managedRecords: jsonb('managed_records').$type<Array<{ id: string; type: string; name: string; content: string }>>().notNull().default([]),
  tlsStatus: text('tls_status'),
  detectedProvider: text('detected_provider'),
  lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
  lastError: text('last_error'),
  retryCount: integer('retry_count').notNull().default(0),
  nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('domain_dns_configs_domain_key').on(t.domainId),
  index('domain_dns_configs_state_idx').on(t.state, t.nextRetryAt),
  index('domain_dns_configs_org_idx').on(t.orgId),
])

export const dnsChangeAudits = pgTable('dns_change_audits', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
  actorUserId: uuid('actor_user_id'),
  domainId: uuid('domain_id'),
  connectionId: uuid('connection_id'),
  hostname: text('hostname').notNull(),
  operation: text('operation').notNull(),
  providerRecordId: text('provider_record_id'),
  previous: jsonb('previous').$type<Record<string, unknown> | null>(),
  next: jsonb('next').$type<Record<string, unknown> | null>(),
  result: text('result').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('dns_change_audits_org_idx').on(t.orgId, t.createdAt),
  index('dns_change_audits_domain_idx').on(t.domainId),
])

export const deployments = pgTable(
  'deployments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    gitSha: text('git_sha'),
    status: deploymentStatus('status').notNull().default('queued'),
    nodeId: uuid('node_id').references(() => nodes.id, { onDelete: 'set null' }),
    imageTags: text('image_tags').array().notNull().default([]),
    /** Host port the agent publishes this container on, so ingress can reach it. */
    hostPort: integer('host_port'),
    failureReason: text('failure_reason'),
    warnings: text('warnings').array().notNull().default([]),
    /**
     * What the builder was given, when this deployment uploaded a context.
     *
     * A listing, never the files: the context is deleted the moment the build
     * ends. Kept because a build failure cannot be explained without it, and
     * every other view a diagnosis has reads the database or the node. A .NET
     * service failed on "more than one project or solution file" in a directory
     * holding one; the second was an AppleDouble member that existed only
     * inside the archive, and nothing could see it.
     */
    buildContext: jsonb('build_context').$type<{ entries: string[]; total: number; bytes: number; snapshot?: { fingerprint: string; files: Record<string, string>; manifestHash?: string; note?: string; changes?: { added: number; modified: number; removed: number } } }>(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    index('deployments_service_idx').on(t.serviceId, t.startedAt),
    index('deployments_node_idx').on(t.nodeId),
    // The ingress proxy resolves a hostname to a live deployment on every
    // request; this is the index that keeps that a lookup rather than a scan.
    index('deployments_live_idx').on(t.status, t.nodeId),
  ]
)

/**
 * What a failed container left behind, captured by the agent just before it
 * removed it. One row per deployment: a crash loop replaces its own evidence.
 *
 * Its own table rather than columns on `deployments`, which is read whole on
 * hot paths that have no use for 32 KB of log output.
 */
export const deploymentCrashes = pgTable(
  'deployment_crashes',
  {
    deploymentId: uuid('deployment_id')
      .primaryKey()
      .references(() => deployments.id, { onDelete: 'cascade' }),
    containerId: text('container_id').notNull(),
    state: text('state'),
    /** Null when the container was running again, so the code was not known. */
    exitCode: integer('exit_code'),
    oomKilled: boolean('oom_killed').notNull().default(false),
    restarts: integer('restarts').notNull().default(0),
    health: text('health'),
    error: text('error'),
    memoryLimitMb: integer('memory_limit_mb'),
    /** By the node's clock. */
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /** Redacted before it is stored. */
    logs: text('logs').notNull().default(''),
    capturedAt: timestamp('captured_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('deployment_crashes_captured_idx').on(t.capturedAt)]
)

export const placementEvents = pgTable(
  'placement_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    fromNodeId: uuid('from_node_id').references(() => nodes.id, { onDelete: 'set null' }),
    toNodeId: uuid('to_node_id').references(() => nodes.id, { onDelete: 'set null' }),
    reason: placementReason('reason').notNull(),
    // why the scheduler chose this node — surfaced verbatim in the timeline
    detail: jsonb('detail').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('placement_events_service_idx').on(t.serviceId, t.createdAt)]
)

/**
 * Telemetry history, downsampled.
 *
 * Heartbeats live in Redis under a TTL so a restart costs a detection cycle
 * rather than data. That makes every reading an instant with no before, which
 * is why nothing in the product could show a trend. This is the before.
 */
export const nodeSamples = pgTable(
  'node_samples',
  {
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    at: timestamp('at', { withTimezone: true }).notNull(),
    cpuPct: real('cpu_pct'),
    ramUsedMb: integer('ram_used_mb'),
    diskUsedMb: integer('disk_used_mb'),
    diskTotalMb: integer('disk_total_mb'),
    containers: integer('containers'),
    /**
     * Peaks, preserved through every roll-up. The mean alone answers "how busy
     * on average"; only the max answers "did it ever run out", which is the
     * question someone is actually asking.
     */
    cpuMax: real('cpu_max'),
    cpuMin: real('cpu_min'),
    ramMaxMb: integer('ram_max_mb'),
    /** A rate the agent computes by differencing byte counters, not a counter. */
    netRxKbps: integer('net_rx_kbps'),
    netTxKbps: integer('net_tx_kbps'),
    load1: real('load1'),
    tempC: real('temp_c'),
    swapUsedMb: integer('swap_used_mb'),
    dockerOk: boolean('docker_ok'),
    /** 'fine' (10s), 'minute', or 'hour'. Coarser grains outlive finer ones. */
    grain: text('grain').$type<'fine' | 'minute' | 'hour'>().notNull().default('fine'),
  },
  (t) => [
    primaryKey({ columns: [t.nodeId, t.at, t.grain] }),
    index('node_samples_node_at_idx').on(t.nodeId, t.grain, t.at),
  ]
)

/* ── operations ────────────────────────────────────────────────── */

export const alertRules = pgTable('alert_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  fleetId: uuid('fleet_id')
    .notNull()
    .references(() => fleets.id, { onDelete: 'cascade' }),
  channelType: alertChannel('channel_type').notNull(),
  channelConfig: jsonb('channel_config').$type<Record<string, unknown>>().notNull(),
  eventTypes: text('event_types').array().notNull().default([]),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/** FR-15. Written synchronously with the mutating action, in the same
 *  transaction — see §10. Never best-effort. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    actorKind: text('actor_kind').notNull().default('user'), // user | agent | system
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_log_org_idx').on(t.orgId, t.createdAt)]
)

/**
 * The secret store (FR-13).
 *
 * Scoped to the fleet, not the service. A `web` + `postgres` stack needs the
 * same POSTGRES_PASSWORD in two places — the database to set it, the app to
 * connect with it — and per-service storage means entering it twice and
 * keeping the copies in sync by hand, which is how they drift apart.
 *
 * A row with a `serviceId` is an override for that one service. Resolution is
 * service first, then fleet, so a single service can be given a different
 * value without disturbing the rest.
 */
export const secrets = pgTable(
  'secrets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fleetId: uuid('fleet_id')
      .notNull()
      .references(() => fleets.id, { onDelete: 'cascade' }),
    /** null means fleet-wide; set means an override for this service only. */
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    // envelope encrypted: {v, iv, tag, ciphertext, dekIv, dekTag, wrappedDek}
    encryptedValue: jsonb('encrypted_value').$type<Record<string, string>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Partial uniques, because "one fleet-wide value per key" and "one override
    // per service and key" are two different rules. A plain unique on
    // (service_id, key) cannot express the first one, since every fleet-wide
    // row has service_id null and nulls do not collide.
    uniqueIndex('secrets_fleet_key_key')
      .on(t.fleetId, t.key)
      .where(sql`service_id is null`),
    uniqueIndex('secrets_service_key_key')
      .on(t.serviceId, t.key)
      .where(sql`service_id is not null`),
    index('secrets_fleet_idx').on(t.fleetId),
  ]
)

/**
 * A copy of a volume, taken by the node that holds it.
 *
 * A job before it is an artifact: the row exists from the moment a backup is
 * asked for, the node performs it on its next poll, and the archive arrives
 * afterwards. Attempts that failed stay here, because "the last three backups
 * failed" is the half people actually need when they come looking — which the
 * original shape, describing only a finished file, had nowhere to put.
 */
export const backups = pgTable(
  'backups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    /** Kept when the node goes: a backup from a machine that no longer exists
     *  is exactly when its origin matters. */
    nodeId: uuid('node_id').references(() => nodes.id, { onDelete: 'set null' }),
    volumeRef: text('volume_ref').notNull(),
    status: backupStatus('status').notNull().default('pending'),
    /** Relative to the control plane's backup root; null until it lands. */
    storageLocation: text('storage_location'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    /** sha256, so a restore can prove it got what was stored. */
    checksum: text('checksum'),
    failureReason: text('failure_reason'),
    scheduled: boolean('scheduled').notNull().default(false),
    requestedByUserId: uuid('requested_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    retentionExpiresAt: timestamp('retention_expires_at', { withTimezone: true }),
  },
  (t) => [
    index('backups_service_idx').on(t.serviceId, t.createdAt),
    index('backups_pending_idx').on(t.nodeId, t.status),
  ]
)

/* ── relations ─────────────────────────────────────────────────── */

export const orgRelations = relations(orgs, ({ many }) => ({
  members: many(orgMembers),
  fleets: many(fleets),
}))

export const fleetRelations = relations(fleets, ({ one, many }) => ({
  org: one(orgs, { fields: [fleets.orgId], references: [orgs.id] }),
  nodes: many(nodes),
  services: many(services),
}))

export const nodeRelations = relations(nodes, ({ one }) => ({
  fleet: one(fleets, { fields: [nodes.fleetId], references: [fleets.id] }),
}))

export const serviceRelations = relations(services, ({ one, many }) => ({
  fleet: one(fleets, { fields: [services.fleetId], references: [fleets.id] }),
  deployments: many(deployments),
}))

/**
 * Putting a backup back.
 *
 * Its own job rather than a field on the backup, because the same archive can
 * legitimately be restored more than once — onto a rebuilt node, into a fresh
 * volume, twice in an afternoon while something is being debugged. Recorded on
 * the backup row it would keep only the last attempt and lose exactly the
 * history that matters when a restore goes wrong.
 */
export const restores = pgTable(
  'restores',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    backupId: uuid('backup_id')
      .notNull()
      .references(() => backups.id, { onDelete: 'cascade' }),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    /** Not necessarily the node the backup came from — restoring onto a
     *  replacement machine is the case this exists for. */
    nodeId: uuid('node_id').references(() => nodes.id, { onDelete: 'set null' }),
    volumeName: text('volume_name').notNull(),
    status: restoreStatus('status').notNull().default('pending'),
    failureReason: text('failure_reason'),
    requestedByUserId: uuid('requested_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    index('restores_service_idx').on(t.serviceId, t.createdAt),
    index('restores_pending_idx').on(t.nodeId, t.status),
  ]
)

/**
 * Cached explanations, keyed by failure signature.
 *
 * Shared across fleets on purpose: a missing base image is the same problem
 * for everybody, and the log it was derived from is not kept here.
 */
export const deploymentExplanations = pgTable('deployment_explanations', {
  signature: text('signature').primaryKey(),
  summary: text('summary').notNull(),
  steps: jsonb('steps').$type<string[]>().notNull().default([]),
  model: text('model').notNull(),
  tokensIn: integer('tokens_in').notNull().default(0),
  tokensOut: integer('tokens_out').notNull().default(0),
  hits: integer('hits').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/** Attempts are fenced by (id, attempt, builderNodeId); no credentials are persisted here. */
export const taskReservations = pgTable('task_reservations', {
  id: uuid('id').primaryKey().defaultRandom(),
  nodeId: uuid('node_id').notNull().references(() => nodes.id, { onDelete: 'cascade' }),
  reservedCpu: real('reserved_cpu').notNull(),
  reservedMemBytes: bigint('reserved_mem_bytes', { mode: 'number' }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, t => [index('task_reservations_node_idx').on(t.nodeId, t.expiresAt)])

export const buildJobs = pgTable('build_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  deploymentId: uuid('deployment_id').notNull().references(() => deployments.id, { onDelete: 'cascade' }),
  serviceId: uuid('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  platform: text('platform').notNull(),
  sourceRef: text('source_ref').notNull(),
  status: text('status').$type<'queued' | 'assigned' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out'>().notNull().default('queued'),
  builderNodeId: uuid('builder_node_id').references(() => nodes.id, { onDelete: 'set null' }),
  attempt: integer('attempt').notNull().default(0),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  imageDigest: text('image_digest'),
  error: text('error'),
  reservedCpu: real('reserved_cpu').notNull().default(2),
  reservedMemBytes: bigint('reserved_mem_bytes', { mode: 'number' }).notNull().default(2147483648),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [index('build_jobs_deployment_idx').on(t.deploymentId), index('build_jobs_lease_idx').on(t.status, t.leaseExpiresAt), index('build_jobs_cache_idx').on(t.serviceId, t.sourceRef, t.platform)])

/* Tenant databases deliberately do not participate in app deployment failover. */
export const databaseEngine = pgEnum('database_engine', ['postgres', 'redis'])
export const databaseStatus = pgEnum('database_status', [
  'provisioning', 'running', 'stopped', 'unreachable', 'degraded', 'restoring', 'failed', 'deleting',
])
export const databaseOperationState = pgEnum('database_operation_state', [
  'queued', 'running', 'reconciling', 'succeeded', 'failed', 'cancelled',
])
export const databaseBackupState = pgEnum('database_backup_state', [
  'pending', 'running', 'complete', 'failed', 'expired',
])
export const databaseBackupKind = pgEnum('database_backup_kind', [
  'base', 'wal', 'rdb', 'logical',
])
export const databaseOperationKind = pgEnum('database_operation_kind', [
  'create', 'start', 'stop', 'restart', 'delete', 'purge', 'backup', 'restore', 'recover',
  'import', 'dump', 'migrate', 'exec', 'tune', 'extension', 'rotate', 'link', 'unlink', 'replica', 'promote',
])

export const databaseBackupTargets = pgTable('database_backup_targets', {
  id: uuid('id').primaryKey().defaultRandom(),
  fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'restrict' }),
  project: text('project').notNull(),
  name: text('name').notNull(),
  endpoint: text('endpoint').notNull(),
  bucket: text('bucket').notNull(),
  prefix: text('prefix').notNull().default(''),
  region: text('region').notNull().default('us-east-1'),
  encryptedCredentials: jsonb('encrypted_credentials').$type<SealedSecret>().notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  lastTestedAt: timestamp('last_tested_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('database_backup_targets_name_idx').on(t.fleetId, t.project, t.name),
  uniqueIndex('database_backup_targets_default_idx').on(t.fleetId, t.project).where(sql`${t.isDefault}`),
  check('database_backup_targets_project_check', sql`length(${t.project}) between 1 and 128`),
  check('database_backup_targets_name_check', sql`length(${t.name}) between 1 and 128`),
])

export const tenantDatabases = pgTable('tenant_databases', {
  id: uuid('id').primaryKey().defaultRandom(),
  // Removing fleet metadata must never silently discard the identity of a live volume.
  fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'restrict' }),
  project: text('project').notNull(),
  name: text('name').notNull(),
  engine: databaseEngine('engine').notNull(),
  version: text('version').notNull(),
  mode: text('mode').$type<'standard' | 'cache' | 'durable'>().notNull().default('standard'),
  status: databaseStatus('status').notNull().default('provisioning'),
  desiredState: text('desired_state').$type<'running' | 'stopped'>().notNull().default('running'),
  nodeId: uuid('node_id').references(() => nodes.id, { onDelete: 'restrict' }),
  volumeName: text('volume_name').notNull(),
  memoryMb: integer('memory_mb').notNull(),
  cpu: real('cpu').notNull(),
  diskMb: integer('disk_mb').notNull(),
  backupTargetId: uuid('backup_target_id').references(() => databaseBackupTargets.id, { onDelete: 'set null' }),
  profile: text('profile').$type<'dev' | 'standard' | 'performance'>().notNull().default('standard'),
  config: jsonb('config').$type<Record<string, string | number>>().notNull().default({}),
  images: jsonb('images').$type<{ primary?: string; pooler?: string }>().notNull().default({}),
  generation: integer('generation').notNull().default(1),
  replicaOfId: uuid('replica_of_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  purgeAfter: timestamp('purge_after', { withTimezone: true }),
}, t => [
  uniqueIndex('tenant_databases_name_idx').on(t.fleetId, t.project, t.name),
  uniqueIndex('tenant_databases_volume_idx').on(t.volumeName),
  index('tenant_databases_node_idx').on(t.nodeId),
  check('tenant_databases_name_check', sql`${t.name} ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'`),
  check('tenant_databases_project_check', sql`length(${t.project}) between 1 and 128`),
  check('tenant_databases_resources_check', sql`${t.memoryMb} >= 128 and ${t.cpu} > 0 and ${t.cpu} <= 1024 and ${t.diskMb} >= 1024 and ${t.generation} > 0`),
  check('tenant_databases_mode_check', sql`(${t.engine} = 'postgres' and ${t.mode} = 'standard') or (${t.engine} = 'redis' and ${t.mode} in ('cache', 'durable'))`),
  check('tenant_databases_desired_check', sql`${t.desiredState} in ('running', 'stopped')`),
  check('tenant_databases_profile_check', sql`${t.profile} in ('dev', 'standard', 'performance')`),
])

export const databaseReplications = pgTable('database_replications', {
  primaryId: uuid('primary_id').notNull().references(() => tenantDatabases.id, { onDelete: 'cascade' }),
  replicaId: uuid('replica_id').notNull().unique().references(() => tenantDatabases.id, { onDelete: 'cascade' }),
  automaticFailover: boolean('automatic_failover').notNull().default(false),
  lastFailureAt: timestamp('last_failure_at', { withTimezone: true }),
  lastHealthyAt: timestamp('last_healthy_at', { withTimezone: true }),
  lastLagBytes: bigint('last_lag_bytes', { mode: 'number' }),
  failureCount: integer('failure_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.primaryId, t.replicaId] }),
  uniqueIndex('database_replications_primary_idx').on(t.primaryId),
  check('database_replications_distinct_check', sql`${t.primaryId} <> ${t.replicaId}`),
])

export const databaseCredentials = pgTable('database_credentials', {
  databaseId: uuid('database_id').notNull().references(() => tenantDatabases.id, { onDelete: 'cascade' }),
  role: text('role').$type<'owner' | 'app' | 'readonly'>().notNull(),
  encryptedValue: jsonb('encrypted_value').$type<SealedSecret>().notNull(),
  generation: integer('generation').notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.databaseId, t.role] }),
  check('database_credentials_role_check', sql`${t.role} in ('owner', 'app', 'readonly')`),
])

export const databaseMaintenance = pgTable('database_maintenance', {
  databaseId: uuid('database_id').primaryKey().references(() => tenantDatabases.id, { onDelete: 'cascade' }),
  intervalDays: integer('interval_days'),
  nextDrillAt: timestamp('next_drill_at', { withTimezone: true }),
  drillId: uuid('drill_id'),
  drillStatus: text('drill_status'),
  drillAt: timestamp('drill_at', { withTimezone: true }),
  backupId: uuid('backup_id'),
  rotation: jsonb('rotation').$type<SealedSecret>(),
  rotationStatus: text('rotation_status'),
  rotatedAt: timestamp('rotated_at', { withTimezone: true }),
})

export const databaseLinks = pgTable('database_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  databaseId: uuid('database_id').notNull().references(() => tenantDatabases.id, { onDelete: 'cascade' }),
  serviceId: uuid('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  role: text('role').$type<'app' | 'readonly'>().notNull().default('app'),
  migration: jsonb('migration').$type<{ tool: 'prisma' | 'drizzle' | 'custom'; command: string[]; timeoutMs: number }>(),
  envKeys: jsonb('env_keys').$type<Record<string, string>>().notNull(),
  appliedGeneration: integer('applied_generation').notNull().default(0),
  restartRequired: boolean('restart_required').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('database_links_pair_idx').on(t.databaseId, t.serviceId),
  index('database_links_service_idx').on(t.serviceId),
  check('database_links_role_check', sql`${t.role} in ('app', 'readonly')`),
  check('database_links_generation_check', sql`${t.appliedGeneration} >= 0`),
])

export const databaseOperations = pgTable('database_operations', {
  id: uuid('id').primaryKey().defaultRandom(),
  databaseId: uuid('database_id').notNull().references(() => tenantDatabases.id, { onDelete: 'cascade' }),
  kind: databaseOperationKind('kind').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  inputHash: text('input_hash').notNull(),
  encryptedInput: jsonb('encrypted_input').$type<SealedSecret>().notNull(),
  state: databaseOperationState('state').notNull().default('queued'),
  checkpoint: jsonb('checkpoint').$type<Record<string, string | number | boolean | null>>().notNull().default({}),
  generation: integer('generation').notNull(),
  attempts: integer('attempts').notNull().default(0),
  leaseToken: uuid('lease_token'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  progress: integer('progress').notNull().default(0),
  errorCode: text('error_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, t => [
  uniqueIndex('database_operations_idempotency_idx').on(t.databaseId, t.idempotencyKey),
  uniqueIndex('database_operations_active_idx').on(t.databaseId).where(sql`${t.state} in ('queued', 'running', 'reconciling')`),
  index('database_operations_claim_idx').on(t.state, t.leaseExpiresAt, t.createdAt),
  check('database_operations_progress_check', sql`${t.progress} between 0 and 100 and ${t.attempts} >= 0 and ${t.generation} > 0`),
  check('database_operations_key_check', sql`length(${t.idempotencyKey}) between 1 and 128`),
])

export const databaseOperationEvents = pgTable('database_operation_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  operationId: uuid('operation_id').notNull().references(() => databaseOperations.id, { onDelete: 'cascade' }),
  code: text('code').notNull(),
  progress: integer('progress').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  index('database_operation_events_cursor_idx').on(t.operationId, t.id),
  check('database_operation_events_progress_check', sql`${t.progress} between 0 and 100`),
])

export const databaseBackups = pgTable('database_backups', {
  id: uuid('id').primaryKey().defaultRandom(),
  databaseId: uuid('database_id').notNull().references(() => tenantDatabases.id, { onDelete: 'restrict' }),
  targetId: uuid('target_id').references(() => databaseBackupTargets.id, { onDelete: 'set null' }),
  operationId: uuid('operation_id').references(() => databaseOperations.id, { onDelete: 'set null' }),
  nodeId: uuid('node_id').references(() => nodes.id, { onDelete: 'set null' }),
  generation: integer('generation').notNull(),
  engine: databaseEngine('engine').notNull(),
  engineVersion: text('engine_version').notNull(),
  kind: databaseBackupKind('kind').notNull(),
  scheduled: boolean('scheduled').notNull().default(false),
  state: databaseBackupState('state').notNull().default('pending'),
  objectPrefix: text('object_prefix').notNull(),
  manifest: jsonb('manifest').$type<Array<{ key: string; sizeBytes: number; checksumSha256: string }>>().notNull().default([]),
  sizeBytes: bigint('size_bytes', { mode: 'number' }),
  checksumSha256: text('checksum_sha256'),
  recoveryPoint: jsonb('recovery_point').$type<Record<string, string | number | null>>().notNull().default({}),
  label: text('label'),
  errorCode: text('error_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
}, t => [
  index('database_backups_database_idx').on(t.databaseId, t.createdAt),
  index('database_backups_target_idx').on(t.targetId, t.state),
  uniqueIndex('database_backups_operation_idx').on(t.operationId),
  check('database_backups_generation_check', sql`${t.generation} > 0`),
  check('database_backups_size_check', sql`${t.sizeBytes} is null or ${t.sizeBytes} >= 0`),
  check('database_backups_checksum_check', sql`${t.checksumSha256} is null or ${t.checksumSha256} ~ '^[a-f0-9]{64}$'`),
])

export const databaseBackupSchedules = pgTable('database_backup_schedules', {
  databaseId: uuid('database_id').primaryKey().references(() => tenantDatabases.id, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull().default(true),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }).notNull(),
  retentionDays: integer('retention_days'),
  lastQueuedAt: timestamp('last_queued_at', { withTimezone: true }),
}, t => [index('database_backup_schedules_due_idx').on(t.enabled, t.nextRunAt)])

export const studioDrafts = pgTable('studio_drafts', {
  id: uuid('id').primaryKey().defaultRandom(),
  fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'cascade' }),
  createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  source: text('source').notNull(),
  project: text('project').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('studio_drafts_fleet_idx').on(t.fleetId, t.updatedAt)])

export const studioEnvironments = pgTable('studio_environments', {
  id: uuid('id').primaryKey().defaultRandom(),
  fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'cascade' }),
  project: text('project').notNull(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  branch: text('branch'),
  parentEnvironmentId: uuid('parent_environment_id'),
  previewPullRequest: integer('preview_pull_request'),
  previewExpiresAt: timestamp('preview_expires_at', { withTimezone: true }),
  isolated: boolean('isolated').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('studio_environments_fleet_project_name_key').on(t.fleetId, t.project, t.name),
  index('studio_environments_preview_idx').on(t.fleetId, t.previewPullRequest),
])

export const studioProjects = pgTable('studio_projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  source: text('source').notNull(),
  repoFullName: text('repo_full_name'),
  branch: text('branch'),
  manifest: text('manifest'),
  generatedFiles: jsonb('generated_files').$type<Array<{ path: string; content: string }>>().notNull().default([]),
  detection: jsonb('detection').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('studio_projects_fleet_name_key').on(t.fleetId, t.name)])
