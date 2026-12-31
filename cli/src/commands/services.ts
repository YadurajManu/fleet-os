import { readFile, writeFile, access } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { parseDocument } from 'yaml'
import { request, streamRequest, requireFleet, CliError, EXIT } from '../api.js'
import { c, table, statusColour, statusBadge, terminalLink, keyValues, relativeTime, mb } from '../render.js'
import { task, glyph } from '../ui.js'
import { withLadder } from '../ladder.js'
import { canPrompt, confirm, select } from '../prompt.js'
import {
  DEPLOY_STEPS,
  phaseWalker,
} from '../progress.js'
import { planFromDiscovery, renderPlan, toAssistPlan, type AssistPlan } from '../deployment-plan.js'
import { requireRunning } from '../deploy-wait.js'
import { planFromManifest, projectNameFor } from '../plan.js'
import { uploadContext, humanBytes } from '../archive.js'
import { localPreview, printLocalPreview } from '../source-preview.js'
import { localSource } from '../source.js'
import type { Flags } from '../args.js'

type Service = {
  id: string
  name: string
  project: string
  repoUrl: string | null
  placementPolicy: string
  pinnedNodeId?: string | null
  requestRamMb: number
  persistentVolume: boolean
  hostname: string | null
  domain: string | null
  current: { nodeName: string | null; status: string; gitSha: string | null } | null
  last?: { status: string } | null
}

type PlacementPreview = {
  warnings?: string[]
  outcome: 'placed' | 'no_eligible_node'
  nodeName?: string
  candidates: Array<{ nodeName: string; score: number; breakdown: { headroom: number; reliability: number; load: number } }>
  rejected: Array<{ nodeName: string; code: string; detail: string }>
  summary?: string
}

const manifestPath = (given?: string) => given ?? 'fleet.yaml'

async function chooseManifestNodes(source: string, fleetId: string, flags: Flags): Promise<string> {
  if (flags.json || flags['dry-run'] || flags.plan) return source
  const doc = parseDocument(source)
  if (doc.errors.length) return source // The server reports YAML errors with their locations.
  const data = doc.toJS() as { databases?: Record<string, { node?: string }>; services?: Record<string, { node?: string; placement?: string }> } | null
  const entries = [
    ...Object.entries(data?.databases ?? {}).map(([name, body]) => ({ name, block: 'databases', body })),
    ...Object.entries(data?.services ?? {}).filter(([, body]) => body?.placement === 'pinned').map(([name, body]) => ({ name, block: 'services', body })),
  ]
  if (!entries.length) return source
  const { body: nodeBody } = await request<{ nodes: FleetNode[] }>('GET', `/fleets/${fleetId}/nodes`)
  const nodes = nodeBody.nodes
  if (canPrompt()) console.log(`\nAvailable nodes: ${nodes.map((n) => `${n.name} (${n.live ? 'online' : 'offline'}, ${n.arch ?? 'arch unknown'})`).join(' · ') || 'none'}`)
  const project = String(doc.get('project') ?? projectNameFor(process.cwd()))
  const { body: serviceBody } = await request<{ services: Service[] }>('GET', `/fleets/${fleetId}/services`)
  let changed = false
  for (const entry of entries) {
    const existing = serviceBody.services.find((s) => s.project === project && s.name === entry.name)
    const current = entry.body?.node
    const missing = !current || !nodes.some((n) => n.name === current)
    if (!missing && !flags['choose-node']) continue
    // A volume may still exist after a stopped or failed deployment. Never offer
    // a fresh pin as if that volume would follow it to another machine.
    if (existing?.persistentVolume && existing.last) {
      throw new CliError(`${entry.name} has deployment history. Its data may remain on its original node; restore that node or migrate/restore the volume before changing the pin.`, EXIT.usage)
    }
    if (!nodes.length) throw new CliError(`No nodes in this fleet. Pair one before placing ${entry.name}.`, EXIT.usage)
    if (!canPrompt()) throw new CliError(`Choose a node for ${entry.block}.${entry.name}.node in fleet.yaml before applying. Available: ${nodes.map((n) => n.name).join(', ')}.`, EXIT.usage)
    console.log(`\nPlacement for ${entry.name}${current ? ` · current pin ${current}` : ''}`)
    const picked = await select(`Node for ${entry.name}`, nodes.map((n) => ({
      label: n.name,
      value: n.name,
      hint: [n.live ? 'online' : 'offline', n.arch, n.ramMb ? mb(n.ramMb) + ' RAM' : undefined, freeDiskMb(n) !== undefined ? mb(freeDiskMb(n)!) + ' free disk' : undefined].filter(Boolean).join(' · '),
    })))
    if (picked !== current) {
      doc.setIn([entry.block, entry.name, 'node'], picked)
      changed = true
    }
  }
  if (!changed) return source
  const updated = doc.toString()
  const { body: check } = await request<{ valid: boolean; issues?: Array<{ path: string; message: string }> }>('POST', `/fleets/${fleetId}/services/validate`, { body: { manifest: updated } })
  if (!check.valid) throw new CliError(`Node choice was not saved: ${check.issues?.map((i) => `${i.path}: ${i.message}`).join('; ') ?? 'manifest is invalid'}`, EXIT.usage)
  return updated
}

async function readManifest(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    throw new CliError(`No ${path} here. Run \`fleet init\` to scaffold one.`, EXIT.usage)
  }
}

export const validateCommand = {
  async run(args: string[], flags: Flags) {
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const manifest = await readManifest(manifestPath(args[0]))

    const body = await task(`checking ${manifestPath(args[0])}`, async () =>
      (
        await request<{
          valid: boolean
          services?: Array<{ name: string; placement: string; ramMb: number }>
          warnings?: string[]
          issues?: Array<{ path: string; message: string }>
        }>('POST', `/fleets/${fleetId}/services/validate`, { body: { manifest } })
      ).body
    )

    if (flags.json) return console.log(JSON.stringify(body, null, 2))

    if (!body.valid) {
      console.error(c.red(`${body.issues!.length} problem(s) in ${manifestPath(args[0])}:\n`))
      for (const issue of body.issues!) console.error(`  ${c.bold(issue.path)}\n    ${issue.message}`)
      process.exit(EXIT.usage)
    }

    console.log(c.green('valid') + `  ${body.services!.length} service(s)`)
    console.log(
      table(
        ['service', 'placement', 'ram'],
        body.services!.map((s) => [s.name, s.placement, mb(s.ramMb)])
      )
    )
    for (const w of body.warnings ?? []) console.log(`\n${c.yellow('warning')}  ${w}`)
  },
}

export const applyCommand = {
  async run(args: string[], flags: Flags) {
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const original = await readManifest(manifestPath(args[0]))
    let manifest = original
    if (!flags['dry-run'] && !flags.plan) manifest = await chooseManifestNodes(manifest, fleetId, flags)

    // --dry-run used to be accepted and ignored, so `fleet apply --dry-run`
    // applied. `fleet init` prints that exact command as the safe way to check
    // its output, which made the one command the tool recommends for looking
    // before you leap the command that leapt. The control plane has always had
    // an endpoint for this, labelled "validate without touching anything"; the
    // CLI simply never called it.
    if (flags['dry-run'] || flags.plan) {
      const { body } = await request<{
        valid: boolean
        fleet?: string
        services?: Array<{ name: string; placement: string; ramMb: number; arch: string[] }>
        warnings?: string[]
        // {path, message} — both the parser and the node check report this
        // shape. Rendered as strings it printed "[object Object]", which is
        // the least useful thing a validator can say.
        issues?: Array<{ path?: string; message?: string } | string>
      }>('POST', `/fleets/${fleetId}/services/validate`, { body: { manifest } })

      if (flags.json) return console.log(JSON.stringify(body, null, 2))

      if (!body.valid) {
        for (const issue of body.issues ?? []) {
          const text =
            typeof issue === 'string'
              ? issue
              : [issue.path, issue.message].filter(Boolean).join(': ')
          console.log(`${glyph.fail} ${c.red('invalid')}  ${text}`)
        }
        throw new CliError('The manifest was not applied.', EXIT.usage)
      }

      console.log(`${glyph.ok} ${c.green('valid')}  fleet ${c.bold(body.fleet ?? '?')}`)
      for (const svc of body.services ?? []) {
        // arch is empty when the manifest does not constrain it, which is the
        // common case; printing a trailing separator for nothing reads like a
        // value failed to load.
        const facts = [svc.placement, `${svc.ramMb}Mi`, svc.arch?.join(', ')].filter(Boolean)
        console.log(`  ${c.bold(svc.name)}  ${c.dim(facts.join(' · '))}`)
      }
      for (const w of body.warnings ?? []) {
        console.log(`${glyph.warn} ${c.yellow('warning')}  ${w}`)
      }
      return console.log(c.dim('\nnothing was changed. Drop --dry-run to apply.'))
    }

    const body = await task(
      `applying ${manifestPath(args[0])}`,
      async () =>
        (
          await request<{
            project: string
            created: string[]
            updated: string[]
            restoredPins?: string[]
            orphaned: string[]
            warnings: string[]
          }>('POST', `/fleets/${fleetId}/services`, {
            body: { manifest, project: projectNameFor(process.cwd()) },
          })
        ).body,
      {
        done: (b) =>
          b.created.length || b.updated.length
            ? `applied ${b.created.length + b.updated.length} service(s) to project ${b.project}`
            : `no changes in project ${b.project}`,
      }
    )

    if (manifest !== original) {
      await writeFile(manifestPath(args[0]), manifest)
      if (!flags.json) console.log(`${glyph.ok} ${c.green('saved')}  node choices in ${manifestPath(args[0])}`)
    }

    if (flags.json) return console.log(JSON.stringify(body, null, 2))

    if (body.created.length) console.log(`${glyph.ok} ${c.green('created')}  ${body.created.join(', ')}`)
    if (body.updated.length) console.log(`${glyph.ok} ${c.cyan('updated')}  ${body.updated.join(', ')}`)
    for (const pin of body.restoredPins ?? []) console.log(`${glyph.ok} ${c.green('pin restored')}  ${pin}`)
    for (const w of body.warnings) console.log(`${glyph.warn} ${c.yellow('warning')}  ${w}`)
    if (body.created.length) console.log(c.dim(`\nnext: fleet deploy ${body.created[0]}`))
  },
}

export const servicesCommand = {
  async run(args: string[], flags: Flags) {
    // `fleet services rm <name>` is the same action as `fleet rm <name>`;
    // both spellings exist because one reads as a subcommand of the noun and
    // the other as the short form an operator reaches for under pressure.
    if (args[0] === 'rm' || args[0] === 'remove' || args[0] === 'delete') {
      return removeServiceCommand.run(args.slice(1), flags)
    }

    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const { body } = await request<{ services: Service[] }>('GET', `/fleets/${fleetId}/services`)

    if (flags.json) return console.log(JSON.stringify(body.services, null, 2))
    if (!body.services.length) return console.log('No services. Run `fleet apply` with a fleet.yaml.')

    // Grouped by project. A fleet.yaml describes a stack, and listing its
    // services flat among somebody else's is how four related things came to
    // look like four unrelated ones.
    const byProject = new Map<string, Service[]>()
    for (const s of body.services) {
      const key = s.project || 'default'
      const group = byProject.get(key) ?? []
      group.push(s)
      byProject.set(key, group)
    }

    for (const [project, group] of [...byProject].sort((a, b) => a[0].localeCompare(b[0]))) {
      const running = group.filter((s) => s.current?.status === 'running').length
      const ram = group.reduce((sum, s) => sum + s.requestRamMb, 0)
      console.log(
        `\n${c.bold(project)}  ${c.dim(`${running}/${group.length} running · ${mb(ram)}`)}`
      )
      console.log(
        table(
          ['service', 'url', 'placement', 'node', 'sha', 'status'],
          group.map((s) => [
            s.name + (s.persistentVolume ? c.dim(' ⛁') : ''),
            (s.domain ?? s.hostname) ? terminalLink(s.domain ?? s.hostname!, /^https?:\/\//.test(s.domain ?? s.hostname!) ? (s.domain ?? s.hostname!) : `https://${s.domain ?? s.hostname}`) : c.dim('—'),
            s.placementPolicy,
            s.current?.nodeName ?? c.dim('—'),
            s.current?.gitSha?.slice(0, 7) ?? c.dim('—'),
            statusBadge(s.current?.status ?? 'not deployed'),
          ]),
          { priorities: [0, 6, 5, 3, 4, 0] }
        )
      )
    }
  },
}

/**
 * The service a name refers to, in a fleet where a name is no longer unique.
 *
 * Services are identified by (fleet, project, name), so two projects may both
 * have a "backend". This used to take the first match, which meant a command
 * could act on another project's service without saying so — the same class of
 * mistake as the apply that silently took one over.
 *
 * Resolved in the order the operator's intent is clearest:
 *
 *   --project        an explicit answer, and an error if it does not match
 *   the directory    the project a manifest here would apply as, which is how
 *                    the service got its project in the first place
 *   otherwise        refuse, and list the projects to choose between
 *
 * An id always wins: it identifies a row on its own and needs no project.
 */
/** `--project`, when the operator gave one. */
const projectFlag = (flags: Flags): string | undefined =>
  typeof flags.project === 'string' ? flags.project : undefined

export async function findService(fleetId: string, name: string, project?: string): Promise<Service> {
  const { body } = await request<{ services: Service[] }>('GET', `/fleets/${fleetId}/services`)

  const byId = body.services.find((s) => s.id === name)
  if (byId) return byId

  const matches = body.services.filter((s) => s.name === name)
  if (!matches.length) {
    throw new CliError(
      `No service called "${name}". Known: ${body.services.map((s) => s.name).join(', ') || 'none'}`,
      EXIT.usage
    )
  }
  if (matches.length === 1) return matches[0]!

  if (project) {
    const scoped = matches.find((s) => s.project === project)
    if (scoped) return scoped
    throw new CliError(
      `No service called "${name}" in project "${project}". ` +
        `It exists in: ${matches.map((s) => s.project).join(', ')}.`,
      EXIT.usage
    )
  }

  // The project this directory would apply as. Not a guess: it is the same
  // value `fleet apply` uses, so it names the service this directory owns.
  const here = projectNameFor(process.cwd())
  const local = matches.find((s) => s.project === here)
  if (local) return local

  throw new CliError(
    `"${name}" exists in more than one project: ${matches.map((s) => s.project).join(', ')}. ` +
      `Say which with --project <name>.`,
    EXIT.usage
  )
}

async function deployPlan(fleetId: string, service: Service): Promise<PlacementPreview> {
  return (await request<{ decision: PlacementPreview }>('GET', `/services/${service.id}/placement-preview`)).body.decision
}

function printPlan(service: Service, plan: PlacementPreview, gitSha?: string, requestedNode?: string, localBuild = false) {
  console.log(`\n${c.bold(`Plan for ${service.name}`)}`)
  for (const warning of plan.warnings ?? []) console.log(`${glyph.warn} ${c.yellow('warning')} ${warning}`)
  if (plan.outcome !== 'placed' || !plan.nodeName) {
    console.log(`${c.red('  placement')}    ${plan.summary ?? 'No eligible node'}`)
    for (const rejected of plan.rejected) console.log(`  ${c.dim(rejected.nodeName.padEnd(12))} ${rejected.detail}`)
    return false
  }
  const winner = requestedNode ? plan.candidates.find((n) => n.nodeName === requestedNode) : plan.candidates[0]
  if (requestedNode && !winner) {
    const rejection = plan.rejected.find((n) => n.nodeName === requestedNode)
    console.log(`${c.red('  placement')}    ${rejection?.detail ?? `No eligible node named ${requestedNode}`}`)
    return false
  }
  const source = localBuild ? 'local snapshot · current directory' : service.repoUrl
    ? `${service.repoUrl}${gitSha ? ` · ${gitSha.slice(0, 12)}` : ''}`
    : gitSha ? gitSha.slice(0, 12) : 'service definition'
  const target = requestedNode ?? plan.nodeName
  const reason = winner
    ? `${requestedNode ? 'selected eligible node' : 'highest eligible score'} (${winner.score.toFixed(3)}; headroom ${winner.breakdown.headroom.toFixed(2)}, load ${winner.breakdown.load.toFixed(2)})`
    : 'eligible for this service'
  const url = service.domain ?? service.hostname ?? 'assigned after scheduling'
  console.log(`  ${c.dim('source'.padEnd(12))} ${source}`)
  console.log(`  ${c.dim('target'.padEnd(12))} ${c.signal(target)}`)
  console.log(`  ${c.dim('reason'.padEnd(12))} ${reason}`)
  console.log(`  ${c.dim('URL'.padEnd(12))} ${url.startsWith('http') ? url : `https://${url}`}`)
  return true
}

async function confirmDeploy(): Promise<boolean> {
  if (!process.stdin.isTTY) return true
  const { createInterface } = await import('node:readline/promises')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question('  Continue? [y/N] ')).trim().toLowerCase() === 'y'
  } finally {
    rl.close()
  }
}

/**
 * The deploy request returns once the image exists and a node has been chosen.
 * The container starting is the agent's job and happens afterwards, so the CLI
 * follows it to conclusion rather than reporting "scheduled" and leaving the
 * operator to guess.
 */
async function waitUntilRunning(fleetId: string, name: string, project?: string) {
  const service = await findService(fleetId, name, project)
  await task(
    `waiting for ${c.bold(name)} to come up`,
    async (s) => {
      s.hints([
        'the agent picks up desired state on its next poll',
        "a cold image pull takes as long as the node's uplink does",
        'this clears once the agent reports the container running',
      ])
      // The shared waiter, on the shared deadline. This used to be its own
      // loop with its own three-minute deadline, which failed a deploy that
      // reported running three seconds later.
      await requireRunning(fleetId, service.id, name, {
        onPoll: (status, elapsedMs) => {
          if (!status) return
          s.update(`${c.bold(name)} · ${status} · ${Math.round(elapsedMs / 1000)}s`)
        },
      })
    },
    { done: () => 'running' }
  )
}

/**
 * The build context a service declares, if any, read from the local manifest.
 *
 * Absent when there is no fleet.yaml here — deploying from outside the
 * repository is legitimate for a prebuilt `image:` service, and should not
 * become an error about a file the operator never needed.
 */
async function buildContextFor(
  serviceName: string,
  manifestPath?: string,
  baseDir?: string
): Promise<{ path: string; dockerfile?: string } | undefined> {
  try {
    const file = manifestPath ?? (baseDir ? join(baseDir, 'fleet.yaml') : 'fleet.yaml')
    const source = await readFile(file, 'utf8')
    const planned = planFromManifest(source).find((s) => s.name === serviceName)
    if (!planned?.build) return undefined
    const dir = baseDir ?? (manifestPath ? dirname(manifestPath) : process.cwd())
    return { path: join(dir, planned.build), dockerfile: planned.dockerfile }
  } catch {
    return undefined
  }
}

/** Resume watching an immutable deployment; this path never creates or uploads anything. */
async function attachDeployment(args: string[], flags: Flags): Promise<void> {
  const name = args[0]
  if (!name) throw new CliError('usage: fleet deploy attach <service> [--deploy <deployment-id>]', EXIT.usage)
  const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
  const service = await findService(fleetId, name, projectFlag(flags))
  let id = typeof flags.deploy === 'string' ? flags.deploy : undefined
  if (!id) {
    const { body } = await request<{ deployments: Array<{ id: string }> }>('GET', `/services/${service.id}/deployments`)
    id = body.deployments[0]?.id
  }
  if (!id) throw new CliError(`No deployment for "${name}" to attach to.`, EXIT.usage)
  const deploymentId = id
  const endpoint = `/services/${service.id}/deployments/${deploymentId}`
  await request('GET', endpoint)
  await withLadder(DEPLOY_STEPS, async ladder => {
    const walker = phaseWalker(ladder)
    await requireRunning(fleetId, service.id, name, { deploymentId, onProgress: p => walker.apply(p) })
    walker.finish('running')
  }, { mark: false, title: `following ${name} · ${deploymentId}`, onCancel: `Stopped watching. Resume with fleet deploy attach ${name} --deploy ${deploymentId}` })
  if (flags.json) console.log(JSON.stringify((await request('GET', endpoint)).body, null, 2))
  else console.log(`${glyph.ok} ${name} deployment ${deploymentId} is running`)
}

export const deployCommand = {
  async run(args: string[], flags: Flags) {
    if (args[0] === 'attach') return attachDeployment(args.slice(1), flags)
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const [name] = args
    if (!name) throw new CliError('usage: fleet deploy <service> [--sha <git-sha>] [--no-wait] [--dir <path>]', EXIT.usage)

    const service = await findService(fleetId, name, projectFlag(flags))
    const gitSha = typeof flags.sha === 'string' ? flags.sha : undefined
    const baseDir = typeof flags.dir === 'string' ? flags.dir : undefined
    const manifestFile = typeof flags.file === 'string' ? flags.file : typeof flags.manifest === 'string' ? flags.manifest : undefined
    const build = await buildContextFor(service.name, manifestFile, baseDir)
    const buildPath = build?.path

    const plan = await task('checking deployment plan', async () => deployPlan(fleetId, service))
    const viable = plan.outcome === 'placed' && Boolean(plan.nodeName)
    let requestedNode = typeof flags.node === 'string' ? flags.node : undefined
    if (flags['choose-node'] && !flags.plan && !flags['dry-run'] && !flags.json) {
      if (service.placementPolicy === 'pinned') {
        console.log(c.dim('This service is pinned. Change its manifest pin only after checking where its data lives.'))
      } else if (viable && plan.candidates.length > 1) {
        if (!canPrompt()) throw new CliError('Use --node <name> when deploying without a terminal.', EXIT.usage)
        requestedNode = await select(`Node for ${service.name}`, plan.candidates.map((n) => ({ label: n.nodeName, value: n.nodeName, hint: `eligible · score ${n.score.toFixed(2)}` })))
      }
    }
    const selectedViable = !requestedNode || plan.candidates.some((n) => n.nodeName === requestedNode)
    if (!flags.json) printPlan(service, plan, gitSha, requestedNode, Boolean(buildPath))
    if (flags.json && (flags.plan || flags['dry-run'])) {
      console.log(JSON.stringify({ service: service.name, gitSha: gitSha ?? null, plan }, null, 2))
      return
    }
    if (!viable || !selectedViable) {
      if (flags.json) console.log(JSON.stringify({ service: service.name, gitSha: gitSha ?? null, plan }, null, 2))
      process.exitCode = EXIT.noEligibleNode
      return
    }
    if (flags.plan || flags['dry-run']) return
    const preview = buildPath
      ? await task(`checking local source for ${c.bold(service.name)}`, () => localPreview(service.id, buildPath, manifestFile ?? join(baseDir ?? process.cwd(), 'fleet.yaml'), build?.dockerfile))
      : null
    if (preview && !flags.json) printLocalPreview(service.name, buildPath!, preview)
    if (!flags.yes && !flags.y && !(await confirmDeploy())) {
      console.log(c.dim('Deployment cancelled. Re-run with --yes to skip confirmation.'))
      return
    }

    // A service that builds from source needs its directory sent, or the
    // control plane has nothing to build and says the context does not exist.
    let contextId: string | undefined
    if (buildPath) {
      const uploaded = await task(
        `packaging ${c.bold(service.name)}`,
        async () => uploadContext(service.id, buildPath, preview?.archive),
        { done: (r) => `uploaded ${humanBytes(r.bytes)} of build context` }
      )
      contextId = uploaded.contextId
    }

    const body = await withLadder(
      DEPLOY_STEPS,
      async (ladder) => {
        const walker = phaseWalker(ladder)
        {
          const result = (
            await request<{
              deployment: { id: string }
              placedOn: { name: string }
              score: number
              url: string | null
              warnings: string[]
            }>('POST', `/services/${service.id}/deploy`, {
              body: {
                gitSha,
                contextId,
                ...(preview?.manifestHash ? { manifestHash: preview.manifestHash } : {}),
                ...(typeof flags.message === 'string' ? { sourceNote: flags.message } : {}),
                // Was in KNOWN_FLAGS and read by nothing, so `--node` was
                // accepted and ignored and the scheduler picked whatever
                // scored highest.
                ...(requestedNode ? { node: requestedNode } : {}),
              },
            })
          ).body
          if (!flags['no-wait'] && !flags.json) {
            if (!result.deployment?.id) throw new CliError('The control plane did not return a deployment ID. Upgrade it before relying on deploy success.', EXIT.failure)
            await requireRunning(fleetId, service.id, service.name, {
              deploymentId: result.deployment.id,
              onProgress: p => walker.apply(p),
            })
            walker.finish(`running on ${result.placedOn.name}`)
          } else ladder.note('Deployment accepted; readiness has not been verified.')
          return result
        }
      },
      {
        mark: false,
        title: `deploying ${service.name}${gitSha ? ` at ${gitSha.slice(0, 7)}` : ''}`,
        onCancel: `deploy is still running; resume with fleet deploy attach ${service.name}`,
      }
    )

    if (flags.json) return console.log(JSON.stringify(body, null, 2))

    for (const w of body.warnings ?? []) console.log(`${glyph.warn} ${c.yellow('warning')}  ${w}`)
    if (body.url) console.log(`${glyph.info} ${c.cyan(body.url)}`)

    if (!flags['no-wait']) console.log(`${glyph.ok} ${service.name} deployed\nView logs: fleet logs ${service.name}`)
  },
}

export const changesCommand = {
  async run(args: string[], flags: Flags) {
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const [name] = args
    if (!name) throw new CliError('usage: fleet changes <service> [--dir <path>]', EXIT.usage)
    const service = await findService(fleetId, name, projectFlag(flags))
    const baseDir = typeof flags.dir === 'string' ? flags.dir : undefined
    const manifestFile = typeof flags.file === 'string' ? flags.file : undefined
    const build = await buildContextFor(service.name, manifestFile, baseDir)
    const buildPath = build?.path
    if (!buildPath) throw new CliError(`No local build context for ${service.name} in fleet.yaml. Run this from the project directory.`, EXIT.usage)
    const preview = await localPreview(service.id, buildPath, manifestFile ?? join(baseDir ?? process.cwd(), 'fleet.yaml'), build?.dockerfile)
    if (flags.json) console.log(JSON.stringify({ snapshot: preview.snapshot, diff: preview.diff, previous: preview.previous?.id ?? null, bytes: preview.archive.length }, null, 2))
    else {
      printLocalPreview(service.name, buildPath, preview)
      console.log('\nNo files uploaded.')
    }
  },
}

export const whereCommand = {
  async run(args: string[], flags: Flags) {
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const [name] = args
    if (!name) throw new CliError('usage: fleet where <service>', EXIT.usage)

    const service = await findService(fleetId, name, projectFlag(flags))
    const { body } = await request<{ decision: any }>('GET', `/services/${service.id}/placement-preview`)
    const d = body.decision

    if (flags.json) return console.log(JSON.stringify(d, null, 2))

    if (d.outcome !== 'placed') {
      console.log(c.red('no eligible node'))
      console.log(`  ${d.summary}\n`)
      console.log(
        table(
          ['node', 'why not'],
          d.rejected.map((r: any) => [r.nodeName, `${c.dim(r.code)}  ${r.detail}`])
        )
      )
      process.exit(EXIT.noEligibleNode)
    }

    console.log(`${c.green('would place on')} ${c.bold(d.nodeName)}\n`)
    console.log(
      table(
        ['node', 'score', 'headroom', 'reliability', 'load', 'free'],
        d.candidates.map((cand: any) => [
          cand.nodeName,
          cand.score.toFixed(4),
          cand.breakdown.headroom.toFixed(3),
          cand.breakdown.reliability.toFixed(2),
          cand.breakdown.load.toFixed(2),
          mb(cand.freeRamMb),
        ])
      )
    )
    if (d.rejected.length) {
      console.log(`\n${c.dim('not eligible:')}`)
      for (const r of d.rejected) console.log(`  ${r.nodeName}  ${c.dim(r.code)}  ${r.detail}`)
    }
  },
}

export const rescheduleCommand = {
  async run(args: string[], flags: Flags) {
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const [name] = args
    if (!name) throw new CliError('usage: fleet reschedule <service>', EXIT.usage)

    const service = await findService(fleetId, name, projectFlag(flags))
    const { body } = await request<{ movedTo: { name: string }; score: number }>(
      'POST',
      `/services/${service.id}/reschedule`
    )
    console.log(`${c.green('moved')} ${service.name} → ${c.bold(body.movedTo.name)}`)
  },
}

/**
 * A building row, with what the builder is actually doing.
 *
 * Every field here has been travelling from buildx through Redis to the API for
 * a while and stopping there, so this shows what already exists rather than
 * measuring anything new. Emulation is called out because it is the usual
 * answer to "why is this taking twenty minutes".
 */
function buildStatus(
  status: string,
  progress: {
    step?: number
    ofSteps?: number
    platform?: string
    builder?: string
    emulated?: boolean
  }
): string {
  const parts = [statusColour(status)]
  if (progress.step && progress.ofSteps) parts.push(c.dim(`${progress.step}/${progress.ofSteps}`))
  if (progress.platform) parts.push(c.dim(progress.platform))
  if (progress.emulated) parts.push(c.yellow('emulated'))
  return parts.join(' ')
}

export const deploymentsCommand = {
  async run(args: string[], flags: Flags) {
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const [name] = args
    if (!name) throw new CliError('usage: fleet deployments <service>', EXIT.usage)

    const service = await findService(fleetId, name, projectFlag(flags))
    const { body } = await request<{
      deployments: Array<{
        id: string
        gitSha: string | null
        buildContext?: { snapshot?: { fingerprint: string; note?: string; changes?: { added: number; modified: number; removed: number } } } | null
        imageTags?: string[] | null
        status: string
        nodeName: string | null
        nodePlatform?: string | null
        startedAt: string
        failureReason: string | null
        /** Present only on a row that is still building. */
        progress?: {
          detail?: string
          step?: number
          ofSteps?: number
          platform?: string
          builder?: string
          emulated?: boolean
        }
      }>
    }>('GET', `/services/${service.id}/deployments`)

    if (flags.json) return console.log(JSON.stringify(body.deployments, null, 2))
    console.log(
      table(
        ['when', 'source', 'node', 'status', 'note'],
        body.deployments.map((d) => [
          relativeTime(d.startedAt),
          d.buildContext?.snapshot ? `Local snapshot ${d.buildContext.snapshot.fingerprint.slice(0, 7)}` : d.gitSha ? `Git ${d.gitSha.slice(0, 7)}` : c.dim('image/legacy'),
          `${d.nodeName ?? '—'}${d.nodePlatform ? ` · ${d.nodePlatform}` : ''}`,
          // "building" alone reads as stuck. The step counter is what tells a
          // reader the difference between a slow build and a hung one.
          d.progress ? buildStatus(d.status, d.progress) : statusColour(d.status),
          d.failureReason ?? [
            d.buildContext?.snapshot?.changes
              ? `${Object.entries(d.buildContext.snapshot.changes).filter(([, n]) => n > 0).map(([kind, n]) => `${n} ${kind}`).join(', ') || 'no file changes'}`
              : '',
            d.buildContext?.snapshot?.note ?? (d.progress?.detail ? c.dim(d.progress.detail) : ''),
          ].filter(Boolean).join(' · '),
        ])
      )
    )
    for (const d of body.deployments) {
      const digest = d.imageTags?.find((tag) => tag.includes('@sha256:'))
      if (digest) console.log(`  ${d.id.slice(0, 8)}  ${digest}`)
    }
  },
}

export const restartCommand = {
  async run(args: string[], flags: Flags) {
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const [name] = args
    if (!name) throw new CliError('usage: fleet restart <service>', EXIT.usage)
    const service = await findService(fleetId, name, projectFlag(flags))
    const { body } = await request<{ deployment: { id: string } }>('POST', `/services/${service.id}/restart`, { body: {} })
    if (flags.json) return console.log(JSON.stringify(body, null, 2))
    console.log(`${glyph.ok} ${c.green('restart scheduled')}  ${service.name} ${c.dim(body.deployment.id.slice(0, 8))}`)
    if (!flags['no-wait']) await waitUntilRunning(fleetId, service.name, service.project)
  },
}

export const rollbackCommand = {
  async run(args: string[], flags: Flags) {
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const [name, deploymentId] = args
    if (!name) throw new CliError('usage: fleet rollback <service> [deployment-id]', EXIT.usage)
    const service = await findService(fleetId, name, projectFlag(flags))
    if (!flags.yes && !flags.y && !(await confirmDeploy())) { console.log(c.dim('Rollback cancelled.')); return }
    const { body } = await request<{ rolledBackTo: string }>('POST', `/services/${service.id}/rollback`, { body: deploymentId ? { deploymentId } : {} })
    if (flags.json) return console.log(JSON.stringify(body, null, 2))
    console.log(`${glyph.ok} ${c.green('rollback scheduled')}  ${service.name} ← ${c.dim(body.rolledBackTo.slice(0, 8))}`)
    if (!flags['no-wait']) await waitUntilRunning(fleetId, service.name, service.project)
  },
}

export const logsCommand = {
  async run(args: string[], flags: Flags) {
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const [name] = args
    if (!name) throw new CliError('usage: fleet logs <service> [--follow] [--previous] [--deployment <id>] [--since 1h]', EXIT.usage)
    const previousFlag = flags.previous === true || flags.p === true
    const deploymentFlag = typeof flags.deployment === 'string' ? flags.deployment : undefined
    if ((flags.follow || flags.f) && (previousFlag || deploymentFlag)) {
      throw new CliError('--follow cannot be combined with --previous or --deployment.', EXIT.usage)
    }
    const service = await findService(fleetId, name, projectFlag(flags))
    if (flags.follow || flags.f) {
      await streamRequest<{ text: string }, void>('GET', `/services/${service.id}/logs/stream`, {
        onMessage: (entry) => {
          if (typeof entry.text === 'string') process.stdout.write(entry.text + (entry.text.endsWith('\n') ? '' : '\n'))
        },
      })
      return
    }
    if (flags.since) console.error(c.dim('note: agent log tails are live snapshots; --since is limited to the current retained tail.'))
    const params = new URLSearchParams()
    if (previousFlag) params.set('previous', 'true')
    if (deploymentFlag) params.set('deployment', deploymentFlag)
    const qs = params.toString() ? `?${params.toString()}` : ''
    let previous = ''
    const render = async () => {
      const { body } = await request<{
        lines: string[]
        node: { name: string } | null
        deploymentId?: string | null
        status?: string | null
        source?: string
        diagnostic: string | null
      }>('GET', `/services/${service.id}/logs${qs}`)
      if (flags.json) {
        console.log(JSON.stringify(body, null, 2))
        return
      }
      const next = body.lines.join('\n')
      if (body.diagnostic) console.log(c.dim(body.diagnostic))
      if (!next) return
      const output = next.startsWith(previous) ? next.slice(previous.length) : next
      if (output) process.stdout.write(output + (output.endsWith('\n') ? '' : '\n'))
      previous = next
    }
    await render()

  },
}

/**
 * The node to pin a database to, when there is only one it could be.
 *
 * A database has to name the node holding its data — that is the one decision
 * Fleet will not make for you, because moving a database moves its disk. But
 * on a fleet with a single node there is no decision to make, and writing
 * CHANGE_ME there meant `init` produced a manifest whose next command fails:
 *
 *     error  The manifest names nodes that are not in this fleet
 *       services.db.node: no node named "CHANGE_ME" in this fleet
 *
 * Best effort, and quiet about it. `init` otherwise needs no control plane at
 * all — it reads a directory — so a missing session, an unreachable server or
 * a fleet with several nodes all fall back to the placeholder rather than
 * turning a local command into one that requires the network.
 */
type FleetNode = {
  name: string
  status: string
  live?: boolean
  arch?: string
  /** FREE disk, which is what the scheduler places against. */
  diskMb?: number
  ramMb?: number
  telemetry?: { diskUsedMb?: number; diskTotalMb?: number | null; ramUsedMb?: number } | null
}

/**
 * The fleet's nodes, fetched once per process.
 *
 * `init` asks for a node for every database it found, and a repository with
 * Postgres and Redis asked twice for a list that cannot change between the two
 * questions.
 */
let nodeCache: FleetNode[] | null = null
async function fleetNodes(flags: Flags): Promise<FleetNode[]> {
  if (nodeCache) return nodeCache
  const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
  const { body } = await request<{ nodes: FleetNode[] }>('GET', `/fleets/${fleetId}/nodes`)
  nodeCache = body.nodes
  return nodeCache
}

/** Free disk in MB, from whichever pair of numbers the agent reported. */
function freeDiskMb(n: FleetNode): number | undefined {
  const used = n.telemetry?.diskUsedMb
  const total = n.telemetry?.diskTotalMb
  if (typeof used === 'number' && typeof total === 'number' && total > 0) return total - used
  // node.diskMb is free space already. Falling back to it rather than
  // inventing a capacity: an unavailable metric stays unavailable.
  return typeof n.diskMb === 'number' ? n.diskMb : undefined
}

/**
 * Which node should hold a database's data.
 *
 * This replaces a function that answered only when the fleet had exactly one
 * node and gave up otherwise — writing `node: CHANGE_ME` into a file whose very
 * next command then failed on it. A fleet with two nodes is the common case,
 * not the exceptional one, so "I cannot choose" was the usual answer.
 *
 * Ranked on what a database actually needs from a machine: it must be able to
 * hold the data, so free disk decides, and free RAM breaks ties. Metrics the
 * agent did not report are left out of the comparison rather than defaulted —
 * a node that reports no disk is not thereby a node with no disk.
 *
 * Returns undefined only when the fleet has no nodes at all, which is the one
 * case no amount of scoring can fix.
 */
export async function pickNodeForData(
  flags: Flags,
  what: string
): Promise<{ node: string; why: string } | undefined> {
  let nodes: FleetNode[]
  try {
    nodes = await fleetNodes(flags)
  } catch {
    return undefined
  }
  if (!nodes.length) return undefined

  // An explicit --node is the operator's decision and outranks any scoring.
  // It is still checked, because a typo silently ignored is how the wrong
  // machine ends up holding the data.
  const explicit = typeof flags.node === 'string' ? flags.node : undefined
  if (explicit) {
    const match = nodes.find((n) => n.name === explicit)
    if (!match) {
      throw new CliError(
        `No node called "${explicit}" in this fleet. Known: ${nodes.map((n) => n.name).join(', ')}.`,
        EXIT.usage
      )
    }
    return { node: match.name, why: 'you named it with --node' }
  }

  if (nodes.length === 1) {
    return { node: nodes[0]!.name, why: 'the only node in this fleet' }
  }

  // Offline is not disqualifying: a node that is down still holds its disk,
  // and pinning is about where the data lives. It is a tie-breaker, not a gate.
  const ranked = [...nodes].sort((a, b) => {
    const live = Number(b.live ?? false) - Number(a.live ?? false)
    if (live) return live
    const disk = (freeDiskMb(b) ?? -1) - (freeDiskMb(a) ?? -1)
    if (disk) return disk
    return (b.ramMb ?? 0) - (a.ramMb ?? 0)
  })

  const best = ranked[0]!
  const disk = freeDiskMb(best)
  const reasons = [
    disk !== undefined ? `${Math.round(disk / 1024)}GB free` : 'free disk not reported',
    best.live ? 'reporting' : 'not reporting',
  ]
  console.log(
    c.dim(`  · ${what} pinned to ${best.name} — ${reasons.join(', ')}; change it before applying if that is wrong`)
  )
  return { node: best.name, why: reasons.join(', ') }
}

/**
 * A second opinion on the draft, when --ai is given.
 *
 * Opt-in, because it sends a description of the repository to whatever
 * provider the control plane is configured with, and that should never be a
 * surprise. Never fatal: the draft is what `init` produced without it, so any
 * failure here leaves the user exactly where they would have been anyway.
 *
 * The changes are printed rather than applied silently. A manifest that
 * appeared with different ports and no explanation is worse than one with a
 * mistake in it -- at least the mistake is yours to find.
 */
async function reviewed(
  draft: string,
  flags: Flags,
  services: Array<{ name: string; dir: string }>,
  /**
   * What discovery already settled.
   *
   * Sent so the model is told the facts rather than left to read them back out
   * of the draft it is being asked to correct — a reviewer shown only YAML
   * treats every line as a proposal, including the ones deterministic code
   * already decided and will re-check afterwards regardless.
   */
  plan?: AssistPlan
): Promise<string> {
  const { repoMap } = await import('../repomap.js')
  const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)

  type Question = {
    id: string
    ask: string
    why: string
    options: Array<{ value: string; label: string }>
  }
  type Assist =
    | { status: 'ok'; manifest: string; notes: string[]; questions: Question[]; changed: boolean; model: string; usage: { used: number; limit: number } }
    | { status: 'disabled'; reason: string }
    | { status: 'rate_limited'; limit: number; resetsInSec: number }
    | { status: 'kept_draft'; reason: string }

  // The second pass is a different, smaller question.
  //
  // It used to resend the original draft and the whole repository map, which
  // on this project meant ~6,000 tokens seconds after the first call had spent
  // ~3,000 — straight through a per-minute budget, and the answer the user had
  // just given was discarded. Applying an answer needs the manifest it applies
  // to and the answer, not the evidence that produced it: the model has
  // already read the repository and written its conclusions down.
  const review = (
    base: string,
    map: string,
    answers?: Record<string, string>,
    parts?: Array<{ service: string; map: string }>
  ) =>
    task(
      answers ? 'applying your answers' : 'reading the repository for a second opinion',
      async () =>
        request<Assist>('POST', `/fleets/${fleetId}/manifest/assist`, {
          body: {
            draft: base,
            repoMap: map,
            ...(plan ? { plan } : {}),
            ...(answers ? { answers } : {}),
            ...(parts ? { parts } : {}),
          },
        }),
      {
        done: () => (answers ? 'done' : 'reviewed'),
        hints: [
          'the control plane is reading your repo structure',
          'matching services against known framework patterns',
          'checking port assignments and health check paths',
          'validating database connection strings',
        ],
      }
    )

  let map: string
  let out: Assist
  try {
    map = await repoMap()
    // Evidence per service, so each is reviewed at full depth rather than
    // every service being trimmed to fit one request. The whole-repository
    // map still goes along: a service is judged partly by what surrounds it,
    // and the tree is how the model knows what else exists.
    const parts = await Promise.all(
      services.map(async (svc) => ({
        service: svc.name,
        map: await repoMap(join(process.cwd(), svc.dir)),
      }))
    )
    out = (await review(draft, map, undefined, parts)).body
  } catch (err) {
    console.log(
      `${glyph.warn} ${c.yellow('review skipped')}  ${err instanceof Error ? err.message : 'the control plane could not be reached'}`
    )
    return draft
  }

  if (out.status === 'disabled') {
    console.log(`${glyph.warn} ${c.yellow('review skipped')}  ${out.reason}`)
    return draft
  }
  if (out.status === 'rate_limited') {
    console.log(
      `${glyph.warn} ${c.yellow('review skipped')}  ${out.limit} reviews a day is the limit; it resets in ${Math.ceil(out.resetsInSec / 3600)}h.`
    )
    return draft
  }
  if (out.status === 'kept_draft') {
    // Worth saying out loud: silence here would read as "the review agreed".
    console.log(`${glyph.warn} ${c.yellow('kept the draft')}  ${out.reason}`)
    return draft
  }
  // Questions are asked whether or not anything changed. A model that could
  // not settle something leaves the draft exactly as it found it and asks —
  // returning early on "nothing to change" swallowed precisely the case the
  // questions exist for.
  console.log(
    `${glyph.ok} ${c.green('reviewed')}  ${c.dim(out.changed ? out.model : 'nothing to change')}`
  )
  for (const note of out.notes) console.log(c.dim(`  · ${note}`))

  // Anything the evidence could not settle is asked rather than guessed.
  //
  // Only when there is somebody to ask: piped into a script, or run with
  // --yes, the questions are printed as what was assumed instead. A command
  // that blocks on a prompt nobody can answer is worse than one that decides.
  const answered = await answerQuestions(out.questions, flags)
  if (answered) {
    try {
      // The reviewed manifest is what the answer applies to, and the tree
      // alone is enough context to keep names straight.
      const second = (await review(out.manifest, map.split('\n## ')[0] ?? map, answered)).body
      if (second.status === 'ok') {
        for (const note of second.notes) console.log(c.dim(`  · ${note}`))
        console.log(c.dim(`  ${second.usage.used}/${second.usage.limit} reviews used today`))
        return second.manifest
      }
      // The second pass failing is not a reason to lose the first one.
      console.log(`${glyph.warn} ${c.yellow('kept the first answer')}  ${'reason' in second ? second.reason : 'the follow-up did not come back'}`)
    } catch {
      console.log(`${glyph.warn} ${c.yellow('kept the first answer')}  the follow-up could not be sent`)
    }
  }

  console.log(c.dim(`  ${out.usage.used}/${out.usage.limit} reviews used today`))
  return out.manifest
}

/**
 * Put the model's open questions to the person running the command.
 *
 * Returns null when there is nothing to ask, or nobody to ask — the answers
 * are then left to the manifest as it stands, and what was assumed is printed
 * so the omission is visible rather than silent.
 */
async function answerQuestions(
  questions: Array<{ id: string; ask: string; why: string; options: Array<{ value: string; label: string }> }>,
  flags: Flags
): Promise<Record<string, string> | null> {
  if (!questions.length) return null

  const { canPrompt, select } = await import('../prompt.js')
  if (flags.yes || !canPrompt()) {
    console.log(c.dim('  · not asking (--yes or no terminal); left as generated:'))
    for (const q of questions) console.log(c.dim(`    ? ${q.ask}`))
    return null
  }

  const answers: Record<string, string> = {}
  for (const q of questions) {
    console.log('')
    if (q.why) console.log(c.dim(`  ${q.why}`))
    answers[q.id] = await select(
      q.ask,
      // "Leave it as generated" last and always present: a question with no
      // way to decline is a demand, and the draft is a legitimate answer.
      [
        ...q.options.map((o) => ({ label: o.label, value: o.value })),
        { label: 'leave it as generated', value: '' },
      ]
    )
    if (!answers[q.id]) delete answers[q.id]
  }
  return Object.keys(answers).length ? answers : null
}

/**
 * Ask the control plane why something is wrong.
 *
 * Distinct from `explain`, which reads a failure log you already have. This
 * goes and finds the evidence: the deployment history, what the node says it
 * is running, the container's output, whether the public address answers.
 */
export const diagnoseCommand = {
  async run(args: string[], flags: Flags) {
    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const source = await localSource(process.cwd())
    const question = args.join(' ').trim()
    if (!question) {
      throw new CliError(
        'usage: fleet diagnose "<what is wrong>"\n' +
          '   eg: fleet diagnose "why is backend returning 502?"',
        EXIT.usage
      )
    }

    type Result =
      | {
          status: 'ok'
          summary: string
          findings: Array<{ claim: string; evidence: string }>
          next: string[]
          calls: Array<{ tool: string; args: Record<string, unknown> }>
          model: string
        }
      | { status: 'disabled'; reason: string }
      | { status: 'inconclusive'; reason: string; calls: Array<{ tool: string; args: Record<string, unknown> }> }

    type Progress = {
      step: number
      maxSteps: number
      tool: string
      args: Record<string, unknown>
      elapsedMs: number
    }

    const body = await task(
      'investigating',
      async (s) =>
        streamRequest<Progress, Result>('POST', `/fleets/${fleetId}/diagnose?stream=true`, {
          body: { question, ...(Object.keys(source).length ? { source } : {}) },
          onProgress: (p) => {
            const detail = Object.values(p.args)[0]
            const argText = detail ? ` · ${String(detail)}` : ''
            s.update(`[${p.step}/${p.maxSteps}] looking at ${c.bold(p.tool)}${argText} (${Math.round(p.elapsedMs / 1000)}s)`)
          },
        }),
      // What it looked at, so the wait is legible rather than a spinner.
      {
        done: (r) => ('calls' in r ? `looked at ${r.calls.length} thing(s)` : 'done'),
        hints: [
          'reading service logs and deployment history',
          'checking node health and resource usage',
          'inspecting network and ingress configuration',
          'reviewing the manifest for configuration issues',
        ],
      }
    )

    if (flags.json) return console.log(JSON.stringify(body, null, 2))

    if (body.status === 'disabled') {
      return console.log(`${glyph.warn} ${c.yellow('unavailable')}  ${body.reason}`)
    }

    // What it looked at, always — the reader can repeat any of it by hand, and
    // a diagnosis you cannot retrace is a diagnosis you have to take on faith.
    for (const call of body.calls) {
      const detail = Object.values(call.args)[0]
      console.log(c.dim(`  · ${call.tool}${detail ? ` ${String(detail)}` : ''}`))
    }

    if (body.status === 'inconclusive') {
      console.log(`\n${glyph.warn} ${c.yellow('inconclusive')}  ${body.reason}`)
      return
    }

    console.log(`\n${body.summary}\n`)
    for (const f of body.findings) {
      console.log(`  ${c.bold(f.claim)}`)
      console.log(c.dim(`    ${f.evidence}`))
    }
    if (body.next.length) {
      console.log(`\n  ${c.dim('next')}`)
      for (const n of body.next) console.log(`  ${glyph.info ?? '·'} ${n}`)
    }
    console.log(c.dim(`\n  ${body.model}`))
  },
}

export const initCommand = {
  async run(args: string[], flags: Flags) {
    const { detect, manifestTemplate } = await import('../detect.js')

    const path = manifestPath(args[0])
    try {
      await access(path)
      throw new CliError(`${path} already exists — not overwriting it.`, EXIT.usage)
    } catch (err) {
      if (err instanceof CliError) throw err
    }

    // Infer the service name from the directory, which is right often enough
    // to be useful and obvious enough to correct when it is not.
    const name =
      (typeof flags.name === 'string' ? flags.name : '') ||
      process.cwd().split('/').pop()?.toLowerCase().replace(/[^a-z0-9-]+/g, '-') ||
      'app'

    // Read the whole repository first. A monorepo, an apps/ directory, or a
    // service beside a database is the ordinary case, and describing only the
    // current directory left every one of those to be written out by hand.
    const { discover, manifestFromDiscovery } = await import('../discover.js')
    const found = await discover()

    // A lone service under apps/ also needs its own build directory.
    const nested = found.services.length === 1 && found.services[0]!.dir !== '.'
    if (nested || found.services.length > 1 || found.databases.length) {
      // Resolved before the plan is built, so the plan can state where the
      // data is going instead of describing a decision still to be made.
      const chosen = found.databases.length
        ? await pickNodeForData(flags, found.databases.map((d) => d.name).join(' and '))
        : undefined

      const drafted = manifestFromDiscovery(found, {
        fleet: typeof flags.fleet === 'string' ? flags.fleet : undefined,
        // Resolved here, not deferred into the file. A database needs a node
        // and `pickNodeForData` answers for any fleet that has one, so the
        // placeholder is reachable only when the fleet has no nodes at all.
        node: chosen?.node,
      })
      // Said before the file appears, not after. Everything here is a
      // projection of what discovery already established — nothing is
      // re-detected, and nothing the discovery could not settle is filled in.
      const plan = planFromDiscovery(found, {
        project: projectNameFor(process.cwd()),
        ...(chosen ? { node: chosen.node, nodeWhy: chosen.why } : {}),
      })
      for (const line of renderPlan(plan)) {
        console.log(line ? c.dim(line) : '')
      }
      console.log('')

      // Asked before anything is written, because writing is the side effect.
      // `confirm` returns its `ifNoTerminal` answer when there is no tty, so a
      // scripted `fleet init` keeps working exactly as it did.
      if (
        !flags.yes &&
        !flags.y &&
        !(await confirm('Write this manifest?', { default: true, ifNoTerminal: true }))
      ) {
        console.log(c.dim('Nothing was written.'))
        return
      }

      const questions = drafted.questions
      const manifest = flags.ai
        ? await reviewed(
            drafted.manifest,
            flags,
            found.services.map((s) => ({ name: s.name, dir: s.dir })),
            toAssistPlan(plan)
          )
        : drafted.manifest
      await writeFile(path, manifest)
      console.log(`${c.green('created')} ${path}`)
      if (found.layout) console.log(c.dim(`  ${found.layout}`))

      for (const s of found.services) {
        // A manifest saying `build: ./web` against a directory with no
        // Dockerfile is a deploy that fails at the first step. detect() has
        // already worked out what the file should contain; writing it is the
        // difference between a manifest and something that runs.
        if (s.detection.dockerfile && !s.detection.hasDockerfile) {
          const target = join(process.cwd(), s.dir, 'Dockerfile')
          await writeFile(target, s.detection.dockerfile)
          console.log(
            `${c.green('created')} ${s.dir}/Dockerfile  ${c.dim(`(${s.detection.label}, port ${s.detection.port})`)}`
          )
        }
        console.log(c.dim(`  · ${s.name}  ${s.dir}  ${s.detection.label}`))
      }
      for (const db of found.databases) {
        console.log(c.dim(`  · ${db.name} (${db.engine}) — ${db.because}`))
      }
      for (const q of questions) console.log(`  ${c.yellow('?')} ${q}`)
      console.log(c.dim(`\n  check it with: fleet apply --dry-run`))
      return
    }

    const d = await detect()

    // Write a Dockerfile if we generated one and none exists.
    if (d.dockerfile) {
      await writeFile(join(process.cwd(), 'Dockerfile'), d.dockerfile)
      console.log(`${c.green('created')} Dockerfile  ${c.dim(`(${d.label}, port ${d.port})`)}`)
    }

    await writeFile(path, manifestTemplate(name, d))
    console.log(`${c.green('created')} ${path}`)

    if (d.framework === 'unknown' && !d.hasDockerfile) {
      console.log(c.dim('  could not detect framework — using defaults. Edit fleet.yaml to tune.'))
    } else if (d.hasDockerfile) {
      console.log(c.dim(`  using existing Dockerfile (detected EXPOSE ${d.port})`))
    } else {
      console.log(c.dim(`  detected ${c.bold(d.label)} → optimised Dockerfile + manifest`))
    }

    console.log(`\nNext:\n  fleet validate\n  fleet apply\n  fleet deploy ${name}`)
    console.log(c.dim(`\n  …or just run: fleet up`))
  },
}

/**
 * fleet rm <service> / fleet services rm <service> — permanently undeploy.
 *
 * Distinct from `fleet down`, which stops the workload but keeps the service
 * definition so it can be redeployed. This removes the definition too, which
 * is not recoverable from the control plane, so the confirmation is required
 * rather than best-effort: a non-interactive caller must pass --yes explicitly
 * instead of having silence taken as consent.
 */
export const removeServiceCommand = {
  async run(args: string[], flags: Flags) {
    // Before requireFleet, which reaches the control plane when no fleet is
    // saved: a missing argument is a usage error and should not depend on the
    // network being up to say so.
    const [name] = args
    if (!name) throw new CliError('usage: fleet rm <service> [--yes]', EXIT.usage)

    const fleetId = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)
    const service = await findService(fleetId, name, projectFlag(flags))
    const confirmed = flags.yes === true || flags.y === true

    if (!confirmed) {
      if (!process.stdin.isTTY) {
        throw new CliError(
          `Deleting "${service.name}" is permanent. Re-run with --yes to confirm.`,
          EXIT.usage
        )
      }
      const { createInterface } = await import('node:readline/promises')
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        console.log(
          `\n  This permanently deletes ${c.bold(service.name)} from the fleet:` +
            `\n    ${c.dim('·')} its containers are removed from the node it runs on` +
            `\n    ${c.dim('·')} its deployment history and URL are released` +
            `\n  ${c.dim('To stop it without deleting it, use `fleet down` instead.')}\n`
        )
        const ans = await rl.question(`  Type the service name to confirm [${c.dim(service.name)}]: `)
        if (ans.trim() !== service.name) {
          console.log(c.dim('Delete cancelled.'))
          return
        }
      } finally {
        rl.close()
      }
    }

    const { body } = await request<{ deleted: boolean; service: string; stopped: number; note?: string }>(
      'DELETE',
      `/services/${service.id}`
    )

    if (flags.json) return console.log(JSON.stringify(body, null, 2))

    console.log(`${glyph.ok} ${c.red('deleted')}  ${c.bold(body.service)}`)
    if (body.note) console.log(c.dim(`  ${body.note}`))
  },
}

/**
 * docker-compose.yml → fleet.yaml.
 *
 * The most common way to arrive at Fleet with several services, two languages
 * and a database is to already have a compose file describing exactly that.
 * Reading it is a transform rather than a guess, so this needs no network, no
 * account, and no model — it works before you have signed in.
 *
 * It prints what it decided and what it could not answer. A converter that
 * silently drops a bind mount or invents a node is worse than one that refuses,
 * because the reader only finds out at deploy time.
 */
export const importCommand = {
  async run(args: string[], flags: Flags) {
    const { composeToFleet } = await import('../compose.js')

    const source = args[0] ?? 'docker-compose.yml'
    let text: string
    try {
      text = await readFile(source, 'utf8')
    } catch {
      throw new CliError(
        `could not read ${source}\n  pass a path: fleet import path/to/docker-compose.yml`,
        EXIT.usage
      )
    }

    const out = manifestPath(typeof flags.out === 'string' ? flags.out : undefined)
    const force = flags.force === true
    if (!force) {
      try {
        await access(out)
        throw new CliError(`${out} already exists — pass --force to overwrite it.`, EXIT.usage)
      } catch (err) {
        if (err instanceof CliError) throw err
      }
    }

    let result: { manifest: string; notes: string[]; questions: string[] }
    try {
      result = composeToFleet(text, {
        fleet: typeof flags.fleet === 'string' ? flags.fleet : undefined,
        // Same reasoning as init: a compose file that runs a database becomes
        // a manifest that must name a node, and on a one-node fleet there is
        // nothing to choose. Without this, import wrote a placeholder and the
        // very next command failed on it.
        node: (await pickNodeForData(flags, 'the database'))?.node,
      })
    } catch (err) {
      throw new CliError((err as Error).message, EXIT.usage)
    }

    // --dry-run prints and writes nothing, so the output can be piped or read
    // before it lands next to the file it was derived from.
    if (flags['dry-run'] === true) {
      process.stdout.write(result.manifest)
    } else {
      await writeFile(out, result.manifest)
      console.log(`${c.green('created')} ${out}  ${c.dim(`from ${source}`)}`)
    }

    for (const note of result.notes) console.log(`  ${c.dim('·')} ${c.dim(note)}`)
    for (const q of result.questions) console.log(`  ${c.yellow('?')} ${q}`)

    if (!result.questions.length) {
      console.log(c.dim(`\n  check it with: fleet apply --dry-run`))
    }
  },
}

/**
 * Ask why a deployment failed.
 *
 * The wall of Docker output is still there underneath — this adds a reading of
 * it, it does not replace the evidence. Printed at the moment of failure is the
 * point; `fleet explain` exists for when you have come back to it later.
 */
export const explainCommand = {
  async run(args: string[], flags: Flags) {
    const id = await requireFleet(typeof flags.fleet === 'string' ? flags.fleet : undefined)

    let deploymentId = typeof flags.deploy === 'string' ? flags.deploy : ''
    if (!deploymentId) {
      const name = args[0]
      if (!name) throw new CliError('name a service, or pass --deploy <id>', EXIT.usage)
      const service = await findService(id, name, projectFlag(flags))
      const { body } = await request<{ deployments: Array<{ id: string; status: string; failureReason?: string | null }> }>(
        'GET',
        `/services/${service.id}/deployments`
      )
      // The most recent failure, which is what someone asking "why did that
      // fail" means — not the most recent deployment, which may since have
      // succeeded.
      const latest = body.deployments[0]
      const failed = latest?.status === 'deploying' && latest.failureReason
        ? latest : body.deployments.find((d) => d.status === 'failed')
      if (!failed) {
        throw new CliError(`"${name}" has no failed deployment to explain.`, EXIT.usage)
      }
      deploymentId = failed.id
    }

    const out = await task('reading the failure', () =>
      request<ExplainResponse>('POST', `/fleets/${id}/deployments/${deploymentId}/explain`)
    )
    printExplanation(out.body)
  },
}

type ExplainResponse = {
  status: 'ok' | 'not_worth_it' | 'disabled' | 'rate_limited' | 'failed'
  summary?: string
  steps?: string[]
  cached?: boolean
  hits?: number
  reason?: string
  used?: number
  limit?: number
  resetsInSec?: number
  usage?: { used: number; limit: number }
}

/** Shared by `fleet explain` and by a deploy that just failed. */
export function printExplanation(r: ExplainResponse): void {
  if (r.status === 'ok') {
    console.log()
    for (const line of wrapText(r.summary ?? '', 76)) console.log(`  ${line}`)
    if (r.steps?.length) {
      console.log()
      r.steps.forEach((step, i) => console.log(`  ${c.dim(`${i + 1}.`)} ${step}`))
    }
    const seen = (r.hits ?? 1) > 1 ? `seen ${r.hits}× before` : 'first time this failure has been seen'
    console.log(`\n  ${c.dim(`${r.cached ? 'cached' : 'explained'} · ${seen}`)}`)
    if (r.usage) console.log(`  ${c.dim(`${r.usage.used}/${r.usage.limit} explanations used today`)}`)
    return
  }

  if (r.status === 'rate_limited') {
    const hours = Math.ceil((r.resetsInSec ?? 0) / 3600)
    console.log(
      `\n  ${c.yellow('daily limit reached')} ${c.dim(`— ${r.limit} explanations a day, resets in ${hours}h.`)}`
    )
    console.log(c.dim('  Answers already generated are still free to read.'))
    if (r.reason) console.log(`\n  ${r.reason}`)
    return
  }

  // disabled / not_worth_it / failed all carry a reason worth printing as-is.
  if (r.reason) console.log(`\n  ${r.reason}`)
}

/** Wrap to a width, on spaces, so a paragraph reads in a terminal. */
function wrapText(text: string, width: number): string[] {
  const out: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line && line.length + word.length + 1 > width) {
        out.push(line)
        line = word
      } else {
        line = line ? `${line} ${word}` : word
      }
    }
    if (line) out.push(line)
  }
  return out
}
