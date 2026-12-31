export type TimelineStageKey =
  | 'queued'
  | 'building'
  | 'pushing'
  | 'scheduling'
  | 'deploying'
  | 'health'
  | 'outcome'

export type TimelineStageStatus = 'done' | 'active' | 'failed' | 'pending' | 'skipped'

export type TimelineStage = {
  key: TimelineStageKey
  label: string
  status: TimelineStageStatus
  at: string | null
  detail: string | null
}

export type DeploymentTimelineInput = {
  id: string
  status: string
  gitSha?: string | null
  imageTags?: string[] | null
  startedAt: Date | string
  finishedAt?: Date | string | null
  activatedAt?: Date | string | null
  failureReason?: string | null
  warnings?: string[] | null
  nodeName?: string | null
}

export type DeploymentProgressInput = {
  phase?: string
  detail?: string
  step?: number
  ofSteps?: number
  platform?: string
  builder?: string
  emulated?: boolean
} | null

const PHASE_ORDER = ['queued', 'building', 'pushing', 'scheduling', 'deploying', 'running'] as const

function iso(v: Date | string | null | undefined): string | null {
  if (!v) return null
  return v instanceof Date ? v.toISOString() : v
}

function durationLabel(start: Date | string, end: Date | string | null | undefined): string | null {
  if (!end) return null
  const ms = new Date(end).getTime() - new Date(start).getTime()
  if (!Number.isFinite(ms) || ms < 0) return null
  if (ms < 1000) return `${ms}ms`
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m ${sec % 60}s`
}

/**
 * Build a unified deployment timeline combining build, push, scheduling,
 * container rollout, health check, and final outcome/failure.
 */
export function buildDeploymentTimeline(
  deployment: DeploymentTimelineInput,
  progress: DeploymentProgressInput = null
): TimelineStage[] {
  const status = deployment.status
  const activePhase = progress?.phase ?? status
  const phaseIdx = PHASE_ORDER.indexOf(activePhase as (typeof PHASE_ORDER)[number])
  const isSucceeded = status === 'running' || status === 'superseded'
  const isFailed = status === 'failed'
  const isUnavailable = status === 'pinned_unavailable'
  const hasDigest = Boolean(deployment.imageTags?.some((t) => t.includes('@sha256:')))
  const prebuiltOnly = !deployment.gitSha && hasDigest && !progress?.builder && phaseIdx >= 3

  const stepDetail = (key: TimelineStageKey): string | null => {
    if (key === 'queued') {
      return deployment.gitSha ? `commit ${deployment.gitSha.slice(0, 7)}` : null
    }
    if (key === 'building' && progress && (activePhase === 'building' || progress.builder)) {
      const parts: string[] = []
      if (progress.step && progress.ofSteps) parts.push(`step ${progress.step}/${progress.ofSteps}`)
      if (progress.platform) parts.push(progress.platform)
      if (progress.builder) parts.push(`on ${progress.builder}`)
      if (progress.emulated) parts.push('emulated')
      if (progress.detail) parts.push(progress.detail)
      return parts.join(' · ') || null
    }
    if (key === 'pushing') {
      const digest = deployment.imageTags?.find((t) => t.includes('@sha256:'))
      if (digest) return digest.split('@')[1]?.slice(0, 19) ?? digest
      return activePhase === 'pushing' ? (progress?.detail ?? null) : null
    }
    if (key === 'scheduling') {
      return deployment.nodeName ? `node ${deployment.nodeName}` : null
    }
    if (key === 'deploying' && activePhase === 'deploying') {
      return progress?.detail ?? 'reconciling container on node'
    }
    if (key === 'health') {
      if (deployment.activatedAt) return 'passed health/readiness check'
      if (isSucceeded) return 'container running'
      if (isFailed) return deployment.failureReason ?? 'did not become healthy'
      return null
    }
    if (key === 'outcome') {
      const dur = durationLabel(deployment.startedAt, deployment.finishedAt)
      if (isFailed) return [deployment.failureReason ?? 'deployment failed', dur].filter(Boolean).join(' · ')
      if (isUnavailable) return 'pinned node unavailable'
      if (status === 'running') return ['live and serving', dur].filter(Boolean).join(' · ')
      if (status === 'superseded') return ['replaced by newer release', dur].filter(Boolean).join(' · ')
      return dur
    }
    return null
  }

  const phaseStatus = (idx: number, key: TimelineStageKey): TimelineStageStatus => {
    if (prebuiltOnly && (key === 'building' || key === 'pushing')) return 'skipped'
    if (isSucceeded) return 'done'
    if (isFailed) {
      if (phaseIdx >= 0) {
        if (idx < phaseIdx) return 'done'
        if (idx === phaseIdx) return 'failed'
        return 'pending'
      }
      // When failure phase isn't recorded, infer from known artifacts.
      if (key === 'queued') return 'done'
      if (key === 'scheduling' && deployment.nodeName) return 'done'
      if ((key === 'building' || key === 'pushing') && hasDigest) return 'done'
      return 'failed'
    }
    if (phaseIdx < 0) return 'pending'
    if (idx < phaseIdx) return 'done'
    if (idx === phaseIdx) return 'active'
    return 'pending'
  }

  const startedAt = iso(deployment.startedAt)
  const finishedAt = iso(deployment.finishedAt)
  const activatedAt = iso(deployment.activatedAt)

  const stages: TimelineStage[] = [
    { key: 'queued', label: 'Queued', status: phaseStatus(0, 'queued'), at: startedAt, detail: stepDetail('queued') },
    { key: 'building', label: 'Build image', status: phaseStatus(1, 'building'), at: null, detail: stepDetail('building') },
    { key: 'pushing', label: 'Push to registry', status: phaseStatus(2, 'pushing'), at: null, detail: stepDetail('pushing') },
    { key: 'scheduling', label: 'Schedule on node', status: phaseStatus(3, 'scheduling'), at: null, detail: stepDetail('scheduling') },
    { key: 'deploying', label: 'Start container', status: phaseStatus(4, 'deploying'), at: null, detail: stepDetail('deploying') },
    {
      key: 'health',
      label: 'Health check',
      status: isSucceeded ? 'done' : isFailed ? (phaseIdx >= 4 || Boolean(deployment.nodeName && hasDigest) ? 'failed' : 'pending') : activePhase === 'deploying' ? 'active' : 'pending',
      at: activatedAt,
      detail: stepDetail('health'),
    },
    {
      key: 'outcome',
      label: isFailed ? 'Failed' : isUnavailable ? 'Pinned unavailable' : status === 'superseded' ? 'Superseded' : status === 'running' ? 'Live' : 'Pending',
      status: isSucceeded ? 'done' : isFailed || isUnavailable ? 'failed' : 'pending',
      at: finishedAt ?? activatedAt,
      detail: stepDetail('outcome'),
    },
  ]

  return stages
}
