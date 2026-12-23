import { z } from 'zod'

const count = z.number().int().nonnegative()
export const replicationSample = z.object({
  role: z.enum(['primary', 'replica']),
  upstream: z
    .enum(['streaming', 'syncing', 'disconnected', 'unknown'])
    .nullable(),
  downstream: count,
  streaming: count,
  maxLagBytes: count.nullable(),
  inactiveSlots: count.optional(),
  retainedWalBytes: count.nullable().optional(),
})
type Sample = z.infer<typeof replicationSample>

// Never collect conninfo, client addresses, application names or slot names.
// On a standby pg_current_wal_lsn() is unavailable. Use the locally replayed
// position for downstream comparisons, not a guess at the primary's LSN.
export const postgresReplication = `(
  WITH local_position AS (
    SELECT pg_is_in_recovery() AS standby,
      CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()
           ELSE pg_current_wal_lsn() END AS pos
  ), physical AS (
    SELECT r.state, r.replay_lsn FROM pg_stat_replication r
    LEFT JOIN pg_replication_slots s ON s.active_pid = r.pid
    WHERE s.slot_type IS DISTINCT FROM 'logical'
  )
  SELECT json_build_object(
    'role', CASE WHEN standby THEN 'replica' ELSE 'primary' END,
    'upstream', CASE WHEN standby THEN
      COALESCE((SELECT CASE WHEN status = 'streaming' THEN 'streaming'
                            ELSE 'syncing' END FROM pg_stat_wal_receiver), 'disconnected') END,
    'downstream', (SELECT count(*) FROM physical),
    'streaming', (SELECT count(*) FROM physical WHERE state = 'streaming'),
    'maxLagBytes', (SELECT CASE WHEN count(*) > 0 AND count(*) = count(replay_lsn)
      AND pos IS NOT NULL THEN greatest(0, max(pg_wal_lsn_diff(pos, replay_lsn))) END FROM physical),
    'inactiveSlots', (SELECT count(*) FROM pg_replication_slots WHERE slot_type = 'physical' AND NOT active),
    'retainedWalBytes', (SELECT max(pg_wal_lsn_diff(pos, restart_lsn))
      FROM pg_replication_slots WHERE slot_type = 'physical' AND restart_lsn <= pos)
  ) FROM local_position
)`

export function redisReplication(output: string): Sample | undefined {
  const field = (key: string) =>
    new RegExp('^' + key + ':(.*)$', 'm').exec(output)?.[1]
  const role = field('role')
  if (role !== 'master' && role !== 'slave') return
  const total = field('connected_slaves')
  if (!total || !/^\d+$/.test(total) || !Number.isSafeInteger(Number(total)))
    return
  const downstream = Number(total)
  const offset = field('master_repl_offset')
  const position = offset && /^\d{1,20}$/.test(offset) ? BigInt(offset) : null
  let streaming = 0
  let measured = 0
  let worst = 0
  for (const [, peer = ''] of output.matchAll(/^slave\d+:(.*)$/gm)) {
    if (!/(?:^|,)state=online(?:,|$)/.test(peer)) continue
    streaming++
    const ack = /(?:^|,)offset=(\d{1,20})(?:,|$)/.exec(peer)
    if (position === null || !ack?.[1]) continue
    const delta = Number(position - BigInt(ack[1]))
    if (!Number.isSafeInteger(delta) || delta < 0) continue
    measured++
    worst = Math.max(worst, delta)
  }
  const link = field('master_link_status')
  return {
    role: role === 'master' ? 'primary' : 'replica',
    upstream:
      role === 'master'
        ? null
        : field('master_sync_in_progress') === '1'
          ? 'syncing'
          : link === 'up'
            ? 'streaming'
            : link === 'down'
              ? 'disconnected'
              : 'unknown',
    downstream,
    streaming,
    maxLagBytes: downstream > 0 && measured === downstream ? worst : null,
  }
}

export function replicationAlerts(value: unknown) {
  const result = replicationSample.safeParse(value)
  if (!result.success) return []
  const sample = result.data
  const alerts: string[] = []
  if (sample.role === 'replica' && sample.upstream !== 'streaming')
    alerts.push('Replica is not streaming from its primary.')
  if (sample.streaming !== sample.downstream)
    alerts.push('One or more downstream replicas are not streaming.')
  if (sample.downstream && sample.maxLagBytes === null)
    alerts.push('Downstream replication lag is unknown.')
  if (sample.maxLagBytes !== null && sample.maxLagBytes >= 16 * 1048576)
    alerts.push('Downstream replication lag has reached 16 MiB.')
  if (sample.inactiveSlots)
    alerts.push(
      'Inactive PostgreSQL replication slots may retain WAL. Check disk space.',
    )
  return alerts
}
