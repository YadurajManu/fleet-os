import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api'
import { useAuth, usePoll } from '../lib/auth'
import { since } from '../lib/format'
import { Button, ConfirmDialog, Dot, Empty, ErrorNote, Panel } from '../components/ui'
import { TableSkeleton } from '../components/Skeleton'

/**
 * What credentials this fleet holds, and for what.
 *
 * Names only, and that is not a limitation to be lifted later. The CLI is
 * careful never to echo a value — `fleet secrets set` reads it without printing
 * it — and a dashboard that displayed one would undo that from a different
 * direction: a value on screen is a value in a screenshot, a screen share, and
 * a browser's back-forward cache.
 *
 * Setting a value from here is deliberately absent for the same reason. It
 * would mean a credential travelling through a text input, a React state tree
 * and an autofill-eligible form. `fleet secrets set` exists and does none of
 * that.
 */

type Secret = {
  key: string
  scope: string
  /** Null for a fleet-wide secret; a service name when it is scoped to one. */
  service: string | null
  createdAt: string
  updatedAt: string
}

export default function Secrets() {
  const { fleet, fleets } = useAuth()
  const id = fleet?.id
  const canEdit = fleet?.role === 'owner' || fleet?.role === 'admin'
  const { data, error, loading, refetch } = usePoll(
    () => api<{ secrets: Secret[] }>(`/fleets/${id}/secrets`),
    id ? `/fleets/${id}/secrets` : null
  )
  // The secrets list names the service; the delete route takes its id. Without
  // this the scoped deletes would 404 while the fleet-wide ones worked.
  const services = usePoll(
    () => api<{ services: Array<{ id: string; name: string }> }>(`/fleets/${id}/services`),
    id ? `/fleets/${id}/services` : null
  )
  const idOf = (name: string) => services.data?.services.find((x) => x.name === name)?.id

  const [query, setQuery] = useState('')
  const [scopeFilter, setScopeFilter] = useState<'all' | 'fleet' | string>('all')
  const [copiedCli, setCopiedCli] = useState(false)
  const [copying, setCopying] = useState<Secret | null>(null)
  const [copyTo, setCopyTo] = useState('fleet')
  const [copyFleetId, setCopyFleetId] = useState('')
  const [copyKey, setCopyKey] = useState('')
  const [copyDone, setCopyDone] = useState('')
  const [removing, setRemoving] = useState<Secret | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<unknown>(null)

  const destinationFleetId = copyFleetId || id
  const destinationServices = usePoll(
    () => api<{ services: Array<{ id: string; name: string }> }>(`/fleets/${destinationFleetId}/services`),
    copying && destinationFleetId ? `/fleets/${destinationFleetId}/services` : null
  )

  const secrets = data?.secrets ?? []

  const { fleetCount, serviceCount, serviceNames, filtered } = useMemo(() => {
    const names = new Set<string>()
    let fCount = 0
    let sCount = 0
    for (const s of secrets) {
      if (s.service) {
        sCount++
        names.add(s.service)
      } else {
        fCount++
      }
    }
    const q = query.trim().toLowerCase()
    const list = secrets.filter((s) => {
      if (scopeFilter === 'fleet' && s.service !== null) return false
      if (scopeFilter !== 'all' && scopeFilter !== 'fleet' && s.service !== scopeFilter) return false
      if (!q) return true
      return s.key.toLowerCase().includes(q) || (s.service ?? 'fleet').toLowerCase().includes(q)
    })
    return {
      fleetCount: fCount,
      serviceCount: sCount,
      serviceNames: [...names].sort(),
      filtered: list,
    }
  }, [secrets, query, scopeFilter])

  const remove = async (secret: Secret) => {
    setBusy(true)
    setActionError(null)
    try {
      const serviceId = secret.service ? idOf(secret.service) : null
      if (secret.service && !serviceId) {
        throw new Error(
          `"${secret.service}" is no longer in this fleet, so its secrets cannot be removed from here. ` +
            `Use \`fleet secrets rm ${secret.key} --service ${secret.service}\`.`
        )
      }

      await api(
        serviceId
          ? `/services/${serviceId}/secrets/${encodeURIComponent(secret.key)}`
          : `/fleets/${id}/secrets/${encodeURIComponent(secret.key)}`,
        { method: 'DELETE' }
      )
      setRemoving(null)
      refetch()
    } catch (err) {
      setActionError(err)
    } finally {
      setBusy(false)
    }
  }

  const copySetCmd = async () => {
    try {
      await navigator.clipboard.writeText('fleet secrets set KEY')
      setCopiedCli(true)
      window.setTimeout(() => setCopiedCli(false), 1800)
    } catch {
      // Clipboard may be unavailable in restricted contexts; command stays visible above.
    }
  }

  return (
    <div className="space-y-6 fade-up">
      {/* Header */}
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-[22px] font-medium tracking-[-0.02em] text-[var(--color-fg)]">
              Secrets
            </h1>
            <span className="inline-flex items-center gap-1.5 rounded-[3px] border border-[color-mix(in_oklab,var(--color-signal)_35%,transparent)] bg-[color-mix(in_oklab,var(--color-signal)_8%,transparent)] px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-signal)]">
              <Dot tone="ok" size={5} />
              values hidden · names only
            </span>
          </div>
          <p className="mt-1.5 max-w-[68ch] text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">
            Encrypted credentials held by this fleet, listed by key name. Set values from your
            terminal with{' '}
            <code className="rounded-[3px] border border-[var(--color-line-2)] bg-[var(--color-ink-900)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--color-fg)]">
              fleet secrets set KEY
            </code>{' '}
            so secrets never enter browser state or autofill.
          </p>
        </div>
        <Button variant="ghost" className="press shrink-0" onClick={() => void copySetCmd()}>
          {copiedCli ? 'copied cli ✓' : 'copy set command'}
        </Button>
      </div>

      {/* Summary metrics */}
      <div className="grid gap-4 sm:grid-cols-3">
        <div
          className={`stat-card rise-in rounded-[4px] p-4 ${secrets.length > 0 ? 'stat-card-glow-ok' : ''}`}
          style={{ animationDelay: '0ms' }}
        >
          <div className="mono-label">total stored</div>
          <div className="mt-2 font-mono text-[26px] font-medium leading-none tracking-[-0.02em] text-[var(--color-fg)] tabular">
            {secrets.length}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[var(--color-fg-dim)]">
            key{secrets.length === 1 ? '' : 's'} encrypted at rest
          </div>
        </div>
        <div className="stat-card rise-in rounded-[4px] p-4" style={{ animationDelay: '55ms' }}>
          <div className="mono-label">fleet-wide</div>
          <div className="mt-2 font-mono text-[26px] font-medium leading-none tracking-[-0.02em] text-[var(--color-fg)] tabular">
            {fleetCount}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[var(--color-fg-dim)]">
            readable by every service
          </div>
        </div>
        <div className="stat-card rise-in rounded-[4px] p-4" style={{ animationDelay: '110ms' }}>
          <div className="mono-label">service-scoped</div>
          <div className="mt-2 font-mono text-[26px] font-medium leading-none tracking-[-0.02em] text-[var(--color-fg)] tabular">
            {serviceCount}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[var(--color-fg-dim)]">
            across {serviceNames.length} service{serviceNames.length === 1 ? '' : 's'}
          </div>
        </div>
      </div>

      {error != null && <ErrorNote error={error} />}
      {actionError != null && <ErrorNote error={actionError} />}

      {copyDone && (
        <div
          role="status"
          className="fade-up flex items-center justify-between gap-3 rounded-[4px] border border-[color-mix(in_oklab,var(--color-signal)_40%,transparent)] bg-[color-mix(in_oklab,var(--color-signal)_8%,transparent)] px-4 py-3 text-[13px] text-[var(--color-signal)]"
        >
          <span className="flex items-center gap-2">
            <Dot tone="ok" size={6} />
            {copyDone}
          </span>
          <button
            type="button"
            className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"
            onClick={() => setCopyDone('')}
          >
            dismiss
          </button>
        </div>
      )}

      {/* Clone drawer / form */}
      {copying && (
        <form
          className="panel fade-up rounded-[4px] p-5 space-y-4"
          onSubmit={async (event) => {
            event.preventDefault()
            setBusy(true)
            setActionError(null)
            try {
              const fromServiceId = copying.service ? idOf(copying.service) : null
              if (copying.service && !fromServiceId) {
                throw new Error('Source service is unavailable. Refresh and try again.')
              }
              await api(`/fleets/${destinationFleetId}/secrets/clone`, {
                method: 'POST',
                body: {
                  key: copying.key,
                  fromFleetId: id,
                  fromServiceId,
                  toServiceId: copyTo === 'fleet' ? null : copyTo,
                  toKey: copyKey,
                },
              })
              setCopyDone(
                `${copyKey} copied. Declare it in the destination manifest's secrets or build_secrets, then redeploy affected services.`
              )
              setCopying(null)
              refetch()
            } catch (err) {
              setActionError(err)
            } finally {
              setBusy(false)
            }
          }}
        >
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--color-line)] pb-3">
            <div>
              <h2 className="text-[15px] font-medium text-[var(--color-fg)]">
                Copy <code className="font-mono text-[14px] text-[var(--color-signal)]">{copying.key}</code>
              </h2>
              <p className="mt-1 text-[12.5px] text-[var(--color-fg-muted)]">
                The value stays hidden. Existing destination values are never overwritten.
              </p>
            </div>
            <span className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[var(--color-fg-dim)]">
              from {copying.service ?? 'fleet scope'}
            </span>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <label className="block space-y-1.5">
              <span className="mono-label block">Destination fleet</span>
              <select
                disabled={busy}
                value={destinationFleetId}
                onChange={(e) => {
                  setCopyFleetId(e.target.value)
                  setCopyTo('fleet')
                }}
                className="w-full rounded-[3px] border border-[var(--color-line-2)] bg-[var(--color-ink-950)] px-3 py-2 font-mono text-[12px] text-[var(--color-fg)] transition-colors hover:border-[var(--color-fg-dim)]"
              >
                {fleets.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="mono-label block">Destination scope</span>
              <select
                disabled={busy || destinationServices.loading}
                value={copyTo}
                onChange={(e) => setCopyTo(e.target.value)}
                className="w-full rounded-[3px] border border-[var(--color-line-2)] bg-[var(--color-ink-950)] px-3 py-2 font-mono text-[12px] text-[var(--color-fg)] transition-colors hover:border-[var(--color-fg-dim)]"
              >
                <option value="fleet">Every service in destination fleet</option>
                {destinationServices.data?.services.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="mono-label block">Key</span>
              <input
                required
                pattern="[A-Z_][A-Z0-9_]{0,127}"
                value={copyKey}
                onChange={(e) => setCopyKey(e.target.value)}
                className="w-full rounded-[3px] border border-[var(--color-line-2)] bg-[var(--color-ink-950)] px-3 py-2 font-mono text-[12px] text-[var(--color-fg)] transition-colors hover:border-[var(--color-fg-dim)]"
              />
            </label>
          </div>

          <ErrorNote error={destinationServices.error} />

          <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
            <Button disabled={busy} type="button" variant="ghost" className="press" onClick={() => setCopying(null)}>
              Cancel
            </Button>
            <Button disabled={busy} type="submit" variant="primary" className="press">
              {busy ? 'Copying…' : 'Copy secret'}
            </Button>
          </div>
        </form>
      )}

      {/* Main secrets table */}
      <Panel
        title={`${filtered.length} of ${secrets.length} stored`}
        right={
          secrets.length > 0 && (
            <input
              type="search"
              aria-label="Filter secrets"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter key or service…"
              className="w-44 rounded-[3px] border border-[var(--color-line-2)] bg-[var(--color-ink-950)] px-2.5 py-1 font-mono text-[11px] text-[var(--color-fg)] placeholder:text-[var(--color-fg-dim)] transition-all focus:w-56"
            />
          )
        }
      >
        {secrets.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--color-line)] px-4 py-2.5">
            {(['all', 'fleet', ...serviceNames] as const).map((scope) => {
              const active = scopeFilter === scope
              const label = scope === 'all' ? 'all scopes' : scope === 'fleet' ? 'every service' : scope
              return (
                <button
                  key={scope}
                  type="button"
                  onClick={() => setScopeFilter(scope)}
                  className={`press rounded-[3px] border px-2.5 py-1 font-mono text-[10.5px] transition-colors ${
                    active
                      ? 'border-[color-mix(in_oklab,var(--color-signal)_50%,transparent)] bg-[color-mix(in_oklab,var(--color-signal)_12%,transparent)] text-[var(--color-signal)]'
                      : 'border-[var(--color-line-2)] bg-transparent text-[var(--color-fg-muted)] hover:border-[var(--color-fg-dim)] hover:text-[var(--color-fg)]'
                  }`}
                >
                  {label}
                </button>
              )
            })}
          </div>
        )}

        {loading && !secrets.length ? (
          <TableSkeleton rows={3} columns={[38, 24, 22, 16]} />
        ) : !secrets.length ? (
          <Empty
            title="No secrets stored"
            hint="A manifest declaring secrets: [DATABASE_URL] needs a value for each before it can deploy. Add them with `fleet secrets import .env`."
          />
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
            <p className="text-[13.5px] text-[var(--color-fg)]">
              No secrets match {query ? `"${query}"` : 'this filter'}.
            </p>
            <Button
              variant="ghost"
              className="press py-1.5 text-[11px]"
              onClick={() => {
                setQuery('')
                setScopeFilter('all')
              }}
            >
              clear filters
            </Button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[540px]">
              <thead>
                <tr className="border-b border-[var(--color-line)]">
                  {['key', 'scope', 'updated', ''].map((h) => (
                    <th key={h} className="mono-label px-4 py-2.5 text-left">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-line)]">
                {filtered.map((s, idx) => {
                  const targetServiceId = s.service ? idOf(s.service) : undefined
                  return (
                    <tr
                      key={`${s.service ?? 'fleet'}:${s.key}`}
                      className="rise-in transition-colors hover:bg-[var(--color-ink-850)]"
                      style={{ animationDelay: `${Math.min(idx, 12) * 30}ms` }}
                    >
                      <td className="px-4 py-3 font-mono text-[13px] font-medium text-[var(--color-fg)]">
                        {s.key}
                      </td>
                      <td className="px-4 py-3">
                        {s.service ? (
                          targetServiceId ? (
                            <Link
                              to={`/services/${targetServiceId}#secrets`}
                              className="inline-flex items-center gap-1.5 rounded-[3px] border border-[var(--color-line-2)] bg-[var(--color-ink-950)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-fg)] transition-colors hover:border-[var(--color-signal-dim)] hover:text-[var(--color-signal)]"
                            >
                              {s.service}
                              <span className="text-[var(--color-fg-dim)]">↗</span>
                            </Link>
                          ) : (
                            <span className="inline-flex items-center rounded-[3px] border border-[var(--color-line-2)] bg-[var(--color-ink-950)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-fg-muted)]">
                              {s.service}
                            </span>
                          )
                        ) : (
                          <span className="inline-flex items-center gap-1.5 rounded-[3px] border border-[var(--color-line)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-fg-muted)]">
                            every service
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-[11.5px] text-[var(--color-fg-dim)] tabular">
                        {since(s.updatedAt)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {canEdit ? (
                          <div className="inline-flex items-center gap-2">
                            <Button
                              variant="ghost"
                              className="press px-2.5 py-1 text-[11px]"
                              onClick={() => {
                                setCopying(s)
                                setCopyKey(s.key)
                                setCopyTo('fleet')
                                setCopyFleetId(id ?? '')
                                setActionError(null)
                                setCopyDone('')
                              }}
                            >
                              copy
                            </Button>
                            <Button
                              variant="danger"
                              className="press px-2.5 py-1 text-[11px]"
                              onClick={() => setRemoving(s)}
                            >
                              remove
                            </Button>
                          </div>
                        ) : (
                          <span className="font-mono text-[10.5px] text-[var(--color-fg-dim)]">read-only</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {removing && (
        <ConfirmDialog
          open
          title={`Remove ${removing.key}?`}
          body={`The value is deleted and cannot be recovered. Any service whose manifest declares ${removing.key} will fail its next deploy until it is set again.`}
          confirmLabel="Remove"
          busy={busy}
          onCancel={() => setRemoving(null)}
          onConfirm={() => void remove(removing)}
        />
      )}
    </div>
  )
}
