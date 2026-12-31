import { request, requireFleet, CliError, EXIT } from '../api.js'
import { findService } from './services.js'
import { c, glyphs, relativeTime } from '../render.js'
import type { Flags } from '../args.js'

export type TimelineStage = {
  key: string
  label: string
  status: 'done' | 'active' | 'failed' | 'pending' | 'skipped'
  at: string | null
  detail: string | null
}

export type TimelineResponse = {
  deployment: {
    id: string
    status: string
    nodeName?: string | null
    startedAt: string
    finishedAt?: string | null
    warnings?: string[]
  }
  timeline: TimelineStage[]
}

const projectFlag = (flags: Flags): string | undefined =>
  typeof flags.project === 'string' ? flags.project : undefined

export function renderTimeline(serviceName: string, data: TimelineResponse): string {
  const lines: string[] = []
  const shortId = data.deployment.id.slice(0, 8)
  lines.push(`${c.bold(serviceName)} ${c.dim(`· ${shortId} · ${data.deployment.status}`)}`)
  if (data.deployment.nodeName) {
    lines.push(c.dim(`node: ${data.deployment.nodeName} · started ${relativeTime(data.deployment.startedAt)}`))
  }
  lines.push('')
  for (const stage of data.timeline) {
    const icon =
      stage.status === 'done'
        ? c.green(glyphs.online)
        : stage.status === 'failed'
          ? c.red(glyphs.fail)
          : stage.status === 'active'
            ? c.cyan(glyphs.info)
            : stage.status === 'skipped'
              ? c.dim('–')
              : c.dim('○')
    const label = stage.status === 'pending' || stage.status === 'skipped' ? c.dim(stage.label) : stage.label
    const detail = stage.detail ? `  ${c.dim(stage.detail)}` : ''
    const when = stage.at ? `  ${c.dim(relativeTime(stage.at))}` : ''
    lines.push(`  ${icon}  ${label.padEnd(20)}${detail}${when}`)
  }
  if (data.deployment.warnings?.length) {
    lines.push('')
    for (const w of data.deployment.warnings) {
      lines.push(`  ${glyphs.warn} ${c.yellow(w)}`)
    }
  }
  return lines.join('\n')
}

export const timelineCommand = {
  async run(args: string[], flags: Flags) {
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const [name, requestedId] = args
    if (!name) throw new CliError('usage: fleet timeline <service> [deployment-id] [--json]', EXIT.usage)
    const service = await findService(fleetId, name, projectFlag(flags))
    let deploymentId = requestedId
    if (!deploymentId) {
      const list = await request<{ deployments: Array<{ id: string }> }>('GET', `/services/${service.id}/deployments`)
      deploymentId = list.body.deployments[0]?.id
      if (!deploymentId) throw new CliError(`No deployments found for ${service.name}.`, EXIT.usage)
    }
    const { body } = await request<TimelineResponse>('GET', `/services/${service.id}/deployments/${deploymentId}`)
    if (flags.json) {
      console.log(JSON.stringify(body, null, 2))
      return
    }
    console.log(renderTimeline(service.name, body))
  },
}
