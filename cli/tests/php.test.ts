import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { parse } from 'yaml'
import { detect, manifestTemplate } from '../src/detect.js'
import { discover, manifestFromDiscovery } from '../src/discover.js'

async function project(t: TestContext, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'fleet-php-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), body)
  }
  return root
}

test('plain PHP runs without Composer and explicitly routes HTTP to Apache', async t => {
  const root = await project(t, { 'index.php': '<?php echo "hello";' })
  const d = await detect(root)
  assert.equal(d.framework, 'php')
  assert.equal(d.port, 80)
  assert.match(d.dockerfile!, /FROM php:8\.4-apache/)
  assert.match(d.dockerfile!, /EXPOSE 80\nCMD \["apache2-foreground"\]/)
  assert.doesNotMatch(d.dockerfile!, /composer install|html\/public/)
  assert.match(d.dockerfile!, /--exclude=\.env\*/)
  const service = parse(manifestTemplate('web', d)).services.web
  assert.equal(service.container_port, 80)
  assert.equal(service.build, '.')
  assert.equal(service.health, undefined)
})

test('Laravel takes precedence over Vite and serves only public/', async t => {
  const root = await project(t, {
    'public/index.php': '<?php',
    'index.php': '<?php',
    'package.json': JSON.stringify({
      scripts: { build: 'vite build' },
      devDependencies: { vite: '^7', 'laravel-vite-plugin': '^2' },
    }),
    'package-lock.json': '{}',
    'composer.json': JSON.stringify({ require: { php: '^8.2', 'laravel/framework': '^12' } }),
    '.php-version': '8.4.2\n',
  })
  const d = await detect(root)
  assert.equal(d.label, 'PHP (Laravel)')
  assert.match(d.dockerfile!, /FROM php:8\.4-apache/)
  assert.match(d.dockerfile!, /html\/public!g/)
  assert.match(d.dockerfile!, /composer install --no-dev/)
  assert.match(d.dockerfile!, /RUN npm ci && npm run build/)
  assert.match(d.dockerfile!, /COPY --from=assets \/app\/public\/build\//)
  assert.match(d.dockerfile!, /chown -R www-data:www-data storage bootstrap\/cache/)
  const found = await discover(root)
  assert.equal(found.services.length, 1)
  assert.deepEqual(found.databases, [])
})

test('Symfony reads a constrained PHP version, routes requests and isolates database hints', async t => {
  const root = await project(t, {
    'api/public/index.php': '<?php',
    'api/composer.json': JSON.stringify({
      require: { php: '>=8.3', 'symfony/framework-bundle': '^7', 'ext-pdo_pgsql': '*', 'predis/predis': '*' },
      'require-dev': { 'ext-mysqli': '*' },
    }),
    'api/.php-version': '8.4\nRUN echo untrusted',
    'shop/index.php': '<?php',
    'shop/composer.json': JSON.stringify({ require: { 'ext-mysqli': '*' } }),
    'shared/composer.json': JSON.stringify({ require: { 'ext-mongodb': '*' } }),
  })
  const found = await discover(root)
  assert.equal(found.services.length, 2)
  const api = found.services.find(s => s.name === 'api')!
  assert.equal(api.detection.label, 'PHP (Symfony)')
  assert.match(api.detection.dockerfile!, /FROM php:8\.3-apache/)
  assert.match(api.detection.dockerfile!, /FallbackResource \/index.php/)
  assert.match(api.detection.dockerfile!, /RUN touch \.env\nRUN .*composer install/)
  assert.doesNotMatch(api.detection.dockerfile!, /untrusted/)
  assert.deepEqual(api.engines, ['postgres', 'redis'])
  assert.deepEqual(found.services.find(s => s.name === 'shop')!.engines, ['mysql'])
  assert.equal(found.databases.length, 3)
  const manifest = parse(manifestFromDiscovery(found, { node: 'data' }).manifest)
  assert.equal(manifest.services.api.container_port, 80)
  assert.deepEqual(manifest.services.api.uses.map((name: string) => manifest.databases[name].engine), ['postgres', 'redis'])
})

test('Composer libraries are skipped and supplied Dockerfiles keep priority', async t => {
  const root = await project(t, {
    'composer.json': JSON.stringify({ require: { php: '^8.2' } }),
    'src/index.php': '<?php',
  })
  assert.equal((await detect(root)).framework, 'unknown')
  await writeFile(join(root, 'index.php'), '<?php')
  assert.match((await detect(root)).dockerfile!, /FROM php:8\.2-apache/)
  await writeFile(join(root, 'Dockerfile'), 'FROM php:8.3-cli\nEXPOSE 8090\n')
  const d = await detect(root)
  assert.equal(d.hasDockerfile, true)
  assert.equal(d.dockerfile, null)
  assert.equal(d.port, 8090)
})
