import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, type Service } from '../lib/api'
import { useAuth, usePoll } from '../lib/auth'
import { since } from '../lib/format'
import { Button, ConfirmDialog, Dot, ErrorNote, Panel } from './ui'

type StoredSecret = {
  key: string
  scope: string
  service: string | null
  createdAt: string
  updatedAt: string
}

type SecretRow = {
  key: string
  kind: 'runtime' | 'build' | 'both' | 'unused'
  state: 'missing' | 'service' | 'fleet' | 'unused'
  updatedAt: string | null
}

const STATE_ORDER: Record<SecretRow['state'], number> = {
  missing: 0,
  service: 1,
  fleet: 2,
  unused: 3,
}

export default function ServiceSecrets({
  service,
  canEdit,
}: {
  service: Service
  canEdit: boolean
}) {
  const { fleet } = useAuth()
  const fleetId = fleet?.id
  const { data, error, loading, refetch } = usePoll(
    () => api<{ secrets: StoredSecret[] }>(`/fleets/${fleetId}/secrets`),
    fleetId ? `/fleets/${fleetId}/secrets` : null,
    12000
  )

  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<unknown>(null)
  const [showCliHelp, setShowCliHelp] = useState(false)
  const [draftKey, setDraftKey] = useState('')
  const [draftValue, setDraftValue] = useState('')

  const { rows, missingKeys, runtimeCount, buildCount, unusedCount } = useMemo(() => {
    const stored = data?.secrets ?? []
    const serviceMap = new Map<string, StoredSecret>()
    const fleetMap = new Map<string, StoredSecret>()
    for (const s of stored) {
      if (s.service === service.name) serviceMap.set(s.key, s)
      else if (!s.service) fleetMap.set(s.key, s)
    }

    const runtimeSet = new Set(service.secretRefs ?? [])
    const buildSet = new Set(service.buildSecretRefs ?? [])
    const allKeys = new Set<string>([...runtimeSet, ...buildSet, ...serviceMap.keys()])

    const list: SecretRow[] = []
    const missing: string[] = []

    for (const key of allKeys) {
      const inRuntime = runtimeSet.has(key)
      const inBuild = buildSet.has(key)
      const scoped = serviceMap.get(key)
      const shared = fleetMap.get(key)

      let kind: SecretRow['kind']
      if (inRuntime && inBuild) kind = 'both'
      else if (inBuild) kind = 'build'
      else if (inRuntime) kind = 'runtime'
      else kind = 'unused'

      let state: SecretRow['state']
      let updatedAt: string | null = null
      if (scoped) {
        state = kind === 'unused' ? 'unused' : 'service'
        updatedAt = scoped.updatedAt
      } else if (shared) {
        state = 'fleet'
        updatedAt = shared.updatedAt
      } else {
        state = 'missing'
        missing.push(key)
      }

      list.push({ key, kind, state, updatedAt })
    }

    list.sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.key.localeCompare(b.key))
    missing.sort()

    return {
      rows: list,
      missingKeys: missing,
      runtimeCount: runtimeSet.size,
      buildCount: buildSet.size,
      unusedCount: list.filter((r) => r.state === 'unused').length,
    }
  }, [data?.secrets, service.name, service.secretRefs, service.buildSecretRefs])

  const copyCommand = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(id)
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === id ? null : prev))
      }, 1800)
    } catch {
      setShowCliHelp(true)
    }
  }

  const removeSecret = async (key: string) => {
    setBusy(true)
    setActionError(null)
    try {
      await api(`/services/${service.id}/secrets/${encodeURIComponent(key)}`, {
        method: 'DELETE',
      })
      setRemoving(null)
      refetch()
    } catch (err) {
      setActionError(err)
    } finally {
      setBusy(false)
    }
  }

  const hasMissing = missingKeys.length > 0
  const bulkCmd = hasMissing
    ? `fleet secrets import .env --service ${service.name} --only ${missingKeys.join(',')} --dry-run`
    : `fleet secrets set KEY --service ${service.name}`

  return (
    <Panel
      title="secrets"
      className="fade-up"
      right={
        <div className="flex flex-wrap items-center gap-3">
          {loading && !data ? (
            <span className="font-mono text-[10.5px] text-[var(--color-fg-dim)]">checking…</span>
          ) : hasMissing ? (
            <span className="inline-flex items-center gap-1.5 rounded-[3px] border border-[color-mix(in_oklab,var(--color-warn)_45%,transparent)] bg-[color-mix(in_oklab,var(--color-warn)_10%,transparent)] px-2 py-0.5 font-mono text-[10.5px] tracking-[0.06em] text-[var(--color-warn)]">
              <Dot tone="warn" size={5} />
              {missingKeys.length} missing
            </span>
          ) : rows.length > 0 ? (
            <span className="inline-flex items-center gap-1.5 rounded-[3px] border border-[color-mix(in_oklab,var(--color-signal)_35%,transparent)] bg-[color-mix(in_oklab,var(--color-signal)_8%,transparent)] px-2 py-0.5 font-mono text-[10.5px] tracking-[0.06em] text-[var(--color-signal)]">
              <Dot tone="ok" size={5} />
              all set
            </span>
          ) : null}
          <Link
            to="/secrets"
            className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[var(--color-fg-muted)] transition-colors hover:text-[var(--color-signal)]"
          >
            fleet store ↗
          </Link>
        </div>
      }
    >
      <div className="space-y-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--color-line)] pb-3">
          <div className="flex flex-wrap items-center gap-4 font-mono text-[11px] text-[var(--color-fg-muted)] tabular">
            <span>
              <strong className="font-medium text-[var(--color-fg)]">{runtimeCount}</strong> runtime
            </span>
            <span>
              <strong className="font-medium text-[var(--color-fg)]">{buildCount}</strong> build
            </span>
            {unusedCount > 0 && (
              <span>
                <strong className="font-medium text-[var(--color-fg-muted)]">{unusedCount}</strong> unused
              </span>
            )}
          </div>
          <span className="font-mono text-[10.5px] tracking-[0.08em] text-[var(--color-fg-dim)]">
            names only · values never shown in browser
          </span>
        </div>

        <ErrorNote error={error} />
        <ErrorNote error={actionError} />

        {rows.length === 0 ? (
          <div className="flex flex-col items-start justify-between gap-3 py-3 sm:flex-row sm:items-center">
            <div>
              <p className="text-[13px] text-[var(--color-fg)]">No secrets declared or stored for {service.name}.</p>
              <p className="mt-1 text-[12px] text-[var(--color-fg-muted)]">
                Declare keys in <code className="font-mono text-[11.5px]">secrets:</code> or{' '}
                <code className="font-mono text-[11.5px]">build_secrets:</code> inside{' '}
                <code className="font-mono text-[11.5px]">fleet.yaml</code>, then set them from the CLI.
              </p>
            </div>
            <Button
              variant="ghost"
              className="press shrink-0 py-1.5 text-[11px]"
              onClick={() => void copyCommand('__default', bulkCmd)}
            >
              {copiedKey === '__default' ? 'copied cli ✓' : 'copy cli command'}
            </Button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px]">
              <thead>
                <tr className="border-b border-[var(--color-line)]">
                  <th className="mono-label pb-2 pr-3 text-left">key</th>
                  <th className="mono-label pb-2 pr-3 text-left">type</th>
                  <th className="mono-label pb-2 pr-3 text-left">status</th>
                  <th className="mono-label pb-2 pr-3 text-left">updated</th>
                  <th className="mono-label pb-2 text-right">action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-line)]">
                {rows.map((row, idx) => (
                  <tr
                    key={row.key}
                    className="rise-in transition-colors hover:bg-[var(--color-ink-850)]"
                    style={{ animationDelay: `${Math.min(idx, 10) * 35}ms` }}
                  >
                    <td className="py-2.5 pr-3 font-mono text-[12.5px] font-medium text-[var(--color-fg)]">
                      {row.key}
                    </td>
                    <td className="py-2.5 pr-3">
                      <span className="inline-flex rounded-[3px] border border-[var(--color-line-2)] bg-[var(--color-ink-950)] px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-[var(--color-fg-muted)]">
                        {row.kind === 'both' ? 'runtime + build' : row.kind === 'unused' ? 'scoped' : row.kind}
                      </span>
                    </td>
                    <td className="py-2.5 pr-3">
                      {row.state === 'missing' && (
                        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[var(--color-warn)]">
                          <Dot tone="warn" size={5} />
                          missing
                        </span>
                      )}
                      {row.state === 'service' && (
                        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[var(--color-signal)]">
                          <Dot tone="ok" size={5} />
                          set · service
                        </span>
                      )}
                      {row.state === 'fleet' && (
                        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[var(--color-fg-muted)]">
                          <Dot tone="ok" size={5} />
                          set · fleet
                        </span>
                      )}
                      {row.state === 'unused' && (
                        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[var(--color-fg-dim)]">
                          <Dot tone="idle" size={5} />
                          unused
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[11px] text-[var(--color-fg-dim)] tabular">
                      {row.updatedAt ? since(row.updatedAt) : '—'}
                    </td>
                    <td className="py-2.5 text-right">
                      {row.state === 'missing' && (
                        <Button
                          variant="ghost"
                          className="press px-2.5 py-1 text-[10.5px]"
                          onClick={() =>
                            void copyCommand(row.key, `fleet secrets set ${row.key} --service ${service.name}`)
                          }
                        >
                          {copiedKey === row.key ? 'copied ✓' : 'copy cli'}
                        </Button>
                      )}
                      {(row.state === 'service' || row.state === 'unused') && canEdit && (
                        <Button
                          variant="danger"
                          className="press px-2.5 py-1 text-[10.5px]"
                          onClick={() => setRemoving(row.key)}
                        >
                          remove
                        </Button>
                      )}
                      {row.state === 'fleet' && (
                        <Link
                          to="/secrets"
                          className="font-mono text-[10.5px] text-[var(--color-fg-dim)] underline-offset-4 transition-colors hover:text-[var(--color-fg)] hover:underline"
                        >
                          manage in fleet
                        </Link>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {hasMissing && (
          <div className="rounded-[3px] border border-[color-mix(in_oklab,var(--color-warn)_30%,transparent)] bg-[var(--color-ink-950)]">
            <button
              type="button"
              onClick={() => setShowCliHelp((v) => !v)}
              className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--color-ink-850)]"
            >
              <span className="font-mono text-[11.5px] text-[var(--color-warn)]">
                Set {missingKeys.length} missing {missingKeys.length === 1 ? 'key' : 'keys'} via CLI before deploying
              </span>
              <span className="font-mono text-[10.5px] text-[var(--color-fg-dim)]">
                {showCliHelp ? 'hide ▲' : 'command ▼'}
              </span>
            </button>
            <div className="reveal" data-open={showCliHelp ? 'true' : 'false'}>
              <div>
                <div className="space-y-2.5 border-t border-[var(--color-line)] px-3.5 py-3">
                  <code className="block break-all rounded-[3px] border border-[var(--color-line)] bg-[var(--color-ink-900)] px-3 py-2 font-mono text-[11.5px] text-[var(--color-fg)]">
                    {bulkCmd}
                  </code>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[12px] text-[var(--color-fg-muted)]">
                      Review the key names, then remove <code className="font-mono text-[11px]">--dry-run</code> to store them.
                      {buildCount > 0 && ' Use BuildKit secret mounts in the Dockerfile; build args are public.'}
                    </p>
                    <Button
                      variant="primary"
                      className="press px-3 py-1 text-[10.5px]"
                      onClick={() => void copyCommand('__bulk', bulkCmd)}
                    >
                      {copiedKey === '__bulk' ? 'copied ✓' : 'copy command'}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {canEdit && (
        <form className="space-y-2 border-t border-[var(--color-line)] p-4" onSubmit={(event) => {
          event.preventDefault()
          if (!fleetId || !draftKey || !draftValue) return
          setBusy(true); setActionError(null)
          void api(`/services/${service.id}/secrets/${encodeURIComponent(draftKey)}`, { method: 'PUT', body: { value: draftValue } })
            .then(() => { setDraftKey(''); setDraftValue(''); refetch() })
            .catch(setActionError)
            .finally(() => setBusy(false))
        }}>
          <p className="font-mono text-[11px] text-[var(--color-fg-muted)]">Write a secret. The value is stored encrypted and is never shown again.</p>
          <div className="flex flex-wrap gap-2">
            <input aria-label="Secret name" value={draftKey} onChange={(event) => setDraftKey(event.target.value.toUpperCase())} placeholder="DATABASE_URL" className="min-w-[160px] flex-1 rounded border border-[var(--color-line-2)] bg-[var(--color-ink-900)] px-3 py-2 font-mono text-[12px]" />
            <input aria-label="Secret value" type="password" autoComplete="new-password" value={draftValue} onChange={(event) => setDraftValue(event.target.value)} placeholder="value" className="min-w-[160px] flex-1 rounded border border-[var(--color-line-2)] bg-[var(--color-ink-900)] px-3 py-2 font-mono text-[12px]" />
            <Button variant="primary" disabled={busy || !draftKey || !draftValue}>Save secret</Button>
          </div>
          <p className="font-mono text-[10px] text-[var(--color-fg-dim)]">Takes effect on the next deploy.</p>
        </form>
      )}

      {removing && (
        <ConfirmDialog
          open
          title={`Remove ${removing} from ${service.name}?`}
          body={`The scoped value for ${removing} is deleted and cannot be recovered. If no fleet-wide key with the same name exists, ${service.name} will fail its next deploy until it is set again.`}
          confirmLabel="Remove"
          busy={busy}
          onCancel={() => setRemoving(null)}
          onConfirm={() => void removeSecret(removing)}
        />
      )}
    </Panel>
  )
}
