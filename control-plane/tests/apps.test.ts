import 'dotenv/config'
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'

import { loadConfig } from '../src/config.js'
import { createContext, closeContext, settleDeploys, type AppContext } from '../src/api/context.js'
import { buildServer } from '../src/server.js'
import { APPS, CATEGORIES, manifestFor, secretKey } from '../src/apps/catalog.js'
import { parseManifest } from '../src/manifest/parse.js'
import { auditLog, orgMembers, orgs, services, users } from '../src/db/schema.js'

describe('the catalog', () => {
  test('every app is unique, in a real category, and pinned to a version', () => {
    assert.equal(new Set(APPS.map((a) => a.slug)).size, APPS.length)
    for (const app of APPS) {
      assert.ok(CATEGORIES.includes(app.category), app.slug)
      assert.match(app.slug, /^[a-z]([a-z0-9-]{0,22}[a-z0-9])?$/)
      // Excalidraw publishes no version tags; its digest is pinned on deploy.
      if (app.slug !== 'excalidraw') assert.match(app.image, /:v?\d+\.\d+/, app.slug)
    }
    for (const category of CATEGORIES) assert.ok(APPS.some((a) => a.category === category), `${category} is empty`)
  })

  for (const app of APPS) {
    test(`${app.name} is a valid manifest that leaks no secret`, () => {
      const parsed = parseManifest(
        manifestFor(app, { fleet: 'homelab', name: 'my-app', node: 'pi', host: 'my-app.example.test', email: 'me@example.test' })
      )
      const service = parsed.services.find((s) => s.name === 'my-app')!
      assert.equal(service.health.disabled, false)
      assert.equal(service.volumePath, app.data)
      const env = Object.values(service.env).map(String)
      for (const key of app.secrets ?? [])
        assert.ok(env.includes(`\${secret:${secretKey('my-app', key)}}`), `${key} is generated but never used`)
      // Every database reference has to have been filled in.
      assert.ok(!env.some((v) => v.includes('${db:')))
      if (app.login.kind === 'generated') assert.ok(app.secrets?.includes(app.login.secret))
      if (app.data || app.database) assert.equal(service.placement, 'pinned')
    })
  }
})

describe('installing an app', () => {
  let ctx: AppContext
  let app: FastifyInstance
  let token: string
  let agentToken: string
  let fleetId: string
  let orgId: string
  let userId: string
  let email: string

  const as = (bearer: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${bearer}` }, ...(payload ? { payload } : {}) })
  const install = (body: object, bearer = token) => as(bearer, 'POST', `/fleets/${fleetId}/apps`, body)
  const rows = () => ctx.db.select().from(services).where(eq(services.fleetId, fleetId))
  const desired = async () =>
    (await as(agentToken, 'GET', '/agent/desired-state')).json().services as Array<{
      name: string
      deployment_id: string
      env: Record<string, string>
    }>

  before(async () => {
    ctx = createContext(loadConfig())
    app = await buildServer(ctx)
    email = `apps-${Date.now()}@example.test`
    const body = (await app.inject({ method: 'POST', url: '/auth/signup', payload: { email, password: 'a-long-enough-password' } })).json()
    token = body.accessToken
    fleetId = body.fleet.id
    orgId = body.org.id
    userId = body.user.id
    const pair = (await as(token, 'POST', `/fleets/${fleetId}/nodes/pair-token`, {})).json().token
    const node = await as(pair, 'POST', '/agent/register', {
      arch: 'arm64', cpu_cores: 4, ram_mb: 2048, disk_mb: 100_000, hostname: 'pi', advertise_addr: '10.0.0.20',
    })
    agentToken = node.json().agent_token
  })

  after(async () => {
    await settleDeploys(ctx)
    await ctx.db.delete(orgs).where(eq(orgs.id, orgId))
    await ctx.db.delete(users).where(eq(users.id, userId))
    await app.close()
    await closeContext(ctx)
  })

  test('the store needs a session', async () => {
    assert.equal((await app.inject({ method: 'GET', url: '/apps' })).statusCode, 401)
    const res = await as(token, 'GET', '/apps')
    assert.equal(res.json().apps.length, APPS.length)
  })

  test('shows a generated password once, and gives the container the same one', async () => {
    const res = await install({ app: 'gotify', name: 'push', node: 'pi' })
    assert.equal(res.statusCode, 201, res.body)
    const { service, login } = res.json()
    assert.match(service.url, /^https:\/\/push-apps-homelab-[0-9a-f]{6}\./)
    assert.equal(login.username, 'admin')
    await settleDeploys(ctx)

    const container = (await desired()).find((s) => s.name === 'push')!
    assert.equal(container.env.GOTIFY_DEFAULTUSER_PASS, login.password)
    const [row] = (await rows()).filter((s) => s.name === 'push')
    assert.ok(!JSON.stringify(row).includes(login.password), 'the stored service must not hold the password')
    const [entry] = await ctx.db.select().from(auditLog).where(and(eq(auditLog.orgId, orgId), eq(auditLog.action, 'app.installed')))
    assert.ok(entry && !JSON.stringify(entry).includes(login.password))
  })

  test('a reinstall over kept data does not show a password that would not work', async () => {
    const [row] = (await rows()).filter((s) => s.name === 'push')
    assert.equal((await as(token, 'DELETE', `/services/${row!.id}`)).statusCode, 200)
    const res = await install({ app: 'gotify', name: 'push', node: 'pi' })
    assert.equal(res.statusCode, 201, res.body)
    assert.equal(res.json().login.password, null)
    await settleDeploys(ctx)
  })

  test('the database runs before the app that needs it', async () => {
    const res = await install({ app: 'umami', name: 'stats', node: 'pi' })
    assert.equal(res.statusCode, 201, res.body)
    const { database } = res.json()
    await ctx.deploysInFlight.get((await desired()).find((s) => s.name === database.name)?.deployment_id ?? '')
    const first = await desired()
    assert.ok(first.some((s) => s.name === 'stats-db'))
    assert.ok(!first.some((s) => s.name === 'stats'))

    await as(agentToken, 'POST', '/agent/heartbeat', {
      cpu_pct: 5, ram_used_mb: 512, disk_used_mb: 10_000, runtime: { docker_available: true },
      containers: [{ name: 'stats-db', deployment_id: first.find((s) => s.name === 'stats-db')!.deployment_id, state: 'running' }],
    })
    await settleDeploys(ctx)
    await settleDeploys(ctx)
    const stats = (await desired()).find((s) => s.name === 'stats')
    assert.match(stats?.env.DATABASE_URL ?? '', /^postgres:\/\/postgres:[^$]+@stats-db:5432\/app$/)
  })

  test('refusals say why and leave nothing behind', async () => {
    const before = (await rows()).length
    const refused = async (body: object, status: number, code: string) => {
      const res = await install(body)
      assert.equal(res.statusCode, status, res.body)
      assert.equal(res.json().error.code, code)
    }
    await refused({ app: 'gotify', name: 'push', node: 'pi' }, 409, 'name_taken')
    // Containers find each other by name, so the database's name counts too.
    await refused({ app: 'memos', name: 'stats-db', node: 'pi' }, 409, 'name_taken')
    await refused({ app: 'ghost', name: 'blog', node: 'pi' }, 422, 'insufficient_memory')
    await refused({ app: 'memos', name: 'notes', node: 'nowhere' }, 422, 'unknown_node')
    await refused({ app: 'memos', name: '9notes', node: 'pi' }, 400, 'invalid_install')
    await refused({ app: 'missing', name: 'notes', node: 'pi' }, 404, 'not_found')
    assert.equal((await rows()).length, before)
  })

  test('somebody who cannot create services cannot install apps', async () => {
    const set = (role: 'deployer' | 'owner') => ctx.db.update(orgMembers).set({ role }).where(eq(orgMembers.userId, userId))
    await set('deployer')
    try {
      assert.equal((await install({ app: 'memos', name: 'notes', node: 'pi' })).statusCode, 403)
    } finally {
      await set('owner')
    }
  })
})
