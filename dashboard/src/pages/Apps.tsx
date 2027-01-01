import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api, type Service, type StoreApp } from '../lib/api'
import { useAuth, usePoll } from '../lib/auth'
import { AppIcon } from '../components/AppIcon'
import { installsOf } from '../lib/store'
import { Dot, Empty, ErrorNote } from '../components/ui'

export default function Apps() {
  const { fleet } = useAuth()
  const catalog = usePoll(() => api<{ categories: string[]; apps: StoreApp[] }>('/apps'), '/apps', 0)
  const services = usePoll(
    () => api<{ services: Service[] }>(`/fleets/${fleet!.id}/services`),
    fleet ? `/fleets/${fleet.id}/services` : null
  )
  const [category, setCategory] = useState('All')
  const [search, setSearch] = useState('')

  const apps = catalog.data?.apps ?? []
  const q = search.trim().toLowerCase()
  const shown = apps.filter(
    (a) =>
      (category === 'All' || a.category === category) &&
      (!q || `${a.name} ${a.tagline} ${a.description} ${a.category}`.toLowerCase().includes(q))
  )

  return (
    <div className="space-y-7">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-mono text-[22px] font-semibold tracking-[-0.02em]">App Store</h1>
          <p className="mt-1 text-[13.5px] text-[var(--color-fg-muted)]">
            Ready-made apps that run on your own machines. Pick one, name it, and get a link.
          </p>
        </div>
        <label className="w-full sm:w-[280px]">
          <span className="sr-only">Search apps</span>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search apps"
            className="w-full rounded-[3px] border border-[var(--color-line)] bg-[var(--color-ink-900)] px-3.5 py-2.5 text-[13px] text-[var(--color-fg)] outline-none transition-colors placeholder:text-[var(--color-fg-dim)] focus:border-[var(--color-line-2)]"
          />
        </label>
      </div>

      <ErrorNote error={catalog.error} />

      <div role="group" aria-label="Category" className="flex flex-wrap gap-1.5">
        {['All', ...(catalog.data?.categories ?? [])].map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={category === name}
            onClick={() => setCategory(name)}
            className={`rounded-[3px] border px-3 py-1.5 font-mono text-[11.5px] transition-colors ${
              category === name
                ? 'border-[var(--color-signal-dim)] bg-[color-mix(in_oklab,var(--color-signal)_12%,transparent)] text-[var(--color-fg)]'
                : 'border-[var(--color-line)] text-[var(--color-fg-muted)] hover:border-[var(--color-line-2)] hover:text-[var(--color-fg)]'
            }`}
          >
            {name}
          </button>
        ))}
      </div>

      <ul aria-label="Apps" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {shown.map((app) => {
          const installs = installsOf(app, services.data?.services)
          const running = installs.some((s) => s.current?.status === 'running')
          return (
            <li key={app.slug}>
              <Link
                to={`/apps/${app.slug}`}
                className="panel flex h-full gap-4 p-4 transition-colors hover:border-[var(--color-line-2)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-signal)]"
              >
                <AppIcon app={app} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="truncate text-[14.5px] font-medium text-[var(--color-fg)]">{app.name}</h2>
                    {installs.length > 0 && (
                      <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] text-[var(--color-fg-muted)]">
                        <Dot tone={running ? 'ok' : 'idle'} size={5} />
                        {installs.length > 1 ? `${installs.length} installed` : 'installed'}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--color-fg-muted)]">{app.tagline}</p>
                  <p className="mt-2.5 font-mono text-[10.5px] text-[var(--color-fg-dim)]">
                    {app.category} · {app.ramMb} MB{app.database ? ` with ${app.database}` : ''}
                  </p>
                </div>
              </Link>
            </li>
          )
        })}
      </ul>

      {catalog.data && !shown.length && (
        <Empty title="No apps match" hint="Try a different word, or choose All to see every app." />
      )}

      {catalog.data && (
        <p className="text-[12.5px] text-[var(--color-fg-muted)]">
          Only need a database?{' '}
          <Link to="/databases" className="text-[var(--color-signal)] underline-offset-4 hover:underline">
            Create one on the Databases page
          </Link>
          .
        </p>
      )}
    </div>
  )
}
