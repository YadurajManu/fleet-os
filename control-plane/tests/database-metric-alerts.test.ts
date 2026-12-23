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

import { redisEngine, postgresEngine } from '../src/databases/engines.js'

test('Redis uses exact offsets, reports worst lag and omits peer identities', () => {
  const metrics = redisEngine.parseMetrics(
    [
      'role:master',
      'connected_slaves:2',
      'master_repl_offset:9007199271518209',
      'slave0:ip=hidden,port=6379,state=online,offset=9007199271518208,lag=1',
      'slave1:ip=hidden,port=6380,state=online,offset=9007199254740993,lag=0',
    ].join('\r\n'),
  )
  assert.deepEqual(metrics.replication, {
    role: 'primary',
    upstream: null,
    downstream: 2,
    streaming: 2,
    maxLagBytes: 16777216,
  })
  assert.match(metricAlerts(metrics, 0).join(), /16 MiB/)
  assert.ok(!JSON.stringify(metrics).includes('hidden'))
})
test('Redis partial samples and full sync never imply zero lag', () => {
  const metrics = redisEngine.parseMetrics(
    'role:slave\nmaster_link_status:down\nmaster_sync_in_progress:1\nconnected_slaves:1\nslave0:state=wait_bgsave,offset=0',
  )
  assert.deepEqual(metrics.replication, {
    role: 'replica',
    upstream: 'syncing',
    downstream: 1,
    streaming: 0,
    maxLagBytes: null,
  })
  assert.equal(metricAlerts(metrics, 0).length, 3)
})
test('Postgres strips extra fields and flags inactive physical slots', () => {
  const metrics = postgresEngine.parseMetrics(
    JSON.stringify({
      replication: {
        role: 'primary',
        upstream: null,
        downstream: 0,
        streaming: 0,
        maxLagBytes: null,
        inactiveSlots: 1,
        conninfo: 'hidden',
      },
    }),
  )
  assert.ok(!JSON.stringify(metrics).includes('hidden'))
  assert.match(metricAlerts(metrics, 0).join(), /slots/)
})
