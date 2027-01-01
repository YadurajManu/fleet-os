import 'dotenv/config'
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'

import { loadConfig } from '../src/config.js'
import { createContext, closeContext, settleDeploys, type AppContext } from '../src/api/context.js'
import { buildServer } from '../src/server.js'
import { orgs, users, services, deployments, deploymentCrashes } from '../src/db/schema.js'
import { evaluateCanaryHealth } from '../src/heartbeat/watchdog.js'
import { cleanOutput, describeCrash, pruneCrashes, CRASH_RETENTION_MS } from '../src/heartbeat/crashes.js'
import { setSecret } from '../src/secrets/store.js'

describe('crash output is safe to store and print', () => {
  test('terminal escapes and NUL go, layout stays', () => {
    assert.equal(cleanOutput('\u001b[31mred\u001b[0m\tok\r\nnext\u0000\u001b]0;title\u0007!'), 'red\tok\nnext!')
  })

  test('secrets are removed, longest first, and short values are left alone', () => {
    assert.equal(
      cleanOutput('key=abcd1234 long=abcd1234-extra port=80', ['abcd1234', 'abcd1234-extra', '80']),
      'key=[redacted] long=[redacted] port=80'
    )
  })

  test('a password in a connection string goes even when it is not a current secret', () => {
    assert.equal(
      cleanOutput('connect postgres://app:rotated@db:5432/main failed, see http://localhost:3000/help'),
      'connect postgres://app:[redacted]@db:5432/main failed, see http://localhost:3000/help'
    )
  })
})

test('the cause claims no more than the evidence shows', () => {
  const base = { oomKilled: false, exitCode: null, error: null, health: null }
  assert.equal(describeCrash({ ...base, oomKilled: true, exitCode: 137 }), 'out of memory (exit 137)')
  // 137 alone is a SIGKILL. Docker did not say memory, so neither do we.
  assert.equal(describeCrash({ ...base, exitCode: 137 }), 'killed (exit 137)')
  assert.equal(describeCrash({ ...base, exitCode: 3 }), 'exited with code 3')
  assert.equal(describeCrash({ ...base, error: 'exec: not found', exitCode: 127 }), 'could not start: exec: not found')
  assert.equal(describeCrash({ ...base, health: 'unhealthy' }), 'failed its health check')
  assert.equal(describeCrash(base), 'kept restarting')
})

describe('a rolled-back release keeps its evidence', () => {
  let ctx: AppContext
  let app: FastifyInstance
  let token: string
  let agentToken: string
  let otherAgentToken: string
  let nodeId: string
  let fleetId: string
  let orgId: string
  let userId: string
  let serviceId: string
  let good: string
  let bad: string

  const as = (bearer: string, method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${bearer}` }, ...(payload ? { payload } : {}) })

  const pair = async (hostname: string) => {
    const minted = await as(token, 'POST', `/fleets/${fleetId}/nodes/pair-token`, {})
    const res = await as(minted.json().token, 'POST', '/agent/register', {
      arch: 'amd64', cpu_cores: 8, ram_mb: 16384, disk_mb: 200_000, hostname, advertise_addr: '10.0.0.20',
    })
    return res.json() as { agent_token: string; node_id: string }
  }

  const release = async () => {
    const res = await as(token, 'POST', `/services/${serviceId}/deploy`, {})
    assert.equal(res.statusCode, 202, res.body)
    await settleDeploys(ctx)
    const id = res.json().deployment.id as string
    await as(agentToken, 'POST', '/agent/heartbeat', {
      cpu_pct: 5, ram_used_mb: 1024, disk_used_mb: 20_000,
      runtime: { docker_available: true },
      containers: [{ name: 'web', deployment_id: id, state: 'running', health: 'healthy' }],
    })
    return id
  }

  const report = (extra: object = {}, bearer = agentToken) =>
    as(bearer, 'POST', '/agent/crashes', {
      deployment_id: bad,
      container_id: 'container-1',
      state: 'restarting',
      exit_code: 137,
      oom_killed: true,
      restarts: 4,
      memory_limit_mb: 256,
      started_at: '2027-01-01T02:00:00.123456789Z',
      finished_at: '2027-01-01T02:00:42Z',
      logs: 'loading model\nusing key super-secret-value\nallocating\n',
      ...extra,
    })

  before(async () => {
    ctx = createContext(loadConfig())
    app = await buildServer(ctx)
    const signup = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: `crashes-${Date.now()}@example.test`, password: 'a-long-enough-password' },
    })
    const body = signup.json()
    token = body.accessToken
    fleetId = body.fleet.id
    orgId = body.org.id
    userId = body.user.id

    const node = await pair('crash-node')
    agentToken = node.agent_token
    nodeId = node.node_id
    await setSecret(ctx, { fleetId }, 'API_KEY', 'super-secret-value')
    const applied = await as(token, 'POST', `/fleets/${fleetId}/services`, {
      manifest: `
fleet: homelab
services:
  web:
    image: nginx:1.27-alpine
    health: { path: /healthz }
    secrets: [API_KEY]
`,
    })
    assert.equal(applied.statusCode, 200, applied.body)
    const [svc] = await ctx.db.select().from(services).where(eq(services.fleetId, fleetId))
    serviceId = svc!.id

    good = await release()
    bad = await release()
    // Paired after the deploys so that both had only one place to go.
    otherAgentToken = (await pair('other-node')).agent_token
    const outcome = await evaluateCanaryHealth(ctx, { serviceId, deploymentId: bad, nodeId, trigger: 'crash_loop' })
    assert.equal(outcome.action, 'rolled_back')
  })

  after(async () => {
    await app.close()
    await ctx.db.delete(orgs).where(eq(orgs.id, orgId))
    await ctx.db.delete(users).where(eq(users.id, userId))
    await closeContext(ctx)
  })

  const stored = async () =>
    (await ctx.db.select().from(deploymentCrashes).where(eq(deploymentCrashes.deploymentId, bad)))[0]

  test('before a report arrives, the answer is an honest null', async () => {
    const res = await as(token, 'GET', `/services/${serviceId}/crash`)
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.json().crash, null)
  })

  test('another node cannot report a crash for this one', async () => {
    assert.equal((await report({}, otherAgentToken)).statusCode, 404)
    assert.equal(await stored(), undefined)
  })

  test('the report says what happened and what it rolled back to', async () => {
    const sent = await report()
    assert.equal(sent.statusCode, 204, sent.body)
    const { crash } = (await as(token, 'GET', `/services/${serviceId}/crash`)).json()
    assert.equal(crash.deploymentId, bad)
    assert.equal(crash.cause, 'out of memory (exit 137)')
    assert.equal(crash.memoryLimitMb, 256)
    assert.equal(crash.nodeName, 'crash-node')
    assert.equal(crash.rolledBackTo.id, good)
    assert.equal(crash.rolledBackTo.automatic, true)
    assert.equal(crash.logs, 'loading model\nusing key [redacted]\nallocating\n')
  })

  test('fleet logs --previous shows the crash output', async () => {
    const body = (await as(token, 'GET', `/services/${serviceId}/logs?previous=true`)).json()
    assert.equal(body.source, 'crash')
    assert.equal(body.deploymentId, bad)
    assert.deepEqual(body.lines.slice(0, 3), ['loading model', 'using key [redacted]', 'allocating'])
    assert.match(body.diagnostic, /out of memory/)
  })

  test('a retry is not counted twice, a replacement container is', async () => {
    await report()
    assert.equal((await stored())!.restarts, 4)
    await report({ container_id: 'container-2', restarts: 2 })
    assert.equal((await stored())!.restarts, 7)
  })

  test('a report that lost the exit code does not replace one that had it', async () => {
    const res = await report({ container_id: 'container-3', exit_code: undefined, oom_killed: false, logs: 'booting\n' })
    assert.equal(res.statusCode, 204)
    const row = await stored()
    assert.equal(row!.oomKilled, true)
    assert.match(row!.logs, /allocating/)
  })

  test('someone outside the organisation cannot read it', async () => {
    const signup = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: `crashes-other-${Date.now()}@example.test`, password: 'a-long-enough-password' },
    })
    const other = signup.json()
    try {
      const res = await as(other.accessToken, 'GET', `/services/${serviceId}/crash`)
      assert.ok([403, 404].includes(res.statusCode), `got ${res.statusCode}`)
      assert.doesNotMatch(res.body, /allocating/)
    } finally {
      await ctx.db.delete(orgs).where(eq(orgs.id, other.org.id))
      await ctx.db.delete(users).where(eq(users.id, other.user.id))
    }
  })

  test('old reports are pruned and the deployment stays', async () => {
    await pruneCrashes(ctx)
    assert.ok(await stored(), 'a recent report was pruned')
    await ctx.db
      .update(deploymentCrashes)
      .set({ capturedAt: new Date(Date.now() - CRASH_RETENTION_MS - 60_000) })
      .where(eq(deploymentCrashes.deploymentId, bad))
    assert.ok((await pruneCrashes(ctx)) >= 1)
    assert.equal(await stored(), undefined)
    assert.equal((await ctx.db.select().from(deployments).where(eq(deployments.id, bad))).length, 1)
  })
})
