import test from 'node:test'
import assert from 'node:assert/strict'
import { backupHealth } from '../src/databases/backup-health.js'
const db = {
  generation: 2,
  backupTargetId: 'current',
  engine: 'postgres',
  mode: 'standard',
} as const
const base = {
  generation: 2,
  targetId: 'current',
  kind: 'base',
  createdAt: new Date(),
  verifiedAt: new Date(),
  state: 'complete',
} as const
test('backup health scopes freshness to the active recovery chain', () => {
  assert.deepEqual(backupHealth(db, [base]).alerts, [])
  for (const old of [
    { ...base, generation: 1 },
    { ...base, targetId: 'other' },
    { ...base, kind: 'logical' as const },
    { ...base, verifiedAt: null },
  ]) {
    assert.equal(backupHealth(db, [old]).lastBackupAt, null)
    assert.equal(backupHealth(db, [old]).alerts.length, 1)
  }
})
test('failed retries do not hide a stale verified recovery point', () => {
  assert.equal(
    backupHealth(db, [
      { ...base, createdAt: new Date(0) },
      { ...base, state: 'failed' },
    ]).alerts.length,
    2,
  )
  assert.equal(
    backupHealth({ ...db, engine: 'redis', mode: 'durable' }, [
      { ...base, kind: 'rdb' },
    ]).alerts.length,
    0,
  )
})
