import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { checkoutRepo } from '../git/checkout.js'
import { discover, manifestFromDiscovery, type Discovery } from './cli/discover.js'
import { detect, manifestTemplate } from './cli/detect.js'
import { composeToFleet } from './cli/compose.js'
import { planFromDiscovery, renderManifest, type StudioPlan } from './plan.js'

export type InspectResult = {
  sha: string
  discovery: Discovery
  manifest: string
  questions: string[]
  dockerfiles: Array<{ path: string; content: string }>
  hasManifest: boolean
  compose: boolean
  confidence: 'high' | 'medium' | 'low'
  notes: string[]
  plan: StudioPlan
}

function confidenceOf(discovery: Discovery): InspectResult['confidence'] {
  if (!discovery.services.length) return 'low'
  if (discovery.services.every((service) => service.detection.framework !== 'unknown' || service.detection.hasDockerfile)) return 'high'
  if (discovery.services.some((service) => service.detection.hasDockerfile || service.detection.framework !== 'unknown')) return 'medium'
  return 'low'
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

function withPlan(
  inspected: Omit<InspectResult, 'sha' | 'plan'>,
  project: string,
  fleetName: string
): Omit<InspectResult, 'sha'> {
  const plan = planFromDiscovery(inspected.discovery, { project, fleet: fleetName })
  // Existing fleet.yaml and Compose conversions stay authoritative. Generated
  // discoveries are re-rendered from the plan so CHANGE_ME never reaches the UI.
  const manifest = inspected.hasManifest || inspected.compose ? inspected.manifest : renderManifest(plan)
  return { ...inspected, plan, manifest }
}

export async function inspectCheckout(root: string, project: string, fleetName: string): Promise<Omit<InspectResult, 'sha'>> {
  const composePath = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml']
    .map((name) => join(root, name))
  let composeFile: string | null = null
  for (const path of composePath) {
    if (await exists(path)) { composeFile = path; break }
  }

  const hasManifest = await exists(join(root, 'fleet.yaml'))
  if (hasManifest) {
    const manifest = await readFile(join(root, 'fleet.yaml'), 'utf8')
    const discovery = await discover(root)
    return withPlan({
      discovery, manifest, questions: [], dockerfiles: [], hasManifest: true, compose: Boolean(composeFile),
      confidence: 'high', notes: ['Existing fleet.yaml takes precedence over generated defaults.'],
    }, project, fleetName)
  }

  if (composeFile) {
    const converted = composeToFleet(await readFile(composeFile, 'utf8'), { fleet: fleetName })
    const discovery = await discover(root)
    return withPlan({
      discovery,
      manifest: converted.manifest,
      questions: converted.questions ?? [],
      dockerfiles: [],
      hasManifest: false,
      compose: true,
      confidence: 'high',
      notes: converted.notes ?? ['Imported from Docker Compose.'],
    }, project, fleetName)
  }

  const discovery = await discover(root)
  const dockerfiles = discovery.services
    .filter((service) => service.detection.dockerfile)
    .map((service) => ({
      path: service.dir === '.' ? 'Dockerfile' : `${service.dir}/Dockerfile`,
      content: service.detection.dockerfile!,
    }))

  if (discovery.services.length === 1 && discovery.services[0]!.dir === '.' && !discovery.databases.length) {
    const detection = discovery.services[0]!.detection.hasDockerfile || discovery.services[0]!.detection.dockerfile
      ? discovery.services[0]!.detection
      : await detect(root)
    return withPlan({
      discovery,
      manifest: manifestTemplate(project, detection).replace('fleet: homelab', `fleet: ${fleetName}`),
      questions: detection.healthPath ? [] : ['Add a health check once a route returns 2xx. Fleet will not invent one.'],
      dockerfiles,
      hasManifest: false,
      compose: false,
      confidence: confidenceOf(discovery),
      notes: discovery.notes,
    }, project, fleetName)
  }

  const generated = manifestFromDiscovery(discovery, { fleet: fleetName })
  return withPlan({
    discovery,
    manifest: generated.manifest,
    questions: generated.questions.filter((question) => !/CHANGE_ME/.test(question)),
    dockerfiles,
    hasManifest: false,
    compose: false,
    confidence: confidenceOf(discovery),
    notes: discovery.notes,
  }, project, fleetName)
}

export async function inspectRepository(opts: {
  repoUrl: string
  gitSha: string
  workdir: string
  project: string
  fleetName: string
}): Promise<InspectResult> {
  const checkout = await checkoutRepo({ repoUrl: opts.repoUrl, gitSha: opts.gitSha, workdir: opts.workdir, timeoutMs: 90_000 })
  try {
    const inspected = await inspectCheckout(checkout.path, opts.project, opts.fleetName)
    return { sha: opts.gitSha, ...inspected, plan: { ...inspected.plan, sha: opts.gitSha } }
  } finally {
    await checkout.dispose().catch(() => {})
  }
}

export async function writeGeneratedFiles(root: string, files: Array<{ path: string; content: string }>): Promise<string[]> {
  const written: string[] = []
  for (const file of files) {
    if (file.path.includes('..') || file.path.startsWith('/')) continue
    const target = join(root, file.path)
    if (await exists(target)) continue
    await writeFile(target, file.content)
    written.push(file.path)
  }
  return written
}
