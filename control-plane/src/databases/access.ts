import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import type { AppContext } from '../api/context.js'
import {
  databaseCredentials,
  databaseLinks,
  databaseMaintenance,
  deployments,
  secrets,
  services,
  tenantDatabases,
} from '../db/schema.js'
import { openSecret, sealSecret, type SealedSecret } from '../lib/crypto.js'
import { allocateHostPort } from '../ingress/routes.js'
import {
  databaseEnginePlugin,
  type EngineCredentials,
  type EngineCommand,
} from './engines.js'
import { linkEnvKeys } from './links.js'
import { runtimeIntent, storedCredentials } from './lifecycle.js'
import type { DatabaseTunnel } from './tunnel.js'

type Database = typeof tenantDatabases.$inferSelect
type Link = typeof databaseLinks.$inferSelect
type Transaction = Parameters<Parameters<AppContext['db']['transaction']>[0]>[0]
const roles = ['app', 'readonly'] as const

function replacement(
  db: Database,
  link: Link,
  credentials: EngineCredentials,
  key: string,
) {
  const values = linkEnvKeys(db, link.role, credentials) as Record<
    string,
    string
  >
  const suffix = Object.keys(values).find(
    (name) => key === name || key.endsWith('_' + name),
  )
  if (!suffix || !values[suffix]) throw new Error('Unknown linked secret key')
  return values[suffix]
}

// Older installations stored owner URLs in service-scoped secrets. Repair
// those values before serving desired state, preserving custom prefixes.
export async function repairOwnerLinks(ctx: AppContext) {
  const rows = await ctx.db
    .select({ db: tenantDatabases, link: databaseLinks })
    .from(databaseLinks)
    .innerJoin(
      tenantDatabases,
      eq(databaseLinks.databaseId, tenantDatabases.id),
    )
    .where(eq(tenantDatabases.engine, 'postgres'))
  for (const { db, link } of rows) {
    for (const [key, secretKey] of Object.entries(link.envKeys)) {
      if (!/(^|_)DIRECT_URL$/.test(key)) continue
      await ctx.db.transaction(async (tx) => {
        const [secret] = await tx
          .select()
          .from(secrets)
          .where(
            and(
              eq(secrets.serviceId, link.serviceId),
              eq(secrets.fleetId, db.fleetId),
              eq(secrets.key, secretKey),
            ),
          )
          .for('update')
        if (!secret) return
        const value = openSecret(
          secret.encryptedValue as unknown as SealedSecret,
          ctx.config.SECRETS_MASTER_KEY,
        )
        if (!/^postgres(?:ql)?:\/\/fleet_owner:/.test(value)) return
        const credentials = await storedCredentials(ctx, db)
        await tx
          .update(secrets)
          .set({
            encryptedValue: sealSecret(
              replacement(db, link, credentials, key),
              ctx.config.SECRETS_MASTER_KEY,
            ),
            updatedAt: new Date(),
          })
          .where(eq(secrets.id, secret.id))
        await tx
          .update(databaseLinks)
          .set({ restartRequired: true })
          .where(eq(databaseLinks.id, link.id))
      })
    }
  }
}

export async function engineCheck(
  tunnel: DatabaseTunnel,
  db: Database,
  command: EngineCommand,
  expected?: RegExp,
) {
  const stream = tunnel.open(
    {
      identity: {
        id: db.id,
        nodeId: db.nodeId!,
        generation: db.generation,
        fleetId: db.fleetId,
        project: db.project,
      },
      role: 'database',
      timeoutMs: 30000,
      command: { command: command.command, env: command.env },
    },
    AbortSignal.timeout(32000),
  )
  let exit = -1,
    output = ''
  stream.once('exit', (code: number) => {
    exit = code
  })
  stream.once('ready', () => stream.end(command.stdin ?? ''))
  for await (const chunk of stream) {
    if (output.length < 8192) output += chunk.toString()
  }
  if (exit !== 0 || (expected && !expected.test(output.trim())))
    throw new Error('Engine check failed')
}

async function reload(
  ctx: AppContext,
  tunnel: DatabaseTunnel,
  db: Database,
  next: EngineCredentials,
  previous?: EngineCredentials,
) {
  const pg = db.engine === 'postgres'
  const plan = async (credentials: EngineCredentials) => {
    const runtime = await runtimeIntent(
      ctx,
      db,
      { ...db.images, primary: db.images.primary! },
      credentials,
      false,
      true,
    )
    const spec = runtime.containers!.find(
      (c) => c.container.role === (pg ? 'pooler' : 'database'),
    )!
    const file = spec.container.files.find(
      (f) => f.path === (pg ? '/etc/fleet/users.txt' : '/etc/fleet/users.acl'),
    )!
    return { spec, file }
  }
  const { spec, file } = await plan(next)
  if (previous) {
    const old = (await plan(previous)).file.content
      .split('\n')
      .filter((line) =>
        pg
          ? line.startsWith('"fleet_')
          : /^user fleet_(app|readonly)(?:_alt)? /.test(line),
      )
    file.content = file.content.trimEnd() + '\n' + old.join('\n') + '\n'
  }
  spec.container.files = [file]
  await tunnel.runOperation(
    {
      id: randomUUID(),
      action: 'reload-access',
      identity: spec.identity,
      containers: [spec],
    },
    AbortSignal.timeout(30000),
  )
  if (!pg)
    await engineCheck(
      tunnel,
      db,
      {
        command: ['redis-cli', '--raw', '--user', 'fleet_owner', 'ACL', 'LOAD'],
        env: { REDISCLI_AUTH: next.owner.password },
      },
      /^OK$/,
    )
}

export function postgresCredentialScript(
  credentials: EngineCredentials,
  enable: boolean,
  reset = false,
) {
  const statements = roles.map((role) => {
    const { username, password } = credentials[role]
    if (
      !['fleet_' + role, 'fleet_' + role + '_alt'].includes(username) ||
      !/^[\w-]{43,128}$/.test(password)
    )
      throw new Error('Invalid credential')
    if (!enable) return 'ALTER ROLE ' + username + ' NOLOGIN PASSWORD NULL;'
    const inactive = username.endsWith('_alt')
      ? 'fleet_' + role
      : 'fleet_' + role + '_alt'
    const revoke = reset
      ? `DO $$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname='${inactive}') THEN ALTER ROLE ${inactive} NOLOGIN PASSWORD NULL; END IF; END $$;`
      : ''
    const grant = username.endsWith('_alt')
      ? 'GRANT fleet_' + role + ' TO ' + username + ';'
      : ''
    return `DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='${username}') THEN CREATE ROLE ${username}; END IF; END $$;
 ALTER ROLE ${username} LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${password}'; ${grant} ${revoke}`
  })
  return (
    "SET log_statement='none';SET log_min_error_statement='panic';SET pg_stat_statements.track_utility=off;BEGIN;" +
    statements.join('\n') +
    'COMMIT;\n'
  )
}
async function postgresAccess(
  tunnel: DatabaseTunnel,
  db: Database,
  credentials: EngineCredentials,
  enable: boolean,
) {
  await engineCheck(tunnel, db, {
    command: ['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
    env: {
      PGHOST: '/var/run/postgresql',
      PGUSER: 'fleet_owner',
      PGPASSWORD: credentials.owner.password,
      PGDATABASE: db.name.replaceAll('-', '_'),
    },
    stdin: postgresCredentialScript(credentials, enable),
  })
}

type Rotation = {
  previous: EngineCredentials
  next: EngineCredentials
  generation: number
  rollouts?: string[]
}
async function cutover(
  ctx: AppContext,
  tx: Transaction,
  db: Database,
  state: Rotation,
) {
  const key = ctx.config.SECRETS_MASTER_KEY
  const [current] = await tx
    .select()
    .from(tenantDatabases)
    .where(eq(tenantDatabases.id, db.id))
    .for('update')
  if (current?.generation !== db.generation || current.status !== 'running')
    throw new Error('Database changed')
  for (const role of roles)
    await tx
      .update(databaseCredentials)
      .set({
        encryptedValue: sealSecret(JSON.stringify(state.next[role]), key),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(databaseCredentials.databaseId, db.id),
          eq(databaseCredentials.role, role),
          eq(databaseCredentials.generation, db.generation),
        ),
      )
  const links = await tx
    .select()
    .from(databaseLinks)
    .where(eq(databaseLinks.databaseId, db.id))
  const rollouts: string[] = []
  for (const link of links) {
    const [service] = await tx
      .select()
      .from(services)
      .where(
        and(
          eq(services.id, link.serviceId),
          eq(services.fleetId, db.fleetId),
          eq(services.project, db.project),
        ),
      )
      .for('update')
    if (!service) throw new Error('Service changed')
    for (const [name, secret] of Object.entries(link.envKeys)) {
      const updated = await tx
        .update(secrets)
        .set({
          encryptedValue: sealSecret(
            replacement(db, link, state.next, name),
            key,
          ),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(secrets.fleetId, db.fleetId),
            eq(secrets.serviceId, link.serviceId),
            eq(secrets.key, secret),
          ),
        )
        .returning({ id: secrets.id })
      if (!updated.length) throw new Error('Link secret missing')
    }
    const active = await tx
      .select()
      .from(deployments)
      .where(
        and(
          eq(deployments.serviceId, service.id),
          inArray(deployments.status, [
            'running',
            'deploying',
            'building',
            'pushing',
            'scheduling',
            'queued',
          ]),
        ),
      )
      .for('update')
    if (!active.length) continue
    const old = active[0]!
    if (
      active.length !== 1 ||
      old.status !== 'running' ||
      !old.nodeId ||
      service.persistentVolume ||
      !ctx.tunnels.has(old.nodeId)
    )
      throw new Error('Service cannot overlap')
    const hostPort = service.internal
      ? null
      : await allocateHostPort(
          { ...ctx, db: tx as unknown as AppContext['db'] },
          old.nodeId,
        )
    const [release] = await tx
      .insert(deployments)
      .values({
        serviceId: service.id,
        nodeId: old.nodeId,
        gitSha: old.gitSha,
        imageTags: old.imageTags,
        hostPort,
        status: 'deploying',
      })
      .returning()
    rollouts.push(release!.id)
  }
  await tx
    .update(databaseMaintenance)
    .set({
      rotation: sealSecret(JSON.stringify({ ...state, rollouts }), key),
      rotationStatus: 'rolling',
    })
    .where(eq(databaseMaintenance.databaseId, db.id))
}

export async function rotateAccess(
  ctx: AppContext,
  tunnel: DatabaseTunnel,
  db: Database,
  row: typeof databaseMaintenance.$inferSelect,
) {
  const key = ctx.config.SECRETS_MASTER_KEY
  const update = (values: Partial<typeof databaseMaintenance.$inferInsert>) =>
    ctx.db
      .update(databaseMaintenance)
      .set(values)
      .where(eq(databaseMaintenance.databaseId, db.id))
  let state: Rotation
  if (!row.rotation) {
    // Reject before changing either engine when a linked release cannot overlap.
    const running = await ctx.db
      .select({
        persistent: services.persistentVolume,
        node: deployments.nodeId,
        status: deployments.status,
      })
      .from(databaseLinks)
      .innerJoin(services, eq(services.id, databaseLinks.serviceId))
      .innerJoin(deployments, eq(deployments.serviceId, services.id))
      .where(
        and(
          eq(databaseLinks.databaseId, db.id),
          inArray(deployments.status, [
            'queued',
            'building',
            'pushing',
            'scheduling',
            'deploying',
            'running',
          ]),
        ),
      )
    if (
      running.some(
        (r) =>
          r.persistent ||
          r.status !== 'running' ||
          !r.node ||
          !ctx.tunnels.has(r.node),
      )
    )
      throw new Error('service_not_ready')
    const previous = await storedCredentials(ctx, db)
    const next = databaseEnginePlugin(db.engine).credentials()
    next.owner = previous.owner
    for (const role of roles)
      if (!previous[role].username.endsWith('_alt'))
        next[role].username += '_alt'
    state = { previous, next, generation: db.generation }
    await update({
      rotation: sealSecret(JSON.stringify(state), key),
      rotationStatus: 'preparing',
    })
  } else state = JSON.parse(openSecret(row.rotation, key))
  if (state.generation !== db.generation) throw new Error('Stale rotation')
  if (!state.rollouts) {
    if (db.engine === 'postgres')
      await postgresAccess(tunnel, db, state.next, true)
    await reload(ctx, tunnel, db, state.next, state.previous)
    for (const role of roles) {
      const login = state.next[role]
      if (db.engine === 'postgres')
        await engineCheck(
          tunnel,
          db,
          {
            command: ['psql', '-XAt', '-c', 'SELECT 1'],
            env: {
              PGUSER: login.username,
              PGPASSWORD: login.password,
              PGDATABASE: db.name.replaceAll('-', '_'),
              PGHOST: db.name + '-pool.fleet.internal',
              PGPORT: '6432',
              PGCONNECT_TIMEOUT: '4',
            },
          },
          /^1$/,
        )
      else
        await engineCheck(
          tunnel,
          db,
          {
            command: ['redis-cli', '--raw', '--user', login.username, 'PING'],
            env: { REDISCLI_AUTH: login.password },
          },
          /^PONG$/,
        )
    }
    await ctx.db.transaction((tx) => cutover(ctx, tx, db, state))
    return
  }
  const releases = state.rollouts.length
    ? await ctx.db
        .select()
        .from(deployments)
        .where(inArray(deployments.id, state.rollouts))
    : []
  if (releases.length !== state.rollouts.length)
    throw new Error('Rotation release disappeared before verification')
  if (releases.some((r) => r.status === 'deploying')) return
  for (const r of releases) {
    if (r.status === 'running') continue
    const [replacement] = await ctx.db
      .select()
      .from(deployments)
      .where(
        and(
          eq(deployments.serviceId, r.serviceId),
          eq(deployments.status, 'running'),
        ),
      )
    if (!replacement || replacement.startedAt <= r.startedAt)
      throw new Error('Retry service rollout before retiring credentials')
  }
  if (db.engine === 'postgres')
    await postgresAccess(tunnel, db, state.previous, false)
  await reload(ctx, tunnel, db, state.next)
  await update({
    rotation: null,
    rotationStatus: 'succeeded',
    rotatedAt: new Date(),
  })
}
