import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api } from '../../lib/api'
import { useAuth, usePoll } from '../../lib/auth'
import { Button, ErrorNote, Panel } from '../../components/ui'
import ConfigWizard from './wizard/ConfigWizard'
import type { InspectResult } from './wizard/types'

type Repo = { fullName: string; private: boolean; defaultBranch: string; updatedAt: string; language: string | null; owner: string }
type Inspect = InspectResult

const SOURCES = [
  { id: 'github', title: 'Import GitHub repository', body: 'Connect the existing GitHub App, pick a repo, and let Fleet inspect it.' },
  { id: 'image', title: 'Deploy a Docker image', body: 'Run a published image without a repository.' },
  { id: 'template', title: 'Deploy from a template', body: 'Start from a known Fleet manifest.' },
  { id: 'compose', title: 'Import Docker Compose', body: 'Convert a compose file into a Fleet manifest.' },
  { id: 'empty', title: 'Create an empty project', body: 'Apply a minimal manifest and add services later.' },
  { id: 'cli', title: 'Continue a CLI project', body: 'Open services that were already applied with fleet.yaml.' },
] as const

export default function NewProject() {
  const { fleet } = useAuth()
  const navigate = useNavigate()
  const [source, setSource] = useState<(typeof SOURCES)[number]['id'] | null>(null)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Repo | null>(null)
  const [branch, setBranch] = useState('')
  const [inspect, setInspect] = useState<Inspect | null>(null)
  const [manifest, setManifest] = useState('')
  const [project, setProject] = useState('')
  const [image, setImage] = useState('nginx:1.27')
  const [compose, setCompose] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const status = usePoll(() => api<{ configured: boolean; canInstall?: boolean; error?: string; identity?: { slug: string; name: string } | null; installations: Array<{ id: number; account: string; active: boolean | null }> }>(`/fleets/${fleet!.id}/github/status`), fleet ? `/fleets/${fleet.id}/github/status` : null, 20_000)
  const installationId = status.data?.installations?.find((item) => item.active !== false)?.id ?? null
  const staleInstall = Boolean(status.data?.installations?.length && !installationId)
  const catalog = usePoll(() => api<{ repos: Repo[] }>(`/fleets/${fleet!.id}/github/catalog?installation=${installationId}`), installationId && fleet ? `/fleets/${fleet.id}/github/catalog?installation=${installationId}` : null, 30_000)
  const branches = usePoll(() => api<{ branches: Array<{ name: string }> }>(`/fleets/${fleet!.id}/github/branches?installationId=${installationId}&fullName=${encodeURIComponent(selected!.fullName)}`), selected && installationId && fleet ? `/fleets/${fleet.id}/github/branches/${selected.fullName}` : null, 0)

  useEffect(() => { if (selected) setBranch(selected.defaultBranch) }, [selected])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (!params.get('github')) return
    setSource('github')
    try {
      const saved = sessionStorage.getItem('fleet-os.studio.github')
      if (saved) {
        const parsed = JSON.parse(saved) as { search?: string; project?: string }
        if (parsed.search) setSearch(parsed.search)
        if (parsed.project) setProject(parsed.project)
      }
    } catch { /* ignore broken local state */ }
    if (params.get('github') === 'failed') setError(new Error(params.get('reason') || 'GitHub could not be connected'))
    status.refetch()
    catalog.refetch()
  }, [])

  const repos = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return (catalog.data?.repos ?? []).filter((repo) => !needle || repo.fullName.toLowerCase().includes(needle) || (repo.language ?? '').toLowerCase().includes(needle))
  }, [catalog.data?.repos, search])

  async function connectGithub() {
    sessionStorage.setItem('fleet-os.studio.github', JSON.stringify({ search, project }))
    setBusy(true); setError(null)
    try {
      const { url } = await api<{ url: string }>(`/fleets/${fleet!.id}/github/install-url`, { method: 'POST', body: { returnTo: '/studio/new' } })
      window.location.href = url
    } catch (err) {
      setError(err)
      setBusy(false)
    }
  }

  async function runInspect() {
    if (!selected || !installationId) return
    setBusy(true); setError(null)
    try {
      const result = await api<Inspect>(`/fleets/${fleet!.id}/studio/inspect`, { method: 'POST', body: { installationId, fullName: selected.fullName, branch } })
      setInspect(result)
      setManifest(result.manifest)
      setProject(result.project)
      await api(`/fleets/${fleet!.id}/studio/drafts`, { method: 'PUT', body: { source: 'github', project: result.project, payload: { plan: result.plan, repository: result.repository } } })
    } catch (err) { setError(err) } finally { setBusy(false) }
  }

  async function runFixture() {
    setBusy(true); setError(null)
    try {
      const result = await api<Inspect>(`/fleets/${fleet!.id}/studio/inspect-fixture`, { method: 'POST', body: {} })
      setSource('github')
      setInspect(result)
      setManifest(result.manifest)
      setProject(result.project)
    } catch (err) { setError(err) } finally { setBusy(false) }
  }

  async function create(payload: { source: string; project: string; manifest: string; generatedFiles?: Array<{ path: string; content: string }>; github?: { installationId: number; fullName: string; branch: string } }) {
    setBusy(true); setError(null)
    try {
      const created = await api<{ project: string; services: Array<{ id: string }> }>(`/fleets/${fleet!.id}/studio/projects`, {
        method: 'POST',
        body: { ...payload, deploy: true, confirmProduction: confirm },
      })
      const first = created.services[0]
      navigate(first ? `/studio/deployments/${first.id}` : `/studio/projects/${created.project}`)
    } catch (err) { setError(err) } finally { setBusy(false) }
  }

  return (
    <div className="studio-enter space-y-6">
      {!inspect && (
        <div>
          <Link to="/studio" className="font-mono text-[11px] text-[var(--color-fg-dim)]">← projects</Link>
          <h1 className="mt-2 text-[28px] font-semibold tracking-[-0.04em]">New project</h1>
        </div>
      )}
      <ErrorNote error={error} />
      {!source && (
        <div className="grid gap-3 md:grid-cols-2">
          {SOURCES.map((item) => (
            <button key={item.id} onClick={() => item.id === 'cli' ? navigate('/services') : setSource(item.id)} className="panel p-4 text-left hover:border-[var(--color-line-2)]">
              <div className="font-medium">{item.title}</div>
              <p className="mt-2 text-[12px] text-[var(--color-fg-muted)]">{item.body}</p>
            </button>
          ))}
        </div>
      )}

      {source === 'github' && !inspect && (
        <Panel title="github repository">
          <div className="space-y-4 p-4">
            {status.loading && <p className="font-mono text-[11px] text-[var(--color-fg-dim)]">Checking the GitHub App…</p>}
            {!status.data?.configured && <p className="text-[13px] text-[var(--color-warn)]">This control plane has no GitHub App configured.</p>}
            {status.data?.error && <p className="text-[13px] text-[var(--color-warn)]">{status.data.error}</p>}
            {status.data?.identity && <p className="font-mono text-[11px] text-[var(--color-fg-muted)]">Verified App {status.data.identity.name} · {status.data.identity.slug}</p>}
            {staleInstall && <p className="text-[13px] text-[var(--color-warn)]">The previous GitHub installation is not valid for the current App. Connect GitHub again.</p>}
            {status.data?.configured && !installationId && <Button variant="primary" disabled={busy || status.data.canInstall === false} onClick={() => void connectGithub()}>{busy ? 'Opening GitHub…' : 'Connect GitHub'}</Button>}
            {installationId && <>
              <input aria-label="Search repositories" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search repositories" className="w-full rounded border border-[var(--color-line-2)] bg-[var(--color-ink-900)] px-3 py-2 font-mono text-[12px]" />
              <div className="max-h-72 overflow-auto border border-[var(--color-line)]">
                {repos.map((repo) => (
                  <button key={repo.fullName} onClick={() => setSelected(repo)} className={`flex w-full items-center justify-between px-3 py-2 text-left font-mono text-[12px] ${selected?.fullName === repo.fullName ? 'bg-[var(--color-ink-800)]' : ''}`}>
                    <span>{repo.fullName}{repo.private ? ' · private' : ''}</span>
                    <span className="text-[var(--color-fg-dim)]">{repo.language ?? 'unknown'} · {new Date(repo.updatedAt).toLocaleDateString()}</span>
                  </button>
                ))}
              </div>
              {selected && (
                <label className="block font-mono text-[11px] text-[var(--color-fg-muted)]">Branch
                  <select value={branch} onChange={(event) => setBranch(event.target.value)} className="mt-1 w-full rounded border border-[var(--color-line-2)] bg-[var(--color-ink-900)] px-3 py-2">
                    {(branches.data?.branches ?? [{ name: selected.defaultBranch }]).map((item) => <option key={item.name}>{item.name}</option>)}
                  </select>
                </label>
              )}
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" disabled={!selected || busy} onClick={() => void runInspect()}>{busy ? 'Inspecting…' : 'Inspect repository'}</Button>
                <Button disabled={busy} onClick={() => void runFixture()}>Inspect local Raunak fixture</Button>
              </div>
            </>}
            {!installationId && (
              <Button disabled={busy} onClick={() => void runFixture()}>Inspect local Raunak fixture</Button>
            )}
          </div>
        </Panel>
      )}

      {inspect && fleet && (
        <ConfigWizard
          fleetId={fleet.id}
          fleetName={fleet.name}
          installationId={installationId}
          inspect={inspect}
          onBack={() => setInspect(null)}
          onDeployed={(serviceId, createdProject) => navigate(serviceId ? `/studio/deployments/${serviceId}` : `/studio/projects/${createdProject ?? inspect.project}`)}
        />
      )}

      {source === 'image' && (
        <Panel title="docker image">
          <div className="space-y-3 p-4">
            <input value={project} onChange={(event) => setProject(event.target.value)} placeholder="project-name" className="w-full rounded border border-[var(--color-line-2)] bg-[var(--color-ink-900)] px-3 py-2 font-mono text-[12px]" />
            <input value={image} onChange={(event) => setImage(event.target.value)} className="w-full rounded border border-[var(--color-line-2)] bg-[var(--color-ink-900)] px-3 py-2 font-mono text-[12px]" />
            <label className="flex items-center gap-2 font-mono text-[11px]"><input type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} /> Deploy this to production</label>
            <Button variant="primary" disabled={!project || !confirm || busy} onClick={() => void create({ source: 'image', project, manifest: `fleet: ${fleet?.name ?? 'homelab'}\n\nservices:\n  web:\n    image: ${image}\n    container_port: 80\n    resources: { ram: 256Mi, cpu: 0.25 }\n` })}>Deploy image</Button>
          </div>
        </Panel>
      )}

      {source === 'compose' && (
        <Panel title="compose">
          <div className="space-y-3 p-4">
            <textarea value={compose} onChange={(event) => setCompose(event.target.value)} rows={12} className="w-full rounded border border-[var(--color-line-2)] bg-[var(--color-ink-950)] p-3 font-mono text-[11px]" placeholder="Paste docker-compose.yml" />
            <Button disabled={!compose || busy} onClick={() => void api<{ manifest: string }>(`/fleets/${fleet!.id}/studio/compose`, { method: 'POST', body: { source: compose, project: project || 'compose' } }).then((result) => { setManifest(result.manifest); setProject(project || 'compose') }).catch(setError)}>Convert to fleet.yaml</Button>
            {manifest && <>
              <textarea value={manifest} onChange={(event) => setManifest(event.target.value)} rows={12} className="w-full rounded border border-[var(--color-line-2)] bg-[var(--color-ink-950)] p-3 font-mono text-[11px]" />
              <label className="flex items-center gap-2 font-mono text-[11px]"><input type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} /> Deploy this to production</label>
              <Button variant="primary" disabled={!confirm || busy} onClick={() => void create({ source: 'compose', project: project || 'compose', manifest })}>Create and deploy</Button>
            </>}
          </div>
        </Panel>
      )}

      {(source === 'template' || source === 'empty') && (
        <Panel title={source}>
          <div className="space-y-3 p-4">
            <input value={project} onChange={(event) => setProject(event.target.value)} placeholder="project-name" className="w-full rounded border border-[var(--color-line-2)] bg-[var(--color-ink-900)] px-3 py-2 font-mono text-[12px]" />
            <label className="flex items-center gap-2 font-mono text-[11px]"><input type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} /> Deploy this to production</label>
            <Button variant="primary" disabled={!project || !confirm || busy} onClick={() => void create({
              source, project,
              manifest: source === 'empty'
                ? `fleet: ${fleet?.name ?? 'homelab'}\n\nservices:\n  web:\n    image: nginx:1.27\n    internal: true\n    container_port: 80\n    resources: { ram: 128Mi, cpu: 0.1 }\n`
                : `fleet: ${fleet?.name ?? 'homelab'}\n\nservices:\n  web:\n    image: nginx:1.27\n    container_port: 80\n    resources: { ram: 256Mi, cpu: 0.25 }\n`,
            })}>Create project</Button>
          </div>
        </Panel>
      )}
    </div>
  )
}
