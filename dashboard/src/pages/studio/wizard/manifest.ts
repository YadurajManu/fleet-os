import type { StudioPlan } from './types'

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
    if (service.healthPath) lines.push(`    health: { path: ${service.healthPath}, timeout: ${service.healthTimeout} }`)
    if (service.gpu) lines.push('    gpu: true')
    const plain = service.env.filter((key) => plan.variables.find((item) => item.key === key)?.sensitivity !== 'secret')
    if (plain.length) {
      lines.push('    env:')
      for (const key of plain) lines.push(`      ${key}: ""`)
    }
    const secrets = [...new Set([
      ...service.secrets,
      ...plan.variables.filter((item) => item.sensitivity === 'secret' && item.services.includes(service.name) && item.source !== 'generated').map((item) => item.key),
    ])]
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

export function parseEnvImport(source: string): Array<{ key: string; empty: boolean }> {
  const keys: Array<{ key: string; empty: boolean }> = []
  for (const line of source.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq < 1) continue
    const key = trimmed.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    keys.push({ key, empty: trimmed.slice(eq + 1).trim() === '' })
  }
  return keys
}

export function highlightYaml(source: string): string {
  return source
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/^(\s*)([A-Za-z0-9_.-]+)(:)/gm, '$1<span class="yaml-key">$2</span>$3')
    .replace(/(:\s*)("[^"]*"|'[^']*'|[^\n#]+)/g, '$1<span class="yaml-value">$2</span>')
    .replace(/(#.*)$/gm, '<span class="yaml-comment">$1</span>')
}
