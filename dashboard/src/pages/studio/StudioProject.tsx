import { Link, useParams } from 'react-router-dom'
import { api, type Service } from '../../lib/api'
import { useAuth, usePoll } from '../../lib/auth'
import { Button, ErrorNote, Panel, StatusPill } from '../../components/ui'

export default function StudioProject() {
  const { project } = useParams()
  const { fleet } = useAuth()
  const services = usePoll(() => api<{ services: Service[] }>(`/fleets/${fleet!.id}/services`), fleet ? `/fleets/${fleet.id}/services` : null)
  const environments = usePoll(() => api<{ environments: Array<{ id: string; name: string; kind: string; branch: string | null }> }>(`/fleets/${fleet!.id}/studio/environments?project=${project}`), fleet && project ? `/fleets/${fleet.id}/studio/environments/${project}` : null)
  const members = (services.data?.services ?? []).filter((service) => service.project === project)

  return (
    <div className="studio-enter space-y-6">
      <div>
        <Link to="/studio" className="font-mono text-[11px] text-[var(--color-fg-dim)]">← projects</Link>
        <h1 className="mt-2 font-mono text-[24px]">{project}</h1>
      </div>
      <ErrorNote error={services.error ?? environments.error} />
      <Panel title="environments">
        <div className="flex flex-wrap gap-2 p-4">
          {(environments.data?.environments.length ? environments.data.environments : [{ id: 'production', name: 'production', kind: 'production', branch: null }]).map((environment) => (
            <span key={environment.id} className="rounded border border-[var(--color-line)] px-2 py-1 font-mono text-[11px]">{environment.name} · {environment.kind}{environment.branch ? ` · ${environment.branch}` : ''}</span>
          ))}
        </div>
      </Panel>
      <Panel title="services">
        <div className="divide-y divide-[var(--color-line)]">
          {members.map((service) => (
            <div key={service.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
              <div>
                <Link to={`/services/${service.id}`} className="font-mono text-[13px] hover:text-[var(--color-signal)]">{service.name}</Link>
                <div className="mt-1"><StatusPill status={service.current?.status ?? service.last?.status ?? 'idle'} /></div>
              </div>
              <div className="flex gap-2">
                <Link to={`/studio/deployments/${service.id}`}><Button>Live deploy</Button></Link>
                <Link to={`/services/${service.id}`}><Button>Manage</Button></Link>
              </div>
            </div>
          ))}
          {!members.length && <p className="p-4 font-mono text-[12px] text-[var(--color-fg-dim)]">No services in this project yet.</p>}
        </div>
      </Panel>
    </div>
  )
}
