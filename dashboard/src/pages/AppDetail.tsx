import { useState, type ReactNode } from 'react'
import { Link, useParams } from 'react-router-dom'
import { api, type AppInstall, type PlacementMapNode, type Service, type StoreApp } from '../lib/api'
import { useAuth, usePoll } from '../lib/auth'
import { freeName, installsOf } from '../lib/store'
import { AppIcon } from '../components/AppIcon'
import DeployProgress from '../components/DeployProgress'
import { Button, ConfirmDialog, Copyable, Empty, ErrorNote, Field, Panel, StatusPill } from '../components/ui'

const LINK =
  'inline-flex items-center justify-center rounded-[3px] bg-[var(--color-signal)] px-3.5 py-2 font-mono text-[11.5px] text-[#04140c] transition-colors hover:bg-[#55ee9c]'

export default function AppDetail() {
  const { slug } = useParams()
  const { fleet } = useAuth()
  const catalog = usePoll(() => api<{ apps: StoreApp[] }>('/apps'), '/apps', 0)
  const services = usePoll(
    () => api<{ services: Service[] }>(`/fleets/${fleet!.id}/services`),
    fleet ? `/fleets/${fleet.id}/services` : null
  )
  const app = catalog.data?.apps.find((a) => a.slug === slug)
  const installs = app ? installsOf(app, services.data?.services) : []
  const [installed, setInstalled] = useState<AppInstall | null>(null)

  if (catalog.error) return <ErrorNote error={catalog.error} />
  if (!catalog.data) return null
  if (!app)
    return (
      <Empty
        title="That app is not in the store"
        action={<Link to="/apps" className={LINK}>See all apps</Link>}
      />
    )

  return (
    <div className="space-y-6">
      <Link to="/apps" className="inline-block font-mono text-[11.5px] text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]">
        ← App Store
      </Link>

      <div className="flex items-start gap-5">
        <AppIcon app={app} size={64} />
        <div className="min-w-0">
          <h1 className="text-[22px] font-semibold tracking-[-0.02em]">{app.name}</h1>
          <p className="mt-1.5 max-w-[62ch] text-[14px] leading-relaxed text-[var(--color-fg-muted)]">{app.description}</p>
        </div>
      </div>

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-6">
          {installed ? (
            <Installed app={app} install={installed} service={installs.find((s) => s.id === installed.service.id)} onDone={() => setInstalled(null)} />
          ) : (
            <InstallForm app={app} services={services.data?.services} onInstalled={setInstalled} />
          )}
          {installs.length > 0 && <Installs app={app} installs={installs} all={services.data?.services ?? []} />}
        </div>

        <Panel title="Details">
          <dl className="divide-y divide-[var(--color-line)] text-[12.5px]">
            <Fact term="Category">{app.category}</Fact>
            <Fact term="Memory">{app.ramMb} MB</Fact>
            <Fact term="Database">{app.database ? `${app.database}, included` : 'Not needed'}</Fact>
            <Fact term="Data">{app.keepsData ? 'Kept on the machine you choose' : 'None kept on the server'}</Fact>
            <Fact term="Version">{app.image.slice(app.image.lastIndexOf(':') + 1)}</Fact>
            <Fact term="Website">
              <a href={app.website} target="_blank" rel="noreferrer" className="text-[var(--color-signal)] underline-offset-4 hover:underline">
                {new URL(app.website).hostname.replace(/^www\./, '')}
              </a>
            </Fact>
          </dl>
        </Panel>
      </div>
    </div>
  )
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 px-5 py-3">
      <dt className="text-[var(--color-fg-dim)]">{term}</dt>
      <dd className="break-words text-right text-[var(--color-fg)]">{children}</dd>
    </div>
  )
}

function InstallForm({
  app,
  services,
  onInstalled,
}: {
  app: StoreApp
  services: Service[] | undefined
  onInstalled: (install: AppInstall) => void
}) {
  const { fleet } = useAuth()
  const canInstall = fleet?.role === 'owner' || fleet?.role === 'admin'
  const map = usePoll(
    () => api<{ nodes: PlacementMapNode[] }>(`/fleets/${fleet!.id}/placement-map`),
    fleet ? `/fleets/${fleet.id}/placement-map` : null,
    15_000
  )
  // Untouched, the name follows the fleet: the suggestion moves on once taken.
  const [typed, setTyped] = useState<string | null>(null)
  const [chosen, setChosen] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const nodes = map.data?.nodes ?? []
  const fits = (n: PlacementMapNode) => n.status === 'online' && n.freeRamMb >= app.ramMb
  const best = [...nodes].filter(fits).sort((a, b) => b.freeRamMb - a.freeRamMb)[0]
  const node = chosen ?? best?.id ?? ''
  const name = typed ?? freeName(app, services)

  async function install() {
    setBusy(true)
    setError(null)
    try {
      onInstalled(await api<AppInstall>(`/fleets/${fleet!.id}/apps`, { method: 'POST', body: { app: app.slug, name, node } }))
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  if (!canInstall)
    return (
      <Panel title="Install">
        <p className="p-5 text-[13px] text-[var(--color-fg-muted)]">Ask an owner or admin of this fleet to install {app.name}.</p>
      </Panel>
    )
  if (map.data && !nodes.length)
    return (
      <Panel title="Install">
        <Empty
          title="Add a machine first"
          hint="Apps run on machines you own. Add one, then come back to install this."
          action={<Link to="/nodes" className={LINK}>Add a machine</Link>}
        />
      </Panel>
    )

  return (
    <Panel title="Install">
      <form
        className="space-y-5 p-5"
        onSubmit={(e) => {
          e.preventDefault()
          void install()
        }}
      >
        <Field
          label="Name"
          value={name}
          required
          maxLength={24}
          pattern="[a-z]([a-z0-9\-]*[a-z0-9])?"
          title="Lowercase letters, digits and hyphens, starting with a letter"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setTyped(e.target.value.toLowerCase())}
          hint="Becomes part of the link."
        />

        <fieldset>
          <legend className="mono-label">Machine</legend>
          <div className="mt-2 space-y-2">
            {nodes.map((n) => (
              <label
                key={n.id}
                className={`flex items-center gap-3 rounded-[3px] border px-3.5 py-3 text-[13px] transition-colors ${
                  node === n.id ? 'border-[var(--color-signal-dim)] bg-[color-mix(in_oklab,var(--color-signal)_8%,transparent)]' : 'border-[var(--color-line)]'
                } ${fits(n) ? 'cursor-pointer hover:border-[var(--color-line-2)]' : 'cursor-not-allowed opacity-55'}`}
              >
                <input
                  type="radio"
                  name="node"
                  value={n.id}
                  checked={node === n.id}
                  disabled={!fits(n)}
                  onChange={() => setChosen(n.id)}
                  className="accent-[var(--color-signal)]"
                />
                <span className="min-w-0 flex-1 truncate">{n.name}</span>
                <span className="shrink-0 font-mono text-[11px] text-[var(--color-fg-muted)]">
                  {n.status !== 'online' ? n.status : fits(n) ? `${Math.floor(n.freeRamMb)} MB free` : `needs ${app.ramMb} MB, ${Math.floor(n.freeRamMb)} MB free`}
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {app.login === 'first-visit' && (
          <p className="text-[12.5px] leading-relaxed text-[var(--color-fg-muted)]">
            {app.name} gives the first visitor control, so open it as soon as it is ready.
          </p>
        )}
        {app.login === 'none' && (
          <p className="text-[12.5px] leading-relaxed text-[var(--color-fg-muted)]">
            {app.name} has no sign-in of its own. Anyone with the link can open it.
          </p>
        )}

        <ErrorNote error={error} />
        {map.data && !best && !error && (
          <p role="status" className="text-[12.5px] text-[var(--color-warn)]">
            No online machine has {app.ramMb} MB free. Stop something or add a machine.
          </p>
        )}
        <Button type="submit" variant="primary" disabled={busy || !node} className="px-5 py-2.5">
          {busy ? 'Installing…' : `Install ${app.name}`}
        </Button>
      </form>
    </Panel>
  )
}

function Installed({
  app,
  install,
  service,
  onDone,
}: {
  app: StoreApp
  install: AppInstall
  service: Service | undefined
  onDone: () => void
}) {
  const ready = service?.current?.status === 'running'
  const failed = service?.last?.status === 'failed'
  const { login } = install
  return (
    <Panel title={ready ? 'Ready' : failed ? 'Did not start' : 'Installing'}>
      <div className="space-y-5 p-5">
        {'username' in login && (
          <div className="rounded-[3px] border border-[var(--color-line-2)] bg-[var(--color-ink-950)] p-4">
            {login.password === null ? (
              <p className="text-[13px] leading-relaxed text-[var(--color-fg-muted)]">
                An earlier install called {install.service.name} left its data here, so its old password still works.
              </p>
            ) : (
              <>
                <p className="text-[13px] font-medium">
                  {login.kind === 'default' ? 'Change this password after you sign in' : 'Save this now. It is shown once.'}
                </p>
                <dl className="mt-3 grid grid-cols-[88px_minmax(0,1fr)] items-center gap-y-2 text-[12.5px]">
                  {login.username && (
                    <>
                      <dt className="text-[var(--color-fg-dim)]">Username</dt>
                      <dd><Copyable text={login.username} /></dd>
                    </>
                  )}
                  <dt className="text-[var(--color-fg-dim)]">Password</dt>
                  <dd><Copyable text={login.password} /></dd>
                </dl>
              </>
            )}
          </div>
        )}

        {ready ? (
          <p className="text-[13.5px] leading-relaxed">{app.next}</p>
        ) : (
          <div>
            <p className="text-[13px] text-[var(--color-fg-muted)]">
              You can leave this page. {install.database ? 'The database starts first, then the app.' : 'The app keeps installing.'}
            </p>
            {install.database && !service?.last && <DeployProgress serviceId={install.database.id} />}
            <DeployProgress serviceId={install.service.id} />
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          {ready && (
            <a href={install.service.url} target="_blank" rel="noreferrer" className={LINK}>
              Open {app.name}
            </a>
          )}
          <Link to={`/services/${install.service.id}`} className="font-mono text-[11.5px] text-[var(--color-fg-muted)] underline-offset-4 hover:text-[var(--color-fg)] hover:underline">
            View service
          </Link>
          {ready && (
            <button type="button" onClick={onDone} className="font-mono text-[11.5px] text-[var(--color-fg-muted)] underline-offset-4 hover:text-[var(--color-fg)] hover:underline">
              Install another
            </button>
          )}
        </div>
      </div>
    </Panel>
  )
}

function Installs({ app, installs, all }: { app: StoreApp; installs: Service[]; all: Service[] }) {
  const { fleet } = useAuth()
  const canRemove = fleet?.role === 'owner' || fleet?.role === 'admin'
  const [removing, setRemoving] = useState<Service | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  async function remove(service: Service) {
    setBusy(true)
    setError(null)
    try {
      // The app first: one still running without its database only logs errors.
      const database = all.find((s) => s.project === service.project && s.name === `${service.name}-db`)
      await api(`/services/${service.id}`, { method: 'DELETE' })
      if (database) await api(`/services/${database.id}`, { method: 'DELETE' })
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
      setRemoving(null)
    }
  }

  return (
    <Panel title="Installed">
      {error != null && <div className="p-5 pb-0"><ErrorNote error={error} /></div>}
      <ul className="divide-y divide-[var(--color-line)]">
        {installs.map((s) => {
          const status = s.current?.status ?? s.last?.status ?? 'waiting'
          const host = s.domain ?? s.hostname
          return (
            <li key={s.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
              <div className="min-w-0 flex-1">
                <Link to={`/services/${s.id}`} className="text-[13.5px] underline-offset-4 hover:underline">{s.name}</Link>
                <p className="mt-0.5 font-mono text-[10.5px] text-[var(--color-fg-dim)]">{s.current?.nodeName ?? s.last?.nodeName ?? 'not placed'}</p>
              </div>
              <StatusPill status={status} />
              {host && status === 'running' && (
                <a href={`https://${host}`} target="_blank" rel="noreferrer" className="font-mono text-[11.5px] text-[var(--color-signal)] underline-offset-4 hover:underline">
                  Open
                </a>
              )}
              {canRemove && <Button variant="danger" onClick={() => setRemoving(s)}>Uninstall</Button>}
            </li>
          )
        })}
      </ul>
      <ConfirmDialog
        open={Boolean(removing)}
        title={`Uninstall ${removing?.name ?? app.name}`}
        body={`${app.name} stops and its link goes away.`}
        consequences={app.keepsData ? ['Its data stays on the machine. Installing again with the same name and machine brings it back.'] : []}
        confirmLabel="Uninstall"
        confirmPhrase={removing?.name}
        busy={busy}
        onConfirm={() => removing && void remove(removing)}
        onCancel={() => setRemoving(null)}
      />
    </Panel>
  )
}
