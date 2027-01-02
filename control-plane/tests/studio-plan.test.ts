import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectCheckout } from '../src/studio/inspect.js'
import { planFromDiscovery, preflightPlan, renderManifest, sanitizeDraftPayload } from '../src/studio/plan.js'

async function raunakRoot() {
  const root = await mkdtemp(join(tmpdir(), 'fleet-plan-'))
  await writeFile(join(root, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 3000\nCMD ["npm","start"]\n')
  await writeFile(join(root, 'package.json'), JSON.stringify({
    name: 'raunak',
    scripts: { start: 'node server.js' },
    dependencies: { pg: '8.12.0', ioredis: '5.4.1' },
  }))
  await writeFile(join(root, '.env.example'), 'DATABASE_URL=\nREDIS_URL=\nJWT_SECRET=\nSTRIPE_SECRET_KEY=\n')
  return root
}

test('raunak inspection returns a structured plan without CHANGE_ME', async () => {
  const inspected = await inspectCheckout(await raunakRoot(), 'raunak', 'homelab')
  assert.equal(inspected.discovery.databases.some((db) => db.engine === 'postgres'), true)
  assert.equal(inspected.discovery.databases.some((db) => db.engine === 'redis'), true)
  assert.equal(inspected.plan.services[0]?.port, 3000)
  assert.doesNotMatch(inspected.manifest, /CHANGE_ME/)
  assert.equal(inspected.plan.databases.every((db) => db.node === null), true)
})

test('renderManifest writes a real node only after placement is chosen', async () => {
  const inspected = await inspectCheckout(await raunakRoot(), 'raunak', 'homelab')
  const plan = inspected.plan
  plan.databases = plan.databases.map((db) => ({ ...db, node: 'studio-1' }))
  const manifest = renderManifest(plan)
  assert.match(manifest, /node: studio-1/)
  assert.doesNotMatch(manifest, /CHANGE_ME/)
  assert.doesNotMatch(manifest, /password:/i)
})

test('preflight blocks incomplete database placement and missing required secrets', async () => {
  const inspected = await inspectCheckout(await raunakRoot(), 'raunak', 'homelab')
  const blocked = preflightPlan({
    plan: inspected.plan,
    manifest: inspected.manifest,
    configuredSecrets: [],
    nodeNames: ['studio-1'],
    liveNodeNames: ['studio-1'],
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.issues.some((issue) => issue.id.startsWith('db-node:')), true)

  const placed = {
    ...inspected.plan,
    databases: inspected.plan.databases.map((db) => ({ ...db, node: 'studio-1' })),
  }
  const ready = preflightPlan({
    plan: placed,
    manifest: renderManifest(placed),
    configuredSecrets: placed.variables.filter((item) => item.sensitivity === 'secret' && item.requirement === 'required').map((item) => item.key),
    nodeNames: ['studio-1'],
    liveNodeNames: ['studio-1'],
  })
  assert.equal(ready.issues.some((issue) => issue.severity === 'error' && issue.id.startsWith('db-node:')), false)
})

test('draft sanitizer drops secret values', () => {
  const clean = sanitizeDraftPayload({
    project: 'raunak',
    variables: [{ key: 'JWT_SECRET', value: 'super-secret', secretValue: 'nope' }],
  })
  assert.equal(JSON.stringify(clean).includes('super-secret'), false)
  assert.equal(JSON.stringify(clean).includes('nope'), false)
})

test('planFromDiscovery classifies database urls as generated secrets', async () => {
  const inspected = await inspectCheckout(await raunakRoot(), 'raunak', 'homelab')
  const plan = planFromDiscovery(inspected.discovery, { project: 'raunak', fleet: 'homelab' })
  assert.equal(plan.variables.find((item) => item.key === 'DATABASE_URL')?.source, 'generated')
  assert.equal(plan.variables.find((item) => item.key === 'JWT_SECRET')?.sensitivity, 'secret')
})
