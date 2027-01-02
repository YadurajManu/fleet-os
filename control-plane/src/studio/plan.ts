/**
 * Structured Deployment Studio configuration.
 *
 * Inspection still produces a fleet.yaml, but the dashboard should not have to
 * scrape that file to know what was detected. This module turns a discovery
 * into an editable plan, renders the plan back to YAML without CHANGE_ME or
 * secret values, and validates a plan before anything is deployed.
 */
import { parseManifest, ManifestError } from '../manifest/parse.js'
import type { Discovery } from './cli/discover.js'

export type EnvGroup =
  | 'application'
  | 'database'
  | 'authentication'
  | 'payments'
  | 'storage'
  | 'communication'
  | 'integrations'
  | 'custom'

export type EnvRequirement = 'required' | 'optional' | 'unknown'
export type EnvSensitivity = 'secret' | 'public' | 'plain'
export type EnvTiming = 'runtime' | 'build'

export type PlanVariable = {
  key: string
  group: EnvGroup
  requirement: EnvRequirement
  sensitivity: EnvSensitivity
  timing: EnvTiming
  source: 'detected' | 'generated' | 'user'
  generatedFrom?: string
  services: string[]
}

export type PlanService = {
  name: string
  displayName: string
  dir: string
  framework: string
  label: string
  evidence: string[]
  port: number
  healthPath: string | null
  healthTimeout: string
  hasDockerfile: boolean
  dockerfilePath: string
  buildContext: string
  dockerfileTarget: string
  cpu: number
  ramMb: number
  arch: string[]
  replicas: number
  restart: 'eager' | 'idle' | 'manual'
  placement: 'flexible' | 'preferred' | 'pinned'
  node: string | null
  internal: boolean
  env: string[]
  secrets: string[]
  uses: string[]
  engines: string[]
  gpu: boolean
}

export type DatabaseMode = 'create' | 'existing' | 'external' | 'skip'

export type PlanDatabase = {
  name: string
  engine: string
  because: string
  mode: DatabaseMode
  node: string | null
  version: string
  diskMb: number
  backup: 'hourly' | 'daily' | 'weekly'
  database: string
  user: string
  ramMb: number
  cpu: number
  existingId: string | null
  existingName: string | null
}

export type StudioPlan = {
  project: string
  fleet: string
  sha: string | null
  services: PlanService[]
  databases: PlanDatabase[]
  variables: PlanVariable[]
}

export type PreflightIssue = {
  id: string
  severity: 'error' | 'warning'
  message: string
  step: 'services' | 'databases' | 'environment' | 'review'
  target?: string
}

const SECRET_HINT = /(PASSWORD|SECRET|TOKEN|APIKEY|API_KEY|ACCESS_KEY|PRIVATE|CREDENTIAL|_DSN|SALT|CERT|_URL$)/i
const PUBLIC_HINT = /^(NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_)/i
const BUILD_HINT = /^(BUILD_|NPM_|PNPM_|YARN_)/i

export function classifyVariable(key: string, requiredSecrets: string[] = []): PlanVariable {
  const upper = key.toUpperCase()
  let group: EnvGroup = 'application'
  if (/(DATABASE|POSTGRES|PG_|MYSQL|REDIS|MONGO)/.test(upper)) group = 'database'
  else if (/(JWT|SESSION|AUTH|OAUTH|CLERK|NEXTAUTH|COOKIE)/.test(upper)) group = 'authentication'
  else if (/(STRIPE|PAYPAL|BILLING|PADDLE)/.test(upper)) group = 'payments'
  else if (/(S3_|AWS_|BUCKET|STORAGE|GCS_|AZURE_STORAGE)/.test(upper)) group = 'storage'
  else if (/(SMTP|TWILIO|SENDGRID|MAIL_|RESEND|SLACK)/.test(upper)) group = 'communication'
  else if (/(API_KEY|WEBHOOK|GITHUB_|OPENAI|ANTHROPIC)/.test(upper)) group = 'integrations'
  else if (!/^(NODE_ENV|PORT|HOST|LOG_|APP_)/.test(upper)) group = 'custom'

  const secret = requiredSecrets.includes(key) || SECRET_HINT.test(key)
  return {
    key,
    group,
    requirement: requiredSecrets.includes(key) ? 'required' : 'unknown',
    sensitivity: PUBLIC_HINT.test(key) ? 'public' : secret ? 'secret' : 'plain',
    timing: BUILD_HINT.test(key) ? 'build' : 'runtime',
    source: 'detected',
    services: [],
  }
}

function displayName(name: string): string {
  return name.replace(/[-_]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase())
}

function evidenceFor(service: Discovery['services'][number]): string[] {
  const evidence: string[] = []
  if (service.detection.hasDockerfile) evidence.push('Existing Dockerfile')
  else if (service.detection.dockerfile) evidence.push('Generated Dockerfile from framework detection')
  if (service.detection.framework !== 'unknown') evidence.push(`Framework signal: ${service.detection.label}`)
  if (service.engines.length) evidence.push(`Depends on ${service.engines.join(', ')}`)
  if (service.env.length || service.secrets.length) evidence.push('Declares configuration in .env.example')
  if (service.detection.healthPath) evidence.push(`Framework answers at ${service.detection.healthPath}`)
  else evidence.push('No health path assumed')
  return evidence
}

export function planFromDiscovery(
  discovery: Discovery,
  opts: { project: string; fleet: string; sha?: string | null }
): StudioPlan {
  const services: PlanService[] = discovery.services.map((service) => ({
    name: service.name,
    displayName: displayName(service.name),
    dir: service.dir,
    framework: service.detection.framework,
    label: service.detection.label,
    evidence: evidenceFor(service),
    port: service.detection.port,
    healthPath: service.detection.healthPath,
    healthTimeout: '5s',
    hasDockerfile: service.detection.hasDockerfile,
    dockerfilePath: 'Dockerfile',
    buildContext: service.dir,
    dockerfileTarget: '',
    cpu: 0.5,
    ramMb: service.ramMb,
    arch: [],
    replicas: 1,
    restart: 'idle',
    placement: 'flexible',
    node: null,
    internal: Boolean(service.detection.internal),
    env: service.env,
    secrets: service.secrets,
    uses: discovery.databases.filter((db) => service.engines.includes(db.engine)).map((db) => db.name),
    engines: service.engines,
    gpu: Boolean(service.gpu),
  }))

  const databases: PlanDatabase[] = discovery.databases.map((db) => ({
    name: db.name,
    engine: db.engine,
    because: db.because,
    mode: 'create',
    node: null,
    version: db.engine === 'postgres' ? '16' : db.engine === 'redis' ? '7' : '',
    diskMb: 10240,
    backup: 'daily',
    database: db.name,
    user: db.engine === 'postgres' ? 'fleet' : '',
    ramMb: db.engine === 'redis' ? 256 : 512,
    cpu: 0.5,
    existingId: null,
    existingName: null,
  }))

  const variables = new Map<string, PlanVariable>()
  for (const service of discovery.services) {
    for (const key of [...service.env, ...service.secrets]) {
      const current = variables.get(key) ?? classifyVariable(key, service.detection.requiredSecrets ?? [])
      current.services = [...new Set([...current.services, service.name])]
      if ((service.detection.requiredSecrets ?? []).includes(key)) current.requirement = 'required'
      variables.set(key, current)
    }
  }
  for (const db of databases) {
    const prefix = db.engine === 'redis' ? 'REDIS' : 'DATABASE'
    for (const key of db.engine === 'redis' ? ['REDIS_URL'] : ['DATABASE_URL']) {
      variables.set(key, {
        key,
        group: 'database',
        requirement: 'required',
        sensitivity: 'secret',
        timing: 'runtime',
        source: 'generated',
        generatedFrom: `${db.name}.url`,
        services: services.filter((service) => service.uses.includes(db.name)).map((service) => service.name),
      })
    }
    void prefix
  }

  return {
    project: opts.project,
    fleet: opts.fleet,
    sha: opts.sha ?? null,
    services,
    databases,
    variables: [...variables.values()],
  }
}

function yamlString(value: string): string {
  if (!value) return '""'
  if (/[:#{}[\],&*?|<>=!%@`]/.test(value) || value.includes(' ')) return JSON.stringify(value)
  return value
}

export function renderManifest(plan: StudioPlan): string {
  const lines = [`fleet: ${plan.fleet}`, `project: ${plan.project}`, '', 'services:']
  plan.services.forEach((service, index) => {
    if (index) lines.push('')
    lines.push(`  ${service.name}:`)
    if (service.buildContext === '.' && service.dockerfilePath === 'Dockerfile' && !service.dockerfileTarget) {
      lines.push('    build: .')
    } else {
      lines.push('    build:')
      lines.push(`      context: ${service.buildContext}`)
      lines.push(`      dockerfile: ${service.dockerfilePath}`)
      if (service.dockerfileTarget) lines.push(`      target: ${service.dockerfileTarget}`)
    }
    if (service.internal) lines.push('    internal: true')
    lines.push(`    placement: ${service.placement}`)
    if (service.node) lines.push(`    node: ${service.node}`)
    lines.push(`    container_port: ${service.port}`)
    lines.push(`    resources: { ram: ${service.ramMb}Mi, cpu: ${service.cpu} }`)
    if (service.arch.length) lines.push(`    arch: [${service.arch.join(', ')}]`)
    if (service.replicas > 1) lines.push(`    replicas: ${service.replicas}`)
    if (service.restart !== 'idle') lines.push(`    reclaim: ${service.restart}`)
    if (service.healthPath) {
      lines.push(`    health: { path: ${service.healthPath}, timeout: ${service.healthTimeout} }`)
    }
    if (service.gpu) lines.push('    gpu: true')
    const plain = service.env.filter((key) => {
      const variable = plan.variables.find((item) => item.key === key)
      return variable?.sensitivity !== 'secret'
    })
    if (plain.length) {
      lines.push('    env:')
      for (const key of plain) lines.push(`      ${key}: ""`)
    }
    const secrets = [...new Set([...service.secrets, ...plan.variables.filter((item) => item.sensitivity === 'secret' && item.services.includes(service.name) && item.source !== 'generated').map((item) => item.key)])]
    if (secrets.length) lines.push(`    secrets: [${secrets.join(', ')}]`)
    if (service.uses.length) lines.push(`    uses: [${service.uses.join(', ')}]`)
  })

  const created = plan.databases.filter((db) => db.mode === 'create')
  if (created.length) {
    lines.push('', 'databases:')
    created.forEach((db, index) => {
      if (index) lines.push('')
      lines.push(`  ${db.name}:`)
      lines.push(`    engine: ${db.version ? `${db.engine}@${db.version}` : db.engine}`)
      if (db.node) lines.push(`    node: ${db.node}`)
      if (db.database) lines.push(`    database: ${yamlString(db.database)}`)
      if (db.user) lines.push(`    user: ${yamlString(db.user)}`)
      lines.push(`    backup: ${db.backup}`)
      lines.push(`    resources: { ram: ${db.ramMb}Mi, cpu: ${db.cpu} }`)
    })
  }
  return `${lines.join('\n')}\n`
}

const PLACEHOLDER = /\b(CHANGE_ME|TODO|REPLACE_ME|<node>)\b/

export function preflightPlan(opts: {
  plan: StudioPlan
  manifest: string
  configuredSecrets: string[]
  nodeNames: string[]
  liveNodeNames: string[]
  inspectedSha?: string | null
  currentSha?: string | null
}): { ok: boolean; issues: PreflightIssue[] } {
  const issues: PreflightIssue[] = []
  const { plan, manifest } = opts

  if (PLACEHOLDER.test(manifest)) {
    issues.push({
      id: 'placeholder',
      severity: 'error',
      message: 'The manifest still contains an unresolved placeholder. Choose a database node instead of editing YAML.',
      step: 'databases',
    })
  }

  try {
    parseManifest(manifest, plan.project)
  } catch (err) {
    if (err instanceof ManifestError) {
      const waitingForPlacement = plan.databases.some((db) => db.mode === 'create' && !db.node)
      for (const issue of err.issues) {
        if (waitingForPlacement && /node/i.test(`${issue.path} ${issue.message}`)) continue
        issues.push({ id: `manifest:${issue.path}`, severity: 'error', message: `${issue.path}: ${issue.message}`, step: 'review' })
      }
    } else {
      issues.push({ id: 'manifest', severity: 'error', message: 'fleet.yaml could not be parsed.', step: 'review' })
    }
  }

  if (!plan.services.length) {
    issues.push({ id: 'no-services', severity: 'error', message: 'No deployable service was detected.', step: 'services' })
  }

  for (const db of plan.databases) {
    if (db.mode === 'skip') {
      issues.push({
        id: `db-skip:${db.name}`,
        severity: 'warning',
        message: `${db.name} was skipped. Services that need ${db.engine} will not receive a generated connection.`,
        step: 'databases',
        target: db.name,
      })
      continue
    }
    if (db.mode === 'create' && !db.node) {
      issues.push({
        id: `db-node:${db.name}`,
        severity: 'error',
        message: `Choose where ${db.engine === 'postgres' ? 'PostgreSQL' : db.engine === 'redis' ? 'Redis' : db.engine}'s data will be stored.`,
        step: 'databases',
        target: db.name,
      })
    } else if (db.mode === 'create' && db.node && !opts.nodeNames.includes(db.node)) {
      issues.push({
        id: `db-node-missing:${db.name}`,
        severity: 'error',
        message: `${db.name} is assigned to ${db.node}, which is not a node in this fleet.`,
        step: 'databases',
        target: db.name,
      })
    } else if (db.mode === 'create' && db.node && !opts.liveNodeNames.includes(db.node)) {
      issues.push({
        id: `db-node-offline:${db.name}`,
        severity: 'error',
        message: `${db.node} is not currently reachable, so ${db.name} cannot be placed there.`,
        step: 'databases',
        target: db.name,
      })
    }
    if (db.mode === 'existing' && !db.existingId) {
      issues.push({
        id: `db-existing:${db.name}`,
        severity: 'error',
        message: `Choose an existing Fleet database for ${db.name}.`,
        step: 'databases',
        target: db.name,
      })
    }
    if (db.mode === 'external') {
      const key = db.engine === 'redis' ? 'REDIS_URL' : 'DATABASE_URL'
      if (!opts.configuredSecrets.includes(key)) {
        issues.push({
          id: `db-external:${db.name}`,
          severity: 'error',
          message: `Store ${key} as a secret before connecting ${db.name} to an external database.`,
          step: 'environment',
          target: key,
        })
      }
    }
  }

  for (const variable of plan.variables) {
    if (variable.source === 'generated') continue
    if (variable.requirement === 'required' && variable.sensitivity === 'secret' && !opts.configuredSecrets.includes(variable.key)) {
      issues.push({
        id: `secret:${variable.key}`,
        severity: 'error',
        message: `${variable.key} is required and has not been stored.`,
        step: 'environment',
        target: variable.key,
      })
    } else if (variable.requirement === 'unknown' && variable.sensitivity === 'secret' && !opts.configuredSecrets.includes(variable.key)) {
      issues.push({
        id: `secret-unknown:${variable.key}`,
        severity: 'warning',
        message: `${variable.key} looks sensitive, but Fleet could not prove it is required.`,
        step: 'environment',
        target: variable.key,
      })
    }
  }

  if (!opts.nodeNames.length) {
    issues.push({
      id: 'no-nodes',
      severity: 'error',
      message: 'This fleet has no nodes, so nothing can be placed.',
      step: 'review',
    })
  } else if (!opts.liveNodeNames.length) {
    issues.push({
      id: 'no-live-nodes',
      severity: 'error',
      message: 'No node is currently online.',
      step: 'review',
    })
  }

  if (opts.inspectedSha && opts.currentSha && opts.inspectedSha !== opts.currentSha) {
    issues.push({
      id: 'sha-changed',
      severity: 'error',
      message: 'The branch moved since inspection. Reinspect the repository before deploying.',
      step: 'review',
    })
  }

  for (const service of plan.services) {
    if (!service.port) {
      issues.push({
        id: `port:${service.name}`,
        severity: 'error',
        message: `${service.displayName} needs a container port.`,
        step: 'services',
        target: service.name,
      })
    }
    if (service.healthPath && !service.healthPath.startsWith('/')) {
      issues.push({
        id: `health:${service.name}`,
        severity: 'error',
        message: `${service.displayName} health path must start with /.`,
        step: 'services',
        target: service.name,
      })
    }
  }

  return { ok: issues.every((issue) => issue.severity !== 'error'), issues }
}

const SECRET_FIELDS = /^(value|secret|password|token|privateKey|secretValue)$/i

export function sanitizeDraftPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk)
    if (!value || typeof value !== 'object') return value
    const out: Record<string, unknown> = {}
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELDS.test(key)) continue
      out[key] = walk(nested)
    }
    return out
  }
  return walk(payload) as Record<string, unknown>
}
