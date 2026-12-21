import { metricAlerts } from '../src/databases/metrics.js'
import assert from 'node:assert/strict'
import test from 'node:test'
test('Postgres pressure and archive alerts clear after recovery', () => {
  assert.equal(
    metricAlerts(
      {
        connections: { active: 10, idle: 80, max: 100 },
        blocked: 1,
        size_bytes: 1048576,
        archiver: { last_failed_time: '2026-10-03', last_archived_time: null },
      },
      1,
    ).length,
    4,
  )
  assert.deepEqual(
    metricAlerts(
      {
        archiver: {
          last_failed_time: '2026-10-03',
          last_archived_time: '2026-10-04',
        },
      },
      1,
    ),
    [],
  )
})
test('Redis unlimited memory is not pressure, persistence errors are actionable', () => {
  assert.deepEqual(metricAlerts({ used_memory: 12, maxmemory: 0 }, 1), [])
  assert.equal(
    metricAlerts(
      { used_memory: 9, maxmemory: 10, aof_last_write_status: 'err' },
      1,
    ).length,
    2,
  )
})
