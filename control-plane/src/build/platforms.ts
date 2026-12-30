import type {
  NodeSnapshot,
  ServiceSpec,
  Placements,
  AntiAffinityIndex,
} from '../scheduler/types.js'
import { filterNodes } from '../scheduler/placement.js'
import { platformsFor } from './runner.js'

// Legacy agents only report host architecture. Their existing Linux-container
// contract remains eligible for execution, but never confers builder capability.
export function nodePlatform(
  node: Pick<NodeSnapshot, 'platform' | 'arch'>
): string {
  return node.platform ?? platformsFor([node.arch])[0] ?? ''
}
export function planPlatforms(
  service: ServiceSpec,
  nodes: NodeSnapshot[],
  placements: Placements = {},
  antiAffinityBy: AntiAffinityIndex = {}
): string[] {
  const { eligible } = filterNodes(
    { ...service, imagePlatforms: [] },
    nodes,
    placements,
    antiAffinityBy
  )
  if (Array.isArray(service.platforms)) return [...new Set(service.platforms)]
  return [...new Set(eligible.map(nodePlatform))].filter(Boolean).sort()
}

export type Builder = {
  id: string
  name?: string
  platform: string | null
  canBuild: boolean
  connected: boolean
  active: number
  maxConcurrentBuilds: number
  freeCpu: number
  supportsCpuMillis?: boolean
  freeMemBytes: number
  buildMemoryBytes?: number
  buildDiskBytes?: number
  buildDiskReserveBytes?: number
  buildCacheFreeBytes: number
  load: number
  reliabilityScore: number
}
export function selectBuilder(
  pool: Builder[],
  platform: string,
  sticky: string | null,
  allowQemu = false
): Builder | undefined {
  const capable = pool.filter(
    (n) =>
      n.canBuild &&
      n.connected &&
      n.active < n.maxConcurrentBuilds &&
      buildCpuLimit(n.freeCpu, n.maxConcurrentBuilds, Boolean(n.supportsCpuMillis)) > 0 &&
      n.freeMemBytes >= 1073741824 &&
      (n.buildMemoryBytes ?? 2147483648) >= 268435456 &&
      n.buildCacheFreeBytes - (n.buildDiskReserveBytes ?? 0) >=
        (n.buildDiskBytes ?? 20 * 1073741824) * (n.active + 1)
  )
  const native = capable.filter((n) => n.platform === platform)
  const eligible = native.length
    ? native
    : allowQemu
      ? capable.filter((n) => n.platform === 'linux/amd64')
      : []
  return eligible.sort(
    (a, b) =>
      Number(b.id === sticky) - Number(a.id === sticky) ||
      b.freeCpu - a.freeCpu ||
      b.buildCacheFreeBytes - a.buildCacheFreeBytes ||
      a.load - b.load ||
      b.reliabilityScore - a.reliabilityScore ||
      a.id.localeCompare(b.id)
  )[0]
}

function formatGiB(bytes: number): string {
  return `${(bytes / 1073741824).toFixed(1)} GiB`
}

/**
 * Explain why each node in the pool was rejected as a builder for `platform`.
 * Returns a concise per-node summary suitable for deploy failure messages.
 */
export function explainBuilderRejections(
  pool: Builder[],
  platform: string,
  allowQemu = false
): string[] {
  if (!pool.length) return ['no nodes registered in this fleet']
  return [...pool]
    .sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id))
    .map((n) => {
      const label = n.name ?? n.id
      const reasons: string[] = []
      if (!n.canBuild) reasons.push('not build-capable/opted in')
      if (!n.connected) reasons.push('agent tunnel disconnected')
      if (n.active >= n.maxConcurrentBuilds) {
        reasons.push(`busy (${n.active}/${n.maxConcurrentBuilds} builds)`)
      }
      const cpuLimit = buildCpuLimit(
        n.freeCpu,
        n.maxConcurrentBuilds,
        Boolean(n.supportsCpuMillis)
      )
      if (cpuLimit <= 0) {
        reasons.push(
          `free CPU ${n.freeCpu.toFixed(2)} insufficient for ${n.maxConcurrentBuilds} slot(s)` +
            (n.supportsCpuMillis ? '' : ' (whole core required on older agent)')
        )
      }
      if (n.freeMemBytes < 1073741824) {
        reasons.push(`free memory ${formatGiB(n.freeMemBytes)} < 1.0 GiB`)
      }
      const ceiling = n.buildMemoryBytes ?? 2147483648
      if (ceiling < 268435456) {
        reasons.push(`build_memory_bytes ${formatGiB(ceiling)} < 0.3 GiB`)
      }
      const reserve = n.buildDiskReserveBytes ?? 0
      const budget = (n.buildDiskBytes ?? 20 * 1073741824) * (n.active + 1)
      const headroom = n.buildCacheFreeBytes - reserve
      if (headroom < budget) {
        reasons.push(
          `disk headroom ${formatGiB(headroom)} < ${formatGiB(budget)} budget (${formatGiB(n.buildCacheFreeBytes)} free, ${formatGiB(reserve)} reserve)`
        )
      }
      const platformOk =
        n.platform === platform || (allowQemu && n.platform === 'linux/amd64')
      if (!platformOk) {
        reasons.push(`platform ${n.platform ?? 'unknown'} != ${platform}`)
      }
      return `${label}: ${reasons.length ? reasons.join(', ') : 'ineligible'}`
    })
}

/** Each concurrent build gets a share, with headroom for the engine and services. */
export function buildMemoryLimit(freeBytes: number, ceiling = 2147483648): number {
  if (!Number.isFinite(freeBytes) || freeBytes < 1073741824) throw new Error('Builder needs at least 1 GiB of uncommitted memory per build slot')
  if (!Number.isSafeInteger(ceiling) || ceiling < 268435456) throw new Error('Agent build_memory_bytes must allow at least 256 MiB; adjust the agent builder configuration before dispatch')
  return Math.min(ceiling, Math.floor(freeBytes * 0.75))
}

/** Milliseconds of CPU per second, shared across all configured build slots. */
export function buildCpuLimit(freeCpu: number, slots: number, fractional: boolean): number {
  if (!Number.isFinite(freeCpu) || !Number.isInteger(slots) || slots < 1 || freeCpu <= 0) return 0
  const millis = Math.floor(Math.min(2, freeCpu / slots) * 1000)
  return fractional ? (millis >= 10 ? millis : 0) : Math.floor(millis / 1000) * 1000
}
