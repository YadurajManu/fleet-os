import { readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { request, requireFleet, CliError, EXIT } from '../api.js'
import { c, glyphs } from '../render.js'
import type { Flags } from '../args.js'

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

export type ManifestDiffResponse = {
  fleet: string
  project: string
  valid: boolean
  issues: string[]
  services: ServiceDiffEntry[]
  orphaned: string[]
  warnings: string[]
  summary: {
    create: number
    update: number
    unchanged: number
    orphaned: number
  }
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'string') return value === '' ? '""' : value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

export function renderManifestDiff(diff: ManifestDiffResponse): string {
  const lines: string[] = []
  lines.push(`${c.bold(diff.fleet)} ${c.dim(`· project ${diff.project}`)}`)
  if (!diff.valid && diff.issues.length) {
    lines.push('')
    for (const issue of diff.issues) {
      lines.push(`${glyphs.fail} ${c.red(issue)}`)
    }
  }
  lines.push('')
  for (const svc of diff.services) {
    if (svc.action === 'create') {
      lines.push(`${c.green('+')} ${c.bold(svc.name)} ${c.green('create')}`)
    } else if (svc.action === 'update') {
      lines.push(`${c.yellow('~')} ${c.bold(svc.name)} ${c.yellow('update')} ${c.dim(`(${svc.changes.length} field${svc.changes.length === 1 ? '' : 's'})`)}`)
      for (const ch of svc.changes) {
        lines.push(`    ${c.dim(ch.field.padEnd(18))} ${c.red(formatValue(ch.before))} ${c.dim('→')} ${c.green(formatValue(ch.after))}`)
      }
    } else {
      lines.push(`${c.dim('=')} ${svc.name} ${c.dim('unchanged')}`)
    }
  }
  for (const name of diff.orphaned) {
    lines.push(`${c.dim('-')} ${name} ${c.dim('not in manifest (kept on apply)')}`)
  }
  if (diff.warnings.length) {
    lines.push('')
    for (const w of diff.warnings) {
      lines.push(`${glyphs.warn} ${c.yellow(w)}`)
    }
  }
  const { create, update, unchanged, orphaned } = diff.summary
  lines.push('')
  lines.push(
    c.dim(
      `Summary: ${create} create · ${update} update · ${unchanged} unchanged · ${orphaned} orphaned (no changes applied)`
    )
  )
  return lines.join('\n')
}

export const diffCommand = {
  async run(args: string[], flags: Flags) {
    const file =
      args[0] ??
      (typeof flags.file === 'string'
        ? flags.file
        : typeof flags.manifest === 'string'
          ? flags.manifest
          : typeof flags.dir === 'string'
            ? join(flags.dir, 'fleet.yaml')
            : 'fleet.yaml')
    const manifest = await readFile(file, 'utf8').catch(() => {
      throw new CliError(`Cannot read manifest at ${file}. Run from a project directory or pass a path.`, EXIT.usage)
    })
    const project = basename(dirname(resolve(file))).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'default'
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const { body } = await request<ManifestDiffResponse>('POST', `/fleets/${fleetId}/services/diff`, {
      body: { manifest, project },
    })
    if (flags.json) {
      console.log(JSON.stringify(body, null, 2))
      if (!body.valid) process.exit(EXIT.usage)
      return
    }
    console.log(renderManifestDiff(body))
    if (!body.valid) process.exit(EXIT.usage)
  },
}
