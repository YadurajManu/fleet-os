import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { api } from '../lib/api'
import { useAuth, usePoll } from '../lib/auth'
import {
  databasePath,
  databaseRequestKey,
  databaseRoute,
  operationActive,
  useDatabaseEvents,
  type DatabaseOperation,
  type DatabaseProgress,
  type DatabaseView,
} from '../lib/databases'
import { mb, since } from '../lib/format'
import {
  Button,
  ConfirmDialog,
  Copyable,
  Empty,
  ErrorNote,
  Panel,
  StatusPill,
} from '../components/ui'

type ProjectService = { id: string; name: string }
type DatabaseLink = {
  migrationTool?: string | null
  serviceId: string
  serviceName: string
  role: 'app' | 'readonly'
  envKeys: Record<string, string>
  restartRequired: boolean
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

export default function DatabaseDetail() {
  const { fleet } = useAuth()
  const { project, databaseId } = useParams()
  if (!fleet || !project || !databaseId)
    return (
      <Empty
        title="Choose a database"
        hint="Select a database from the fleet's database list."
      />
    )
  return (
    <DatabaseDetailContent
      key={`${fleet.id}:${project}:${databaseId}`}
      fleetId={fleet.id}
      project={project}
      databaseId={databaseId}
      canOperate={fleet.role !== 'viewer'}
      canManageAccess={fleet.role === 'owner' || fleet.role === 'admin'}
    />
  )
}

function DatabaseDetailContent({
  fleetId,
  project,
  databaseId,
  canOperate,
  canManageAccess,
}: {
  fleetId: string
  project: string
  databaseId: string
  canOperate: boolean
  canManageAccess: boolean
}) {
  const path = databasePath(fleetId, project, databaseId)
  const navigate = useNavigate()
  const linksPath = `${path}/links`
  const backupsPath = `${path}/backups`
  const restoreTargetsPath = `/fleets/${encodeURIComponent(fleetId)}/databases?project=${encodeURIComponent(project)}&limit=100`
  const linksResult = usePoll(
    () => api<{ links: DatabaseLink[]; services: ProjectService[] }>(linksPath),
    linksPath,
    5000,
  )
  const backupsResult = usePoll(
    () =>
      api<{
        backups: DatabaseBackup[]
        schedule?: {
          enabled: boolean
          retentionDays: number | null
          nextRunAt: string
        } | null
        health?: { alerts: string[]; lastBackupAt: string | null; kind: string }
      }>(backupsPath),
    backupsPath,
    5000,
  )
  const restoreTargetsResult = usePoll(
    () => api<{ databases: DatabaseView[] }>(restoreTargetsPath),
    restoreTargetsPath,
    5000,
  )
  const result = usePoll(
    () =>
      api<{ database: DatabaseView; operations: DatabaseOperation[] }>(path),
    path,
    5000,
  )
  const [error, setError] = useState<unknown>(null),
    [busy, setBusy] = useState(false)
  const [backupBusy, setBackupBusy] = useState(false)
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteBackupId, setDeleteBackupId] = useState('')
  const [deleteConfirmBackupId, setDeleteConfirmBackupId] = useState('')
  const [restoreTargetId, setRestoreTargetId] = useState('')
  const [restoreConfirmName, setRestoreConfirmName] = useState('')
  const [pitrTarget, setPitrTarget] = useState('')
  const [confirm, setConfirm] = useState<'stop' | 'restart' | 'delete' | null>(
    null,
  )
  const [submitted, setSubmitted] = useState<string | null>(null)
  const [serviceId, setServiceId] = useState('')
  const [linkRole, setLinkRole] = useState<'app' | 'readonly'>('app')
  const [envPrefix, setEnvPrefix] = useState('')
  const [linkBusy, setLinkBusy] = useState(false)
  const [linkNotice, setLinkNotice] = useState('')
  const [progress, setProgress] = useState<Record<string, DatabaseProgress>>({})
  const attempt = useRef<{ action: string; key: string } | null>(null)
  const stream = useDatabaseEvents(
    result.data ? `${path}/events` : null,
    (event) => {
      setProgress((current) => {
        const next = { ...current, [event.operationId]: event }
        const oldest = Object.keys(next)[0]
        if (Object.keys(next).length > 100 && oldest) delete next[oldest]
        return next
      })
      result.refetch()
    },
  )
  const database = result.data?.database
  const operations = result.data?.operations ?? []
  const active =
    operations.some(operationActive) ||
    !!(
      submitted &&
      !operations.some(
        (operation) =>
          operation.id === submitted && !operationActive(operation),
      )
    )
  const available = database?.nodeStatus === 'online' && !database.deletedAt
  const restoreTargets = (restoreTargetsResult.data?.databases ?? []).filter(
    (candidate) =>
      candidate.id !== databaseId &&
      candidate.project === project &&
      candidate.engine === database?.engine &&
      (candidate.engine !== 'redis' || candidate.mode === 'durable') &&
      candidate.version === database?.version &&
      candidate.status === 'running' &&
      candidate.nodeStatus === 'online' &&
      !candidate.deletedAt,
  )
  const finalBackups = (backupsResult.data?.backups ?? []).filter(
    (backup) =>
      backup.kind === (database?.engine === 'postgres' ? 'logical' : 'rdb') &&
      backup.state === 'complete' &&
      !!backup.verifiedAt &&
      Date.now() - Date.parse(backup.createdAt) <= 15 * 60_000 &&
      Date.now() - Date.parse(backup.verifiedAt) <= 15 * 60_000,
  )
  async function action(name: 'start' | 'stop' | 'restart') {
    if (busy || active) return
    if (attempt.current?.action !== name)
      attempt.current = { action: name, key: databaseRequestKey() }
    setBusy(true)
    setError(null)
    try {
      const accepted = await api<{ operation: DatabaseOperation }>(
        `${path}/actions`,
        {
          method: 'POST',
          body: { action: name },
          idempotencyKey: attempt.current.key,
        },
      )
      setSubmitted(accepted.operation.id)
      attempt.current = null
      setConfirm(null)
      result.refetch()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  async function createLink(event: FormEvent) {
    event.preventDefault()
    if (!serviceId || linkBusy) return
    setLinkBusy(true)
    setError(null)
    try {
      const { link } = await api<{ link: DatabaseLink }>(linksPath, {
        method: 'POST',
        body: {
          serviceId,
          role: linkRole,
          ...(envPrefix.trim() ? { as: envPrefix.trim() } : {}),
        },
      })
      setServiceId('')
      setEnvPrefix('')
      setLinkNotice(
        link.restartRequired
          ? 'Redeploy the service to apply this database connection.'
          : '',
      )
      linksResult.refetch()
      result.refetch()
    } catch (err) {
      setError(err)
    } finally {
      setLinkBusy(false)
    }
  }
  async function createBackup(baseBackup = false) {
    if (backupBusy || active || !database?.backupTargetId) return
    setBackupBusy(true)
    setError(null)
    try {
      const accepted = await api<{ operationId: string }>(
        baseBackup ? path + '/base-backups' : backupsPath,
        {
          method: 'POST',
          idempotencyKey: databaseRequestKey(),
        },
      )
      setSubmitted(accepted.operationId)
      result.refetch()
      backupsResult.refetch()
    } catch (err) {
      setError(err)
    } finally {
      setBackupBusy(false)
    }
  }
  async function restoreBackup(backup: DatabaseBackup) {
    if (restoreBusy || active || !restoreTargetId) return
    setRestoreBusy(true)
    setError(null)
    try {
      const accepted = await api<{ operationId: string; databaseId: string }>(
        `${backupsPath}/${backup.id}/restore`,
        {
          method: 'POST',
          body: { targetDatabaseId: restoreTargetId },
          idempotencyKey: databaseRequestKey(),
        },
      )
      const target = restoreTargets.find(
        (candidate) => candidate.id === accepted.databaseId,
      )
      if (target) navigate(databaseRoute(target))
    } catch (err) {
      setError(err)
    } finally {
      setRestoreBusy(false)
    }
  }
  async function restoreBaseBackup(
    backup: DatabaseBackup,
    targetDatabaseId = database?.id,
  ) {
    const inPlace = targetDatabaseId === database?.id
    if (
      restoreBusy ||
      active ||
      !database ||
      !targetDatabaseId ||
      (inPlace && restoreConfirmName !== database.name)
    )
      return
    const recoveryTarget = pitrTarget
      ? pitrTarget.startsWith('name:')
        ? /^[A-Za-z0-9_-]{1,63}$/.test(pitrTarget.slice(5))
          ? { type: 'name' as const, value: pitrTarget.slice(5) }
          : null
        : !/(Z|[+-]\d\d:\d\d)$/.test(pitrTarget) ||
            Number.isNaN(Date.parse(pitrTarget))
          ? null
          : { type: 'time' as const, value: pitrTarget }
      : undefined
    if (recoveryTarget === null) {
      setError(
        new Error(
          'Use an ISO timestamp with a time zone or name:RESTORE_POINT.',
        ),
      )
      return
    }
    setRestoreBusy(true)
    setError(null)
    try {
      const accepted = await api<{ operationId: string }>(
        `${backupsPath}/${backup.id}/restore`,
        {
          method: 'POST',
          body: {
            targetDatabaseId,
            ...(inPlace ? { confirmation: database.name } : {}),
            ...(recoveryTarget ? { recoveryTarget } : {}),
          },
          idempotencyKey: databaseRequestKey(),
        },
      )
      if (!inPlace) {
        const target = restoreTargets.find(
          (candidate) => candidate.id === targetDatabaseId,
        )
        if (target) navigate(databaseRoute(target))
      } else {
        setSubmitted(accepted.operationId)
        result.refetch()
      }
    } catch (err) {
      setError(err)
    } finally {
      setRestoreBusy(false)
    }
  }
  async function deleteDatabase() {
    if (deleteBusy || active || !deleteConfirmBackupId || !database) return
    setDeleteBusy(true)
    setError(null)
    try {
      const accepted = await api<{ operation: DatabaseOperation }>(
        `${path}/delete`,
        {
          method: 'POST',
          body: {
            confirmation: database.name,
            backupId: deleteConfirmBackupId,
          },
          idempotencyKey: databaseRequestKey(),
        },
      )
      setSubmitted(accepted.operation.id)
      setConfirm(null)
      result.refetch()
    } catch (err) {
      setError(err)
    } finally {
      setDeleteBusy(false)
    }
  }
  async function restoreDeletedDatabase() {
    if (deleteBusy || !database) return
    setDeleteBusy(true)
    setError(null)
    try {
      await api(`${path}/restore-deleted`, { method: 'POST' })
      result.refetch()
    } catch (err) {
      setError(err)
    } finally {
      setDeleteBusy(false)
    }
  }
  async function setMigration(link: DatabaseLink, tool: string) {
    if (linkBusy) return
    setError(null)
    setLinkBusy(true)
    try {
      const input =
        tool === 'custom'
          ? window.prompt(
              'Enter a JSON array of arguments. Keep secrets in service environment variables.',
              '["npm","run","migrate"]',
            )
          : undefined
      if (input === null) return
      const command = input === undefined ? undefined : JSON.parse(input)
      if (
        tool !== 'off' &&
        !window.confirm(
          `Run ${tool} migrations as the database owner before each deployment of ${link.serviceName}? This requires a verified base backup and continuous WAL archiving. Schema changes persist if rollout fails.`,
        )
      )
        return
      await api(`${linksPath}/${link.serviceId}/migration`, {
        method: 'PUT',
        body: { tool, command },
      })
      setLinkNotice(
        tool === 'off'
          ? 'Release migrations disabled.'
          : 'Migration saved for the next deployment.',
      )
      linksResult.refetch()
    } catch (err) {
      setError(err)
    } finally {
      setLinkBusy(false)
    }
  }
  async function removeLink(targetServiceId: string) {
    if (linkBusy) return
    setLinkBusy(true)
    setError(null)
    try {
      const response = await api<{ restartRequired: boolean }>(
        `${linksPath}/${targetServiceId}`,
        { method: 'DELETE' },
      )
      setLinkNotice(
        response.restartRequired
          ? 'Redeploy the service to remove the connection from its running process.'
          : '',
      )
      linksResult.refetch()
      result.refetch()
    } catch (err) {
      setError(err)
    } finally {
      setLinkBusy(false)
    }
  }
  if (!database)
    return (
      <div className="space-y-4">
        <Link
          to="/databases"
          className="font-mono text-xs text-[var(--color-fg-muted)]"
        >
          ← Databases
        </Link>
        <ErrorNote error={result.error} />
        <p role="status" className="text-sm text-[var(--color-fg-muted)]">
          {result.loading ? 'Loading database…' : 'Database unavailable.'}
        </p>
      </div>
    )
  return (
    <div className="space-y-6">
      <Link
        to={`/databases?project=${encodeURIComponent(project)}`}
        className="font-mono text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"
      >
        ← {project} databases
      </Link>
      <header className="flex flex-wrap justify-between gap-4">
        <div>
          <p className="mono-label">
            {project} / {database.engine} {database.version}
          </p>
          <h1 className="mt-2 text-2xl font-semibold">{database.name}</h1>
          <div className="mt-3">
            <StatusPill status={database.status} />
          </div>
        </div>
        {canOperate && !database.deletedAt && (
          <div className="flex flex-wrap items-start gap-2">
            {database.status !== 'running' && (
              <Button
                variant="primary"
                disabled={busy || active || !available}
                onClick={() => void action('start')}
              >
                Start
              </Button>
            )}
            {database.status === 'running' && (
              <>
                <Button
                  disabled={busy || active || !available}
                  onClick={() => setConfirm('restart')}
                >
                  Restart
                </Button>
                <Button
                  variant="danger"
                  disabled={busy || active || !available}
                  onClick={() => setConfirm('stop')}
                >
                  Stop
                </Button>
              </>
            )}
          </div>
        )}
      </header>
      <ErrorNote error={error ?? result.error} />
      {available && database.status === 'running' && (
        <MetricsPanel key={path} path={path} />
      )}
      {!database.deletedAt && (
        <ReplicationPanel
          path={path}
          name={database.name}
          canManage={canManageAccess}
        />
      )}
      {database.deletedAt && (
        <Panel title="Database recovery period">
          <div className="flex flex-wrap items-center justify-between gap-4 p-5">
            <p className="max-w-2xl text-sm text-[var(--color-fg-muted)]">
              The runtime is removed and the data volume is retained until{' '}
              {database.purgeAfter
                ? new Date(database.purgeAfter).toLocaleString()
                : 'the recovery deadline'}
              .
            </p>
            {canManageAccess && (
              <Button
                variant="primary"
                disabled={deleteBusy || active}
                onClick={() => void restoreDeletedDatabase()}
              >
                {deleteBusy ? 'Restoring…' : 'Restore database'}
              </Button>
            )}
          </div>
        </Panel>
      )}
      {!database.backupConfigured && (
        <div
          className="border-l-2 border-[var(--color-warn)] bg-[var(--color-ink-900)] p-5"
          role="status"
        >
          <p className="font-mono text-xs uppercase tracking-wider text-[var(--color-warn)]">
            No off-node backups
          </p>
          <p className="mt-2 text-sm leading-relaxed text-[var(--color-fg-muted)]">
            Losing this node can lose the database. There is no verified
            off-node recovery point.
          </p>
        </div>
      )}
      {!database.deletedAt && (
        <DatabaseTargetAssignment
          fleetId={fleetId}
          project={project}
          databaseId={databaseId}
          targetId={database.backupTargetId}
          canManage={canManageAccess}
          onUpdated={result.refetch}
        />
      )}
      {!database.deletedAt && (
        <Maintenance
          key={path + '/maintenance'}
          path={path}
          name={database.name}
          postgres={database.engine === 'postgres'}
          durable={database.mode !== 'cache'}
          manage={canManageAccess}
        />
      )}
      <Panel title="Database backups">
        <div className="space-y-4 p-5">
          <ErrorNote error={backupsResult.error} />
          {backupsResult.data?.health?.lastBackupAt && (
            <p className="text-sm">
              Last verified {backupsResult.data.health.kind} backup ·{' '}
              {since(backupsResult.data.health.lastBackupAt)}
            </p>
          )}
          {database.backupTargetId &&
            backupsResult.data?.health?.alerts.map((message) => (
              <p key={message} role="alert" className="text-sm text-amber-400">
                {message}
              </p>
            ))}
          {backupsResult.data?.schedule?.enabled && (
            <div className="grid gap-2 text-sm">
              <p>
                Next daily backup ·{' '}
                {new Date(
                  backupsResult.data.schedule.nextRunAt,
                ).toLocaleString()}
              </p>
              <p>
                Snapshot expiration ·{' '}
                {backupsResult.data.schedule.retentionDays
                  ? backupsResult.data.schedule.retentionDays + ' days'
                  : 'Off'}
              </p>
              {canManageAccess && (
                <RetentionForm
                  key={
                    path +
                    database.backupTargetId +
                    backupsResult.data.schedule.retentionDays
                  }
                  path={path}
                  name={database.name}
                  days={backupsResult.data.schedule.retentionDays}
                  saved={backupsResult.refetch}
                />
              )}
            </div>
          )}
          <ErrorNote error={restoreTargetsResult.error} />
          {!database.backupTargetId && (
            <p className="text-sm text-[var(--color-fg-muted)]">
              Assign an off-node target before creating a backup.
            </p>
          )}
          {canManageAccess &&
            (database.engine === 'postgres' ||
              (database.engine === 'redis' && database.mode === 'durable')) && (
              <div className="grid gap-3 border-y border-[var(--color-line)] py-4 sm:grid-cols-[1fr_auto] sm:items-end">
                <label className="grid gap-1 text-xs text-[var(--color-fg-muted)]">
                  Restore into an empty{' '}
                  {database.engine === 'postgres' ? 'PostgreSQL' : 'Redis'}{' '}
                  database
                  <select
                    aria-label="Restore target database"
                    value={restoreTargetId}
                    onChange={(event) => setRestoreTargetId(event.target.value)}
                    className="rounded border border-[var(--color-line)] bg-[var(--color-ink-900)] px-3 py-2 text-sm text-[var(--color-fg)]"
                  >
                    <option value="">
                      Choose a running same-version target
                    </option>
                    {restoreTargets.map((target) => (
                      <option key={target.id} value={target.id}>
                        {target.name} · {target.nodeName ?? 'node'}
                      </option>
                    ))}
                  </select>
                  <span className="text-[var(--color-fg-dim)]">
                    Create an empty target first. Restore refuses populated
                    databases and preserves their data.
                  </span>
                </label>
                {backupsResult.data?.backups
                  .filter(
                    (backup) =>
                      (database.engine === 'redis'
                        ? backup.kind === 'rdb'
                        : backup.kind === 'logical' ||
                          backup.kind === 'base') &&
                      backup.state === 'complete' &&
                      backup.verifiedAt,
                  )
                  .map((backup) => (
                    <Button
                      key={backup.id}
                      variant="secondary"
                      disabled={restoreBusy || active || !restoreTargetId}
                      onClick={() =>
                        void (backup.kind === 'base'
                          ? restoreBaseBackup(backup, restoreTargetId)
                          : restoreBackup(backup))
                      }
                    >
                      {restoreBusy
                        ? 'Starting restore…'
                        : `Restore ${backup.id.slice(0, 8)}`}
                    </Button>
                  ))}
                {database.engine === 'postgres' && (
                  <div className="grid gap-3 border-t border-[var(--color-line)] pt-4 sm:col-span-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                    <label className="grid gap-1 text-xs text-[var(--color-fg-muted)]">
                      Confirm in-place restore by typing {database.name}
                      <input
                        aria-label="Confirm in-place restore database name"
                        value={restoreConfirmName}
                        onChange={(event) =>
                          setRestoreConfirmName(event.target.value)
                        }
                        autoComplete="off"
                        className="rounded border border-[var(--color-line)] bg-[var(--color-ink-900)] px-3 py-2 text-sm text-[var(--color-fg)]"
                      />
                    </label>
                    <label className="grid gap-1 text-xs text-[var(--color-fg-muted)]">
                      Recovery target for all base restores (optional)
                      <input
                        aria-label="PostgreSQL recovery target"
                        value={pitrTarget}
                        onChange={(event) => setPitrTarget(event.target.value)}
                        placeholder="ISO timestamp or name:restore_point"
                        autoComplete="off"
                        className="rounded border border-[var(--color-line)] bg-[var(--color-ink-900)] px-3 py-2 text-sm text-[var(--color-fg)]"
                      />
                    </label>
                    {backupsResult.data?.backups
                      .filter(
                        (backup) =>
                          backup.kind === 'base' &&
                          backup.state === 'complete' &&
                          backup.verifiedAt,
                      )
                      .map((backup) => (
                        <Button
                          key={backup.id}
                          variant="danger"
                          disabled={
                            restoreBusy ||
                            active ||
                            restoreConfirmName !== database.name
                          }
                          onClick={() => void restoreBaseBackup(backup)}
                        >
                          {restoreBusy
                            ? 'Restoring…'
                            : `Restore in place ${backup.id.slice(0, 8)}`}
                        </Button>
                      ))}
                    <p className="text-[var(--color-fg-dim)] sm:col-span-3">
                      This replaces this database from the base backup and
                      archived WAL. Without a target, recovery replays the
                      latest available WAL; use name:POINT or an ISO timestamp
                      for PITR.
                    </p>
                  </div>
                )}
              </div>
            )}
          {canManageAccess && (
            <Button
              variant="primary"
              disabled={
                backupBusy || active || !available || !database.backupTargetId
              }
              onClick={() => void createBackup()}
            >
              {backupBusy ? 'Starting…' : 'Create backup'}
            </Button>
          )}
          {canManageAccess && database.engine === 'postgres' && (
            <Button
              variant="secondary"
              disabled={
                backupBusy ||
                active ||
                !available ||
                !database.backupTargetId ||
                database.status !== 'running'
              }
              onClick={() => void createBackup(true)}
            >
              Create base backup
            </Button>
          )}
          {canManageAccess &&
            !database.deletedAt &&
            ['running', 'stopped'].includes(database.status) && (
              <div className="grid gap-3 border-t border-[var(--color-line)] pt-4 sm:grid-cols-[1fr_auto] sm:items-end">
                <label className="grid gap-1 text-xs text-[var(--color-fg-muted)]">
                  Recent verified final backup
                  <select
                    aria-label="Final backup for deletion"
                    value={deleteBackupId}
                    onChange={(event) => setDeleteBackupId(event.target.value)}
                    className="rounded border border-[var(--color-line)] bg-[var(--color-ink-900)] px-3 py-2 text-sm text-[var(--color-fg)]"
                  >
                    <option value="">
                      Choose a backup created in the last 15 minutes
                    </option>
                    {finalBackups.map((backup) => (
                      <option key={backup.id} value={backup.id}>
                        {backup.kind} · {backup.id.slice(0, 8)}
                      </option>
                    ))}
                  </select>
                  <span className="text-[var(--color-fg-dim)]">
                    Deletion removes the runtime but retains its data volume for
                    seven days.
                  </span>
                </label>
                <Button
                  variant="danger"
                  disabled={
                    deleteBusy ||
                    active ||
                    !available ||
                    !finalBackups.some((backup) => backup.id === deleteBackupId)
                  }
                  onClick={() => {
                    setDeleteConfirmBackupId(deleteBackupId)
                    setConfirm('delete')
                  }}
                >
                  Delete database
                </Button>
              </div>
            )}
          {!backupsResult.data?.backups.length ? (
            <p className="text-sm text-[var(--color-fg-muted)]">
              No database backups recorded.
            </p>
          ) : (
            <div className="divide-y divide-[var(--color-line)]">
              {backupsResult.data.backups.map((backup) => (
                <div
                  key={backup.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0"
                >
                  <div>
                    <p className="font-mono text-sm">
                      {backup.kind} · {backup.id.slice(0, 8)}
                    </p>
                    <p className="mt-1 font-mono text-xs text-[var(--color-fg-muted)]">
                      {backup.sizeBytes === null
                        ? 'size pending'
                        : `${backup.sizeBytes.toLocaleString()} bytes`}
                      {' · '}
                      {since(backup.createdAt)}
                    </p>
                    {backup.errorCode && (
                      <p className="mt-1 text-xs text-[var(--color-down)]">
                        {backup.errorCode.replace(/_/g, ' ')}
                      </p>
                    )}
                  </div>
                  {backup.kind === 'base' && backup.verifiedAt && (
                    <WalCheck
                      path={backupsPath + '/' + backup.id + '/wal-coverage'}
                    />
                  )}
                  <StatusPill
                    status={backup.verifiedAt ? 'verified' : backup.state}
                  />
                </div>
              ))}
            </div>
          )}
          <p className="text-xs text-[var(--color-fg-dim)]">
            A backup is verified only after its encrypted object is read back
            and checksummed. Logical PostgreSQL restore runs into a separate
            empty database. Point-in-time recovery is not available here yet.
          </p>
        </div>
      </Panel>
      <div className="grid gap-5 lg:grid-cols-2">
        <Panel title="Data location">
          <div className="space-y-4 p-5">
            <div className="flex justify-between gap-4">
              <div>
                <p className="text-lg font-medium">
                  {database.nodeName ?? 'No node assigned'}
                </p>
                <p className="mt-1 font-mono text-xs text-[var(--color-fg-dim)]">
                  Generation {database.generation} · volume pinned
                </p>
              </div>
              {database.nodeStatus && (
                <StatusPill status={database.nodeStatus} />
              )}
            </div>
            <p className="text-sm leading-relaxed text-[var(--color-fg-muted)]">
              The data stays on this node when it disconnects. Fleet will not
              create an empty replacement on another machine.
            </p>
            {!available && (
              <p className="text-sm text-[var(--color-warn)]">
                Lifecycle actions need the pinned node online. Reconnect it
                before retrying.
              </p>
            )}
            {database.nodeId && <Copyable text={database.nodeId} />}
          </div>
        </Panel>
        <Panel title="Allocation">
          <dl className="grid grid-cols-2 gap-5 p-5">
            {[
              ['Memory', `${mb(database.memoryMb)}`],
              ['CPU', `${database.cpu} cores`],
              ['Disk reservation', mb(database.diskMb)],
              ['Profile / mode', `${database.profile} / ${database.mode}`],
            ].map(([label, value]) => (
              <div key={label}>
                <dt className="mono-label">{label}</dt>
                <dd className="mt-2 font-mono text-sm">{value}</dd>
              </div>
            ))}
          </dl>
        </Panel>
      </div>
      {database.warnings.length > 0 && (
        <Panel title="Placement and engine warnings">
          <ul className="space-y-3 p-5 text-sm text-[var(--color-warn)]">
            {database.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </Panel>
      )}
      {!database.deletedAt && (
        <Panel title="Linked services">
          <div className="space-y-4 p-5">
            {linkNotice && (
              <p role="status" className="text-sm text-[var(--color-warn)]">
                {linkNotice}
              </p>
            )}
            <ErrorNote error={linksResult.error} />
            {!linksResult.data?.links.length ? (
              <p className="text-sm text-[var(--color-fg-muted)]">
                No services are linked to this database.
              </p>
            ) : (
              <div className="divide-y divide-[var(--color-line)]">
                {linksResult.data.links.map((link) => (
                  <div
                    key={link.serviceId}
                    className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0"
                  >
                    <div>
                      <p className="font-medium">{link.serviceName}</p>
                      <p className="mt-1 font-mono text-xs text-[var(--color-fg-muted)]">
                        {link.role} · {Object.keys(link.envKeys).join(', ')}
                      </p>
                      {link.restartRequired && (
                        <p
                          role="status"
                          className="mt-2 text-xs text-[var(--color-warn)]"
                        >
                          Redeploy this service to apply the database
                          connection.
                        </p>
                      )}
                    </div>
                    {database.engine === 'postgres' && link.role === 'app' && (
                      <label className="grid gap-1 text-xs text-[var(--color-fg-muted)]">
                        Before deployment
                        <select
                          className="rounded-md border border-[var(--color-line)] bg-transparent px-2 py-1"
                          aria-label={`Release migration for ${link.serviceName}`}
                          value={link.migrationTool ?? 'off'}
                          disabled={!canManageAccess || linkBusy}
                          onChange={(event) =>
                            void setMigration(link, event.target.value)
                          }
                        >
                          <option value="off">No migration</option>
                          <option value="prisma">Prisma migrate deploy</option>
                          <option value="drizzle">Drizzle migrate</option>
                          <option value="custom">Custom command</option>
                        </select>
                      </label>
                    )}
                    {canManageAccess && (
                      <Button
                        disabled={linkBusy}
                        onClick={() => void removeLink(link.serviceId)}
                      >
                        Unlink
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
            {canManageAccess && (
              <form
                onSubmit={(event) => void createLink(event)}
                className="grid gap-3 border-t border-[var(--color-line)] pt-4 sm:grid-cols-2"
              >
                <label className="grid gap-1 text-xs text-[var(--color-fg-muted)]">
                  Service
                  <select
                    aria-label="Service to link"
                    value={serviceId}
                    onChange={(event) => setServiceId(event.target.value)}
                    required
                    className="rounded border border-[var(--color-line)] bg-[var(--color-ink-900)] px-3 py-2 text-sm text-[var(--color-fg)]"
                  >
                    <option value="">Choose a project service</option>
                    {(linksResult.data?.services ?? [])
                      .filter(
                        (service) =>
                          !linksResult.data?.links.some(
                            (link) => link.serviceId === service.id,
                          ),
                      )
                      .map((service) => (
                        <option key={service.id} value={service.id}>
                          {service.name}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="grid gap-1 text-xs text-[var(--color-fg-muted)]">
                  Database role
                  <select
                    aria-label="Database role"
                    value={linkRole}
                    onChange={(event) =>
                      setLinkRole(event.target.value as 'app' | 'readonly')
                    }
                    className="rounded border border-[var(--color-line)] bg-[var(--color-ink-900)] px-3 py-2 text-sm text-[var(--color-fg)]"
                  >
                    <option value="app">Application read and write</option>
                    <option value="readonly">Read only</option>
                  </select>
                </label>
                <label className="grid gap-1 text-xs text-[var(--color-fg-muted)] sm:col-span-2">
                  Optional environment prefix
                  <input
                    aria-label="Environment prefix"
                    value={envPrefix}
                    onChange={(event) =>
                      setEnvPrefix(event.target.value.toUpperCase())
                    }
                    placeholder="Uses DATABASE_URL by default"
                    className="rounded border border-[var(--color-line)] bg-[var(--color-ink-900)] px-3 py-2 text-sm text-[var(--color-fg)]"
                  />
                </label>
                <div className="sm:col-span-2">
                  <Button variant="primary" disabled={linkBusy || !serviceId}>
                    {linkBusy ? 'Saving…' : 'Link service'}
                  </Button>
                </div>
              </form>
            )}
          </div>
        </Panel>
      )}
      <Panel
        title="Operations"
        right={
          <span className="font-mono text-[10px] text-[var(--color-fg-dim)]">
            {stream === 'live'
              ? 'Live progress'
              : stream === 'connecting'
                ? 'Connecting progress…'
                : stream === 'unavailable'
                  ? 'Progress unavailable'
                  : 'Reconnecting progress…'}
          </span>
        }
      >
        {!operations.length ? (
          <p className="p-5 text-sm text-[var(--color-fg-muted)]">
            No operations recorded.
          </p>
        ) : (
          <div className="divide-y divide-[var(--color-line)]">
            {operations.map((operation) => {
              const event = progress[operation.id]
              const value = event?.progress ?? operation.progress
              const state = event?.state ?? operation.state
              return (
                <div key={operation.id} className="p-5">
                  <div className="flex items-center justify-between gap-4">
                    <span className="font-mono text-sm capitalize">
                      {operation.kind}
                    </span>
                    <StatusPill status={state} />
                  </div>
                  <div
                    className="mt-3 h-1 overflow-hidden rounded bg-[var(--color-ink-800)]"
                    role="progressbar"
                    aria-label={`${operation.kind} progress`}
                    aria-valuenow={value}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className="h-full bg-[var(--color-signal)] transition-[width]"
                      style={{ width: `${value}%` }}
                    />
                  </div>
                  <div className="mt-2 flex flex-wrap justify-between gap-2 font-mono text-[10px] text-[var(--color-fg-dim)]">
                    <span>
                      {value}% · {event?.code ?? state}
                    </span>
                    <span>{since(operation.createdAt)}</span>
                  </div>
                  {operation.errorCode && (
                    <p className="mt-3 text-sm text-[var(--color-down)]">
                      {operation.errorCode.replace(/_/g, ' ')}. Check the pinned
                      node and operation before retrying.
                    </p>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </Panel>
      <ConfirmDialog
        open={confirm !== null}
        title={
          confirm === 'delete'
            ? `Delete ${database.name}?`
            : confirm === 'stop'
              ? `Stop ${database.name}?`
              : `Restart ${database.name}?`
        }
        body={
          <div className="space-y-3">
            <p>
              {confirm === 'delete'
                ? 'The database runtime will be removed after the final backup is verified. You can recover the retained data volume for seven days.'
                : confirm === 'stop'
                  ? 'Connections will close and linked applications may fail until this database starts again.'
                  : 'Connections will close briefly while the database restarts cleanly on its pinned node.'}
            </p>
            <ErrorNote error={error} />
          </div>
        }
        consequences={
          confirm === 'delete'
            ? [
                'Runtime and config are removed; data volume remains for seven days.',
                'Restore returns the database stopped; start it to resume service.',
              ]
            : ['The data volume stays on the same node.']
        }
        confirmPhrase={confirm === 'delete' ? database.name : undefined}
        confirmLabel={
          confirm === 'delete'
            ? 'Delete database'
            : confirm === 'stop'
              ? 'Stop database'
              : 'Restart database'
        }
        busy={busy || deleteBusy}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (confirm === 'delete') void deleteDatabase()
          else if (confirm) void action(confirm)
        }}
      />
    </div>
  )
}

function DatabaseTargetAssignment({
  fleetId,
  project,
  databaseId,
  targetId,
  canManage,
  onUpdated,
}: {
  fleetId: string
  project: string
  databaseId: string
  targetId: string | null
  canManage: boolean
  onUpdated: () => void
}) {
  const path = `/fleets/${encodeURIComponent(fleetId)}/projects/${encodeURIComponent(project)}`
  const targetsPath = `${path}/backup-targets`
  const targets = usePoll(
    () => api<{ targets: Array<{ id: string; name: string }> }>(targetsPath),
    targetsPath,
  )
  const [selected, setSelected] = useState(targetId ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => setSelected(targetId ?? ''), [targetId])
  async function save() {
    setBusy(true)
    setError(null)
    try {
      await api(`${path}/databases/${databaseId}/backup-target`, {
        method: 'PUT',
        body: { targetId: selected || null },
      })
      onUpdated()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Panel title="Off-node backup target">
      <div className="flex flex-wrap items-end gap-3 p-5">
        <div className="min-w-[16rem] flex-1">
          <label className="block">
            <span className="mono-label">Project target</span>
            <select
              value={selected}
              disabled={!canManage || busy || targets.loading}
              onChange={(event) => setSelected(event.target.value)}
              className="mt-2 w-full rounded-[3px] border border-[var(--color-line)] bg-[var(--color-ink-950)] px-3.5 py-2.5 text-sm text-[var(--color-fg)]"
            >
              <option value="">No off-node target</option>
              {(targets.data?.targets ?? []).map((target) => (
                <option key={target.id} value={target.id}>
                  {target.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {canManage && (
          <Button
            variant="secondary"
            disabled={busy || selected === (targetId ?? '')}
            onClick={() => void save()}
          >
            {busy ? 'Saving…' : 'Save target'}
          </Button>
        )}
        <ErrorNote error={error ?? targets.error} />
      </div>
    </Panel>
  )
}

function WalCheck({ path }: { path: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [report, setReport] = useState<{
    baseCovered: boolean
    lastContiguousSegment: string | null
    firstMissingSegment: string | null
    scanLimitReached: boolean
  } | null>(null)
  async function check() {
    setBusy(true)
    setError(null)
    setReport(null)
    try {
      setReport(await api<NonNullable<typeof report>>(path))
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="max-w-sm text-xs">
      <Button disabled={busy} variant="secondary" onClick={() => void check()}>
        {busy ? 'Checking…' : 'Check WAL coverage'}
      </Button>
      <ErrorNote error={error} />
      {report && (
        <div role="status" className="mt-2 break-words">
          <p>
            {report.baseCovered
              ? 'Required base segments present.'
              : report.scanLimitReached
                ? 'Coverage inconclusive.'
                : 'Required base segments missing.'}
          </p>
          <p>
            Last contiguous segment · {report.lastContiguousSegment ?? 'none'}
          </p>
          {report.scanLimitReached ? (
            <p>Scan limit reached.</p>
          ) : (
            <p>
              First unlisted segment · {report.firstMissingSegment ?? 'none'}
            </p>
          )}
          <p>Run a restore test to confirm recovery to a specific time.</p>
        </div>
      )}
    </div>
  )
}

type MetricSample = {
  sampledAt: string
  alerts: string[]
  metrics: {
    replication?: {
      role: 'primary' | 'replica'
      upstream: string | null
      streaming: number
      downstream: number
      maxLagBytes: number | null
      inactiveSlots?: number
      retainedWalBytes?: number | null
    }
    connections?: { active: number; idle: number; max: number }
    size_bytes?: number
    blocked?: number
    transactions?: number
    used_memory?: number
    maxmemory?: number
    connected_clients?: number
    instantaneous_ops_per_sec?: number
    evicted_keys?: number
    slow?: Array<{
      queryid: string
      calls: number
      mean_exec_time: number
      total_exec_time: number
    }>
  }
}
function MetricsPanel({ path }: { path: string }) {
  const { data, error, refetch } = usePoll(
    () => api<MetricSample>(path + '/metrics'),
    path + '/metrics',
    60000,
  )
  const m = data?.metrics
  const replication = m?.replication
  const memory = (value?: number) =>
    value === undefined ? '—' : (value / 1048576).toFixed(1) + ' MiB'
  const stats = m?.connections
    ? [
        ['Active / idle', m.connections.active + ' / ' + m.connections.idle],
        ['Database size', memory(m.size_bytes)],
        ['Transactions', m.transactions],
        ['Blocked sessions', m.blocked],
      ]
    : [
        ['Connected clients', m?.connected_clients],
        ['Memory used', memory(m?.used_memory)],
        ['Operations / sec', m?.instantaneous_ops_per_sec],
        ['Evicted keys', m?.evicted_keys],
      ]
  return (
    <Panel title="Engine metrics">
      <div className="grid gap-4 p-5">
        <div className="flex items-center justify-between text-xs text-[var(--color-fg-muted)]">
          <span>
            {data?.sampledAt
              ? 'Sampled ' +
                new Date(data.sampledAt).toLocaleTimeString() +
                ' · refreshes every minute'
              : error
                ? 'Sample unavailable'
                : 'Reading engine metrics…'}
          </span>
          <Button variant="secondary" onClick={() => refetch()}>
            Refresh
          </Button>
        </div>
        <ErrorNote error={error} />
        {data?.alerts?.map((message) => (
          <p key={message} role="alert" className="text-sm text-amber-400">
            {message}
          </p>
        ))}
        {m && (
          <dl className="grid grid-cols-2 gap-4 md:grid-cols-4">
            {stats.map(([label, value]) => (
              <div key={label}>
                <dt className="text-xs text-[var(--color-fg-muted)]">
                  {label}
                </dt>
                <dd className="mt-1 font-mono text-lg">{value ?? '—'}</dd>
              </div>
            ))}
          </dl>
        )}
        {replication && (
          <section className="space-y-2 border-t border-[var(--color-border)] pt-4">
            <h3 className="text-sm font-medium">
              Replication · {replication.role}
            </h3>
            <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
              {replication.upstream && (
                <span>Upstream {replication.upstream}</span>
              )}
              <span>
                {replication.streaming} of {replication.downstream} downstream
                replicas streaming
              </span>
              {replication.downstream > 0 && (
                <span>
                  Largest lag{' '}
                  {replication.maxLagBytes === null
                    ? 'unknown'
                    : replication.maxLagBytes.toLocaleString() + ' bytes'}
                </span>
              )}
              {replication.inactiveSlots !== undefined && (
                <span>Inactive slots {replication.inactiveSlots}</span>
              )}
              {replication.retainedWalBytes != null && (
                <span>Retained WAL {memory(replication.retainedWalBytes)}</span>
              )}
            </div>
          </section>
        )}
        {!!m?.slow?.length && (
          <details>
            <summary className="cursor-pointer text-sm">
              Statements by total execution time
            </summary>
            <div className="overflow-x-auto">
              <table className="mt-3 w-full text-left text-xs">
                <thead>
                  <tr>
                    <th>Query ID</th>
                    <th>Calls</th>
                    <th>Mean ms</th>
                    <th>Total ms</th>
                  </tr>
                </thead>
                <tbody>
                  {m.slow.map((q, i) => (
                    <tr key={i}>
                      <td className="py-1 font-mono">{q.queryid}</td>
                      <td>{q.calls}</td>
                      <td>{q.mean_exec_time.toFixed(2)}</td>
                      <td>{q.total_exec_time.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
      </div>
    </Panel>
  )
}

function ReplicationPanel({
  path,
  name,
  canManage,
}: {
  path: string
  name: string
  canManage: boolean
}) {
  const [replicaName, setReplicaName] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const { data, error, refetch } = usePoll(
    () =>
      api<{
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
      }>(path + '/replicas'),
    path + '/replicas',
    10000,
  )
  async function change(
    method: 'POST' | 'PUT' | 'DELETE',
    target: string,
    body: unknown,
  ) {
    setBusy(true)
    setNotice('')
    try {
      await api(target, {
        method,
        body,
        ...(method === 'POST' || method === 'DELETE'
          ? { idempotencyKey: databaseRequestKey() }
          : {}),
      })
      setNotice('Replication settings updated.')
      refetch()
    } catch (err) {
      setNotice(
        err instanceof Error ? err.message : 'Replication request failed.',
      )
    } finally {
      setBusy(false)
    }
  }
  const replica = data?.replicas?.[0]
  return (
    <Panel title="Database replication">
      <div className="space-y-4 p-5">
        <ErrorNote error={error} />
        {notice && (
          <p role="status" className="text-sm text-[var(--color-fg-muted)]">
            {notice}
          </p>
        )}
        {data?.role === 'replica' && data.primary && (
          <p className="text-sm">Read-only replica of {data.primary.name}</p>
        )}
        {replica ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm">
                {replica.name} · {replica.status}
              </p>
              <span className="text-xs text-[var(--color-fg-muted)]">
                Lag{' '}
                {replica.lastLagBytes === null
                  ? 'unknown'
                  : `${replica.lastLagBytes.toLocaleString()} bytes`}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <code className="font-mono">
                {replica.readOnlyHost}:{replica.port}
              </code>
              {data.role === 'primary' && (
                <Button
                  disabled={busy || !canManage}
                  onClick={() =>
                    void change('PUT', path + '/replication', {
                      automaticFailover: !replica.automaticFailover,
                    })
                  }
                >
                  Automatic failover {replica.automaticFailover ? 'on' : 'off'}
                </Button>
              )}
              {data.role === 'primary' && (
                <Button
                  disabled={busy || !canManage}
                  variant="danger"
                  onClick={() => {
                    if (
                      window.prompt(`Type ${name} to promote this replica`) ===
                      name
                    )
                      void change(
                        'POST',
                        path + '/replicas/' + replica.id + '/promote',
                        { confirmation: name },
                      )
                  }}
                >
                  Promote
                </Button>
              )}
            </div>
          </div>
        ) : data?.role === 'primary' ? (
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              if (replicaName.trim())
                void change('POST', path + '/replicas', {
                  name: replicaName.trim(),
                }).then(() => setReplicaName(''))
            }}
          >
            <label className="grid gap-1 text-xs text-[var(--color-fg-muted)]">
              Replica name
              <input
                value={replicaName}
                onChange={(event) => setReplicaName(event.target.value)}
                className="rounded border border-[var(--color-line)] bg-[var(--color-ink-900)] px-3 py-2 text-sm text-[var(--color-fg)]"
              />
            </label>
            <Button disabled={busy || !canManage || !replicaName.trim()}>
              Add replica
            </Button>
          </form>
        ) : (
          <p className="text-sm text-[var(--color-fg-muted)]">
            Replica details are unavailable.
          </p>
        )}
        <p className="text-xs text-[var(--color-fg-muted)]">
          Promotion stops the old primary first. Automatic failover requires
          recent known lag below 16 MiB and a reachable agent to confirm the
          stop.
        </p>
      </div>
    </Panel>
  )
}

function RetentionForm({
  path,
  name,
  days,
  saved,
}: {
  path: string
  name: string
  days: number | null
  saved: () => void
}) {
  const [value, setValue] = useState(String(days ?? ''))
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  async function save(event: FormEvent) {
    event.preventDefault()
    if (confirmation !== name || busy) return
    setBusy(true)
    setError(null)
    try {
      await api(path + '/retention', {
        method: 'PUT',
        body: { confirmation, days: value ? Number(value) : null },
      })
      setConfirmation('')
      saved()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  return (
    <details>
      <summary className="cursor-pointer">Edit retention</summary>
      <form onSubmit={save} className="mt-3 grid gap-3">
        <p className="text-xs text-[var(--color-fg-muted)]">
          After a successful scheduled backup, older scheduled snapshots are
          permanently deleted. Fleet keeps at least seven verified snapshots,
          manual backups and shared WAL. Leave days blank to disable expiration.
        </p>
        <label>
          Retention days{' '}
          <input
            className="rounded border border-[var(--color-line)] bg-transparent p-2"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            type="number"
            min={7}
            max={3650}
            placeholder="Off"
          />
        </label>
        <label>
          Type {name} to confirm{' '}
          <input
            className="rounded border border-[var(--color-line)] bg-transparent p-2"
            autoComplete="off"
            value={confirmation}
            onChange={(e) => setConfirmation(e.target.value)}
          />
        </label>
        <ErrorNote error={error} />
        <button
          type="submit"
          disabled={
            busy || confirmation !== name || value === String(days ?? '')
          }
          className="w-fit rounded border border-[var(--color-line)] px-3 py-2 disabled:opacity-40"
        >
          {busy ? 'Saving…' : 'Save retention'}
        </button>
      </form>
    </details>
  )
}

type MaintenanceEvent = {
  id: string
  at: string
  action: string
  deployment?: string
  tool?: string
  elapsedMs?: number
  exitCode?: number
  backupId?: string
  point?: string
}
const eventLabels: Record<string, string> = {
  checkpoint: 'Creating restore point and checking archived WAL',
  checkpoint_failed: 'Restore point check failed',
  reserving: 'Restore point verified · reserving capacity',
  capacity_failed: 'Could not reserve capacity',
  started: 'Running migration',
  succeeded: 'Migration succeeded',
  failed: 'Migration failed · inspect schema before retrying',
}
function Maintenance({
  path,
  name,
  postgres,
  durable,
  manage,
}: {
  path: string
  name: string
  postgres: boolean
  durable: boolean
  manage: boolean
}) {
  const url = path + '/maintenance'
  const { data, error, refetch } = usePoll(
    () =>
      api<{
        history: MaintenanceEvent[]
        intervalDays?: number
        nextDrillAt?: string
        drillStatus?: string
        drillAt?: string
        rotationStatus?: string
        rotatedAt?: string
      }>(url),
    url,
    3000,
  )
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<unknown>(null)
  async function submit(body: Record<string, unknown>) {
    setBusy(true)
    setProblem(null)
    try {
      await api(url, { method: 'POST', body })
      refetch()
    } catch (err) {
      setProblem(err)
    } finally {
      setBusy(false)
    }
  }
  const history = data?.history?.filter((item) => item.deployment) ?? []
  const pending =
    busy ||
    ['queued', 'restoring', 'checking', 'verified'].includes(
      data?.drillStatus ?? '',
    ) ||
    ['queued', 'preparing', 'rolling'].includes(data?.rotationStatus ?? '')
  return (
    <>
      <Panel title="Recovery and access">
        <div className="divide-y divide-[var(--color-line)] px-5 text-sm">
          <ErrorNote error={problem ?? error} />
          {durable && (
            <div className="flex flex-wrap items-center justify-between gap-3 py-4">
              <div>
                <p className="font-medium">
                  Restore drills ·{' '}
                  {data?.drillStatus?.replaceAll('_', ' ') ?? 'Never run'}
                </p>
                <p className="mt-1 text-xs text-[var(--color-fg-muted)]">
                  {data?.drillAt
                    ? 'Last check ' + since(data.drillAt) + ' · '
                    : ''}
                  {data?.nextDrillAt
                    ? 'Next check ' +
                      new Date(data.nextDrillAt).toLocaleString()
                    : 'Verify a backup in a disposable database on this node.'}
                </p>
              </div>
              {manage && (
                <div className="flex items-center gap-3">
                  <select
                    aria-label="Restore drill schedule"
                    disabled={pending}
                    className="rounded-md border border-[var(--color-line)] bg-transparent p-2 text-xs"
                    value={data?.intervalDays ?? 0}
                    onChange={(e) =>
                      void submit({
                        action: 'schedule',
                        days: Number(e.target.value) || null,
                      })
                    }
                  >
                    <option value={0}>Manual only</option>
                    <option value={1}>Daily</option>
                    <option value={7}>Weekly</option>
                    <option value={30}>Every 30 days</option>
                    {data?.intervalDays &&
                      ![1, 7, 30].includes(data.intervalDays) && (
                        <option value={data.intervalDays}>
                          Every {data.intervalDays} days
                        </option>
                      )}
                  </select>
                  <Button
                    disabled={pending}
                    onClick={() => void submit({ action: 'drill' })}
                  >
                    Run drill
                  </Button>
                </div>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 py-4">
            <div>
              <p className="font-medium">
                Credential rotation ·{' '}
                {data?.rotationStatus?.replaceAll('_', ' ') ?? 'Never run'}
              </p>
              <p className="mt-1 text-xs text-[var(--color-fg-muted)]">
                {data?.rotatedAt
                  ? 'Last rotated ' + since(data.rotatedAt) + ' · '
                  : ''}
                Replaces app and read-only logins after linked services roll
                out.
              </p>
              {data?.rotationStatus === 'failed' && (
                <p role="alert" className="mt-1 text-xs text-amber-400">
                  Check agent connectivity and linked releases. Redeploy failed
                  services before retrying.
                </p>
              )}
            </div>
            {manage && (
              <Button
                disabled={pending}
                onClick={() => {
                  const confirmation = window.prompt(
                    'External clients will need new credentials. To rotate linked credentials, type ' +
                      name,
                  )
                  if (confirmation === name)
                    void submit({ action: 'rotate', confirmation })
                }}
              >
                Rotate credentials
              </Button>
            )}
          </div>
        </div>
      </Panel>
      {postgres && (
        <Panel
          title="Migration activity"
          right={<span className="text-xs">Refreshes every 3s</span>}
        >
          <div
            className="max-h-80 overflow-auto px-5 text-sm"
            aria-live="polite"
          >
            {!history.length && (
              <p className="py-4 text-[var(--color-fg-muted)]">
                No migration runs yet. Configure a linked service below.
              </p>
            )}
            {history.map((event) => {
              const phase = event.action.split('.').pop()!
              return (
                <div
                  key={event.id}
                  className="border-b border-[var(--color-line)] py-3 last:border-0"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={
                        phase.endsWith('failed') ? 'text-amber-400' : ''
                      }
                    >
                      {eventLabels[phase] ?? phase}
                    </span>
                    <time className="text-xs text-[var(--color-fg-muted)]">
                      {new Date(event.at).toLocaleString()}
                    </time>
                  </div>
                  <p className="mt-1 font-mono text-xs text-[var(--color-fg-muted)]">
                    {event.deployment?.slice(0, 8)} · {event.tool} ·{' '}
                    {((event.elapsedMs ?? 0) / 1000).toFixed(1)}s{' '}
                    {event.exitCode != null && ' · exit ' + event.exitCode}
                  </p>
                  {event.point &&
                    event.backupId &&
                    ['failed', 'succeeded'].includes(phase) && (
                      <Copyable
                        text={`fleet db restore ${name} ${event.backupId} --into recovery --to name:${event.point}`}
                      />
                    )}
                </div>
              )
            })}
          </div>
        </Panel>
      )}
    </>
  )
}
