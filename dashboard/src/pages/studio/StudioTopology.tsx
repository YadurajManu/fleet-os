import { Link } from 'react-router-dom'
import { api, type Node, type PlacementMapNode } from '../../lib/api'
import { useAuth, usePoll } from '../../lib/auth'
import { ErrorNote, Panel } from '../../components/ui'
import ClusterMeshVisualizer from '../../components/ClusterMeshVisualizer'

export default function StudioTopology() {
  const { fleet } = useAuth()
  const nodes = usePoll(() => api<{ nodes: Node[] }>(`/fleets/${fleet!.id}/nodes`), fleet ? `/fleets/${fleet.id}/nodes` : null, 8000)
  const placement = usePoll(() => api<{ nodes: PlacementMapNode[] }>(`/fleets/${fleet!.id}/placement-map`), fleet ? `/fleets/${fleet.id}/placement-map` : null, 8000)

  return (
    <div className="studio-enter space-y-6">
      <div>
        <Link to="/studio" className="font-mono text-[11px] text-[var(--color-fg-dim)]">← projects</Link>
        <h1 className="mt-2 text-[28px] font-semibold tracking-[-0.04em]">Topology</h1>
        <p className="mt-2 text-[13px] text-[var(--color-fg-muted)]">This canvas shows actual placement. Dragging is not enabled, because moving a drawing must not move a workload.</p>
      </div>
      <ErrorNote error={nodes.error ?? placement.error} />
      <Panel title="placement">
        <div className="p-4">
          <ClusterMeshVisualizer mapNodes={placement.data?.nodes ?? []} nodes={nodes.data?.nodes ?? []} fleetName={fleet?.name} />
        </div>
      </Panel>
    </div>
  )
}
