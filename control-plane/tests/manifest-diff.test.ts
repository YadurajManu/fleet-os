import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseManifest } from '../src/manifest/parse.js'
import { diffManifest, type ExistingServiceRow } from '../src/manifest/diff.js'

const baseService: ExistingServiceRow = {
  project: 'shop',
  name: 'api',
  repoUrl: null,
  buildContext: '.',
  buildDockerfile: 'Dockerfile',
  buildTarget: null,
  image: null,
  placementPolicy: 'flexible',
  pinnedNodeId: null,
  requestRamMb: 256,
  requestCpu: '0.5',
  requiresGpu: false,
  minReliabilityTier: 'standard',
  buildArgs: {},
  buildSecretRefs: [],
  compatibleArches: [],
  platforms: 'auto',
  placementArch: null,
  allowEmulation: false,
  affinity: [],
  antiAffinity: [],
  persistentVolume: false,
  volumeName: null,
  volumePath: null,
  replicas: 1,
  backupSchedule: null,
  healthCheckPath: '/health',
  healthIntervalSec: 15,
  healthTimeoutSec: 5,
  healthDisabled: false,
  env: { NODE_ENV: 'production' },
  secretRefs: ['API_KEY'],
  containerPort: 8080,
  internal: false,
}

test('diffManifest detects create, update, unchanged, and orphaned services within the same project', () => {
  const manifest = parseManifest(
    `fleet: homelab
project: shop
services:
  api:
    build: .
    placement: flexible
    container_port: 8080
    resources: { ram: 512Mi, cpu: 1 }
    health: { path: /health }
    env: { NODE_ENV: production, LOG_LEVEL: info }
    secrets: [API_KEY]
  web:
    image: nginx:1.27-alpine
    placement: flexible
    container_port: 80
    resources: { ram: 128Mi, cpu: 0.2 }
  unchanged:
    image: redis:7-alpine
    placement: flexible
    container_port: 6379
    resources: { ram: 128Mi, cpu: 0.2 }
`,
    'shop'
  )

  const existing: ExistingServiceRow[] = [
    baseService,
    {
      ...baseService,
      name: 'unchanged',
      buildContext: null,
      image: 'redis:7-alpine',
      containerPort: 6379,
      requestRamMb: 128,
      requestCpu: '0.2',
      minReliabilityTier: 'opportunistic',
      healthCheckPath: '/',
      healthDisabled: true,
      env: {},
      secretRefs: [],
    },
    { ...baseService, name: 'legacy-worker' },
    // Different project must never be treated as orphaned or matched.
    { ...baseService, project: 'other', name: 'web' },
  ]

  const result = diffManifest(manifest, existing, new Map([['n1', 'vps-1']]), 'shop')
  assert.equal(result.valid, true)
  assert.deepEqual(result.summary, { create: 1, update: 1, unchanged: 1, orphaned: 1 })
  assert.deepEqual(result.orphaned, ['legacy-worker'])

  const api = result.services.find((s) => s.name === 'api')!
  assert.equal(api.action, 'update')
  const fields = api.changes.map((c) => c.field)
  assert.ok(fields.includes('ramMb'))
  assert.ok(fields.includes('cpu'))
  assert.ok(fields.includes('env'))
  assert.equal(result.services.find((s) => s.name === 'web')?.action, 'create')
  assert.equal(result.services.find((s) => s.name === 'unchanged')?.action, 'unchanged')
})

test('diffManifest flags unresolved pinned node names', () => {
  const manifest = parseManifest(
    `fleet: homelab
services:
  db:
    image: postgres:16-alpine
    placement: pinned
    node: ghost-node
    container_port: 5432
    resources: { ram: 512Mi, cpu: 0.5 }
`,
    'demo'
  )
  const result = diffManifest(manifest, [], new Map([['n1', 'real-node']]), 'demo')
  assert.equal(result.valid, false)
  assert.ok(result.issues.some((i) => i.includes('ghost-node')))
})
