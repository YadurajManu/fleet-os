import { readTraffic } from '../ingress/traffic.js'
import { and, eq, inArray, isNotNull, or } from 'drizzle-orm'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import { services, serviceDomains, domainDnsConfigs, deployments, nodes } from '../db/schema.js'
import { domainDns, domainKind, inspectDomainTls, newDomainChallenge, normalizeDomain } from '../ingress/domains.js'
import { provisioningStages, removeManagedRecords } from '../dns/provision.js'
import { resolvePublicAddresses } from '../dns/lookup.js'
import { invalidateRoutesForService, invalidateRouteHosts } from '../ingress/routes.js'
import { recordAudit } from '../lib/audit.js'
import { ApiError } from './errors.js'
import { loadService, requireServicePermission } from './services.routes.js'

const idParams = z.object({ serviceId: z.string().uuid(), domainId: z.string().uuid() })

function hostInput(value: string, zone: string) {
  try {
    const host = normalizeDomain(value.includes('.') ? value : `${value}.${zone}`)
    return { host, kind: domainKind(host, zone) }
  } catch (error) {
    throw ApiError.unprocessable('invalid_domain', (error as Error).message)
  }
}

export async function domainRoutes(app: FastifyInstance) {
  const { db, config } = app.ctx
  const zone = config.INGRESS_ZONE.toLowerCase()
  // DNS-only direct-TLS hostname. A customer subdomain may CNAME here; an apex
  // points its A record at the same public addresses.
  const target = `fleetregistry.${zone}`

  app.get('/services/:serviceId/domains/traffic', { preHandler: requireServicePermission('service.read') }, async req => {
    const { service } = await loadService(app, req.params as { serviceId: string })
    const input = z.object({ domainId: z.string().uuid().optional(), hours: z.coerce.number().int().min(1).max(24).default(24) }).safeParse(req.query)
    if (!input.success) throw ApiError.badRequest('invalid_time_range', 'Use 1 to 24 hours and an optional domain ID')
    let host = '*'
    if (input.data.domainId) {
      const [alias] = await db.select({ host: serviceDomains.host }).from(serviceDomains)
        .where(and(eq(serviceDomains.id, input.data.domainId), eq(serviceDomains.serviceId, service.id)))
      if (!alias) throw ApiError.notFound('Domain')
      host = alias.host
    }
    return { host, buckets: await readTraffic(app.ctx, service.id, host, input.data.hours) }
  })

  app.get('/services/:serviceId/domains', { preHandler: requireServicePermission('service.read') }, async (req) => {
    const { service } = await loadService(app, req.params as { serviceId: string })
    const domains = await db.select().from(serviceDomains).where(eq(serviceDomains.serviceId, service.id))
    const configs = domains.length
      ? await db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.serviceId, service.id))
      : []
    const byDomain = new Map(configs.map((row) => [row.domainId, row]))
    const targetAddresses = await resolvePublicAddresses(target).catch(() => [] as string[])
    return { managed: service.hostname, primary: service.domain ?? service.hostname, target, targetAddresses,
      domains: domains.map((d) => {
        const provisioning = byDomain.get(d.id)
        return { ...d, primary: d.host === service.domain,
          status: d.kind === 'managed_alias' ? 'attached' : d.tlsVerifiedAt ? 'https_verified' : d.verifiedAt ? 'ownership_verified' : 'waiting_for_ownership',
          provisioning: provisioning ? {
            state: provisioning.state, provider: provisioning.provider, zoneName: provisioning.zoneName,
            tlsStatus: provisioning.tlsStatus, lastVerifiedAt: provisioning.lastVerifiedAt, lastError: provisioning.lastError,
            detectedProvider: provisioning.detectedProvider, connectionId: provisioning.connectionId,
            ownershipVerified: provisioning.ownershipVerified,
            stages: provisioningStages({
              state: provisioning.state, connectionId: provisioning.connectionId, managedRecords: provisioning.managedRecords,
              ownershipVerified: provisioning.ownershipVerified, tlsStatus: provisioning.tlsStatus,
              verifiedAt: d.verifiedAt, tlsVerifiedAt: d.tlsVerifiedAt,
            }),
          } : null }
      }) }
  })

  app.post('/services/:serviceId/domains', { preHandler: requireServicePermission('service.update') }, async (req, reply) => {
    const { service } = await loadService(app, req.params as { serviceId: string })
    if (service.internal) throw ApiError.unprocessable('internal_service', 'Internal services cannot have public domains')
    const body = z.object({ host: z.string().min(1).max(253) }).safeParse(req.body)
    if (!body.success) throw ApiError.badRequest('invalid_domain', 'Send { host }')
    const { host, kind } = hostInput(body.data.host, zone)
    const occupied = await db.select({ id: services.id }).from(services)
      .where(or(eq(services.hostname, host), eq(services.domain, host))).limit(1)
    if (occupied.length) throw ApiError.conflict('domain_taken', 'That address is already in use')
    const count = await db.select({ id: serviceDomains.id }).from(serviceDomains)
      .where(eq(serviceDomains.serviceId, service.id))
    if (count.length >= 10) throw ApiError.unprocessable('domain_limit', 'A service can have up to 10 additional domains')
    const challenge = kind === 'custom' ? newDomainChallenge() : null
    let row
    try {
      row = await db.transaction(async (tx) => {
        await tx.select({ id: services.id }).from(services).where(eq(services.id, service.id)).for('update')
        const attached = await tx.select({ id: serviceDomains.id }).from(serviceDomains).where(eq(serviceDomains.serviceId, service.id))
        if (attached.length >= 10) throw ApiError.conflict('domain_limit', 'A service can have up to 10 additional domains')
        const [created] = await tx.insert(serviceDomains).values({ serviceId: service.id, host, kind,
          source: 'api', challenge, verifiedAt: kind === 'managed_alias' ? new Date() : null }).returning()
        if (kind === 'custom') await tx.insert(domainDnsConfigs).values({
          domainId: created!.id, serviceId: service.id, orgId: req.orgId!, hostname: host,
          state: 'VERIFYING_OWNERSHIP', nextRetryAt: new Date(Date.now() + 30_000),
        })
        await recordAudit(tx, { orgId: req.orgId!, actorUserId: req.userId, action: 'service.domain_added',
          targetType: 'service', targetId: service.id, metadata: { host, kind } })
        return created!
      })
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw ApiError.conflict('domain_taken', 'That address is already in use')
      throw error
    }
    await invalidateRouteHosts(app.ctx, [host])
    const targetAddresses = kind === 'custom' ? await resolvePublicAddresses(target).catch(() => [] as string[]) : []
    return reply.code(201).send({ domain: row, dns: kind === 'custom'
      ? { ownership: { type: 'TXT', name: `_fleet-challenge.${host}`, value: challenge },
          routing: { name: host, cname: target, addresses: targetAddresses } }
      : null })
  })

  app.post('/services/:serviceId/domains/:domainId/check', { preHandler: requireServicePermission('service.update') }, async (req) => {
    const { serviceId, domainId } = idParams.parse(req.params)
    const { service } = await loadService(app, { serviceId })
    const [domain] = await db.select().from(serviceDomains).where(and(eq(serviceDomains.id, domainId), eq(serviceDomains.serviceId, service.id))).limit(1)
    if (!domain) throw ApiError.notFound('Domain')
    if (domain.kind === 'managed_alias') return { domain, ownership: true, routing: true, status: 'attached' }
    const allowed = await app.ctx.redis.set(`domain-check:${domain.id}`, '1', 'EX', 5, 'NX')
    if (!allowed) throw ApiError.tooManyRequests('check_too_soon', 'Wait five seconds before checking this domain again')
    const dns = await domainDns(domain.host, domain.challenge, target)
    if (dns.ownership !== Boolean(domain.verifiedAt)) {
      await db.transaction(async (tx) => {
        await tx.update(serviceDomains).set({
          verifiedAt: dns.ownership ? domain.verifiedAt ?? new Date() : null,
          tlsVerifiedAt: null,
        }).where(eq(serviceDomains.id, domain.id))
        if (!dns.ownership && service.domain === domain.host)
          await tx.update(services).set({ domain: null }).where(eq(services.id, service.id))
        if (dns.ownership && !domain.verifiedAt) {
          await recordAudit(tx, { orgId: req.orgId!, actorUserId: req.userId, action: 'service.domain_verified',
            targetType: 'service', targetId: service.id, metadata: { host: domain.host } })
        }
      })
      await invalidateRouteHosts(app.ctx, [domain.host])
    }
    // Caddy's ask endpoint must see verifiedAt before this handshake, or the
    // very first check could never obtain the certificate it is checking.
    const inspection = dns.ownership && dns.routing && dns.targetA.length > 0
      ? await inspectDomainTls(domain.host, dns.targetA[0]!) : null
    const tls = inspection?.ok ?? false
    if (tls || domain.tlsVerifiedAt)
      await db.update(serviceDomains).set({ certificateExpiresAt: inspection?.expiresAt ?? null, tlsVerifiedAt: tls ? new Date() : null }).where(eq(serviceDomains.id, domain.id))
    return { domain: { ...domain, certificateExpiresAt: inspection?.expiresAt ?? null, verifiedAt: dns.ownership ? domain.verifiedAt ?? new Date() : null,
        tlsVerifiedAt: tls ? new Date() : null },
      ownership: dns.ownership, routing: dns.routing, tls, observedA: dns.actualA, observedAAAA: dns.actualAAAA, targetA: dns.targetA,
      status: !dns.ownership ? 'waiting_for_ownership' : !dns.routing ? 'waiting_for_routing' : !tls ? 'securing_https' : 'https_verified' }
  })

  app.post('/services/:serviceId/domains/:domainId/transfer', { preHandler: requireServicePermission('service.update') }, async req => {
    const { serviceId, domainId } = idParams.parse(req.params)
    const { service, orgId } = await loadService(app, { serviceId })
    const input = z.object({ destinationId: z.string().uuid(), confirmHost: z.string() }).safeParse(req.body)
    if (!input.success || input.data.destinationId === serviceId)
      throw ApiError.badRequest('invalid_destination', 'Choose another service and confirm the hostname')
    const { destinationId, confirmHost } = input.data
    await db.transaction(async tx => {
      // The update permission is fleet-scoped. Never accept an ID from another fleet.
      const locked = await tx.select().from(services).where(and(eq(services.fleetId, service.fleetId),
        inArray(services.id, [serviceId, destinationId]))).orderBy(services.id).for('update')
      const destination = locked.find(s => s.id === destinationId)
      const source = locked.find(s => s.id === serviceId)
      if (!source || !destination || destination.internal || !destination.hostname) throw ApiError.notFound('Public service')
      const [domain] = await tx.select().from(serviceDomains)
        .where(and(eq(serviceDomains.id, domainId), eq(serviceDomains.serviceId, serviceId))).for('update')
      if (!domain || domain.host !== confirmHost) throw ApiError.conflict('domain_changed', 'Refresh the source domain before transferring')
      if (domain.source !== 'api' || source.domain === domain.host || domain.redirectCode || !domain.verifiedAt ||
          (domain.kind === 'custom' && !domain.tlsVerifiedAt))
        throw ApiError.conflict('domain_not_ready', 'Transfer a verified, non-primary API domain with redirects off')
      const [config] = await tx.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.domainId, domainId)).for('update')
      if (config && (config.connectionId || config.state !== 'ACTIVE'))
        throw ApiError.conflict('dns_managed', 'Only active manual domains can move between services')
      const aliases = await tx.select({ id: serviceDomains.id }).from(serviceDomains).where(eq(serviceDomains.serviceId, destinationId))
      if (aliases.length >= 10) throw ApiError.conflict('domain_limit', 'The destination has reached its domain limit')
      const [ready] = await tx.select({ id: deployments.id }).from(deployments).innerJoin(nodes, eq(nodes.id, deployments.nodeId))
        .where(and(eq(deployments.serviceId, destinationId), eq(deployments.status, 'running'),
          isNotNull(deployments.hostPort), eq(nodes.status, 'online'), isNotNull(nodes.advertiseAddr))).limit(1)
      if (!ready) throw ApiError.conflict('destination_unavailable', 'Deploy a healthy public replica first')
      await tx.update(serviceDomains).set({ serviceId: destinationId }).where(eq(serviceDomains.id, domainId))
      await tx.update(domainDnsConfigs).set({ serviceId: destinationId }).where(eq(domainDnsConfigs.domainId, domainId))
      await recordAudit(tx, { orgId, actorUserId: req.userId, action: 'service.domain_transfer',
        targetType: 'service', targetId: destinationId, metadata: { host: domain.host, serviceId, destinationId } })
    })
    await invalidateRouteHosts(app.ctx, [confirmHost])
    return { host: confirmHost, destinationId }
  })

  app.post('/services/:serviceId/domains/:domainId/redirect', { preHandler: requireServicePermission('service.update') }, async (req) => {
    const { serviceId, domainId } = idParams.parse(req.params)
    const { orgId } = await loadService(app, { serviceId })
    const body = z.object({ code: z.union([z.literal(301), z.literal(302), z.literal(307), z.literal(308), z.null()]) }).safeParse(req.body)
    if (!body.success) throw ApiError.badRequest('invalid_redirect', 'Choose 301, 302, 307, 308 or null')
    const { code } = body.data
    const result = await db.transaction(async tx => {
      const [service] = await tx.select().from(services).where(eq(services.id, serviceId)).for('update')
      const [domain] = await tx.select().from(serviceDomains).where(and(eq(serviceDomains.id, domainId), eq(serviceDomains.serviceId, serviceId))).for('update')
      if (!service || !domain) throw ApiError.notFound('Domain')
      const target = service.domain ?? service.hostname
      if (code && (!target || service.internal || target === domain.host || !domain.verifiedAt || (domain.kind === 'custom' && !domain.tlsVerifiedAt)))
        throw ApiError.unprocessable('redirect_not_ready', 'Verify HTTPS and choose a different primary URL first')
      await tx.update(serviceDomains).set({ redirectCode: code }).where(eq(serviceDomains.id, domainId))
      await recordAudit(tx, { orgId, actorUserId: req.userId, action: 'service.domain_redirect',
        targetType: 'service', targetId: serviceId, metadata: { host: domain.host, code, target } })
      return { code, target: code ? target : null }
    })
    await invalidateRoutesForService(app.ctx, serviceId)
    return result
  })

  app.post('/services/:serviceId/domains/:domainId/primary', { preHandler: requireServicePermission('service.update') }, async (req) => {
    const { serviceId, domainId } = idParams.parse(req.params)
    const { service, orgId } = await loadService(app, { serviceId })
    const [domain] = await db.select().from(serviceDomains).where(and(eq(serviceDomains.id, domainId), eq(serviceDomains.serviceId, service.id))).limit(1)
    if (!domain) throw ApiError.notFound('Domain')
    if (!domain.verifiedAt) throw ApiError.unprocessable('unverified_domain', 'Verify ownership before making this the primary URL')
    if (domain.kind === 'custom') {
      const dns = await domainDns(domain.host, domain.challenge, target)
      if (!dns.ownership || !dns.routing || !dns.targetA.length)
        throw ApiError.unprocessable('dns_not_ready', `Keep the ownership TXT and point ${domain.host} to ${target} before making it primary`)
      if (!(await inspectDomainTls(domain.host, dns.targetA[0]!)).ok)
        throw ApiError.unprocessable('tls_not_ready', `HTTPS for ${domain.host} is not ready. Check ports 80/443 and retry Check DNS.`)
    }
    await db.transaction(async (tx) => {
      await tx.update(services).set({ domain: domain.host }).where(eq(services.id, service.id))
      const attached = await tx.update(serviceDomains).set({ redirectCode: null })
        .where(and(eq(serviceDomains.id, domain.id), eq(serviceDomains.serviceId, service.id), isNotNull(serviceDomains.verifiedAt))).returning()
      if (!attached.length) throw ApiError.conflict('domain_changed', 'Refresh domains and retry')
      await recordAudit(tx, { orgId, actorUserId: req.userId, action: 'service.domain_primary',
        targetType: 'service', targetId: service.id, metadata: { host: domain.host } })
    })
    await invalidateRoutesForService(app.ctx, service.id)
    return { primary: domain.host }
  })

  app.post('/services/:serviceId/domains/managed/primary', { preHandler: requireServicePermission('service.update') }, async (req) => {
    const { service, orgId } = await loadService(app, req.params as { serviceId: string })
    if (!service.hostname) throw ApiError.unprocessable('internal_service', 'Internal services have no public URL')
    await db.transaction(async (tx) => {
      await tx.update(services).set({ domain: null }).where(eq(services.id, service.id))
      await recordAudit(tx, { orgId, actorUserId: req.userId, action: 'service.domain_primary',
        targetType: 'service', targetId: service.id, metadata: { host: service.hostname } })
    })
    await invalidateRoutesForService(app.ctx, service.id)
    return { primary: service.hostname }
  })

  app.delete('/services/:serviceId/domains/:domainId', { preHandler: requireServicePermission('service.update') }, async (req) => {
    const { serviceId, domainId } = idParams.parse(req.params)
    const { service, orgId } = await loadService(app, { serviceId })
    const [domain] = await db.select().from(serviceDomains).where(and(eq(serviceDomains.id, domainId), eq(serviceDomains.serviceId, service.id))).limit(1)
    if (!domain) throw ApiError.notFound('Domain')
    if (domain.source === 'manifest') throw ApiError.conflict('manifest_owned', 'Remove this domain from fleet.yaml and apply the manifest')
    const body = z.object({ removeDns: z.boolean().optional() }).safeParse(req.body ?? {})
    const removedRecords = body.success && body.data.removeDns ? await removeManagedRecords(app.ctx, domain.id, req.userId) : 0
    await db.transaction(async (tx) => {
      await tx.update(services).set({ domain: null }).where(and(eq(services.id, service.id), eq(services.domain, domain.host)))
      const removed = await tx.delete(serviceDomains).where(and(eq(serviceDomains.id, domain.id), eq(serviceDomains.serviceId, service.id))).returning()
      if (!removed.length) throw ApiError.conflict('domain_changed', 'The domain has already moved or been removed')
      await recordAudit(tx, { orgId, actorUserId: req.userId, action: 'service.domain_removed',
        targetType: 'service', targetId: service.id, metadata: { host: domain.host, removedRecords } })
    })
    await invalidateRouteHosts(app.ctx, [domain.host])
    await invalidateRoutesForService(app.ctx, service.id)
    return { removed: domain.host, removedRecords, primary: service.domain === domain.host ? service.hostname : service.domain ?? service.hostname }
  })

  // Caddy queries this over the private Compose network before issuing TLS.
  // The endpoint returns no account information and fails closed on DB errors.
  app.get('/internal/domain-allowed', async (req, reply) => {
    const q = z.object({ domain: z.string() }).safeParse(req.query)
    if (!q.success) return reply.code(403).send()
    const host = q.data.domain.toLowerCase()
    const [allowed] = await db.select({ id: serviceDomains.id }).from(serviceDomains)
      .innerJoin(services, eq(services.id, serviceDomains.serviceId))
      .where(and(eq(serviceDomains.host, host), eq(serviceDomains.kind, 'custom'),
        isNotNull(serviceDomains.verifiedAt), eq(services.internal, false))).limit(1)
    return reply.code(allowed ? 204 : 403).send()
  })
}
