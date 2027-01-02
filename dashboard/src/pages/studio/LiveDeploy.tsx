import { Link, useParams } from 'react-router-dom'
import { api, type Deployment, type Service } from '../../lib/api'
import { useAuth, usePoll } from '../../lib/auth'
import { Button, Copyable, ErrorNote, Panel, StatusPill } from '../../components/ui'
import DeployProgress from '../../components/DeployProgress'
import LogTerminal from '../../components/LogTerminal'
import ExplainFailure from '../../components/ExplainFailure'

type Timeline = { timeline?: Array<{ key: string; label: string; status: string; at: string | null; detail: string | null }> }

export default function LiveDeploy() {
  const { serviceId } = useParams()
  const { fleet } = useAuth()
  const services = usePoll(() => api<{ services: Service[] }>(`/fleets/${fleet!.id}/services`), fleet ? `/fleets/${fleet.id}/services` : null, 4000)
  const deployments = usePoll(() => api<{ deployments: Deployment[] }>(`/services/${serviceId}/deployments`), serviceId ? `/services/${serviceId}/deployments` : null, 2000)
  const detail = usePoll(() => api<{ timeline: Timeline['timeline'] }>(`/services/${serviceId}/deployments/${deployments.data!.deployments[0]!.id}`), deployments.data?.deployments[0]?.id ? `/services/${serviceId}/deployments/${deployments.data.deployments[0].id}` : null, 2000)
  const logs = usePoll(() => api<{ lines: string[]; diagnostic: string | null }>(`/services/${serviceId}/logs`), serviceId ? `/services/${serviceId}/logs` : null, 2000)
  const service = services.data?.services.find((item) => item.id === serviceId)
  const latest = deployments.data?.deployments[0]
  const live = latest && ['queued', 'building', 'pushing', 'scheduling', 'deploying'].includes(latest.status)
  const url = service?.domain ?? service?.hostname

  return (
    <div className="studio-enter space-y-6">
      <div>
        <Link to={service ? `/studio/projects/${service.project}` : '/studio'} className="font-mono text-[11px] text-[var(--color-fg-dim)]">← project</Link>
        <h1 className="mt-2 font-mono text-[24px]">{service?.name ?? 'Deployment'}</h1>
      </div>
      <ErrorNote error={services.error ?? deployments.error} />
      {serviceId && live && <DeployProgress serviceId={serviceId} />}
      {latest && (
        <Panel title="timeline">
          <ol className="space-y-2 p-4">
            {(detail.data?.timeline ?? []).map((stage) => (
              <li key={stage.key} className="flex items-start justify-between gap-3 font-mono text-[11px]">
                <span>{stage.label}</span>
                <span className="text-[var(--color-fg-dim)]">{stage.status}{stage.detail ? ` · ${stage.detail}` : ''}</span>
              </li>
            ))}
            {!detail.data?.timeline?.length && <li className="font-mono text-[11px] text-[var(--color-fg-dim)]">Timeline appears once the control plane records the first phase.</li>}
          </ol>
        </Panel>
      )}
      {latest?.status === 'running' && url && (
        <Panel title="ready">
          <div className="space-y-3 p-4">
            <p className="text-[var(--color-signal)]">The release passed the required health checks and is serving.</p>
            <div className="flex flex-wrap items-center gap-2">
              <a href={`https://${url}`} target="_blank" rel="noreferrer"><Button variant="primary">Open app</Button></a>
              <Copyable text={`https://${url}`} />
              <Link to={`/services/${serviceId}#domains`}><Button>Add custom domain</Button></Link>
              <Link to="/databases"><Button>Add database</Button></Link>
              <Link to={`/services/${serviceId}`}><Button>View logs</Button></Link>
            </div>
            <p className="font-mono text-[11px] text-[var(--color-fg-dim)]">Node {latest.nodeName ?? 'pending'} · {latest.gitSha?.slice(0, 7) ?? 'image release'}</p>
          </div>
        </Panel>
      )}
      {latest?.status === 'failed' && (
        <Panel title="failed">
          <div className="space-y-3 p-4">
            <StatusPill status="failed" />
            <p className="text-[13px]">{latest.failureReason ?? 'The deployment failed.'}</p>
            <p className="font-mono text-[11px] text-[var(--color-fg-muted)]">{service?.current?.status === 'running' ? 'The previous healthy release is still serving.' : 'No healthy release is currently serving.'}</p>
            {latest.failureReason && fleet && <ExplainFailure fleetId={fleet.id} deploymentId={latest.id} failureReason={latest.failureReason} />}
            <Link to={`/services/${serviceId}`}><Button>Edit configuration and retry</Button></Link>
          </div>
        </Panel>
      )}
      <Panel title="logs">
        <LogTerminal lines={logs.data?.lines ?? []} isLive diagnostic={logs.data?.diagnostic} />
        {logs.data?.diagnostic && <p className="p-3 font-mono text-[11px] text-[var(--color-warn)]">{logs.data.diagnostic}</p>}
      </Panel>
    </div>
  )
}
