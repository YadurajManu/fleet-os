import { and, eq } from 'drizzle-orm'
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import { deployments, githubRepositories, services, studioEnvironments, studioProjects } from '../db/schema.js'
import { checkoutRepo } from '../git/checkout.js'
import { authenticatedCloneUrl, setCommitStatus } from '../github/app.js'
import { installationForRepoInOrg } from '../github/installations.js'
import { parseManifest } from '../manifest/parse.js'
import { syncManifest } from '../manifest/sync.js'
import { deployFromPush } from '../api/deploy.js'
import { writeGeneratedFiles } from './inspect.js'

const PREVIEW_TTL_MS = 7 * 24 * 60 * 60_000

export function previewProjectName(project: string, pull: number): string {
  return `${project}-pr-${pull}`.slice(0, 48)
}

export async function deployPreview(app: FastifyInstance, opts: {
  repo: typeof githubRepositories.$inferSelect
  orgId: string
  pull: number
  sha: string
  fork: boolean
  log: FastifyBaseLogger
}): Promise<{ project: string; deployed: string[] }> {
  if (opts.fork) {
    throw new Error('Forked pull requests are not deployed. Preview builds never receive production credentials.')
  }
  const [studio] = await app.ctx.db.select().from(studioProjects)
    .where(and(eq(studioProjects.fleetId, opts.repo.fleetId), eq(studioProjects.repoFullName, opts.repo.fullName))).limit(1)
  if (!studio?.manifest) throw new Error('This repository has no Deployment Studio manifest to preview')

  const open = await app.ctx.db.select().from(studioEnvironments)
    .where(and(eq(studioEnvironments.fleetId, opts.repo.fleetId), eq(studioEnvironments.kind, 'preview')))
  if (open.length >= opts.repo.previewLimit && !open.some((row) => row.previewPullRequest === opts.pull)) {
    throw new Error(`Preview limit of ${opts.repo.previewLimit} is already in use`)
  }

  const project = previewProjectName(studio.name, opts.pull)
  const parsed = parseManifest(studio.manifest, project)
  const isolated = {
    ...parsed,
    services: parsed.services.map((service) => ({
      ...service,
      volume: undefined,
      secrets: [],
    })),
  }
  await syncManifest(app.ctx, opts.repo.fleetId, opts.orgId, isolated, undefined, project)
  await app.ctx.db.insert(studioEnvironments).values({
    fleetId: opts.repo.fleetId, project: studio.name, name: `pr-${opts.pull}`, kind: 'preview',
    branch: opts.repo.branch, previewPullRequest: opts.pull, previewExpiresAt: new Date(Date.now() + PREVIEW_TTL_MS), isolated: true,
  }).onConflictDoUpdate({
    target: [studioEnvironments.fleetId, studioEnvironments.project, studioEnvironments.name],
    set: { previewExpiresAt: new Date(Date.now() + PREVIEW_TTL_MS), updatedAt: new Date() },
  })

  let remote = opts.repo.cloneUrl
  let installationId: number | undefined
  if (app.ctx.github && opts.repo.installationId) {
    installationId = await installationForRepoInOrg(app.ctx, app.ctx.github, opts.orgId, opts.repo.fullName) ?? undefined
    if (installationId) remote = await authenticatedCloneUrl(app.ctx.github, installationId, opts.repo.cloneUrl)
  }
  const checkout = await checkoutRepo({ repoUrl: remote, gitSha: opts.sha, workdir: app.ctx.config.BUILD_WORKDIR })
  try {
    if (studio.generatedFiles.length) await writeGeneratedFiles(checkout.path, studio.generatedFiles)
    const members = await app.ctx.db.select().from(services)
      .where(and(eq(services.fleetId, opts.repo.fleetId), eq(services.project, project)))
    const deployed: string[] = []
    for (const service of members) {
      await deployFromPush(app, service, opts.sha, checkout.path, {
        repository: opts.repo.cloneUrl, commit: opts.sha, installationId, context: service.buildContext ?? '.',
      })
      deployed.push(service.name)
    }
    if (app.ctx.github && installationId) {
      await setCommitStatus(app.ctx.github, installationId, opts.repo.fullName, opts.sha, {
        state: 'success', context: 'fleet/preview', description: `Preview ${project} is deploying`,
      }).catch((err) => opts.log.warn({ err }, 'could not publish preview status'))
    }
    return { project, deployed }
  } finally {
    await checkout.dispose().catch(() => {})
  }
}

export async function cleanupPreview(app: FastifyInstance, opts: {
  repo: typeof githubRepositories.$inferSelect
  pull: number
}): Promise<number> {
  const [studio] = await app.ctx.db.select().from(studioProjects)
    .where(and(eq(studioProjects.fleetId, opts.repo.fleetId), eq(studioProjects.repoFullName, opts.repo.fullName))).limit(1)
  if (!studio) return 0
  const project = previewProjectName(studio.name, opts.pull)
  const members = await app.ctx.db.select().from(services)
    .where(and(eq(services.fleetId, opts.repo.fleetId), eq(services.project, project)))
  for (const service of members) {
    await app.ctx.db.update(deployments).set({ status: 'superseded', finishedAt: new Date() })
      .where(and(eq(deployments.serviceId, service.id), eq(deployments.status, 'running')))
    await app.ctx.db.delete(services).where(eq(services.id, service.id))
  }
  await app.ctx.db.delete(studioEnvironments).where(and(
    eq(studioEnvironments.fleetId, opts.repo.fleetId),
    eq(studioEnvironments.project, studio.name),
    eq(studioEnvironments.name, `pr-${opts.pull}`),
  ))
  return members.length
}
