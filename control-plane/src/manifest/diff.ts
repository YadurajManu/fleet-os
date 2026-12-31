import { unresolvedNodes, type ParsedManifest } from './parse.js'

const TIER = {
  any: 'opportunistic',
  opportunistic: 'opportunistic',
  standard: 'standard',
  high: 'high',
} as const

export type FieldChange = {
  field: string
  before: unknown
  after: unknown
}

export type ServiceDiffEntry = {
  name: string
  action: 'create' | 'update' | 'unchanged'
  changes: FieldChange[]
}

export type ManifestDiffResult = {
  project: string
  valid: boolean
  issues: string[]
  services: ServiceDiffEntry[]
  /** Services in this fleet & project not declared in the manifest (never deleted by apply). */
  orphaned: string[]
  warnings: string[]
  summary: {
    create: number
    update: number
    unchanged: number
    orphaned: number
  }
}

export type ExistingServiceRow = {
  project: string
  name: string
  repoUrl: string | null
  buildContext: string | null
  buildDockerfile: string | null
  buildTarget: string | null
  image: string | null
  placementPolicy: string
  pinnedNodeId: string | null
  requestRamMb: number
  requestCpu: string | number
  requiresGpu: boolean
  minReliabilityTier: string
  buildArgs: Record<string, unknown> | null
  buildSecretRefs: string[]
  compatibleArches: string[]
  platforms: unknown
  placementArch: string | null
  allowEmulation: boolean
  affinity: string[]
  antiAffinity: string[]
  persistentVolume: boolean
  volumeName: string | null
  volumePath: string | null
  replicas: number
  backupSchedule: string | null
  healthCheckPath: string | null
  healthIntervalSec: number
  healthTimeoutSec: number
  healthDisabled: boolean
  env: Record<string, unknown> | null
  secretRefs: string[]
  containerPort: number
  internal: boolean
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify([...value])
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b)
    )
    return JSON.stringify(Object.fromEntries(entries))
  }
  return JSON.stringify(value ?? null)
}

function compareFields(before: Record<string, unknown>, after: Record<string, unknown>): FieldChange[] {
  const changes: FieldChange[] = []
  for (const field of Object.keys(after)) {
    const prev = before[field] ?? null
    const next = after[field] ?? null
    if (stable(prev) !== stable(next)) {
      changes.push({ field, before: prev, after: next })
    }
  }
  return changes
}

/**
 * Pure diff between a parsed `fleet.yaml` manifest and existing service rows.
 * Never mutates database state; matches `syncManifest` field semantics and
 * project+name identity.
 */
export function diffManifest(
  manifest: ParsedManifest,
  existingServices: ExistingServiceRow[],
  nodeNameById: Map<string, string>,
  fallbackProject?: string
): ManifestDiffResult {
  const project = manifest.project ?? fallbackProject ?? 'default'
  const knownNodeNames = new Set(nodeNameById.values())
  const issues = unresolvedNodes(manifest.services, knownNodeNames).map(
    (i) => `${i.path}: ${i.message}`
  )

  const key = (proj: string, name: string) => `${proj}\u0000${name}`
  const existingByKey = new Map(existingServices.map((s) => [key(s.project, s.name), s]))

  const entries: ServiceDiffEntry[] = []
  const declaredNames = new Set<string>()

  for (const svc of manifest.services) {
    declaredNames.add(svc.name)
    const prior = existingByKey.get(key(project, svc.name))
    const envStrings = Object.fromEntries(
      Object.entries(svc.env).map(([k, v]) => [k, String(v)])
    )
    const after: Record<string, unknown> = {
      image: svc.image ?? null,
      build: svc.build ?? null,
      dockerfile: svc.buildDockerfile ?? null,
      target: svc.buildTarget ?? null,
      repo: svc.repo ?? null,
      placement: svc.placement,
      node: svc.node ?? null,
      ramMb: svc.resources.ram,
      cpu: Number(svc.resources.cpu),
      gpu: svc.gpu,
      minReliabilityTier: TIER[svc.min_reliability],
      port: svc.port,
      internal: svc.internal,
      replicas: svc.replicas,
      volume: svc.volume ?? null,
      volumePath: svc.volumePath ?? null,
      backupSchedule: svc.backup ?? null,
      healthPath: svc.health.path ?? null,
      healthIntervalSec: svc.health.interval,
      healthTimeoutSec: svc.health.timeout,
      healthDisabled: svc.health.disabled,
      env: envStrings,
      secrets: [...svc.secrets].sort(),
      buildSecrets: [...svc.build_secrets].sort(),
      buildArgs: svc.build_args,
      arch: [...svc.arch].sort(),
      platforms: Array.isArray(svc.platforms) ? [...svc.platforms].sort() : svc.platforms,
      placementArch: svc.placement_constraint?.arch ?? null,
      allowEmulation: svc.allow_emulation,
      affinity: [...svc.affinity].sort(),
      antiAffinity: [...svc.anti_affinity].sort(),
    }

    if (!prior) {
      entries.push({ name: svc.name, action: 'create', changes: [] })
      continue
    }

    const before: Record<string, unknown> = {
      image: prior.image ?? null,
      build: prior.buildContext ?? null,
      dockerfile: prior.buildDockerfile ?? null,
      target: prior.buildTarget ?? null,
      repo: prior.repoUrl ?? null,
      placement: prior.placementPolicy,
      node: prior.pinnedNodeId ? (nodeNameById.get(prior.pinnedNodeId) ?? prior.pinnedNodeId) : null,
      ramMb: prior.requestRamMb,
      cpu: Number(prior.requestCpu),
      gpu: prior.requiresGpu,
      minReliabilityTier: prior.minReliabilityTier,
      port: prior.containerPort,
      internal: prior.internal,
      replicas: prior.replicas,
      volume: prior.volumeName ?? null,
      volumePath: prior.volumePath ?? null,
      backupSchedule: prior.backupSchedule ?? null,
      healthPath: prior.healthCheckPath ?? null,
      healthIntervalSec: prior.healthIntervalSec,
      healthTimeoutSec: prior.healthTimeoutSec,
      healthDisabled: prior.healthDisabled,
      env: prior.env ?? {},
      secrets: [...(prior.secretRefs ?? [])].sort(),
      buildSecrets: [...(prior.buildSecretRefs ?? [])].sort(),
      buildArgs: prior.buildArgs ?? {},
      arch: [...(prior.compatibleArches ?? [])].sort(),
      platforms: Array.isArray(prior.platforms)
        ? [...prior.platforms].sort()
        : (prior.platforms ?? 'auto'),
      placementArch: prior.placementArch ?? null,
      allowEmulation: prior.allowEmulation,
      affinity: [...(prior.affinity ?? [])].sort(),
      antiAffinity: [...(prior.antiAffinity ?? [])].sort(),
    }

    const changes = compareFields(before, after)
    entries.push({
      name: svc.name,
      action: changes.length ? 'update' : 'unchanged',
      changes,
    })
  }

  const orphaned = existingServices
    .filter((s) => s.project === project && !declaredNames.has(s.name))
    .map((s) => s.name)
    .sort()

  return {
    project,
    valid: issues.length === 0,
    issues,
    services: entries,
    orphaned,
    warnings: manifest.warnings,
    summary: {
      create: entries.filter((e) => e.action === 'create').length,
      update: entries.filter((e) => e.action === 'update').length,
      unchanged: entries.filter((e) => e.action === 'unchanged').length,
      orphaned: orphaned.length,
    },
  }
}
