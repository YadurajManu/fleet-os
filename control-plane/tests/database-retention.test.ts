import test from 'node:test'
import assert from 'node:assert/strict'
import {
  expirationCandidate,
  snapshotKeys,
  retentionInput,
} from '../src/databases/retention.js'
type Row = Parameters<typeof snapshotKeys>[0]
const now = Date.now()
const day = 86400000
const segment = '000000010000000000000005'
const root = 's3/databases/fleet/db/generation-2'
const base = root + '/basebackups_005/base_' + segment
const sentinel = base + '_backup_stop_sentinel.json'
const data = base + '/tar_partitions/part_1.tar.lz4'
function fixture(age: number): Row {
  return {
    id: 'id' + age,
    state: 'complete',
    engine: 'postgres',
    engineVersion: '17',
    operationId: null,
    nodeId: null,
    objectPrefix: 's3',
    label: 'scheduled-daily',
    errorCode: null,
    sizeBytes: 3,
    checksumSha256: null,
    startedAt: null,
    finishedAt: null,
    targetId: 'target',
    databaseId: 'db',
    generation: 2,
    verifiedAt: new Date(now - age * day),
    createdAt: new Date(now - age * day),
    kind: 'base',
    scheduled: true,
    recoveryPoint: { backupName: 'base_' + segment, walFirstSegment: segment },
    manifest: [sentinel, data, root + '/wal_005/' + segment + '.lz4'].map(
      (key) => ({ key, sizeBytes: 1, checksumSha256: '1'.repeat(64) }),
    ),
  }
}
test('expiration includes only owned snapshot keys and excludes all shared WAL', () => {
  const row = fixture(10)
  assert.deepEqual(snapshotKeys(row, 's3', 'fleet'), [sentinel, data])
  assert.deepEqual(snapshotKeys(row, 's3', 'unrelated'), [])
  assert.deepEqual(
    snapshotKeys({ ...row, scheduled: false }, 's3', 'fleet'),
    [],
  )
  assert.deepEqual(snapshotKeys({ ...row, kind: 'rdb' }, 's3', 'fleet'), [])
})
test('retention protects seven verified snapshots and requires current recovery coverage', () => {
  const rows = Array.from({ length: 7 }, (_, i) => fixture(i * 2))
  assert.equal(expirationCandidate(rows, 7, now), undefined)
  const old = fixture(20)
  assert.equal(expirationCandidate([...rows, old], 7, now)?.id, old.id)
  for (const item of [
    { ...old, scheduled: false },
    { ...old, targetId: 'other' },
    { ...old, verifiedAt: null },
    { ...old, generation: 1 },
    { ...old, recoveryPoint: { walFirstSegment: '000000020000000000000005' } },
  ])
    assert.equal(expirationCandidate([...rows, item], 7, now), undefined)
  assert.equal(expirationCandidate([...rows, old], 7, now + 2 * day), undefined)
  assert.equal(
    retentionInput.safeParse({ days: 6, confirmation: 'db' }).success,
    false,
  )
})
