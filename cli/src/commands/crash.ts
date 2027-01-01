import { request, requireFleet, CliError, EXIT } from '../api.js'
import { findService } from './services.js'
import { c, glyphs, hint, mb, relativeTime } from '../render.js'
import type { Flags } from '../args.js'

export type Crash = {
  deploymentId: string
  cause: string
  exitCode: number | null
  oomKilled: boolean
  restarts: number
  memoryLimitMb: number | null
  startedAt: string | null
  finishedAt: string | null
  activatedAt: string | null
  capturedAt: string
  nodeName: string | null
  gitSha: string | null
  logs: string
  rolledBackTo: { id: string; gitSha: string | null; automatic: boolean } | null
}

const release = (r: { id: string; gitSha: string | null }): string => (r.gitSha ?? r.id).slice(0, r.gitSha ? 7 : 8)

/** "42s", "3m", "5h": how long something lasted, or null when it is not known. */
export function lasted(from: string | null, to: string | null): string | null {
  if (!from || !to) return null
  const seconds = Math.round((Date.parse(to) - Date.parse(from)) / 1000)
  // Two machines' clocks can disagree. Say nothing rather than "-3s".
  if (!Number.isFinite(seconds) || seconds < 0) return null
  if (seconds < 120) return `${seconds}s`
  if (seconds < 7200) return `${Math.round(seconds / 60)}m`
  return `${Math.round(seconds / 3600)}h`
}

export function renderCrash(serviceName: string, crash: Crash): string {
  const sinceLive = lasted(crash.activatedAt, crash.finishedAt)
  const ran = lasted(crash.startedAt, crash.finishedAt)
  const when = sinceLive ? ` ${sinceLive} after going live` : ran ? ` after running for ${ran}` : ''
  const facts = [
    crash.memoryLimitMb ? `limit ${mb(crash.memoryLimitMb)}` : null,
    crash.restarts ? `restarted ${crash.restarts} ${crash.restarts === 1 ? 'time' : 'times'}` : null,
    crash.rolledBackTo
      ? `${crash.rolledBackTo.automatic ? 'automatically ' : ''}rolled back to ${release(crash.rolledBackTo)}`
      : null,
  ].filter(Boolean)
  const lines = [
    `${c.red(glyphs.fail)} ${c.bold(serviceName)} failed${when} · ${c.red(crash.cause)}`,
    ...(facts.length ? [`  ${facts.join(' · ')}`] : []),
    c.dim(
      `  deployment ${crash.deploymentId.slice(0, 8)}${crash.nodeName ? ` · node ${crash.nodeName}` : ''} · captured ${relativeTime(crash.capturedAt)}`
    ),
    '',
  ]
  const output = crash.logs.replace(/\n+$/, '')
  lines.push(...(output ? [c.dim('last output'), output] : [c.dim('The container printed nothing before it stopped.')]))
  return lines.join('\n')
}

export const crashCommand = {
  async run(args: string[], flags: Flags) {
    const [name, requested] = args
    if (!name) throw new CliError('usage: fleet crash <service> [deployment-id] [--json]', EXIT.usage)
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const service = await findService(fleetId, name, typeof flags.project === 'string' ? flags.project : undefined)

    let deploymentId = requested
    if (requested && requested.length < 36) {
      // Every other command prints the first eight characters, so accept them.
      const { body } = await request<{ deployments: Array<{ id: string }> }>('GET', `/services/${service.id}/deployments`)
      const matches = body.deployments.filter((d) => d.id.startsWith(requested.toLowerCase()))
      if (matches.length !== 1) {
        throw new CliError(
          matches.length ? `"${requested}" matches more than one deployment.` : `No recent deployment of ${service.name} starts with "${requested}".`,
          EXIT.usage
        )
      }
      deploymentId = matches[0]!.id
    }

    const query = deploymentId ? `?deployment=${encodeURIComponent(deploymentId)}` : ''
    const { body } = await request<{ service: string; crash: Crash | null }>('GET', `/services/${service.id}/crash${query}`)
    if (flags.json) return console.log(JSON.stringify(body, null, 2))
    if (!body.crash) {
      console.log(`No crash recorded for ${service.name}${deploymentId ? ` deployment ${deploymentId.slice(0, 8)}` : ''}.`)
      console.log(c.dim('  Reports are kept for 30 days and need an agent that supports them.'))
      console.log(hint(`fleet logs ${service.name} --previous`))
      return
    }
    console.log(renderCrash(service.name, body.crash))
  },
}
