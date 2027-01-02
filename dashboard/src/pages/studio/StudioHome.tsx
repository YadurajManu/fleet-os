import { Link } from 'react-router-dom'
import { api } from '../../lib/api'
import { useAuth, usePoll } from '../../lib/auth'
import { Button, Empty, ErrorNote, Panel } from '../../components/ui'

type Project = {
  name: string
  source: string
  repo: string | null
  branch: string | null
  services: Array<{ id: string; name: string; hostname: string | null }>
  environments: Array<{ id: string; name: string; kind: string }>
}

export default function StudioHome() {
  const { fleet } = useAuth()
  const { data, error } = usePoll(
    () => api<{ projects: Project[] }>(`/fleets/${fleet!.id}/studio/projects`),
    fleet?.id ? `/fleets/${fleet.id}/studio/projects` : null,
    8000,
  )
  const canCreate = fleet?.role !== 'viewer'

  return (
    <div className="studio-enter space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="mono-label">Deployment Studio</p>
          <h1 className="mt-2 text-[28px] font-semibold tracking-[-0.04em]">Projects</h1>
          <p className="mt-2 max-w-2xl text-[13px] text-[var(--color-fg-muted)]">Import a repository, inspect it, and deploy onto hardware you own. Existing CLI projects stay here as they are.</p>
        </div>
        {canCreate && <Link to="/studio/new"><Button variant="primary">New project</Button></Link>}
      </div>
      <ErrorNote error={error} />
      {!data?.projects.length && <Empty title="No projects yet" hint="Create a project from GitHub, a Docker image, Compose, or an existing CLI service." />}
      <div className="grid gap-3 md:grid-cols-2">
        {data?.projects.map((project) => (
          <Link key={project.name} to={`/studio/projects/${project.name}`} className="panel block p-4 transition-colors hover:border-[var(--color-line-2)]">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="font-mono text-[14px]">{project.name}</div>
                <div className="mt-1 font-mono text-[11px] text-[var(--color-fg-dim)]">{project.repo ?? project.source}{project.branch ? ` · ${project.branch}` : ''}</div>
              </div>
              <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-fg-dim)]">{project.services.length} services</span>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {(project.environments.length ? project.environments : [{ id: 'production', name: 'production', kind: 'production' }]).map((environment) => (
                <span key={environment.id} className="rounded border border-[var(--color-line)] px-2 py-0.5 font-mono text-[10px] text-[var(--color-fg-muted)]">{environment.name}</span>
              ))}
            </div>
          </Link>
        ))}
      </div>
      <Panel title="continue">
        <div className="flex flex-wrap gap-3 p-4 font-mono text-[12px]">
          <Link to="/services" className="text-[var(--color-signal)]">Open existing services</Link>
          <Link to="/apps" className="text-[var(--color-signal)]">Install from the App Store</Link>
          <Link to="/studio/topology" className="text-[var(--color-signal)]">View topology</Link>
        </div>
      </Panel>
    </div>
  )
}
