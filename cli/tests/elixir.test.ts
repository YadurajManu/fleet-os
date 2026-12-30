import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { parse } from 'yaml'
import { detect, manifestTemplate } from '../src/detect.js'
import { discover, manifestFromDiscovery } from '../src/discover.js'
import { initCommand } from '../src/commands/services.js'

async function project(t: TestContext, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'fleet-ex-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), body)
  }
  return root
}

const phoenix = `
defmodule Shop.MixProject do
  use Mix.Project
  def project, do: [app: :shop_web, elixir: "~> 1.17", deps: deps(), aliases: aliases()]
  def application, do: [mod: {Shop.Application, []}]
  defp deps, do: [{:phoenix, "~> 1.8"}, {:postgrex, ">= 0.0.0"}, {:redix, "~> 1.5", only: [:dev, :test]}]
  defp aliases, do: ["assets.deploy": ["phx.digest"]]
end`

test('Phoenix config drives the release, container port and secret names', async t => {
  const root = await project(t, {
    'mix.exs': phoenix,
    '.tool-versions': 'erlang 27.3\nelixir 1.18.4-otp-27\n',
    'config/runtime.exs': `port = String.to_integer(System.get_env("PORT") || "4100")
secret_key_base = System.fetch_env!("SECRET_KEY_BASE")`,
  })
  const d = await detect(root)
  assert.equal(d.framework, 'elixir')
  assert.equal(d.port, 4100)
  assert.match(d.dockerfile!, /FROM elixir:1\.18-otp-27-slim/)
  assert.match(d.dockerfile!, /RUN mix assets\.deploy\nRUN mix release/)
  assert.match(d.dockerfile!, /ENV PHX_SERVER=true PORT=4100\nEXPOSE 4100/)
  assert.match(d.dockerfile!, /CMD \["bin\/shop_web", "start"\]/)
  assert.doesNotMatch(d.dockerfile!, /SECRET_KEY_BASE/)
  const service = parse(manifestTemplate('shop', d)).services.shop
  assert.equal(service.container_port, 4100)
  assert.equal(service.health, undefined)
  assert.deepEqual(service.secrets, ['SECRET_KEY_BASE'])
})

test('discovery separates Phoenix and internal OTP workers and scopes production drivers', async t => {
  const root = await project(t, {
    'apps/shop/mix.exs': phoenix,
    'apps/shop/config/runtime.exs': 'System.get_env("SECRET_KEY_BASE")',
    'apps/shop/.env.example': 'SECRET_KEY_BASE=placeholder\n',
    'apps/jobs/mix.exs': `def project, do: [app: :jobs, deps: [{:redix, "~> 1.5"}]]
def application, do: [mod: {Jobs.Application, []}]
# {:phoenix, "~> 1.8"}`,
    'apps/shared/mix.exs': 'def project, do: [app: :shared, deps: [{:myxql, "~> 0.7"}]]',
  })
  const found = await discover(root)
  assert.equal(found.services.length, 2)
  const jobs = found.services.find(s => s.name === 'jobs')!
  assert.deepEqual(jobs.engines, ['redis'])
  assert.doesNotMatch(jobs.detection.dockerfile!, /EXPOSE|assets\.deploy|PHX_SERVER/)
  const doc = parse(manifestFromDiscovery(found, { node: 'data' }).manifest)
  assert.equal(doc.services.jobs.internal, true)
  assert.equal(doc.services.shop.internal, undefined)
  assert.equal(doc.services.shop.container_port, 4000)
  assert.deepEqual(doc.services.shop.secrets, ['SECRET_KEY_BASE'])
  assert.deepEqual(doc.services.shop.uses.map((db: string) => doc.databases[db].engine), ['postgres'])
  assert.equal(Object.keys(doc.databases).length, 2)
})

test('invalid versions and ports cannot change Docker instructions', async t => {
  const root = await project(t, {
    'mix.exs': phoenix.replace('"assets.deploy"', '"other"'),
    '.elixir-version': '1.19\nRUN invalid',
    'config/runtime.exs': 'port = System.get_env("PORT", "99999")',
  })
  const d = await detect(root)
  assert.match(d.dockerfile!, /FROM elixir:1\.17-slim/)
  assert.doesNotMatch(d.dockerfile!, /invalid|assets\.deploy/)
  assert.equal(d.port, 4000)
  await writeFile(join(root, 'Dockerfile'), 'FROM custom\nEXPOSE 4200\n')
  assert.equal((await detect(root)).port, 4200)
})

test('skips umbrella roots and dynamic app names', async t => {
  const root = await project(t, { 'mix.exs': 'def project, do: [apps_path: "apps"]' })
  assert.equal((await detect(root)).framework, 'unknown')
  await writeFile(join(root, 'mix.exs'), phoenix.replace(':shop_web', 'project_name()'))
  assert.equal((await detect(root)).framework, 'unknown')
})

test('init writes a single nested release into its actual build directory', async t => {
  const root = await project(t, {
    'apps/store/mix.exs': phoenix.replace('{:postgrex, ">= 0.0.0"},', ''),
    'apps/store/config/runtime.exs': 'config :shop_web, Shop.Endpoint, http: [port: 4321]',
  })
  const cwd = process.cwd()
  try {
    process.chdir(root)
    await initCommand.run([], { yes: true })
  } finally {
    process.chdir(cwd)
  }
  const doc = parse(await readFile(join(root, 'fleet.yaml'), 'utf8'))
  assert.equal(doc.services.store.build, './apps/store')
  assert.equal(doc.services.store.container_port, 4321)
  assert.match(await readFile(join(root, 'apps/store/Dockerfile'), 'utf8'), /bin\/shop_web/)
})
