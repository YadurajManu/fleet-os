import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  APPS,
  CATEGORIES,
  STORE_PROJECT,
  databaseName,
  findApp,
  manifestFor,
  secretKey,
  totalRamMb,
  type StoreApp,
} from '../apps/catalog.js'
import { deployments, fleets, services, users } from '../db/schema.js'
import { managedHostname } from '../ingress/routes.js'
import { recordAudit } from '../lib/audit.js'
import { parseManifest } from '../manifest/parse.js'
import { syncManifest } from '../manifest/sync.js'
import { freeRam } from '../scheduler/placement.js'
import { fleetSnapshot } from '../scheduler/snapshot.js'
import { hasSecret, setSecret } from '../secrets/store.js'
import { ApiError } from './errors.js'
import { requireFleetPermission, requireUser } from './guards.js'

const ARCHES = ['amd64', 'arm64']

const installRequest = z.object({
  app: z.string().max(64),
  // Starts with a letter because it also begins an environment variable name,
  // and short because it shares one 63-character DNS label with the fleet.
  name: z
    .string()
    .regex(/^[a-z]([a-z0-9-]{0,22}[a-z0-9])?$/, 'Use up to 24 lowercase letters, digits and hyphens, starting with a letter.'),
  node: z.string().min(1).max(128),
})

/** What the dashboard is shown. The configuration itself stays here. */
const describe = (app: StoreApp) => ({
  slug: app.slug,
  name: app.name,
  tagline: app.tagline,
  description: app.description,
  category: app.category,
  website: app.website,
  image: app.image,
  ramMb: totalRamMb(app),
  database: app.database?.engine.split('@')[0] ?? null,
  keepsData: Boolean(app.data || app.database),
  login: app.login.kind,
  next: app.next,
})

/**
 * 192 random bits. The suffix satisfies apps that insist on a symbol and mixed
 * case, without any character that would need escaping in a URL or a shell.
 */
const generate = () => `${randomBytes(24).toString('base64url')}-aA1`

export async function appRoutes(app: FastifyInstance) {
  const { db } = app.ctx

  app.get('/apps', { preHandler: requireUser }, async () => ({
    categories: CATEGORIES,
    apps: APPS.map(describe),
  }))

  /**
   * Install an app: write its manifest, generate its credentials, deploy it.
   *
   * Everything that can be refused is checked before anything is written, so a
   * machine that is full or offline is an answer rather than a half-installed
   * app to clean up.
   */
  app.post('/fleets/:fleetId/apps', { preHandler: requireFleetPermission('service.create') }, async (req, reply) => {
    const body = installRequest.safeParse(req.body)
    if (!body.success) throw ApiError.badRequest('invalid_install', body.error.issues[0]!.message)
    const { name } = body.data
    const store = findApp(body.data.app)
    if (!store) throw ApiError.notFound('App')
    const { fleetId } = req.params as { fleetId: string }

    const { nodes } = await fleetSnapshot(app.ctx, fleetId)
    const node = nodes.find((n) => n.id === body.data.node || n.name === body.data.node)
    if (!node) throw ApiError.unprocessable('unknown_node', 'That machine is not in this fleet.')
    if (node.status !== 'online')
      throw ApiError.unprocessable('node_unavailable', `${node.name} is ${node.status}. Choose a machine that is online.`)
    if (!ARCHES.includes(node.arch))
      throw ApiError.unprocessable('unsupported_arch', `${store.name} does not run on ${node.arch} machines.`)
    const needed = totalRamMb(store)
    const free = Math.floor(freeRam(node))
    if (free < needed)
      throw ApiError.unprocessable('insufficient_memory', `${store.name} needs ${needed} MB and ${node.name} has ${free} MB unreserved.`)

    // Across the whole fleet, not only the store's project: containers find
    // each other by service name, so two with one name would answer for each
    // other.
    const wanted = store.database ? [name, databaseName(name)] : [name]
    const [taken] = await db
      .select({ name: services.name })
      .from(services)
      .where(and(eq(services.fleetId, fleetId), inArray(services.name, wanted)))
      .limit(1)
    if (taken) throw ApiError.conflict('name_taken', `This fleet already has a service called "${taken.name}". Choose another name.`)

    const [fleet] = await db.select({ name: fleets.name }).from(fleets).where(eq(fleets.id, fleetId)).limit(1)
    const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, req.userId!)).limit(1)
    const email = user!.email
    const host = managedHostname(name, fleet!.name, fleetId, app.ctx.config.INGRESS_ZONE, STORE_PROJECT)

    await syncManifest(
      app.ctx,
      fleetId,
      req.orgId!,
      parseManifest(manifestFor(store, { fleet: fleet!.name, name, node: node.name, host, email })),
      req.userId
    )

    // An app installed again under a name it had before finds its old data, and
    // that data holds the old password. Replacing it here would show a password
    // that does not work.
    const generated = new Map<string, string>()
    for (const key of store.secrets ?? []) {
      const stored = secretKey(name, key)
      if (await hasSecret(app.ctx, { fleetId }, stored)) continue
      const value = generate()
      await setSecret(app.ctx, { fleetId }, stored, value)
      generated.set(key, value)
    }

    const rows = await db
      .select({ id: services.id, name: services.name })
      .from(services)
      .where(and(eq(services.fleetId, fleetId), eq(services.project, STORE_PROJECT), inArray(services.name, wanted)))
    const service = rows.find((r) => r.name === name)!
    const database = rows.find((r) => r.name !== name) ?? null

    try {
      await deploy(app, req, (database ?? service).id)
    } catch (err) {
      // Nothing is running yet, so leave the fleet as it was found.
      await db.delete(services).where(inArray(services.id, rows.map((r) => r.id)))
      throw err
    }
    if (database) {
      const key = `app:${service.id}`
      const following = deployAfter(app, req, database.id, service.id)
        .catch((err) => req.log.error({ err, service: name }, 'app was not deployed after its database'))
        .finally(() => app.ctx.deploysInFlight.delete(key))
      app.ctx.deploysInFlight.set(key, following)
    }

    await recordAudit(db, {
      orgId: req.orgId!,
      actorUserId: req.userId,
      action: 'app.installed',
      targetType: 'service',
      targetId: service.id,
      metadata: { app: store.slug, name, node: node.name },
    })

    const login = store.login
    return reply.code(201).send({
      app: store.slug,
      service: { ...service, url: `https://${host}` },
      database,
      login:
        login.kind === 'generated'
          ? {
              kind: login.kind,
              username: login.username.replace('{email}', email),
              // Shown exactly once. Null when an earlier install's still applies.
              password: generated.get(login.secret) ?? null,
              secret: secretKey(name, login.secret),
            }
          : login,
    })
  })
}

/**
 * Deploy through the same route the dashboard and the CLI use, as the person
 * who asked, so placement, permissions and auditing cannot drift from it.
 */
async function deploy(app: FastifyInstance, req: FastifyRequest, serviceId: string) {
  const { authorization, cookie } = req.headers
  const res = await app.inject({
    method: 'POST',
    url: `/services/${serviceId}/deploy`,
    headers: { ...(authorization ? { authorization } : {}), ...(cookie ? { cookie } : {}) },
    payload: {},
  })
  if (res.statusCode < 300) return
  const error = res.json().error ?? {}
  throw new ApiError(res.statusCode, error.code ?? 'deploy_failed', error.message ?? 'The app could not be deployed.', error.detail)
}

/** Apps that open their database at startup exit if it is not there yet. */
async function deployAfter(app: FastifyInstance, req: FastifyRequest, databaseId: string, serviceId: string) {
  const deadline = Date.now() + 10 * 60_000
  while (Date.now() < deadline) {
    const [latest] = await app.ctx.db
      .select({ status: deployments.status })
      .from(deployments)
      .where(eq(deployments.serviceId, databaseId))
      .orderBy(desc(deployments.startedAt))
      .limit(1)
    if (!latest || latest.status === 'failed') throw new Error('its database did not start')
    if (latest.status === 'running') return deploy(app, req, serviceId)
    await sleep(2000)
  }
  throw new Error('its database took too long to start')
}
