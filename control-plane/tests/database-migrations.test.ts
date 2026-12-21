import test from 'node:test'
import assert from 'node:assert/strict'
import { migrationInput } from '../src/databases/migrations.js'
import { connectorSpec } from '../src/databases/connector.js'
import type { AppContext } from '../src/api/context.js'
import type { tenantDatabases } from '../src/db/schema.js'

test('migration presets use local binaries, preserve argv and reject unsafe inputs', () => {
  assert.equal(migrationInput.parse({ tool: 'off' }), null)
  assert.deepEqual(migrationInput.parse({ tool: 'prisma' })?.command, [
    './node_modules/.bin/prisma',
    'migrate',
    'deploy',
  ])
  assert.deepEqual(migrationInput.parse({ tool: 'drizzle' })?.command, [
    './node_modules/.bin/drizzle-kit',
    'migrate',
  ])
  assert.deepEqual(
    migrationInput.parse({ tool: 'custom', command: ['bin', 'a b'] })?.command,
    ['bin', 'a b'],
  )
  for (const invalid of [
    { tool: 'custom', command: [] },
    { tool: 'custom', command: ['a\0'] },
    { tool: 'off', command: ['echo'] },
    { tool: 'prisma', timeoutMs: 600001 },
  ])
    assert.equal(migrationInput.safeParse(invalid).success, false)
})

test('private link tokens bind to deployment, node, link and database generation', () => {
  const config = {
    DATABASE_CONNECTOR_DIGEST: 'sha256:' + 'a'.repeat(64),
    REGISTRY_URL: 'r.example',
    PUBLIC_API_URL: 'https://api.example/api/',
    SECRETS_MASTER_KEY: Buffer.alloc(32).toString('base64'),
  } as AppContext['config']
  const db = {
    id: 'db',
    fleetId: 'f',
    name: 'orders',
    nodeId: 'local',
    generation: 1,
    engine: 'postgres',
  } as typeof tenantDatabases.$inferSelect
  const spec = connectorSpec(config, 'd', 'remote', 'l', db)!
  assert.equal(spec.url, 'wss://api.example/api/database-links/d/l')
  assert.equal(connectorSpec(config, 'd', 'local', 'l', db), null)
  assert.equal(
    connectorSpec(
      { ...config, PUBLIC_API_URL: 'http://localhost' },
      'd',
      'remote',
      'l',
      db,
    ),
    null,
  )
  for (const changed of [
    connectorSpec(config, 'd2', 'remote', 'l', db),
    connectorSpec(config, 'd', 'remote2', 'l', db),
    connectorSpec(config, 'd', 'remote', 'l2', db),
    connectorSpec(config, 'd', 'remote', 'l', { ...db, generation: 2 }),
  ])
    assert.notEqual(changed?.token, spec.token)
})
