import { test } from 'node:test'
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import { loadConfig } from '../src/config.js'
import { createContext, closeContext } from '../src/api/context.js'
import { buildServer } from '../src/server.js'
import { orgs, fleets, services, serviceDomains } from '../src/db/schema.js'

test('Caddy can issue certificates only for verified, attached public domains', async () => {
  const ctx = createContext(loadConfig())
  const app = await buildServer(ctx)
  const [org] = await ctx.db.insert(orgs).values({ name: `domains-${Date.now()}` }).returning()
  try {
    const [fleet] = await ctx.db.insert(fleets).values({ orgId: org!.id, name: 'domains' }).returning()
    const [service] = await ctx.db.insert(services).values({ fleetId: fleet!.id, name: 'web', requestRamMb: 256 }).returning()
    const host = `test-${service!.id}.example.com`
    const ask = () => app.inject({ method: 'GET', url: `/internal/domain-allowed?domain=${host}` })
    assert.equal((await ask()).statusCode, 403)
    const [domain] = await ctx.db.insert(serviceDomains).values({ serviceId: service!.id, host, kind: 'custom', source: 'api', challenge: 'proof' }).returning()
    assert.equal((await ask()).statusCode, 403)
    await ctx.db.update(serviceDomains).set({ verifiedAt: new Date() }).where(eq(serviceDomains.id, domain!.id))
    assert.equal((await ask()).statusCode, 204)
    await ctx.db.update(services).set({ internal: true }).where(eq(services.id, service!.id))
    assert.equal((await ask()).statusCode, 403)
    await ctx.db.update(services).set({ internal: false }).where(eq(services.id, service!.id))
    await ctx.db.delete(serviceDomains).where(eq(serviceDomains.id, domain!.id))
    assert.equal((await ask()).statusCode, 403)
  } finally {
    await ctx.db.delete(orgs).where(eq(orgs.id, org!.id))
    await app.close()
    await closeContext(ctx)
  }
})

test('alias transfer requires a same-fleet public deployment and fences stale removals', async () => {
  const { users, nodes, deployments } = await import('../src/db/schema.js')
  const ctx = createContext(loadConfig())
  const app = await buildServer(ctx)
  const signup = await app.inject({ method: 'POST', url: '/auth/signup', payload: {
    email: `domain-transfer-${Date.now()}@example.test`, password: 'a-long-enough-password',
  } })
  const owner = signup.json()
  const headers = { authorization: `Bearer ${owner.accessToken}` }
  const fleetId = owner.fleet.id
  try {
    const [other] = await ctx.db.insert(fleets).values({ orgId: owner.org.id, name: 'another' }).returning()
    const [src, dst, foreign] = await ctx.db.insert(services).values(['src', 'dst', 'other'].map(name => ({
      fleetId: name === 'other' ? other!.id : fleetId, name, requestRamMb: 256, hostname: `${name}-${fleetId}.example.com`,
    }))).returning()
    const [domain] = await ctx.db.insert(serviceDomains).values({
      serviceId: src!.id, host: `alias-${fleetId}.example.com`, kind: 'custom', source: 'api',
      verifiedAt: new Date(), tlsVerifiedAt: new Date(),
    }).returning()
    const path = `/services/${src!.id}/domains/${domain!.id}`
    const move = (destinationId: string) => app.inject({
      headers, method: 'POST', url: path + '/transfer', payload: { destinationId, confirmHost: domain!.host },
    })
    assert.equal((await move(foreign!.id)).statusCode, 404)
    assert.equal((await move(dst!.id)).statusCode, 409)
    const [node] = await ctx.db.insert(nodes).values({
      fleetId, name: 'test', arch: 'amd64', cpuCores: 2, ramMb: 1024, diskMb: 10000,
      agentTokenHash: fleetId, status: 'online', advertiseAddr: '127.0.0.1',
    }).returning()
    await ctx.db.insert(deployments).values({ serviceId: dst!.id, nodeId: node!.id, status: 'running', hostPort: 32456 })
    const result = await move(dst!.id)
    assert.equal(result.statusCode, 200, result.body)
    assert.equal((await app.inject({ headers, method: 'DELETE', url: path })).statusCode, 404)
    const [saved] = await ctx.db.select().from(serviceDomains).where(eq(serviceDomains.id, domain!.id))
    assert.equal(saved!.serviceId, dst!.id)
  } finally {
    await app.close()
    await ctx.db.delete(orgs).where(eq(orgs.id, owner.org.id))
    await ctx.db.delete(users).where(eq(users.id, owner.user.id))
    await closeContext(ctx)
  }
})
