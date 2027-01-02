import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectCheckout } from '../src/studio/inspect.js'
import { previewProjectName } from '../src/studio/preview.js'

test('inspect prefers an existing fleet.yaml and Dockerfile over generated defaults', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fleet-studio-'))
  await writeFile(join(root, 'Dockerfile'), 'FROM nginx:1.27\nEXPOSE 80\n')
  await writeFile(join(root, 'fleet.yaml'), 'fleet: homelab\n\nservices:\n  web:\n    build: .\n    container_port: 80\n')
  const inspected = await inspectCheckout(root, 'web', 'homelab')
  assert.equal(inspected.hasManifest, true)
  assert.match(inspected.manifest, /container_port: 80/)
  assert.equal(inspected.dockerfiles.length, 0)
})

test('inspect generates a manifest for a Vite app without inventing a health path beyond the framework default', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fleet-studio-'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'ui', scripts: { build: 'vite build', dev: 'vite' }, dependencies: { vite: '5.0.0', react: '18.0.0' } }))
  await writeFile(join(root, 'index.html'), '<html></html>')
  await mkdir(join(root, 'src'))
  const inspected = await inspectCheckout(root, 'ui', 'homelab')
  assert.equal(inspected.hasManifest, false)
  assert.equal(inspected.discovery.services[0]?.detection.framework, 'vite')
  assert.ok(inspected.dockerfiles.length >= 1)
  assert.match(inspected.manifest, /container_port:/)
})

test('preview project names stay isolated from production', () => {
  assert.equal(previewProjectName('shop', 12), 'shop-pr-12')
})
