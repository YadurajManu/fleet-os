import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { parse } from 'yaml'
import { detect, manifestTemplate } from '../src/detect.js'
import { discover, manifestFromDiscovery } from '../src/discover.js'

async function project(t: TestContext, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'fleet-bun-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), body)
  }
  return root
}

test('a standalone Bun.serve entry uses its HTTP port without a package install', async t => {
  const root = await project(t, {
    'server.ts': `const db = connect({ port: 5432 })
      Bun.serve({ port: 8123, fetch: () => new Response("ok") })`,
  })
  const d = await detect(root)
  assert.equal(d.framework, 'bun')
  assert.match(d.dockerfile!, /CMD \["bun","run","--bun","\.\/server.ts"\]/)
  assert.match(d.dockerfile!, /USER bun\nEXPOSE 8123/)
  assert.doesNotMatch(d.dockerfile!, /bun install/)
  const service = parse(manifestTemplate('shop', d)).services.shop
  assert.equal(service.container_port, 8123)
  assert.equal(service.health, undefined)
})

test('builds with dev dependencies, locks both installs and runs the named start script', async t => {
  const root = await project(t, {
    'package.json': JSON.stringify({
      packageManager: 'bun@1.3.2',
      scripts: { build: 'bun build src/index.ts --outdir dist', start: 'bun dist/index.js' },
    }),
    'bun.lock': '',
    'src/index.ts': 'Bun.serve({ port: Number(process.env.PORT ?? 4100), fetch })',
  })
  const d = await detect(root)
  assert.equal(d.port, 4100)
  assert.match(d.dockerfile!, /FROM oven\/bun:1\.3\.2 AS builder/)
  assert.match(d.dockerfile!, /RUN bun install --frozen-lockfile\nRUN bun run --bun build/)
  assert.match(d.dockerfile!, /COPY --from=builder --exclude=node_modules/)
  assert.match(d.dockerfile!, /RUN bun install --frozen-lockfile --production/)
  assert.match(d.dockerfile!, /CMD \["bun","run","--bun","start"\]/)
  assert.doesNotMatch(d.dockerfile!, /bun dist|npm ci/)
})

test('discovers Hono and Elysia services, keeps libraries out and scopes database hints', async t => {
  const root = await project(t, {
    'apps/api/package.json': JSON.stringify({ dependencies: { hono: '*', pg: '*' } }),
    'apps/api/bun.lockb': '',
    'apps/api/src/index.ts': 'const app = new Hono(); export default app',
    'apps/api/bunfig.toml': '[serve]\nport = 3201\n[install]\nport = 4000',
    'apps/orders/package.json': JSON.stringify({
      dependencies: { elysia: '*' },
      scripts: { dev: 'bun --watch src/orders.ts' },
    }),
    'apps/orders/src/orders.ts': 'new Elysia().listen(3100)',
    'apps/shared/bun.lock': '',
    'apps/shared/package.json': JSON.stringify({ module: 'index.ts' }),
    'apps/shared/index.ts': '// Bun.serve({})\nexport const total = 3',
  })
  const found = await discover(root)
  assert.equal(found.services.length, 2)
  const api = found.services.find(s => s.name === 'api')!
  assert.equal(api.detection.label, 'Bun (Hono)')
  assert.match(api.detection.dockerfile!, /bun install --frozen-lockfile --production/)
  const orders = found.services.find(s => s.name === 'orders')!
  assert.equal(orders.detection.label, 'Bun (Elysia)')
  assert.match(orders.detection.dockerfile!, /"\.\/src\/orders.ts"/)
  assert.doesNotMatch(orders.detection.dockerfile!, /--watch|--frozen-lockfile/)
  const doc = parse(manifestFromDiscovery(found, { node: 'data' }).manifest)
  assert.equal(doc.services.api.container_port, 3201)
  assert.equal(doc.services.orders.container_port, 3100)
  assert.deepEqual(doc.services.api.uses, ['db'])
  assert.equal(doc.services.orders.uses, undefined)
})

test('Bun-managed Vite and Next.js preserve their serving stages', async t => {
  const root = await project(t, {
    'bun.lock': '',
    'package.json': JSON.stringify({ devDependencies: { vite: '*' } }),
  })
  const vite = await detect(root)
  assert.equal(vite.framework, 'vite')
  assert.equal(vite.port, 80)
  assert.match(vite.dockerfile!, /bun install --frozen-lockfile/)
  assert.match(vite.dockerfile!, /FROM nginx:/)
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '*' }, scripts: { start: 'next start' } }))
  const next = await detect(root)
  assert.equal(next.framework, 'nextjs')
  assert.match(next.dockerfile!, /FROM oven\/bun:1 AS builder/)
  assert.match(next.dockerfile!, /\/app\/\.next\/standalone/)
})

test('respects explicit npm projects and existing Dockerfiles', async t => {
  const root = await project(t, {
    'package.json': JSON.stringify({ packageManager: 'npm@11.0.0', dependencies: { express: '*' }, scripts: { start: 'node index.js' } }),
    'bun.lock': '',
    'index.js': 'app.listen(3000)',
  })
  assert.equal((await detect(root)).framework, 'node')
  await writeFile(join(root, 'Dockerfile'), 'FROM oven/bun:1\nEXPOSE 3210\n')
  const d = await detect(root)
  assert.equal(d.port, 3210)
  assert.equal(d.dockerfile, null)
})

test('unsafe version hints and invalid ports fall back without entering the Dockerfile', async t => {
  const root = await project(t, {
    'package.json': JSON.stringify({ scripts: { start: 'bun run private.ts' } }),
    '.bun-version': '1.2.3\nRUN unexpected',
    'private.ts': 'export default { port: 70000, fetch() {} }',
  })
  const d = await detect(root)
  assert.equal(d.port, 3000)
  assert.match(d.dockerfile!, /FROM oven\/bun:1\n/)
  assert.doesNotMatch(d.dockerfile!, /unexpected|70000/)
})

test('recognizes a named serve import and honors a Bun version file', async t => {
  const root = await project(t, {
    'src/index.ts': `import { serve } from "bun"
      serve({ port: 4010, fetch: () => new Response("ok") })`,
    '.bun-version': '1.3.2\n',
  })
  const d = await detect(root)
  assert.equal(d.port, 4010)
  assert.match(d.dockerfile!, /FROM oven\/bun:1\.3\.2\n/)
})
