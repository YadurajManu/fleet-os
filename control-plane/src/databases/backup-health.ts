import type { databaseBackups, tenantDatabases } from '../db/schema.js'

export function backupHealth(
  database: Pick<
    typeof tenantDatabases.$inferSelect,
    'generation' | 'backupTargetId' | 'engine' | 'mode'
  >,
  backups: Pick<
    typeof databaseBackups.$inferSelect,
    'generation' | 'targetId' | 'kind' | 'createdAt' | 'verifiedAt' | 'state'
  >[],
  now = Date.now(),
) {
  const kind = database.engine === 'postgres' ? 'base' : 'rdb'
  const relevant = backups
    .filter(
      (b) =>
        b.generation === database.generation &&
        b.targetId === database.backupTargetId &&
        b.kind === kind,
    )
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
  const last = relevant.find((b) => b.state === 'complete' && b.verifiedAt)
  const latest = relevant.find(
    (b) => b.state === 'failed' || b.state === 'complete',
  )
  const alerts: string[] = []
  if (database.engine === 'redis' && database.mode === 'cache')
    return { kind, lastBackupAt: null, alerts }
  if (!database.backupTargetId)
    alerts.push('Configure an off-node backup target.')
  else {
    if (latest?.state === 'failed')
      alerts.push(
        'The most recent backup attempt failed. Inspect the error and retry.',
      )
    if (!last)
      alerts.push('No verified ' + kind + ' backup on the current target.')
    else if (now - last.createdAt.getTime() > 26 * 3600000)
      alerts.push(
        'The last verified ' +
          kind +
          ' backup is over 26 hours old. Check the daily schedule.',
      )
  }
  return { kind, lastBackupAt: last?.createdAt ?? null, alerts }
}
