import { request, requireFleet, CliError, EXIT } from '../api.js'
import { c, cursor, glyphs, relativeTime, statusBadge, table } from '../render.js'
import { statusCommand } from './status.js'
import type { Flags } from '../args.js'

export type WatchNode = {
  id: string
  name: string
  platform?: string | null
  arch: string
  status: string
  live: boolean
  canBuild?: boolean
  telemetry?: { cpuPct?: number; ramUsedMb?: number } | null
}

export type WatchService = {
  id: string
  name: string
  current?: { nodeName: string | null; status: string } | null
  last?: { status: string; failureReason: string | null; startedAt: string; nodeName: string | null } | null
  recentFailures?: number
}

export type WatchEvent = {
  at: string
  service: string
  reason: string
  from: string | null
  to: string | null
}

export type WatchSnapshot = {
  fleetName: string
  nodes: WatchNode[]
  services: WatchService[]
  events: WatchEvent[]
  fetchedAt: string
}

export function renderWatch(snap: WatchSnapshot): string {
  const onlineCount = snap.nodes.filter((n) => n.live).length
  const runningCount = snap.services.filter((s) => s.current?.status === 'running').length
  const deployingCount = snap.services.filter((s) =>
    ['queued', 'building', 'pushing', 'scheduling', 'deploying'].includes(s.current?.status ?? s.last?.status ?? '')
  ).length

  const lines: string[] = []
  lines.push(
    `${c.bold(`Fleet watch · ${snap.fleetName}`)}  ${c.dim(`nodes ${onlineCount}/${snap.nodes.length} · running ${runningCount}/${snap.services.length}`)}${deployingCount ? ` · ${c.cyan(`${deployingCount} deploying`)}` : ''}`
  )
  lines.push('')

  if (snap.nodes.length) {
    lines.push(c.dim('Nodes'))
    lines.push(
      table(
        ['node', 'platform', 'role', 'cpu', 'status'],
        snap.nodes.map((n) => [
          `${n.live ? c.green(glyphs.online) : c.red(glyphs.fail)} ${n.name}`,
          n.platform || `linux/${n.arch}`,
          n.canBuild ? 'builder' : 'worker',
          n.live && typeof n.telemetry?.cpuPct === 'number' ? `${Math.round(n.telemetry.cpuPct)}%` : '—',
          statusBadge(!n.live ? 'offline' : n.status === 'cordoned' ? 'cordoned' : 'online'),
        ])
      )
    )
    lines.push('')
  }

  if (snap.services.length) {
    lines.push(c.dim('Services'))
    lines.push(
      table(
        ['service', 'node', 'status', 'last deploy', 'failures'],
        snap.services.map((s) => [
          s.name,
          s.current?.nodeName ?? s.last?.nodeName ?? c.dim('unplaced'),
          statusBadge(s.current?.status ?? s.last?.status ?? 'not deployed'),
          s.last?.startedAt ? relativeTime(s.last.startedAt) : 'never',
          String(s.recentFailures ?? 0),
        ])
      )
    )
    lines.push('')
  }

  if (snap.events.length) {
    lines.push(c.dim('Recent activity'))
    for (const ev of snap.events.slice(0, 5)) {
      const route = ev.from || ev.to ? ` ${ev.from ?? '—'} → ${ev.to ?? '—'}` : ''
      lines.push(`  ${c.dim(relativeTime(ev.at).padEnd(9))} ${ev.service} ${c.dim(ev.reason.replaceAll('_', ' '))}${c.dim(route)}`)
    }
    lines.push('')
  }

  lines.push(c.dim(`Updated ${new Date(snap.fetchedAt).toLocaleTimeString()} · refreshing every 2s · Ctrl+C to exit`))
  return lines.join('\n')
}

export const watchCommand = {
  async run(args: string[], flags: Flags) {
    if (flags.services && flags.json) {
      return statusCommand.run(args, flags)
    }
    if (flags.json) {
      throw new CliError('fleet watch does not support --json; use `fleet status --json` for snapshots.', EXIT.usage)
    }
    if (!process.stdout.isTTY) {
      throw new CliError('fleet watch needs an interactive terminal; use `fleet status` in scripts.', EXIT.usage)
    }
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    let stopping = false
    let timer: NodeJS.Timeout | undefined
    let wake: (() => void) | null = null
    const onInterrupt = () => {
      stopping = true
      wake?.()
      process.stdout.write(cursor.show())
    }
    process.on('SIGINT', onInterrupt)
    process.stdout.write(cursor.hide())
    try {
      while (!stopping) {
        const [fleetRes, nodesRes, servicesRes, eventsRes] = await Promise.all([
          request<{ fleet: { name: string } }>('GET', `/fleets/${fleetId}`),
          request<{ nodes: WatchNode[] }>('GET', `/fleets/${fleetId}/nodes`),
          request<{ services: WatchService[] }>('GET', `/fleets/${fleetId}/services`),
          request<{ events: WatchEvent[] }>('GET', `/fleets/${fleetId}/events?limit=5`),
        ])
        const output = renderWatch({
          fleetName: fleetRes.body.fleet.name,
          nodes: nodesRes.body.nodes,
          services: servicesRes.body.services,
          events: eventsRes.body.events,
          fetchedAt: new Date().toISOString(),
        })
        process.stdout.write(`\x1b[H\x1b[0J${output}\n`)
        if (stopping) break
        await new Promise<void>((resolve) => {
          timer = setTimeout(() => { wake = null; resolve() }, 2_000)
          wake = () => { if (timer) clearTimeout(timer); wake = null; resolve() }
        })
      }
    } finally {
      if (timer) clearTimeout(timer)
      process.removeListener('SIGINT', onInterrupt)
      process.stdout.write(cursor.show())
    }
  },
}
