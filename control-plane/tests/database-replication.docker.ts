import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  replicationSample,
  replicationAlerts,
} from '../src/databases/replication.js'
import { postgresEngine, redisEngine } from '../src/databases/engines.js'

function docker(...args: string[]) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}
async function eventually(check: () => void) {
  for (let i = 0; i < 50; i++) {
    try {
      check()
      return
    } catch (error) {
      if (i === 49) throw error
      await delay(300)
    }
  }
}

for (const pg of [true, false]) {
  test(
    (pg ? 'Postgres' : 'Redis') +
      ' reports streaming, disconnection and recovery',
    async (t) => {
      const network = 'lag-' + randomUUID()
      const primary = network + '-source'
      const standby = network + '-copy'
      docker('network', 'create', '--internal', network)
      t.after(() => {
        for (const name of [standby, primary]) {
          try {
            docker('rm', '-fv', name)
          } catch {}
        }
        docker('network', 'rm', network)
      })
      const start = (name: string, ...args: string[]) =>
        docker('run', '-d', '--name', name, '--network', network, ...args)
      const sql = (name: string, query: string) =>
        docker('exec', name, 'psql', '-U', 'postgres', '-Atc', query)
      const query = postgresEngine
        .metrics({
          id: randomUUID(),
          fleetId: randomUUID(),
          project: 'test',
          name: 'postgres',
          version: '17',
          mode: 'standard',
          allocation: { memoryMb: 512, diskMb: 10240 },
          credentials: postgresEngine.credentials(),
          images: {
            primary: 'sha256:' + 'a'.repeat(64),
            pooler: 'sha256:' + 'b'.repeat(64),
          },
        })
        .command.at(-1)!
      function sample(name: string) {
        const metrics = pg
          ? postgresEngine.parseMetrics(sql(name, query))
          : redisEngine.parseMetrics(
              docker('exec', name, 'redis-cli', 'INFO', 'replication'),
            )
        return replicationSample.parse(metrics.replication)
      }
      const redis = [
        'fleet-db-build/redis:7',
        'redis-server',
        '--protected-mode',
        'no',
        '--repl-diskless-sync-delay',
        '0',
      ]
      if (pg) {
        start(
          primary,
          '--entrypoint',
          'docker-entrypoint.sh',
          '-e',
          'POSTGRES_PASSWORD=' + randomUUID(),
          'fleet-db-build/postgres:17',
          'postgres',
          '-c',
          'shared_preload_libraries=pg_stat_statements',
        )
        await eventually(() =>
          assert.match(
            docker(
              'exec',
              primary,
              'pg_isready',
              '-h',
              '127.0.0.1',
              '-U',
              'postgres',
            ),
            /accepting/,
          ),
        )
        docker(
          'exec',
          primary,
          'sh',
          '-ec',
          `echo 'host replication postgres all trust' >> "$PGDATA/pg_hba.conf"`,
        )
        sql(
          primary,
          'CREATE EXTENSION IF NOT EXISTS pg_stat_statements; SELECT pg_reload_conf()',
        )
        start(
          standby,
          '--entrypoint',
          'sh',
          'fleet-db-build/postgres:17',
          '-ec',
          `chmod 700 "$PGDATA"; chown postgres "$PGDATA"; test -s "$PGDATA/PG_VERSION" || gosu postgres pg_basebackup -U postgres -h ${primary} -D "$PGDATA" -C -S fleet_test -R; exec gosu postgres postgres -c shared_preload_libraries=pg_stat_statements`,
        )
      } else {
        start(primary, ...redis)
        start(standby, ...redis, '--replicaof', primary, '6379')
      }
      const healthy = () => {
        const a = sample(primary),
          b = sample(standby)
        assert.equal(a.role, 'primary')
        assert.equal(a.streaming, 1)
        assert.equal(typeof a.maxLagBytes, 'number')
        assert.equal(b.role, 'replica')
        assert.equal(b.upstream, 'streaming')
        assert.deepEqual(replicationAlerts(a), [])
      }
      await eventually(healthy)
      docker('stop', '-t', '2', standby)
      await eventually(() => {
        const a = sample(primary)
        assert.equal(a.streaming, 0)
        assert.equal(a.maxLagBytes, null)
        if (pg) assert.equal(a.inactiveSlots, 1)
      })
      if (pg) sql(primary, 'CREATE TABLE recovery_probe AS SELECT 42 AS value')
      else
        assert.equal(
          docker('exec', primary, 'redis-cli', 'SET', 'recovery_probe', '42'),
          'OK',
        )
      docker('start', standby)
      await eventually(healthy)
      await eventually(() => {
        const value = pg
          ? sql(standby, 'SELECT value FROM recovery_probe')
          : docker('exec', standby, 'redis-cli', 'GET', 'recovery_probe')
        assert.equal(value, '42')
      })
      if (pg) {
        sql(standby, 'SELECT pg_wal_replay_pause()')
        sql(primary, 'INSERT INTO recovery_probe VALUES (43)')
        await eventually(() =>
          assert.ok((sample(primary).maxLagBytes ?? 0) > 0),
        )
        sql(standby, 'SELECT pg_wal_replay_resume()')
        await eventually(() =>
          assert.equal(
            sql(standby, 'SELECT max(value) FROM recovery_probe'),
            '43',
          ),
        )
      }
      docker('stop', '-t', '2', primary)
      await eventually(() =>
        assert.match(
          replicationAlerts(sample(standby)).join(),
          /not streaming/,
        ),
      )
    },
  )
}
