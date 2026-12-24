import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { CliError, EXIT, request, requireFleet } from '../api.js'
import { loadProfile } from '../config.js'
import { c, table, statusBadge } from '../render.js'
import { askSecret, canPrompt, confirm } from '../prompt.js'
import type { Flags } from '../args.js'

type Database = {
  id: string
  project: string
  name: string
  nodeId: string | null
  engine: string
  mode?: string
  version: string
  status: string
  nodeName: string | null
  backupConfigured: boolean
  deletedAt?: string | null
  purgeAfter?: string | null
}
type Operation = {
  id: string
  kind: string
  state: string
  progress: number
  errorCode: string | null
}
type DatabaseLink = { serviceId: string; serviceName: string }
type BackupTarget = {
  id: string
  name: string
  endpoint: string
  bucket: string
  prefix: string
  region: string
  isDefault: boolean
  lastTestedAt: string | null
}
type DatabaseBackup = {
  id: string
  kind: string
  state: string
  sizeBytes: number | null
  errorCode: string | null
  createdAt: string
  verifiedAt: string | null
}
const base = (fleet: string, project: string) =>
  `/fleets/${encodeURIComponent(fleet)}/projects/${encodeURIComponent(project)}/databases`

async function waitForOperation(
  fleet: string,
  project: string,
  database: Database,
  operationId: string,
  flags: Flags,
) {
  if (flags['no-wait'] || flags.json) {
    console.log(`Operation ${operationId} queued for ${database.name}.`)
    return
  }
  let progress = -1
  while (true) {
    const { body } = await request<{
      database: Database
      operations: Operation[]
    }>('GET', `${base(fleet, project)}/${database.id}`)
    const operation = body.operations.find((item) => item.id === operationId)
    if (!operation)
      throw new CliError('The database operation disappeared from history.')
    if (operation.progress !== progress) {
      progress = operation.progress
      process.stdout.write(`\r${operation.kind}: ${progress}%`)
    }
    if (['succeeded', 'failed', 'cancelled'].includes(operation.state)) {
      console.log()
      if (operation.state !== 'succeeded')
        throw new CliError(
          `Database ${operation.kind} ${operation.state}${operation.errorCode ? ` (${operation.errorCode})` : ''}. Inspect the database operation history.`,
        )
      console.log(
        `${c.green('ready')}  ${database.name} on ${body.database.nodeName ?? 'its assigned node'}`,
      )
      return
    }
    await delay(1000)
  }
}

export const databasesCommand = {
  async run(args: string[], flags: Flags) {
    const [action, project, nameOrId, extra] = args
    const fleet = await requireFleet(
      typeof flags.fleet === 'string' ? flags.fleet : undefined,
    )
    if (
      ['maintenance', 'drill', 'rotate', 'migrations'].includes(action ?? '')
    ) {
      if (!project) throw new CliError('Provide a database name.', EXIT.usage)
      const db = await findDatabase(fleet, project, flags)
      const path = `${base(fleet, db.project)}/${db.id}/maintenance`
      if (action === 'maintenance' || action === 'migrations') {
        const { body } = await request<{ history: { action: string }[] }>(
          'GET',
          path,
        )
        console.log(
          JSON.stringify(
            action === 'migrations'
              ? body.history.filter((e) =>
                  e.action.startsWith('database.migration.'),
                )
              : body,
            null,
            2,
          ),
        )
        return
      }
      if (action === 'rotate' && flags.confirm !== db.name)
        throw new CliError(
          'Confirm credential rotation with --confirm ' + db.name,
          EXIT.usage,
        )
      if (
        action === 'drill' &&
        nameOrId &&
        nameOrId !== 'off' &&
        !/^(?:[1-9]|[1-8]\d|90)$/.test(nameOrId)
      )
        throw new CliError(
          'Choose a drill interval of 1–90 days or off.',
          EXIT.usage,
        )
      const { body } = await request('POST', path, {
        body:
          action === 'rotate'
            ? { action, confirmation: flags.confirm }
            : nameOrId
              ? {
                  action: 'schedule',
                  days: nameOrId === 'off' ? null : Number(nameOrId),
                }
              : { action },
      })
      console.log(
        flags.json
          ? JSON.stringify(body)
          : 'Request accepted. Check fleet db maintenance ' + db.name,
      )
      return
    }
    if (action === 'retention') {
      if (!project)
        throw new CliError(
          'usage: fleet db retention <database> [DAYS|off --confirm NAME]',
          EXIT.usage,
        )
      const db = await findDatabase(fleet, project, flags)
      const path = base(fleet, db.project) + '/' + db.id
      if (!nameOrId) {
        const { body } = await request<{
          schedule: {
            enabled: boolean
            retentionDays: number | null
            nextRunAt: string
          } | null
        }>('GET', path + '/backups')
        if (flags.json)
          return console.log(JSON.stringify(body.schedule, null, 2))
        return console.log(
          body.schedule?.enabled
            ? 'Next backup ' +
                body.schedule.nextRunAt +
                ' · retention ' +
                (body.schedule.retentionDays
                  ? body.schedule.retentionDays + ' days'
                  : 'off')
            : 'Daily schedule disabled.',
        )
      }
      const days = nameOrId === 'off' ? null : Number(nameOrId)
      if (
        flags.confirm !== db.name ||
        (days !== null && (!Number.isInteger(days) || days < 7 || days > 3650))
      )
        throw new CliError(
          'Choose 7–3650 days or off and pass --confirm with the exact database name. Only scheduled snapshots expire. Shared WAL is preserved.',
          EXIT.usage,
        )
      const { body } = await request('PUT', path + '/retention', {
        body: { days, confirmation: db.name },
      })
      return console.log(
        flags.json
          ? JSON.stringify(body, null, 2)
          : days
            ? 'Scheduled snapshots expire after ' +
              days +
              ' days. At least seven verified snapshots are kept.'
            : 'Automatic expiration disabled.',
      )
    }
    if (
      action === 'replication' ||
      action === 'metrics' ||
      action === 'slow' ||
      action === 'alerts'
    ) {
      if (!project) throw new CliError('Choose a database.', EXIT.usage)
      const db = await findDatabase(fleet, project, flags)
      if (action === 'slow' && db.engine !== 'postgres')
        throw new CliError('Slow statement summaries require PostgreSQL.')
      const path = base(fleet, db.project) + '/' + db.id
      const { body } = await request<{
        sampledAt: string
        metrics: Record<string, unknown>
        alerts: string[]
      }>('GET', path + '/metrics')
      if (action === 'replication') {
        const sample = body.metrics.replication as
          Record<string, unknown> | undefined
        if (!sample) throw new CliError('Replication metrics are unavailable.')
        if (flags.json)
          return console.log(
            JSON.stringify(
              { sampledAt: body.sampledAt, replication: sample },
              null,
              2,
            ),
          )
        console.log('Sampled ' + body.sampledAt)
        return console.log(
          table(
            ['Replication', 'Value'],
            Object.entries(sample).map(([key, value]) => [
              key,
              String(value ?? '—'),
            ]),
          ),
        )
      }
      if (action === 'alerts') {
        const backups = await request<{ health: { alerts: string[] } }>(
          'GET',
          path + '/backups',
        )
        const alerts = [...body.alerts, ...backups.body.health.alerts]
        if (alerts.length) process.exitCode = 1
        return console.log(
          flags.json
            ? JSON.stringify(alerts, null, 2)
            : alerts.join('\n') || 'No current alerts.',
        )
      }
      if (action === 'slow') {
        const slow = body.metrics.slow as Array<{
          queryid: string
          calls: number
          mean_exec_time: number
          total_exec_time: number
        }>
        if (flags.json) return console.log(JSON.stringify(slow, null, 2))
        if (!slow?.length)
          return console.log('No statement statistics recorded.')
        return console.log(
          table(
            ['query ID', 'calls', 'mean ms', 'total ms'],
            slow.map((q) => [
              q.queryid,
              String(q.calls),
              q.mean_exec_time.toFixed(2),
              q.total_exec_time.toFixed(2),
            ]),
          ),
        )
      }
      if (flags.json) return console.log(JSON.stringify(body, null, 2))
      console.log('Sampled ' + body.sampledAt)
      console.log(
        table(
          ['metric', 'value'],
          Object.entries(body.metrics)
            .filter(([, v]) => !Array.isArray(v))
            .map(([k, v]) => [k, JSON.stringify(v)]),
        ),
      )
      for (const alert of body.alerts) console.error(alert)
      return
    }
    if (action === 'replica') {
      if (!project || !nameOrId)
        throw new CliError(
          'usage: fleet db replica list|add|remove|promote|failover|endpoint ...',
          EXIT.usage,
        )
      const database = await findDatabase(fleet, nameOrId, flags)
      const path = base(fleet, database.project) + '/' + database.id
      if (project === 'list' || project === 'endpoint') {
        const { body } = await request<{
          role: 'primary' | 'replica'
          primary?: { id: string; name: string }
          replicas: Array<{
            id: string
            name: string
            status: string
            readOnlyHost: string
            port: number
            automaticFailover: boolean
            lastLagBytes: number | null
          }>
        }>('GET', path + '/replicas')
        if (project === 'endpoint') {
          const replica = body.replicas[0]
          if (!replica)
            throw new CliError('This database has no read-only replica.')
          return console.log(
            flags.json
              ? JSON.stringify(
                  {
                    host: replica.readOnlyHost,
                    port: replica.port,
                    role: 'readonly',
                    status: replica.status,
                  },
                  null,
                  2,
                )
              : `${replica.readOnlyHost}:${replica.port} (read-only)`,
          )
        }
        return console.log(
          flags.json
            ? JSON.stringify(body, null, 2)
            : table(
                [
                  'replica',
                  'id',
                  'status',
                  'read-only endpoint',
                  'lag bytes',
                  'automatic failover',
                ],
                body.replicas.map((replica) => [
                  replica.name,
                  replica.id,
                  replica.status,
                  `${replica.readOnlyHost}:${replica.port}`,
                  replica.lastLagBytes === null
                    ? 'unknown'
                    : String(replica.lastLagBytes),
                  replica.automaticFailover ? 'on' : 'off',
                ]),
              ),
        )
      }
      if (project === 'add') {
        if (!extra)
          throw new CliError(
            'Usage: fleet db replica add <primary> <replica-name>',
          )
        const { body } = await request<{
          database: Database
          operation: Operation
        }>('POST', path + '/replicas', {
          body: {
            name: extra,
            ...(typeof flags.node === 'string' ? { nodeId: flags.node } : {}),
          },
          idempotencyKey: randomUUID(),
        })
        if (flags.json) return console.log(JSON.stringify(body, null, 2))
        await waitForOperation(
          fleet,
          database.project,
          body.database,
          body.operation.id,
          flags,
        )
        return
      }
      if (project === 'failover') {
        if (extra !== 'on' && extra !== 'off')
          throw new CliError('Use fleet db replica failover <database> on|off')
        const { body } = await request('PUT', path + '/replication', {
          body: { automaticFailover: extra === 'on' },
        })
        return console.log(
          flags.json
            ? JSON.stringify(body, null, 2)
            : 'Automatic failover ' + extra + '.',
        )
      }
      if (project === 'promote' || project === 'remove') {
        if (!extra)
          throw new CliError(
            `Usage: fleet db replica ${project} <primary> <replica-id> --confirm NAME`,
          )
        if (flags.confirm !== database.name)
          throw new CliError(
            'Pass --confirm with the exact primary database name.',
            EXIT.usage,
          )
        if (project === 'promote') {
          const { body } = await request(
            'POST',
            path + '/replicas/' + extra + '/promote',
            { body: { confirmation: flags.confirm } },
          )
          return console.log(
            flags.json
              ? JSON.stringify(body, null, 2)
              : 'Replica promoted. The old primary was fenced and its rejoin was requested.',
          )
        }
        const { body } = await request('DELETE', path + '/replicas/' + extra, {
          body: { confirmation: flags.confirm },
          idempotencyKey: randomUUID(),
        })
        return console.log(
          flags.json
            ? JSON.stringify(body, null, 2)
            : 'Replica removal queued.',
        )
      }
      throw new CliError(
        'usage: fleet db replica list|add|remove|promote|failover|endpoint ...',
        EXIT.usage,
      )
    }
    if (action === 'list') {
      const query = new URLSearchParams({ limit: '100' })
      if (typeof flags.project === 'string') query.set('project', flags.project)
      const { body } = await request<{ databases: Database[] }>(
        'GET',
        `/fleets/${fleet}/databases?${query}`,
      )
      if (flags.json) return console.log(JSON.stringify(body, null, 2))
      console.log(
        table(
          ['project', 'name', 'engine', 'status', 'node', 'backup'],
          body.databases.map((database) => [
            database.project,
            database.name,
            `${database.engine} ${database.version}`,
            statusBadge(database.status),
            database.nodeName ?? 'unassigned',
            database.backupConfigured ? 'configured' : c.yellow('none'),
          ]),
        ),
      )
      return
    }
    if (action === 'targets') {
      if (!project)
        throw new CliError('usage: fleet db targets <project>', EXIT.usage)
      const { body } = await request<{ targets: BackupTarget[] }>(
        'GET',
        targetPath(fleet, project),
      )
      if (flags.json) return console.log(JSON.stringify(body.targets, null, 2))
      if (!body.targets.length) {
        console.log(`No backup targets in ${project}.`)
        console.log(
          c.dim(`  add one with \`fleet db target add ${project} NAME\``),
        )
        return
      }
      console.log(
        table(
          ['name', 'bucket', 'endpoint', 'default', 'last tested', 'id'],
          body.targets.map((target) => [
            target.name,
            target.bucket,
            target.endpoint,
            target.isDefault ? 'yes' : 'no',
            target.lastTestedAt ?? 'never',
            c.dim(target.id.slice(0, 8)),
          ]),
        ),
      )
      return
    }
    if (action === 'target') {
      const [operation, targetProject, targetName, assignedTargetName] =
        args.slice(1)
      if (!targetProject || !operation)
        throw new CliError(
          'usage: fleet db target add|assign|test|remove <project> ...',
          EXIT.usage,
        )
      const path = targetPath(fleet, targetProject)
      if (operation === 'assign') {
        if (!targetName || !assignedTargetName)
          throw new CliError(
            'usage: fleet db target assign <project> <database> <target|none>',
            EXIT.usage,
          )
        const database = await findDatabase(fleet, targetName, {
          ...flags,
          project: targetProject,
        })
        const selected =
          assignedTargetName === 'none'
            ? null
            : selectBackupTarget(
                (await request<{ targets: BackupTarget[] }>('GET', path)).body
                  .targets,
                assignedTargetName,
              )
        const { body } = await request<{ backupTargetId: string | null }>(
          'PUT',
          `${base(fleet, database.project)}/${database.id}/backup-target`,
          { body: { targetId: selected?.id ?? null } },
        )
        if (flags.json) return console.log(JSON.stringify(body, null, 2))
        console.log(
          selected
            ? `${c.green('assigned')} ${selected.name} to ${database.name}`
            : `${c.green('removed')} backup target from ${database.name}`,
        )
        return
      }
      if (operation === 'add') {
        if (
          !targetName ||
          typeof flags.endpoint !== 'string' ||
          typeof flags.bucket !== 'string' ||
          typeof flags.region !== 'string'
        )
          throw new CliError(
            'usage: fleet db target add <project> <name> --endpoint URL --bucket NAME --region REGION [--prefix PATH] [--default]',
            EXIT.usage,
          )
        const accessKeyId =
          process.env.FLEET_S3_ACCESS_KEY_ID ||
          (canPrompt() ? await askSecret('S3 access key') : '')
        const secretAccessKey =
          process.env.FLEET_S3_SECRET_ACCESS_KEY ||
          (canPrompt() ? await askSecret('S3 secret key') : '')
        if (!accessKeyId || !secretAccessKey)
          throw new CliError(
            'Set FLEET_S3_ACCESS_KEY_ID and FLEET_S3_SECRET_ACCESS_KEY, or run interactively to enter them securely.',
            EXIT.usage,
          )
        const { body } = await request<BackupTarget>('POST', path, {
          body: {
            name: targetName,
            endpoint: flags.endpoint,
            bucket: flags.bucket,
            region: flags.region,
            ...(typeof flags.prefix === 'string'
              ? { prefix: flags.prefix }
              : {}),
            credentials: { accessKeyId, secretAccessKey },
            ...(flags.default ? { isDefault: true } : {}),
          },
        })
        if (flags.json) return console.log(JSON.stringify(body, null, 2))
        console.log(
          `${c.green('added')} backup target ${c.bold(body.name)} (${body.id.slice(0, 8)})`,
        )
        return
      }
      if (operation === 'test' || operation === 'remove') {
        if (!targetName)
          throw new CliError(
            `usage: fleet db target ${operation} <project> <target>`,
            EXIT.usage,
          )
        const { body: listed } = await request<{ targets: BackupTarget[] }>(
          'GET',
          path,
        )
        const target = selectBackupTarget(listed.targets, targetName)
        if (
          operation === 'remove' &&
          !flags.yes &&
          !(await confirm(`Remove backup target ${target.name}?`))
        )
          return
        const result = await request(
          operation === 'test' ? 'POST' : 'DELETE',
          `${path}/${target.id}${operation === 'test' ? '/test' : ''}`,
        )
        if (flags.json) return console.log(JSON.stringify(result.body, null, 2))
        console.log(
          operation === 'test'
            ? `${c.green('verified')} ${target.name}`
            : `${c.green('removed')} ${target.name}`,
        )
        return
      }
      throw new CliError(
        'usage: fleet db target add|assign|test|remove <project> ...',
        EXIT.usage,
      )
    }
    if (
      ['backup', 'backups', 'wal-coverage', 'backup-health'].includes(action!)
    ) {
      if (action === 'backup' && project === 'download') {
        const [databaseName, backupId, outputPath] = args.slice(2)
        if (!databaseName || !backupId || !outputPath)
          throw new CliError(
            'usage: fleet db backup download <database> <backup-id> <output-file>',
            EXIT.usage,
          )
        const database = await findDatabase(fleet, databaseName, flags)
        const { body } = await request<{ backups: DatabaseBackup[] }>(
          'GET',
          `${base(fleet, database.project)}/${database.id}/backups`,
        )
        const backup = body.backups.find((item) => item.id === backupId)
        if (!backup || backup.state !== 'complete' || !backup.verifiedAt)
          throw new CliError('Choose a completed, verified database backup.')
        const profile = await loadProfile()
        if (!profile.api || !profile.accessToken)
          throw new CliError(
            'Sign in before downloading a database backup.',
            EXIT.usage,
          )
        const response = await fetch(
          `${profile.api.replace(/\/+$/, '')}${base(fleet, database.project)}/${database.id}/backups/${backup.id}/download`,
          {
            headers: { authorization: `Bearer ${profile.accessToken}` },
            signal: AbortSignal.timeout(20 * 60_000),
          },
        )
        if (!response.ok || !response.body)
          throw new CliError(
            `Database backup download was rejected (${response.status}).`,
          )
        const output = createWriteStream(outputPath, {
          flags: 'wx',
          mode: 0o600,
        })
        let outputCreated = false
        output.once('open', () => (outputCreated = true))
        try {
          await pipeline(Readable.fromWeb(response.body), output)
        } catch (error) {
          output.destroy()
          if (outputCreated) await unlink(outputPath).catch(() => {})
          throw new CliError(
            `Database backup download failed: ${error instanceof Error ? error.message : 'stream error'}`,
          )
        }
        console.log(`Verified database backup saved to ${outputPath}.`)
        return
      }
      if (!project)
        throw new CliError(
          `usage: fleet db ${action} <database> [--project PROJECT]`,
          EXIT.usage,
        )
      const database = await findDatabase(fleet, project, flags)
      const path = `${base(fleet, database.project)}/${database.id}/backups`
      if (action === 'wal-coverage') {
        if (!nameOrId || database.engine !== 'postgres')
          throw new CliError(
            'usage: fleet db wal-coverage <postgres> <base-backup-id>',
            EXIT.usage,
          )
        const { body } = await request<{ backups: DatabaseBackup[] }>(
          'GET',
          path,
        )
        const matches = body.backups.filter(
          (b) => b.kind === 'base' && b.id.startsWith(nameOrId),
        )
        if (matches.length !== 1)
          throw new CliError(
            'Choose one PostgreSQL base backup from fleet db backups.',
          )
        const { body: report } = await request<{
          baseCovered: boolean
          lastContiguousSegment: string | null
          firstMissingSegment: string | null
          scanLimitReached: boolean
        }>('GET', path + '/' + matches[0]!.id + '/wal-coverage')
        if (flags.json) return console.log(JSON.stringify(report, null, 2))
        console.log(
          report.baseCovered
            ? 'Required base segments present.'
            : report.scanLimitReached
              ? 'Coverage inconclusive.'
              : 'Required base segments missing.',
        )
        console.log(
          'Last contiguous segment:',
          report.lastContiguousSegment ?? 'none',
        )
        if (report.scanLimitReached) console.log('Scan limit reached.')
        else
          console.log(
            'First unlisted segment:',
            report.firstMissingSegment ?? 'none',
          )
        console.log('Only a restore test confirms recovery to a specific time.')
        return
      }
      if (action === 'backup-health') {
        const { body } = await request<{
          health?: {
            alerts: string[]
            lastBackupAt: string | null
            kind: string
          }
        }>('GET', path)
        if (!body.health)
          throw new CliError(
            'Upgrade the control plane to check backup health.',
          )
        if (body.health.alerts.length) process.exitCode = 1
        if (flags.json) return console.log(JSON.stringify(body.health, null, 2))
        console.log(
          'Last verified ' + body.health.kind + ' backup:',
          body.health.lastBackupAt ?? 'none',
        )
        for (const alert of body.health.alerts) console.error(alert)
        return
      }
      if (action === 'backup') {
        if (
          flags.base !== undefined &&
          (flags.base !== true || database.engine !== 'postgres')
        )
          throw new CliError(
            'Use --base only with a PostgreSQL database.',
            EXIT.usage,
          )
        const { body } = await request<{
          backupId: string
          operationId: string
        }>(
          'POST',
          flags.base ? path.replace(/\/backups$/, '/base-backups') : path,
          { idempotencyKey: randomUUID() },
        )
        if (flags.json) return console.log(JSON.stringify(body, null, 2))
        await waitForOperation(
          fleet,
          database.project,
          database,
          body.operationId,
          flags,
        )
      }
      const { body } = await request<{ backups: DatabaseBackup[] }>('GET', path)
      if (flags.json) return console.log(JSON.stringify(body.backups, null, 2))
      if (!body.backups.length) {
        console.log(`No backups recorded for ${database.name}.`)
        return
      }
      console.log(
        table(
          ['id', 'kind', 'state', 'size', 'created', 'verified'],
          body.backups.map((backup) => [
            c.dim(backup.id.slice(0, 8)),
            backup.kind,
            statusBadge(backup.verifiedAt ? 'verified' : backup.state),
            backup.sizeBytes === null
              ? 'pending'
              : `${(backup.sizeBytes / 1024 / 1024).toFixed(1)} MiB`,
            backup.createdAt,
            backup.verifiedAt ?? 'no',
          ]),
        ),
      )
      return
    }
    if (action === 'delete') {
      if (
        !project ||
        typeof flags.backup !== 'string' ||
        typeof flags.confirm !== 'string'
      )
        throw new CliError(
          'usage: fleet db delete <database> --backup <verified-backup-id> --confirm <exact-database-name> [--project PROJECT]',
          EXIT.usage,
        )
      const database = await findDatabase(fleet, project, flags)
      if (flags.confirm !== database.name)
        throw new CliError(
          '--confirm must exactly match the database name.',
          EXIT.usage,
        )
      const { body } = await request<{ backups: DatabaseBackup[] }>(
        'GET',
        `${base(fleet, database.project)}/${database.id}/backups`,
      )
      const expectedKind = database.engine === 'postgres' ? 'logical' : 'rdb'
      const backups = body.backups.filter(
        (backup) =>
          (backup.id === flags.backup ||
            backup.id.startsWith(flags.backup as string)) &&
          backup.kind === expectedKind &&
          backup.state === 'complete' &&
          !!backup.verifiedAt &&
          Date.now() - Date.parse(backup.createdAt) <= 15 * 60_000 &&
          Date.now() - Date.parse(backup.verifiedAt) <= 15 * 60_000,
      )
      if (backups.length !== 1)
        throw new CliError(
          backups.length
            ? `Backup id prefix "${flags.backup}" is ambiguous.`
            : 'Choose a recent, completed, verified final backup for this database.',
          EXIT.usage,
        )
      const { body: result } = await request<{
        database: Database
        operation: Operation
      }>('POST', `${base(fleet, database.project)}/${database.id}/delete`, {
        body: { confirmation: database.name, backupId: backups[0]!.id },
        idempotencyKey: randomUUID(),
      })
      if (flags.json) return console.log(JSON.stringify(result, null, 2))
      await waitForOperation(
        fleet,
        database.project,
        database,
        result.operation.id,
        flags,
      )
      console.log(
        `Database ${database.name} is in its seven-day recovery period.`,
      )
      return
    }
    if (action === 'restore-deleted') {
      if (!project)
        throw new CliError(
          'usage: fleet db restore-deleted <database> [--project PROJECT]',
          EXIT.usage,
        )
      const database = await findDatabase(fleet, project, flags)
      if (!database.deletedAt)
        throw new CliError(
          `${database.name} is not in its deletion recovery period.`,
        )
      const { body } = await request<{ database: Database }>(
        'POST',
        `${base(fleet, database.project)}/${database.id}/restore-deleted`,
      )
      if (flags.json) return console.log(JSON.stringify(body, null, 2))
      console.log(
        `${c.green('restored')}  ${database.name} is stopped; start it to resume service.`,
      )
      return
    }
    if (action === 'create') {
      if (!project || !nameOrId)
        throw new CliError(
          'usage: fleet databases create <project> <name> [--engine postgres|redis]',
          EXIT.usage,
        )
      const engine =
        typeof flags.engine === 'string' ? flags.engine : 'postgres'
      if (engine !== 'postgres' && engine !== 'redis')
        throw new CliError('--engine must be postgres or redis.', EXIT.usage)
      const body = {
        name: nameOrId,
        engine,
        ...(typeof flags.version === 'string'
          ? { version: flags.version }
          : {}),
        ...(typeof flags.mode === 'string' ? { mode: flags.mode } : {}),
      }
      const { body: result } = await request<{
        database: Database
        operation: Operation
      }>('POST', base(fleet, project), {
        body,
        idempotencyKey: randomUUID(),
      })
      if (flags.json) return console.log(JSON.stringify(result, null, 2))
      await waitForOperation(
        fleet,
        project,
        result.database,
        result.operation.id,
        flags,
      )
      return
    }
    if (action === 'restore') {
      const inPlace = flags['in-place'] === true
      if (!project || !nameOrId || (!inPlace && typeof flags.into !== 'string'))
        throw new CliError(
          'usage: fleet db restore <database> <backup-id> --into <empty-target> | --in-place --confirm <database-name> [--to TIME|name:POINT] [--project PROJECT]',
          EXIT.usage,
        )
      const source = await findDatabase(fleet, project, flags)
      if (source.engine !== 'postgres' && source.engine !== 'redis')
        throw new CliError('Database restore requires PostgreSQL or Redis.')
      if (source.engine === 'redis' && (inPlace || source.mode !== 'durable'))
        throw new CliError(
          'Redis restore requires a durable database and a separate target; in-place restore is not supported.',
        )
      if (inPlace && flags.confirm !== source.name)
        throw new CliError(
          `Confirm the destructive restore with --confirm ${source.name}.`,
          EXIT.usage,
        )
      const target = inPlace
        ? source
        : await findDatabase(fleet, flags.into as string, {
            ...flags,
            project: source.project,
          })
      if (
        (!inPlace && target.id === source.id) ||
        target.engine !== source.engine ||
        target.version !== source.version ||
        (source.engine === 'redis' && target.mode !== 'durable')
      )
        throw new CliError(
          source.engine === 'postgres'
            ? 'Choose a different same-version PostgreSQL target, or use --in-place with exact confirmation.'
            : 'Choose a different same-version durable Redis target.',
        )
      if (target.status !== 'running' || !target.nodeId)
        throw new CliError(
          `Restore target ${target.name} must be running before restore.`,
        )
      const { body } = await request<{ backups: DatabaseBackup[] }>(
        'GET',
        `${base(fleet, source.project)}/${source.id}/backups`,
      )
      const matches = body.backups.filter(
        (backup) =>
          (backup.id === nameOrId || backup.id.startsWith(nameOrId)) &&
          (inPlace
            ? backup.kind === 'base'
            : source.engine === 'redis'
              ? backup.kind === 'rdb'
              : backup.kind === 'logical' || backup.kind === 'base') &&
          backup.state === 'complete' &&
          backup.verifiedAt,
      )
      if (matches.length !== 1)
        throw new CliError(
          matches.length
            ? `Backup id prefix "${nameOrId}" is ambiguous.`
            : `No verified ${source.engine} backup starts with "${nameOrId}".`,
          EXIT.usage,
        )
      if (typeof flags.to === 'string' && matches[0]!.kind !== 'base')
        throw new CliError('The --to option requires a verified base backup.')
      const recoveryTarget =
        matches[0]!.kind === 'base' && typeof flags.to === 'string'
          ? flags.to.startsWith('name:')
            ? { type: 'name' as const, value: flags.to.slice(5) }
            : !/(Z|[+-]\d\d:\d\d)$/.test(flags.to) ||
                Number.isNaN(Date.parse(flags.to))
              ? null
              : {
                  type: 'time' as const,
                  value: flags.to,
                }
          : undefined
      if (recoveryTarget === null)
        throw new CliError(
          'Use --to with an ISO timestamp or name:RESTORE_POINT.',
          EXIT.usage,
        )
      const { body: operation } = await request<{
        operationId: string
        databaseId: string
      }>(
        'POST',
        `${base(fleet, source.project)}/${source.id}/backups/${matches[0]!.id}/restore`,
        {
          body: {
            targetDatabaseId: target.id,
            ...(inPlace ? { confirmation: source.name } : {}),
            ...(recoveryTarget ? { recoveryTarget } : {}),
          },
          idempotencyKey: randomUUID(),
        },
      )
      if (flags.json) return console.log(JSON.stringify(operation, null, 2))
      await waitForOperation(
        fleet,
        source.project,
        target,
        operation.operationId,
        flags,
      )
      return
    }
    if (action === 'link') {
      if (!project || !nameOrId)
        throw new CliError(
          'usage: fleet db link <database> <service> [--project PROJECT] [--role app|readonly] [--as PREFIX]',
          EXIT.usage,
        )
      const database = await findDatabase(fleet, nameOrId, flags)
      const { body: linkInfo } = await request<{
        services: { id: string; name: string }[]
      }>('GET', `${base(fleet, database.project)}/${database.id}/links`)
      const service = linkInfo.services.find(
        (item) => item.id === project || item.name === project,
      )
      if (!service)
        throw new CliError(
          `Service "${project}" was not found in project ${database.project}.`,
        )
      const role = typeof flags.role === 'string' ? flags.role : 'app'
      if (role !== 'app' && role !== 'readonly')
        throw new CliError('--role must be app or readonly.', EXIT.usage)
      const { body } = await request<{
        link: {
          serviceName: string
          role: string
          envKeys: Record<string, string>
          restartRequired: boolean
        }
      }>('POST', `${base(fleet, database.project)}/${database.id}/links`, {
        body: {
          serviceId: service.id,
          role,
          ...(typeof flags.as === 'string' ? { as: flags.as } : {}),
        },
      })
      if (flags.json) return console.log(JSON.stringify(body, null, 2))
      console.log(
        `${body.link.serviceName} linked as ${body.link.role}: ${Object.keys(body.link.envKeys).join(', ')}`,
      )
      if (body.link.restartRequired)
        console.log('Redeploy the service to apply the database connection.')
      return
    }
    if (action === 'unlink' || action === 'migrate') {
      if (!project || !nameOrId)
        throw new CliError(
          'usage: fleet db unlink|migrate <database> <service> [--project PROJECT]',
          EXIT.usage,
        )
      const database = await findDatabase(fleet, nameOrId, flags)
      const { body: linkInfo } = await request<{ links: DatabaseLink[] }>(
        'GET',
        `${base(fleet, database.project)}/${database.id}/links`,
      )
      const link = linkInfo.links.find(
        (item) => item.serviceId === project || item.serviceName === project,
      )
      if (!link)
        throw new CliError(
          `Service "${project}" is not linked to ${database.name}.`,
        )
      if (action === 'migrate') {
        const tool = flags.tool
        if (
          typeof tool !== 'string' ||
          !['prisma', 'drizzle', 'custom', 'off'].includes(tool) ||
          (tool === 'custom' ? args[3] !== '--' || !args[4] : args.length !== 3)
        )
          throw new CliError(
            'Use --tool prisma|drizzle|off or --tool custom -- COMMAND [ARGS...]',
            EXIT.usage,
          )
        const { body } = await request(
          'PUT',
          `${base(fleet, database.project)}/${database.id}/links/${link.serviceId}/migration`,
          {
            body: {
              tool,
              ...(tool === 'custom' ? { command: args.slice(4) } : {}),
              ...(flags.timeout !== undefined
                ? { timeoutMs: Number(flags.timeout) * 1000 }
                : {}),
            },
          },
        )
        console.log(
          flags.json
            ? JSON.stringify(body, null, 2)
            : `Release migration for ${link.serviceName} on ${database.name}: ${tool}`,
        )
        return
      }
      const { body } = await request<{
        serviceId: string
        restartRequired: boolean
      }>(
        'DELETE',
        `${base(fleet, database.project)}/${database.id}/links/${link.serviceId}`,
      )
      if (flags.json) return console.log(JSON.stringify(body, null, 2))
      console.log(`Service ${link.serviceName} unlinked.`)
      if (body.restartRequired)
        console.log('Redeploy the service to remove the database connection.')
      return
    }
    if (action === 'connect') {
      if (!project)
        throw new CliError(
          'usage: fleet db connect <database> [--project PROJECT] [--port LOCAL_PORT]',
          EXIT.usage,
        )
      const database = await findDatabase(fleet, project, flags)
      if (database.status !== 'running' || !database.nodeId)
        throw new CliError(
          `Database ${database.name} must be running before connecting.`,
        )
      const portValue =
        typeof flags.port === 'string' ? Number(flags.port) : 15432
      if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535)
        throw new CliError('--port must be a valid TCP port.', EXIT.usage)
      await connectDatabase(fleet, database, portValue)
      return
    }
    if (action === 'shell' || action === 'import') {
      if (!project) throw new CliError('Choose a running database.', EXIT.usage)
      const database = await findDatabase(fleet, project, flags)
      if (database.status !== 'running' || !database.nodeId)
        throw new CliError('Start the database first.')
      if (action === 'import') {
        if (
          database.engine !== 'postgres' ||
          !nameOrId ||
          flags.confirm !== database.name
        )
          throw new CliError(
            'usage: fleet db import <postgres> <plain.sql> --confirm <exact-database-name>',
            EXIT.usage,
          )
        await execDatabase(fleet, database, [], { f: nameOrId })
        return
      }
      if (!process.stdin.isTTY)
        throw new CliError('Use db exec for non-interactive input.', EXIT.usage)
      const lines = createInterface({
        input: process.stdin,
        output: process.stderr,
        historySize: 0,
      })
      try {
        if (database.engine === 'postgres') {
          console.error(
            'PostgreSQL session. End statements with ; and type \\q to quit.',
          )
          await execDatabase(
            fleet,
            database,
            [],
            { role: flags.role ?? 'app' },
            undefined,
            lines,
          )
        } else {
          console.error(
            'One Redis command per line. Use a JSON array for quoted arguments. Type exit to quit.',
          )
          lines.setPrompt('redis> ')
          lines.prompt()
          for await (const line of lines) {
            if (line.trim() === 'exit') break
            try {
              const command: unknown = line.trim().startsWith('[')
                ? JSON.parse(line)
                : line.trim().split(/\s+/)
              if (
                !Array.isArray(command) ||
                !command.every((x) => typeof x === 'string')
              )
                throw new CliError('Expected an array of strings.')
              if (line.trim())
                await execDatabase(fleet, database, ['--', ...command], {
                  role: flags.role ?? 'app',
                })
            } catch (error) {
              console.error(
                error instanceof CliError ? error.message : 'Invalid command.',
              )
            }
            lines.prompt()
          }
        }
      } finally {
        lines.close()
      }
      return
    }
    if (action === 'exec') {
      if (!project)
        throw new CliError(
          'usage: fleet db exec <database> -c SQL | -f FILE | -- REDIS-COMMAND [ARGS…]',
          EXIT.usage,
        )
      const database = await findDatabase(fleet, project, flags)
      if (database.status !== 'running' || !database.nodeId)
        throw new CliError(
          `Database ${database.name} must be running before executing a command.`,
        )
      await execDatabase(fleet, database, args.slice(2), flags)
      return
    }
    if (action === 'dump') {
      if (!project || !nameOrId)
        throw new CliError(
          'usage: fleet db dump <database> <output-file> [--project PROJECT]',
          EXIT.usage,
        )
      const database = await findDatabase(fleet, project, flags)
      if (database.status !== 'running' || !database.nodeId)
        throw new CliError(
          `Database ${database.name} must be running before it can be exported.`,
        )
      await execDatabase(fleet, database, [], flags, nameOrId)
      console.log(`Database dump saved to ${nameOrId}.`)
      return
    }
    if (['start', 'stop', 'restart'].includes(action ?? '')) {
      if (!project || !nameOrId)
        throw new CliError(
          `usage: fleet databases ${action} <project> <database-id>`,
          EXIT.usage,
        )
      const { body: result } = await request<{
        database: Database
        operation: Operation
      }>('POST', `${base(fleet, project)}/${nameOrId}/actions`, {
        body: { action },
        idempotencyKey: randomUUID(),
      })
      if (flags.json) return console.log(JSON.stringify(result, null, 2))
      await waitForOperation(
        fleet,
        project,
        result.database,
        result.operation.id,
        flags,
      )
      return
    }
    throw new CliError(
      'usage: fleet db list|metrics|replication|replica|alerts|slow|create|start|stop|restart|delete|restore-deleted|link|unlink|connect|exec|shell|import|targets|target|backup|backups|backup-health|retention|wal-coverage|restore|dump …',
      EXIT.usage,
    )
  },
}

const targetPath = (fleet: string, project: string) =>
  `/fleets/${encodeURIComponent(fleet)}/projects/${encodeURIComponent(project)}/backup-targets`

export function selectBackupTarget(targets: BackupTarget[], nameOrId: string) {
  const matches = targets.filter(
    (target) =>
      target.id === nameOrId ||
      target.id.startsWith(nameOrId) ||
      target.name === nameOrId,
  )
  if (matches.length !== 1)
    throw new CliError(
      matches.length
        ? `Backup target "${nameOrId}" is ambiguous.`
        : `No backup target "${nameOrId}" was found.`,
      EXIT.usage,
    )
  return matches[0]!
}

async function execDatabase(
  fleet: string,
  database: Database,
  trailing: string[],
  flags: Flags,
  outputPath?: string,
  lines?: ReturnType<typeof createInterface>,
) {
  const dumping = outputPath !== undefined
  const role = typeof flags.role === 'string' ? flags.role : 'app'
  if (!dumping && role !== 'app' && role !== 'readonly')
    throw new CliError('--role must be app or readonly.', EXIT.usage)
  const sql = lines ? '' : typeof flags.c === 'string' ? flags.c : undefined
  const file = typeof flags.f === 'string' ? flags.f : undefined
  const command = trailing[0] === '--' ? trailing.slice(1) : []
  const sqlMode = sql !== undefined || file !== undefined
  if (
    (dumping && (sql !== undefined || file !== undefined || command.length)) ||
    (!dumping &&
      Number(sql !== undefined) +
        Number(file !== undefined) +
        Number(command.length > 0) !==
        1)
  )
    throw new CliError(
      'Choose exactly one of -c SQL, -f FILE, or -- REDIS-COMMAND.',
      EXIT.usage,
    )
  if (!dumping && database.engine === 'postgres' && !sqlMode)
    throw new CliError('Postgres exec requires -c SQL or -f FILE.', EXIT.usage)
  if (
    !dumping &&
    database.engine === 'redis' &&
    (sqlMode || command.length === 0)
  )
    throw new CliError(
      'Redis exec requires -- REDIS-COMMAND [ARGS…].',
      EXIT.usage,
    )

  const profile = await loadProfile()
  if (!profile.api || !profile.accessToken)
    throw new CliError(
      'Sign in before executing a database command.',
      EXIT.usage,
    )
  const endpoint = new URL(profile.api)
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:'
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}${base(fleet, database.project)}/${database.id}/exec`
  const socket = new WebSocket(endpoint, {
    headers: { authorization: `Bearer ${profile.accessToken}` },
    maxPayload: 1_048_576,
  })
  const payload = dumping
    ? { mode: 'dump' }
    : database.engine === 'postgres'
      ? { mode: 'sql', role }
      : { mode: 'redis', role, command }
  const output = outputPath
    ? createWriteStream(outputPath, { flags: 'wx', mode: 0o600 })
    : process.stdout
  let outputCreated = false
  if (outputPath) output.once('open', () => (outputCreated = true))

  try {
    await new Promise<void>((resolve, reject) => {
      let completed = false
      const finish = (error?: Error) => {
        if (completed) return
        completed = true
        if (error && socket.readyState === WebSocket.OPEN) socket.close()
        error ? reject(error) : resolve()
      }
      const rawSocket = () =>
        (socket as WebSocket & { _socket: import('node:stream').Duplex | null })
          ._socket
      socket.once('unexpected-response', (_request, response) => {
        response.resume()
        finish(
          new CliError(`Database exec was rejected (${response.statusCode}).`),
        )
      })
      socket.once('error', () =>
        finish(new CliError('Database exec connection failed.')),
      )
      socket.once('open', () => socket.send(JSON.stringify(payload)))
      socket.on('message', (data, binary) => {
        if (binary) {
          const chunk = data as Buffer
          if (!output.write(chunk)) rawSocket()?.pause()
          return
        }
        let message: { type?: string; data?: string; code?: number }
        try {
          message = JSON.parse(data.toString()) as typeof message
        } catch {
          return finish(
            new CliError('Database exec returned an invalid response.'),
          )
        }
        if (message.type === 'ready') {
          void sendInput(
            socket,
            dumping ? undefined : sql,
            file,
            database.engine,
            lines,
          ).catch(() =>
            finish(new CliError('Could not send database command input.')),
          )
          return
        }
        if (message.type === 'stderr' && message.data) {
          if (!process.stderr.write(Buffer.from(message.data, 'base64')))
            rawSocket()?.pause()
          return
        }
        if (message.type === 'exit') {
          const error =
            message.code === 0
              ? undefined
              : new CliError(
                  `Database command exited with status ${message.code ?? 1}.`,
                )
          if (outputPath && !error) {
            output.end(() => {
              socket.close()
              finish()
            })
          } else {
            if (outputPath) output.destroy()
            socket.close()
            finish(error)
          }
        }
      })
      socket.once('close', (code, reason) => {
        output.off('drain', onOutputDrain)
        process.stderr.off('drain', onOutputDrain)
        if (!completed)
          finish(
            new CliError(
              `Database exec session ended before completion (${code}${reason.length ? `: ${reason.toString()}` : ''}).`,
            ),
          )
      })
      const onOutputDrain = () => rawSocket()?.resume()
      socket.once('close', () => {
        output.off('drain', onOutputDrain)
        process.stderr.off('drain', onOutputDrain)
      })
      output.on('drain', onOutputDrain)
      if (outputPath)
        output.once('error', () =>
          finish(new CliError('Could not write database dump.')),
        )
      process.stderr.on('drain', onOutputDrain)
    })
  } catch (error) {
    if (outputPath) {
      output.destroy()
      if (outputCreated) await unlink(outputPath).catch(() => {})
    }
    throw error
  }
}

async function sendInput(
  socket: WebSocket,
  sql: string | undefined,
  file: string | undefined,
  engine: string,
  lines?: ReturnType<typeof createInterface>,
) {
  const send = (data: Buffer) =>
    new Promise<void>((resolve, reject) => {
      socket.send(data, { binary: true }, (error) =>
        error ? reject(error) : resolve(),
      )
    })
  if (engine === 'postgres') {
    if (lines) {
      lines.setPrompt('sql> ')
      lines.prompt()
      for await (const line of lines) {
        if (line.trim() === '\\q') break
        await send(Buffer.from(line + '\n'))
        lines.prompt()
      }
    } else if (sql !== undefined) await send(Buffer.from(sql))
    else if (file) {
      for await (const chunk of createReadStream(file))
        await send(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
  }
  await new Promise<void>((resolve, reject) => {
    socket.send(JSON.stringify({ type: 'eof' }), (error) =>
      error ? reject(error) : resolve(),
    )
  })
}

async function connectDatabase(
  fleet: string,
  database: Database,
  localPort: number,
) {
  const profile = await loadProfile()
  if (!profile.api || !profile.accessToken)
    throw new CliError(
      'Sign in before opening a database connection.',
      EXIT.usage,
    )
  const endpoint = new URL(profile.api)
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:'
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}${base(fleet, database.project)}/${database.id}/connect`
  const clients = new Set<import('node:net').Socket>()
  const server = createServer((client) => {
    clients.add(client)
    client.once('close', () => clients.delete(client))
    const tunnel = new WebSocket(endpoint, {
      headers: { authorization: `Bearer ${profile.accessToken}` },
      maxPayload: 1_048_576,
    })
    const rawSocket = () =>
      (
        tunnel as WebSocket & {
          _socket: import('node:stream').Duplex | null
        }
      )._socket
    client.pause()
    tunnel.once('unexpected-response', (_request, response) => {
      console.error(`Database connect was rejected (${response.statusCode}).`)
      client.destroy()
    })
    tunnel.once('open', () => {
      rawSocket()?.on('drain', () => client.resume())
      client.resume()
    })
    tunnel.on('message', (data, binary) => {
      if (!binary) return client.destroy()
      const frame =
        data instanceof ArrayBuffer
          ? Buffer.from(data)
          : Array.isArray(data)
            ? Buffer.concat(data)
            : data
      if (!client.write(frame)) rawSocket()?.pause()
    })
    client.on('data', (data) => {
      if (tunnel.readyState !== WebSocket.OPEN) return client.destroy()
      try {
        tunnel.send(data, { binary: true })
      } catch {
        client.destroy()
        return
      }
      if (tunnel.bufferedAmount > 1_048_576) client.pause()
    })
    client.on('drain', () => rawSocket()?.resume())
    tunnel.on('error', () => client.destroy())
    tunnel.on('close', () => client.destroy())
    client.on('close', () => tunnel.close())
    client.on('error', () => tunnel.close())
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(localPort, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  console.log(
    `Database tunnel listening on 127.0.0.1:${localPort}; press Ctrl-C to close.`,
  )
  await new Promise<void>((resolve) => {
    let closing = false
    const close = () => {
      if (closing) return
      closing = true
      for (const client of clients) client.destroy()
      server.close(() => resolve())
    }
    process.once('SIGINT', close)
    process.once('SIGTERM', close)
    server.once('close', () => {
      process.off('SIGINT', close)
      process.off('SIGTERM', close)
      resolve()
    })
  })
}

async function findDatabase(fleet: string, nameOrId: string, flags: Flags) {
  const databases: Database[] = []
  let after: string | undefined
  do {
    const query = new URLSearchParams({ limit: '100' })
    if (typeof flags.project === 'string') query.set('project', flags.project)
    if (after) query.set('after', after)
    const { body } = await request<{
      databases: Database[]
      nextCursor: string | null
    }>('GET', `/fleets/${fleet}/databases?${query}`)
    databases.push(...body.databases)
    after = body.nextCursor ?? undefined
  } while (after)
  return selectDatabase(
    databases,
    nameOrId,
    typeof flags.project === 'string' ? flags.project : undefined,
  )
}

export function selectDatabase(
  databases: Database[],
  nameOrId: string,
  project?: string,
) {
  const matches = databases.filter(
    (database) =>
      (database.id === nameOrId || database.name === nameOrId) &&
      (!project || database.project === project),
  )
  if (matches.length === 0)
    throw new CliError(
      `Database "${nameOrId}" was not found${typeof project === 'string' ? ` in project ${project}` : ''}.`,
    )
  if (matches.length > 1)
    throw new CliError(
      `Database name "${nameOrId}" is used by multiple projects; pass --project.`,
    )
  return matches[0]!
}
