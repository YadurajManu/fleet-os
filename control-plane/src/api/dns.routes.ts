import { previewRevision } from '../dns/preview.js'
import { and, eq } from 'drizzle-orm'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { dnsConnections, domainDnsConfigs, orgMembers, serviceDomains, services } from '../db/schema.js'
import { detectDnsProvider } from '../dns/detect.js'
import { cloudflareOAuthConfigured, dnsRedirectUri, openDnsSecret, sealDnsSecret } from '../dns/credentials.js'
import { createCloudflareProvider, verifyCloudflareApiToken } from '../dns/cloudflare.js'
import {
  cloudflareAuthorizeUrl, exchangeAuthorizationCode, fetchCloudflareUser, newOAuthState, newPkce, revokeCloudflareToken,
} from '../dns/oauth.js'
import { applyDnsPreview, buildPreview, ingressTarget, provisioningStages, removeManagedRecords } from '../dns/provision.js'
import { domainDns, inspectDomainTls, normalizeDomain } from '../ingress/domains.js'
import { invalidateRouteHosts } from '../ingress/routes.js'
import { recordAudit } from '../lib/audit.js'
import { can } from '../auth/rbac.js'
import { ApiError } from './errors.js'
import { requireFleetPermission, requireUser } from './guards.js'
import { loadService, requireServicePermission } from './services.routes.js'

const uuid = z.string().uuid()

function publicConnection(row: typeof dnsConnections.$inferSelect) {
  return {
    id: row.id,
    provider: row.provider,
    authKind: row.authKind,
    accountId: row.providerAccountId,
    accountName: row.providerAccountName,
    scopes: row.scopes,
    status: row.status,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function requireDomainPermission(permission: 'service.read' | 'service.update') {
  return async function guard(req: FastifyRequest, reply: FastifyReply) {
    await requireUser(req, reply)
    const domainId = (req.params as { id?: string; domainId?: string }).id ?? (req.params as { domainId?: string }).domainId
    if (!domainId || !uuid.safeParse(domainId).success) throw ApiError.badRequest('invalid_domain', 'Domain id required')
    const [domain] = await req.server.ctx.db.select().from(serviceDomains).where(eq(serviceDomains.id, domainId)).limit(1)
    if (!domain) throw ApiError.notFound('Domain')
    ;(req.params as Record<string, string>).serviceId = domain.serviceId
    await requireServicePermission(permission)(req, reply)
  }
}

async function requireOrgAdmin(req: FastifyRequest, reply: FastifyReply) {
  await requireUser(req, reply)
  const fleetId = (req.params as { fleetId?: string }).fleetId ?? (req.query as { fleetId?: string }).fleetId
    ?? (req.body as { fleetId?: string } | undefined)?.fleetId
  if (!fleetId || !uuid.safeParse(fleetId).success) throw ApiError.badRequest('missing_fleet', 'Send a fleet id')
  ;(req.params as Record<string, string>).fleetId = fleetId
  await requireFleetPermission('service.update')(req, reply)
}

function dashboardOrigin(app: FastifyInstance): string {
  return (app.ctx.config.PUBLIC_DASHBOARD_URL ?? '').replace(/\/$/, '')
}

function callbackPage(opts: { ok: boolean; completionId: string; message: string; origin: string }): string {
  const payload = JSON.stringify({ type: 'fleet-dns-oauth', id: opts.completionId, ok: opts.ok })
  const origin = JSON.stringify(opts.origin || '')
  return `<!doctype html><html><head><meta charset="utf-8"><title>Cloudflare</title></head>
<body style="font-family:sans-serif;background:#0b0d10;color:#d7dde5;padding:32px">
<p>${opts.ok ? 'Cloudflare is connected. You can close this window.' : opts.message}</p>
<script>
  const payload = ${payload};
  const origin = ${origin};
  try { if (window.opener && origin) window.opener.postMessage(payload, origin); } catch (e) {}
  if (window.opener) window.close();
  else if (origin) location.replace(origin + '/settings?cloudflare=' + (payload.ok ? 'connected' : 'failed') + '&completion=' + payload.id);
</script></body></html>`
}

export async function dnsRoutes(app: FastifyInstance) {
  const { db, redis, config } = app.ctx

  app.post('/dns/detect', { preHandler: requireUser }, async (req) => {
    const body = z.object({ host: z.string().min(1).max(253) }).safeParse(req.body)
    if (!body.success) throw ApiError.badRequest('invalid_domain', 'Send { host }')
    try {
      const detected = await detectDnsProvider(body.data.host)
      return {
        ...detected,
        oauthConfigured: cloudflareOAuthConfigured(config),
        manual: true,
        domainConnectReady: false,
      }
    } catch (error) {
      throw ApiError.unprocessable('invalid_domain', (error as Error).message)
    }
  })

  app.get('/integrations', { preHandler: requireUser }, async (req) => {
    const memberships = await db.select({ orgId: orgMembers.orgId, role: orgMembers.role }).from(orgMembers)
      .where(eq(orgMembers.userId, req.userId!))
    const orgId = memberships.find((row) => can(row.role, 'service.read'))?.orgId
    if (!orgId) return { oauthConfigured: cloudflareOAuthConfigured(config), redirectUri: dnsRedirectUri(config), connections: [] }
    const rows = await db.select().from(dnsConnections).where(eq(dnsConnections.orgId, orgId))
    return {
      oauthConfigured: cloudflareOAuthConfigured(config),
      redirectUri: dnsRedirectUri(config),
      connections: rows.map(publicConnection),
    }
  })

  app.get('/fleets/:fleetId/integrations', { preHandler: requireFleetPermission('service.read') }, async (req) => {
    const rows = await db.select().from(dnsConnections).where(eq(dnsConnections.orgId, req.orgId!))
    return { oauthConfigured: cloudflareOAuthConfigured(config), connections: rows.map(publicConnection) }
  })

  app.post('/integrations/cloudflare/authorize', { preHandler: requireUser }, async (req, reply) => {
    if (!cloudflareOAuthConfigured(config)) throw ApiError.unprocessable('cloudflare_oauth_unconfigured', 'This control plane has no Cloudflare OAuth client configured')
    const body = z.object({
      domainId: uuid,
      zoneId: z.string().optional(),
      popup: z.boolean().optional(),
    }).safeParse(req.body)
    if (!body.success) throw ApiError.badRequest('invalid_authorize', 'Send { domainId }')
    const [domain] = await db.select().from(serviceDomains).where(eq(serviceDomains.id, body.data.domainId)).limit(1)
    if (!domain || domain.kind !== 'custom') throw ApiError.notFound('Domain')
    ;(req.params as Record<string, string>).serviceId = domain.serviceId
    await requireServicePermission('service.update')(req, reply)
    const { service, orgId } = await loadService(app, { serviceId: domain.serviceId })
    const allowed = await redis.set(`dns-oauth-rate:${req.userId}`, '1', 'EX', 2, 'NX')
    if (!allowed) throw ApiError.tooManyRequests('oauth_too_soon', 'Wait a moment before starting Cloudflare authorization again')

    const state = newOAuthState()
    const pkce = newPkce()
    const completionId = randomBytes(18).toString('base64url')
    await redis.set(`dns:oauth:${state}`, JSON.stringify({
      orgId, userId: req.userId, serviceId: service.id, domainId: domain.id, host: domain.host,
      verifier: pkce.verifier, completionId, popup: body.data.popup !== false, zoneId: body.data.zoneId ?? null,
    }), 'EX', 600)

    const existing = await db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.domainId, domain.id)).limit(1)
    if (!existing[0]) {
      await db.insert(domainDnsConfigs).values({
        domainId: domain.id, serviceId: service.id, orgId, hostname: domain.host,
        state: 'AWAITING_AUTHORIZATION', detectedProvider: 'cloudflare',
      })
    } else {
      await db.update(domainDnsConfigs).set({ state: 'AWAITING_AUTHORIZATION', lastError: null, updatedAt: new Date() })
        .where(eq(domainDnsConfigs.id, existing[0].id))
    }

    return { url: cloudflareAuthorizeUrl(config, { state, challenge: pkce.challenge }), state, completionId }
  })

  app.get('/integrations/cloudflare/callback', async (req, reply) => {
    const query = z.object({
      code: z.string().optional(),
      state: z.string().optional(),
      error: z.string().optional(),
      error_description: z.string().optional(),
    }).safeParse(req.query)
    const origin = dashboardOrigin(app)
    const fail = (message: string, completionId = 'invalid') =>
      reply.type('text/html').send(callbackPage({ ok: false, completionId, message, origin }))

    if (!query.success || !query.data.state) return fail('Authorization state was missing.')
    const raw = await redis.getdel(`dns:oauth:${query.data.state}`)
    if (!raw) return fail('That authorization link expired or was already used.')
    const session = JSON.parse(raw) as {
      orgId: string; userId: string; serviceId: string; domainId: string; host: string
      verifier: string; completionId: string; zoneId: string | null
    }
    const [member] = await db.select({ role: orgMembers.role }).from(orgMembers)
      .where(and(eq(orgMembers.orgId, session.orgId), eq(orgMembers.userId, session.userId))).limit(1)
    const [binding] = await db.select({ id: domainDnsConfigs.id }).from(domainDnsConfigs)
      .where(and(eq(domainDnsConfigs.domainId, session.domainId), eq(domainDnsConfigs.orgId, session.orgId),
        eq(domainDnsConfigs.serviceId, session.serviceId), eq(domainDnsConfigs.hostname, session.host))).limit(1)
    if (!binding || !member || !can(member.role, 'service.update')) return fail('Domain access changed. Restart authorization.')
    if (query.data.error || !query.data.code) {
      await redis.set(`dns:oauth:done:${session.completionId}`, JSON.stringify({ userId: session.userId, ok: false, error: 'Authorization cancelled' }), 'EX', 600)
      await db.update(domainDnsConfigs).set({ state: 'FAILED', lastError: 'Cloudflare authorization was cancelled or denied', updatedAt: new Date() })
        .where(eq(domainDnsConfigs.domainId, session.domainId))
      return fail('Cloudflare authorization was cancelled.', session.completionId)
    }

    try {
      const tokens = await exchangeAuthorizationCode(config, { code: query.data.code, verifier: session.verifier })
      const provider = createCloudflareProvider(tokens.accessToken)
      const check = await provider.validate()
      if (!check.ok) throw new Error(check.error || 'Cloudflare did not accept the authorization')
      const profile = await fetchCloudflareUser(tokens.accessToken)
      const [connection] = await db.insert(dnsConnections).values({
        orgId: session.orgId,
        createdByUserId: session.userId,
        provider: 'cloudflare',
        authKind: 'oauth',
        providerAccountId: check.accountId ?? profile.id,
        providerAccountName: check.accountName ?? profile.name,
        encryptedAccessToken: sealDnsSecret(tokens.accessToken, config),
        encryptedRefreshToken: tokens.refreshToken ? sealDnsSecret(tokens.refreshToken, config) : null,
        tokenExpiresAt: tokens.expiresAt,
        scopes: tokens.scopes,
        status: 'connected',
      }).returning()
      await db.update(domainDnsConfigs).set({
        connectionId: connection!.id, provider: 'cloudflare', state: 'AUTHORIZED', lastError: null, updatedAt: new Date(),
      }).where(eq(domainDnsConfigs.domainId, session.domainId))
      await redis.set(`dns:oauth:done:${session.completionId}`, JSON.stringify({
        userId: session.userId, ok: true, connectionId: connection!.id, domainId: session.domainId,
      }), 'EX', 600)
      return reply.type('text/html').send(callbackPage({ ok: true, completionId: session.completionId, message: 'Connected', origin }))
    } catch (error) {
      await redis.set(`dns:oauth:done:${session.completionId}`, JSON.stringify({ userId: session.userId, ok: false, error: 'Cloudflare authorization failed' }), 'EX', 600)
      await db.update(domainDnsConfigs).set({ state: 'FAILED', lastError: 'Cloudflare authorization could not be completed. Reconnect to retry.', updatedAt: new Date() })
        .where(eq(domainDnsConfigs.domainId, session.domainId))
      return fail('Cloudflare authorization could not be completed.', session.completionId)
    }
  })

  app.get('/integrations/cloudflare/complete/:id', { preHandler: requireUser }, async (req) => {
    const id = z.string().min(8).max(64).parse((req.params as { id: string }).id)
    const raw = await redis.get(`dns:oauth:done:${id}`)
    if (!raw) return { pending: true }
    const { userId, ...result } = JSON.parse(raw)
    if (userId !== req.userId) throw ApiError.notFound('Authorization')
    return { pending: false, ...result }
  })

  app.post('/integrations/cloudflare/token', { preHandler: requireOrgAdmin }, async (req) => {
    const body = z.object({ token: z.string().min(20).max(200), fleetId: uuid.optional() }).safeParse(req.body)
    if (!body.success) throw ApiError.badRequest('invalid_token', 'Send a restricted Cloudflare API token')
    await verifyCloudflareApiToken(body.data.token)
    const provider = createCloudflareProvider(body.data.token)
    const check = await provider.validate()
    if (!check.ok) throw ApiError.unprocessable('token_rejected', check.error || 'Cloudflare rejected that token')
    const [connection] = await db.insert(dnsConnections).values({
      orgId: req.orgId!,
      createdByUserId: req.userId,
      provider: 'cloudflare',
      authKind: 'api_token',
      providerAccountId: check.accountId,
      providerAccountName: check.accountName,
      encryptedAccessToken: sealDnsSecret(body.data.token, config),
      status: 'connected',
      scopes: 'zone.read dns.write',
    }).returning()
    return { connection: publicConnection(connection!) }
  })

  app.delete('/integrations/:id', { preHandler: requireUser }, async (req) => {
    const id = uuid.parse((req.params as { id: string }).id)
    const [connection] = await db.select().from(dnsConnections).where(eq(dnsConnections.id, id)).limit(1)
    if (!connection) throw ApiError.notFound('Integration')
    const membership = await db.select({ role: orgMembers.role }).from(orgMembers)
      .where(and(eq(orgMembers.orgId, connection.orgId), eq(orgMembers.userId, req.userId!))).limit(1)
    if (!membership[0] || !can(membership[0].role, 'service.update')) throw ApiError.notFound('Integration')
    if (connection.authKind === 'oauth') {
      await revokeCloudflareToken(config, openDnsSecret(connection.encryptedAccessToken, config))
    }
    await db.update(dnsConnections).set({
      status: 'revoked',
      encryptedAccessToken: sealDnsSecret('revoked', config),
      encryptedRefreshToken: null,
      updatedAt: new Date(),
    }).where(eq(dnsConnections.id, id))
    await db.update(domainDnsConfigs).set({ state: 'DISCONNECTED', connectionId: null, updatedAt: new Date() })
      .where(eq(domainDnsConfigs.connectionId, id))
    return { disconnected: id }
  })

  app.get('/integrations/:id/zones', { preHandler: requireUser }, async (req) => {
    const id = uuid.parse((req.params as { id: string }).id)
    const host = z.string().optional().parse((req.query as { host?: string }).host)
    const [connection] = await db.select().from(dnsConnections).where(eq(dnsConnections.id, id)).limit(1)
    if (!connection || connection.status !== 'connected') throw ApiError.notFound('Integration')
    const membership = await db.select({ role: orgMembers.role }).from(orgMembers)
      .where(and(eq(orgMembers.orgId, connection.orgId), eq(orgMembers.userId, req.userId!))).limit(1)
    if (!membership[0]) throw ApiError.notFound('Integration')
    const provider = createCloudflareProvider(openDnsSecret(connection.encryptedAccessToken, config))
    const zones = host ? await provider.findZonesForHost(normalizeDomain(host)) : await provider.listZones()
    return { zones }
  })

  app.post('/domains/:id/dns/preview', { preHandler: requireDomainPermission('service.update') }, async (req) => {
    const domainId = (req.params as { id: string }).id
    const body = z.object({ zoneId: z.string().optional(), connectionId: uuid.optional() }).safeParse(req.body ?? {})
    if (!body.success) throw ApiError.badRequest('invalid_preview', 'Send an optional zoneId')
    if (body.data.connectionId) {
      const [connection] = await db.select().from(dnsConnections).where(and(eq(dnsConnections.id, body.data.connectionId), eq(dnsConnections.orgId, req.orgId!))).limit(1)
      if (!connection) throw ApiError.notFound('Integration')
      const [configRow] = await db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.domainId, domainId)).limit(1)
      if (configRow) await db.update(domainDnsConfigs).set({ connectionId: connection.id, updatedAt: new Date() }).where(eq(domainDnsConfigs.id, configRow.id))
    }
    try {
      const built = await buildPreview(app.ctx, domainId, body.data.zoneId)
      await db.update(domainDnsConfigs).set({
        state: built.preview.conflicts.length ? 'AWAITING_CONFIRMATION' : 'AUTHORIZED',
        zoneId: built.zoneId, zoneName: built.zoneName, updatedAt: new Date(),
      }).where(eq(domainDnsConfigs.domainId, domainId))
      return { ...built, revision: previewRevision(built) }
    } catch (error) {
      const zones = (error as { zones?: unknown }).zones
      if (zones) throw ApiError.unprocessable('zone_choice_required', (error as Error).message, { zones })
      throw ApiError.unprocessable('dns_preview_failed', (error as Error).message)
    }
  })

  app.post('/domains/:id/dns/configure', { preHandler: requireDomainPermission('service.update') }, async (req) => {
    const domainId = (req.params as { id: string }).id
    const body = z.object({ revision: z.string().optional(), confirmReplace: z.boolean().optional(), zoneId: z.string().optional() }).safeParse(req.body ?? {})
    if (!body.success) throw ApiError.badRequest('invalid_configure', 'Send { confirmReplace }')
    try {
      const preview = await applyDnsPreview(app.ctx, {
        domainId, actorUserId: req.userId, revision: body.data.revision, confirmReplace: Boolean(body.data.confirmReplace), zoneId: body.data.zoneId,
      })
      if (preview.conflicts.length && !body.data.confirmReplace) {
        throw ApiError.conflict('dns_conflict', 'Existing DNS records must be confirmed before they are replaced')
      }
      return { preview, status: 'VERIFYING_OWNERSHIP' }
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw ApiError.unprocessable('dns_configure_failed', (error as Error).message)
    }
  })

  app.get('/domains/:id/status', { preHandler: requireDomainPermission('service.read') }, async (req) => {
    const domainId = (req.params as { id: string }).id
    const [domain] = await db.select().from(serviceDomains).where(eq(serviceDomains.id, domainId)).limit(1)
    const [configRow] = await db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.domainId, domainId)).limit(1)
    return {
      domain,
      provisioning: configRow ? {
        state: configRow.state,
        provider: configRow.provider,
        zoneName: configRow.zoneName,
        tlsStatus: configRow.tlsStatus,
        lastVerifiedAt: configRow.lastVerifiedAt,
        lastError: configRow.lastError,
        ownershipVerified: configRow.ownershipVerified,
        stages: domain ? provisioningStages({
          state: configRow.state, connectionId: configRow.connectionId, managedRecords: configRow.managedRecords,
          ownershipVerified: configRow.ownershipVerified, tlsStatus: configRow.tlsStatus,
          verifiedAt: domain.verifiedAt, tlsVerifiedAt: domain.tlsVerifiedAt,
        }) : [],
      } : null,
    }
  })

  app.post('/domains/:id/verify', { preHandler: requireDomainPermission('service.update') }, async (req) => {
    const domainId = (req.params as { id: string }).id
    const [domain] = await db.select().from(serviceDomains).where(eq(serviceDomains.id, domainId)).limit(1)
    if (!domain) throw ApiError.notFound('Domain')
    const target = ingressTarget(config.INGRESS_ZONE)
    const dns = await domainDns(domain.host, domain.challenge, target)
    const tls = dns.ownership && dns.routing && dns.targetA[0] ? await inspectDomainTls(domain.host, dns.targetA[0]) : { ok: false, error: null }
    if ((dns.ownership && dns.routing) !== Boolean(domain.verifiedAt) || tls.ok !== Boolean(domain.tlsVerifiedAt)) {
      await db.update(serviceDomains).set({
        verifiedAt: dns.ownership && dns.routing ? domain.verifiedAt ?? new Date() : dns.ownership ? domain.verifiedAt : null,
        tlsVerifiedAt: tls.ok ? new Date() : null,
      }).where(eq(serviceDomains.id, domain.id))
      await invalidateRouteHosts(app.ctx, [domain.host])
    }
    const state = dns.ownership && dns.routing && tls.ok ? 'ACTIVE'
      : !dns.ownership ? 'VERIFYING_OWNERSHIP'
      : !dns.routing ? 'WAITING_FOR_PROPAGATION'
      : 'PROVISIONING_TLS'
    await db.update(domainDnsConfigs).set({
      ownershipVerified: dns.ownership,
      lastVerifiedAt: new Date(),
      tlsStatus: tls.ok ? 'active' : 'pending',
      state,
      lastError: tls.ok ? null : !dns.ownership || !dns.routing ? dns.detail : tls.error,
      nextRetryAt: new Date(),
      updatedAt: new Date(),
    }).where(eq(domainDnsConfigs.domainId, domainId))
    return { ownership: dns.ownership, routing: dns.routing, tls: tls.ok, detail: dns.detail, publication: dns.publication, recursive: dns.recursive }
  })

  app.post('/domains/:id/retry', { preHandler: requireDomainPermission('service.update') }, async (req) => {
    const domainId = (req.params as { id: string }).id
    const [configRow] = await db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.domainId, domainId)).limit(1)
    if (!configRow) throw ApiError.unprocessable('missing_config', 'Run Check DNS for this legacy domain')
    if (['AWAITING_CONFIRMATION', 'AUTHORIZED', 'AWAITING_AUTHORIZATION'].includes(configRow.state))
      throw ApiError.conflict('confirmation_needed', 'Finish authorization and review the DNS preview first')
    const nextState = 'VERIFYING_OWNERSHIP'
    await db.update(domainDnsConfigs).set({
      state: nextState, retryCount: 0, nextRetryAt: new Date(), lastError: null, updatedAt: new Date(),
    }).where(eq(domainDnsConfigs.domainId, domainId))
    return { retrying: true, state: nextState }
  })

  app.post('/domains/:id/reconnect', { preHandler: requireDomainPermission('service.update') }, async (req) => {
    const domainId = (req.params as { id: string }).id
    await db.update(domainDnsConfigs).set({ state: 'AWAITING_AUTHORIZATION', lastError: null, updatedAt: new Date() })
      .where(eq(domainDnsConfigs.domainId, domainId))
    return { reconnect: true, domainId }
  })

  app.delete('/domains/:id', { preHandler: requireDomainPermission('service.update') }, async (req) => {
    const domainId = (req.params as { id: string }).id
    const body = z.object({ removeDns: z.boolean().optional() }).safeParse(req.body ?? {})
    const [domain] = await db.select().from(serviceDomains).where(eq(serviceDomains.id, domainId)).limit(1)
    if (!domain) throw ApiError.notFound('Domain')
    if (domain.source === 'manifest') throw ApiError.conflict('manifest_owned', 'Remove this domain from fleet.yaml and apply the manifest')
    const { service, orgId } = await loadService(app, { serviceId: domain.serviceId })
    let removedRecords = 0
    if (body.success && body.data.removeDns) removedRecords = await removeManagedRecords(app.ctx, domainId, req.userId)
    await db.transaction(async (tx) => {
      if (service.domain === domain.host) await tx.update(services).set({ domain: null }).where(eq(services.id, service.id))
      await tx.delete(serviceDomains).where(eq(serviceDomains.id, domain.id))
      await recordAudit(tx, { orgId, actorUserId: req.userId, action: 'service.domain_removed',
        targetType: 'service', targetId: service.id, metadata: { host: domain.host, removedRecords } })
    })
    await invalidateRouteHosts(app.ctx, [domain.host])
    return { removed: domain.host, removedRecords }
  })

  app.post('/services/:serviceId/domains/:domainId/dns/attach', { preHandler: requireServicePermission('service.update') }, async (req) => {
    const { serviceId, domainId } = z.object({ serviceId: uuid, domainId: uuid }).parse(req.params)
    const { service, orgId } = await loadService(app, { serviceId })
    const [domain] = await db.select().from(serviceDomains).where(and(eq(serviceDomains.id, domainId), eq(serviceDomains.serviceId, service.id))).limit(1)
    if (!domain) throw ApiError.notFound('Domain')
    const detected = await detectDnsProvider(domain.host)
    const [existing] = await db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.domainId, domain.id)).limit(1)
    if (!existing) {
      await db.insert(domainDnsConfigs).values({
        domainId: domain.id, serviceId: service.id, orgId, hostname: domain.host,
        state: 'VERIFYING_OWNERSHIP',
        detectedProvider: detected.provider,
      })
    } else {
      await db.update(domainDnsConfigs).set({ detectedProvider: detected.provider })
        .where(eq(domainDnsConfigs.id, existing.id))
    }
    return { detected, oauthConfigured: cloudflareOAuthConfigured(config) }
  })
}
