import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { parse } from 'yaml'
import { detect, manifestTemplate } from '../src/detect.js'
import { discover, manifestFromDiscovery } from '../src/discover.js'

async function project(t: TestContext, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'fleet-deno-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), body)
  }
  return root
}

test('a standalone Deno.serve entry uses its HTTP port without a lockfile', async t => {
  const root = await project(t, {
    'server.ts': `const db = connect({ port: 5432 })
      Deno.serve({ port: 8123 }, () => new Response("ok"))`,
  })
  const d = await detect(root)
  assert.equal(d.framework, 'deno')
  assert.equal(d.label, 'Deno')
  assert.equal(d.port, 8123)
  assert.match(d.dockerfile!, /FROM denoland\/deno:2\n/)
  assert.match(d.dockerfile!, /RUN deno cache \.\/server\.ts\n/)
  assert.doesNotMatch(d.dockerfile!, /--frozen/)
  assert.match(d.dockerfile!, /USER deno\nEXPOSE 8123/)
  assert.match(d.dockerfile!, /CMD \["deno","run","--allow-net","--allow-env","--allow-read","\.\/server\.ts"\]/)
  const service = parse(manifestTemplate('shop', d)).services.shop
  assert.equal(service.container_port, 8123)
  assert.equal(service.health, undefined)
})

test('parses deno.jsonc Fresh app, runs build task and freezes deno.lock', async t => {
  const root = await project(t, {
    'deno.jsonc': `{
      // Fresh project config with URL strings and trailing commas
      "imports": {
        "$fresh/": "https://deno.land/x/fresh@1.7.3/",
      },
      "tasks": {
        "build": "deno run -A dev.ts build",
        "start": "deno run -A main.ts",
      },
    }`,
    'deno.lock': '{}',
    'main.ts': `Deno.serve({ port: Number(Deno.env.get("PORT") ?? 8080) }, () => new Response("hi"))`,
    '.deno-version': '2.1.4\n',
  })
  const d = await detect(root)
  assert.equal(d.framework, 'deno')
  assert.equal(d.label, 'Deno (Fresh)')
  assert.equal(d.port, 8080)
  assert.match(d.dockerfile!, /FROM denoland\/deno:2\.1\.4\n/)
  assert.match(d.dockerfile!, /RUN deno cache --frozen \.\/main\.ts\n/)
  assert.match(d.dockerfile!, /RUN deno task build\n/)
  assert.match(d.dockerfile!, /CMD \["deno","task","start"\]/)
})

test('discovers Oak and Hono services and skips pure Deno libraries', async t => {
  const root = await project(t, {
    'apps/api/deno.json': JSON.stringify({
      imports: { '@hono/hono': 'jsr:@hono/hono@^4' },
      tasks: { dev: 'deno run --watch --allow-net src/api.ts' },
    }),
    'apps/api/deno.lock': '{}',
    'apps/api/src/api.ts': 'Deno.serve({ port: 3201 }, app.fetch)',
    'apps/orders/deno.json': JSON.stringify({
      imports: { '@oak/oak': 'jsr:@oak/oak@^17' },
      tasks: { start: 'deno run --allow-net --port=3100 main.ts' },
    }),
    'apps/orders/main.ts': 'app.listen({ port: 3100 })',
    'apps/shared/deno.json': JSON.stringify({ exports: './mod.ts' }),
    'apps/shared/mod.ts': '// Deno.serve({})\nexport const total = 3',
  })
  const found = await discover(root)
  assert.equal(found.services.length, 2)
  const api = found.services.find(s => s.name === 'api')!
  assert.equal(api.detection.label, 'Deno (Hono)')
  assert.match(api.detection.dockerfile!, /RUN deno cache --frozen \.\/src\/api\.ts/)
  assert.match(api.detection.dockerfile!, /"\.\/src\/api\.ts"/)
  assert.doesNotMatch(api.detection.dockerfile!, /--watch/)
  const orders = found.services.find(s => s.name === 'orders')!
  assert.equal(orders.detection.label, 'Deno (Oak)')
  assert.match(orders.detection.dockerfile!, /CMD \["deno","task","start"\]/)
  const doc = parse(manifestFromDiscovery(found, { node: 'data' }).manifest)
  assert.equal(doc.services.api.container_port, 3201)
  assert.equal(doc.services.orders.container_port, 3100)
})

test('unsafe version hints and invalid ports fall back without entering the Dockerfile', async t => {
  const root = await project(t, {
    'deno.json': JSON.stringify({ tasks: { start: 'deno run -A --watch main.ts' } }),
    '.deno-version': '2.1.4\nRUN unexpected',
    'main.ts': 'Deno.serve({ port: 70000 }, () => new Response("nope"))',
  })
  const d = await detect(root)
  assert.equal(d.port, 8000)
  assert.match(d.dockerfile!, /FROM denoland\/deno:2\n/)
  assert.doesNotMatch(d.dockerfile!, /unexpected|70000|--watch/)
})

test('existing Dockerfile takes priority over Deno detection', async t => {
  const root = await project(t, {
    'deno.json': JSON.stringify({ tasks: { start: 'deno run -A main.ts' } }),
    'main.ts': 'Deno.serve({ port: 8000 }, () => new Response("ok"))',
    Dockerfile: 'FROM denoland/deno:2\nEXPOSE 4321\n',
  })
  const d = await detect(root)
  assert.equal(d.port, 4321)
  assert.equal(d.dockerfile, null)
  assert.equal(d.hasDockerfile, true)
})
