import { randomUUID } from 'node:crypto'
import { and, eq, lte, or, isNull } from 'drizzle-orm'
import type { AppContext } from '../api/context.js'
import { dnsChangeAudits, dnsConnections, domainDnsConfigs, serviceDomains } from '../db/schema.js'
import { domainDns, inspectDomainTls } from '../ingress/domains.js'
import { invalidateRouteHosts } from '../ingress/routes.js'
import { lookupAuthoritative, lookupPublic, resolvePublicAddresses } from './lookup.js'
import { createCloudflareProvider, CloudflareApiError } from './cloudflare.js'
import { openDnsSecret, sealDnsSecret } from './credentials.js'
import { refreshAccessToken } from './oauth.js'
import { desiredFleetRecords, previewDnsChanges, previewRevision, type DnsPreview } from './preview.js'
import type { DnsProvider } from './provider.js'

export const PROVISION_STATES = [
  'PENDING', 'DETECTING_PROVIDER', 'AWAITING_AUTHORIZATION', 'AUTHORIZED', 'AWAITING_CONFIRMATION',
  'CONFIGURING_DNS', 'VERIFYING_OWNERSHIP', 'WAITING_FOR_PROPAGATION', 'CONFIGURING_INGRESS',
  'PROVISIONING_TLS', 'ACTIVE', 'DEGRADED', 'FAILED', 'DISCONNECTED',
] as const

export type ProvisionState = typeof PROVISION_STATES[number]

const ACTIVE_WORK: ProvisionState[] = [
  'CONFIGURING_DNS', 'VERIFYING_OWNERSHIP', 'WAITING_FOR_PROPAGATION', 'CONFIGURING_INGRESS', 'PROVISIONING_TLS', 'DEGRADED',
]

const STALLED_STATES: ProvisionState[] = [
  'CONFIGURING_DNS', 'VERIFYING_OWNERSHIP', 'WAITING_FOR_PROPAGATION', 'CONFIGURING_INGRESS', 'PROVISIONING_TLS', 'DEGRADED', 'FAILED',
]

export type ProvisioningStage = {
  id: 'cloudflare' | 'dns_records' | 'ownership' | 'routing' | 'ingress' | 'tls' | 'https'
  label: string
  done: boolean
  current: boolean
}

export function provisioningStages(input: {
  state: string
  connectionId: string | null
  managedRecords: Array<{ id: string }>
  ownershipVerified: boolean
  tlsStatus: string | null
  verifiedAt: Date | string | null
  tlsVerifiedAt: Date | string | null
}): ProvisioningStage[] {
  const records = input.managedRecords.length > 0
    || ['VERIFYING_OWNERSHIP', 'WAITING_FOR_PROPAGATION', 'CONFIGURING_INGRESS', 'PROVISIONING_TLS', 'ACTIVE', 'DEGRADED'].includes(input.state)
  const ownership = input.ownershipVerified || Boolean(input.verifiedAt)
  const routing = Boolean(input.verifiedAt) || ['CONFIGURING_INGRESS', 'PROVISIONING_TLS', 'ACTIVE'].includes(input.state)
  const ingress = routing
  const https = input.state !== 'DEGRADED' && Boolean(input.tlsVerifiedAt)
  const tlsStarted = https || input.state === 'PROVISIONING_TLS' || input.tlsStatus === 'pending' || input.tlsStatus === 'blocked'
  const flags = [
    { id: 'cloudflare' as const, label: 'Cloudflare connected', done: Boolean(input.connectionId) },
    { id: 'dns_records' as const, label: 'DNS records created', done: records },
    { id: 'ownership' as const, label: 'Ownership verified', done: ownership },
    { id: 'routing' as const, label: 'DNS routing verified', done: routing },
    { id: 'ingress' as const, label: 'Ingress configured', done: ingress },
    { id: 'tls' as const, label: 'SSL certificate provisioning', done: https, currentHint: tlsStarted && !https },
    { id: 'https' as const, label: 'HTTPS active', done: https },
  ]
  const stages = input.connectionId || input.state === 'AWAITING_AUTHORIZATION' ? flags : flags.slice(2)
  const currentId = stages.find((stage) => !stage.done)?.id
  return stages.map((stage) => ({
    id: stage.id,
    label: stage.label,
    done: stage.done,
    current: stage.id === currentId || Boolean(stage.currentHint),
  }))
}

export function ingressTarget(zone: string): string {
  return `fleetregistry.${zone.toLowerCase()}`
}

export async function connectionToken(ctx: AppContext, connectionId: string): Promise<{ token: string; provider: DnsProvider }> {
  // Re-read expiry under the row lock so waiting workers reuse the rotated token.
  const result = await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(dnsConnections).where(eq(dnsConnections.id, connectionId)).limit(1).for('update')
    if (!row || row.status === 'revoked') throw new Error('DNS provider connection is not available')
    let access = openDnsSecret(row.encryptedAccessToken, ctx.config)
    const refresh = row.encryptedRefreshToken ? openDnsSecret(row.encryptedRefreshToken, ctx.config) : null
    const expiring = row.tokenExpiresAt && row.tokenExpiresAt.getTime() < Date.now() + 60_000
    if (expiring && refresh && row.authKind === 'oauth') {
      try {
        const next = await refreshAccessToken(ctx.config, refresh)
        access = next.accessToken
        await tx.update(dnsConnections).set({
          encryptedAccessToken: sealDnsSecret(next.accessToken, ctx.config),
          encryptedRefreshToken: next.refreshToken ? sealDnsSecret(next.refreshToken, ctx.config) : row.encryptedRefreshToken,
          tokenExpiresAt: next.expiresAt,
          scopes: next.scopes ?? row.scopes,
          status: 'connected',
          lastError: null,
          updatedAt: new Date(),
        }).where(eq(dnsConnections.id, row.id))
      } catch {
        await tx.update(dnsConnections).set({ status: 'expired', lastError: 'Cloudflare refresh failed. Reconnect the integration.', updatedAt: new Date() }).where(eq(dnsConnections.id, row.id))
        return null
      }
    }
    return { token: access, provider: createCloudflareProvider(access) }
  })
  if (!result) throw new Error('Cloudflare refresh failed. Reconnect the integration.')
  return result
}

async function setState(ctx: AppContext, id: string, patch: Partial<typeof domainDnsConfigs.$inferInsert>) {
  await ctx.db.update(domainDnsConfigs).set({ ...patch, updatedAt: new Date() }).where(eq(domainDnsConfigs.id, id))
}

function backoffMs(retry: number): number {
  return Math.min(15 * 60_000, 5_000 * 2 ** Math.min(retry, 8))
}

export async function buildPreview(ctx: AppContext, domainId: string, zoneId?: string): Promise<{
  preview: DnsPreview
  zoneId: string
  zoneName: string
  connectionId: string
}> {
  const [config] = await ctx.db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.domainId, domainId)).limit(1)
  if (!config?.connectionId) throw new Error('Connect a DNS provider before previewing changes')
  const [domain] = await ctx.db.select().from(serviceDomains).where(eq(serviceDomains.id, domainId)).limit(1)
  if (!domain?.challenge) throw new Error('Domain is missing an ownership challenge')
  const { provider } = await connectionToken(ctx, config.connectionId)
  const zones = await provider.findZonesForHost(domain.host)
  if (!zones.length) throw new Error('This Cloudflare authorization cannot see a zone for that hostname')
  const zone = zoneId ? zones.find((item) => item.id === zoneId) : zones[0]
  if (!zone) throw new Error('That zone is not available on the connected Cloudflare account')
  if (zones.length > 1 && !zoneId && !config.zoneId) {
    throw Object.assign(new Error('Choose which Cloudflare zone should own this hostname'), { zones })
  }
  const chosen = zoneId ? zone : (config.zoneId ? zones.find((item) => item.id === config.zoneId) ?? zone : zone)
  const target = ingressTarget(ctx.config.INGRESS_ZONE)
  const targetAddresses = await resolvePublicAddresses(target).catch(() => [] as string[])
  if (domain.host === chosen.name && !targetAddresses.length) {
    throw new Error(`Could not resolve ${target} to an ingress address`)
  }
  const desired = desiredFleetRecords({
    host: domain.host, zone: chosen.name, challenge: domain.challenge, target, targetAddresses,
  })
  const existing = [
    ...await provider.listRecords(chosen.id, domain.host),
    ...await provider.listRecords(chosen.id, `_fleet-challenge.${domain.host}`),
  ]
  return {
    preview: previewDnsChanges({ host: domain.host, zone: chosen.name, desired, existing }),
    zoneId: chosen.id,
    zoneName: chosen.name,
    connectionId: config.connectionId,
  }
}

export async function applyDnsPreview(ctx: AppContext, opts: {
  domainId: string
  actorUserId?: string
  revision?: string | undefined
  confirmReplace: boolean
  zoneId?: string
}): Promise<DnsPreview> {
  const built = await buildPreview(ctx, opts.domainId, opts.zoneId)
  if (opts.confirmReplace && opts.revision !== previewRevision(built)) {
    throw new Error('DNS records changed or confirmation expired. Preview the records again before replacing them.')
  }
  if (built.preview.conflicts.length && !opts.confirmReplace) {
    const [config] = await ctx.db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.domainId, opts.domainId)).limit(1)
    if (config) await setState(ctx, config.id, { state: 'AWAITING_CONFIRMATION', zoneId: built.zoneId, zoneName: built.zoneName, lastError: null })
    return built.preview
  }
  const [config] = await ctx.db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.domainId, opts.domainId)).limit(1)
  if (!config || config.connectionId !== built.connectionId) throw new Error('DNS connection changed. Preview again.')
  const { provider } = await connectionToken(ctx, built.connectionId)
  await setState(ctx, config.id, { state: 'CONFIGURING_DNS', zoneId: built.zoneId, zoneName: built.zoneName, lastError: null })
  const managed: Array<{ id: string; type: string; name: string; content: string }> = []

  const removals = new Map(built.preview.conflicts.flatMap(change => change.existing.map(r => [r.id, r] as const)))
  const posts = built.preview.changes.filter(change => change.action !== 'keep').map(change => change.desired)
  for (const change of built.preview.changes.filter(change => change.action === 'keep')) {
    for (const record of change.existing) {
      if (removals.has(record.id)) throw new Error('Overlapping DNS changes. Review the zone before retrying.')
      const owned = config.managedRecords.find(item => item.id === record.id && item.content === record.content)
      if (owned) managed.push(owned)
    }
  }
  // The provider commits the whole set or rejects it. Never delete first and
  // leave a live hostname empty if creating its replacement fails.
  const createdRecords = await provider.applyBatch(built.zoneId, [...removals.keys()], posts)
  const audit = {
    orgId: config.orgId, actorUserId: opts.actorUserId, domainId: opts.domainId,
    connectionId: built.connectionId, hostname: config.hostname,
  }
  for (const record of removals.values()) {
    await ctx.db.insert(dnsChangeAudits).values({
      ...audit, operation: 'delete', providerRecordId: record.id, previous: record, next: null, result: 'replaced_conflict',
    })
  }
  for (const created of createdRecords) {
    managed.push({ id: created.id, type: created.type, name: created.name, content: created.content })
    await ctx.db.insert(dnsChangeAudits).values({
      ...audit, operation: 'create', providerRecordId: created.id, previous: null, next: created, result: 'ok',
    })
  }

  await setState(ctx, config.id, {
    state: 'VERIFYING_OWNERSHIP',
    managedRecords: managed,
    retryCount: 0,
    nextRetryAt: new Date(),
  })
  return built.preview
}

async function caaAllowsLetsEncrypt(host: string): Promise<boolean> {
  const labels = host.split('.')
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join('.')
    let records: string[] = []
    try {
      const auth = await lookupAuthoritative(name, 'CAA')
      records = auth.values.length ? auth.values : (await lookupPublic(name, 'CAA')).values
    } catch {
      continue
    }
    if (!records.length) continue
    const issue = records.filter((record) => record.startsWith('issue=') || record.startsWith('issuewild='))
    if (!issue.length) return true
    return issue.some((record) => record.toLowerCase().includes('letsencrypt.org'))
  }
  return true
}

function dnsWaitMessage(dns: Awaited<ReturnType<typeof domainDns>>): string {
  if (!dns.ownership) return dns.detail ?? 'Waiting for the ownership TXT record to publish'
  if (dns.publication === 'unpublished') return dns.detail ?? 'Authoritative DNS has not published the routing records yet'
  if (!dns.routing) return dns.detail ?? 'Routing records do not yet point at the Fleet ingress'
  if (dns.recursive === 'stale') return 'Authoritative DNS is published; waiting for remaining recursive resolvers'
  return dns.detail ?? 'Waiting for DNS to publish'
}

export async function advanceProvisioning(ctx: AppContext, configId: string): Promise<void> {
  const owner = randomUUID()
  const key = `dns-provision:${configId}`
  const lock = await ctx.redis.set(key, owner, 'EX', 90, 'NX')
  if (!lock) return
  try {
    const [config] = await ctx.db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.id, configId)).limit(1)
    if (!config) return
    if (config.state === 'FAILED' && /authorization was cancelled|authorization could not/i.test(config.lastError ?? '')) return
    const [domain] = await ctx.db.select().from(serviceDomains).where(eq(serviceDomains.id, config.domainId)).limit(1)
    if (!domain) return
    const target = ingressTarget(ctx.config.INGRESS_ZONE)

    if (config.state === 'CONFIGURING_DNS') {
      await applyDnsPreview(ctx, { domainId: domain.id, confirmReplace: false, zoneId: config.zoneId ?? undefined })
      return
    }

    const dns = await domainDns(domain.host, domain.challenge, target)
    if (!dns.ownership || !dns.routing) {
      const retry = config.retryCount + 1
      const failed = retry >= 40
      const waitingOwnership = !dns.ownership
      await setState(ctx, config.id, {
        state: failed ? 'FAILED' : waitingOwnership ? 'VERIFYING_OWNERSHIP' : 'WAITING_FOR_PROPAGATION',
        lastError: failed ? `DNS did not publish in time: ${dnsWaitMessage(dns)}` : dnsWaitMessage(dns),
        retryCount: retry,
        nextRetryAt: new Date(Date.now() + backoffMs(retry)),
        ownershipVerified: dns.ownership,
      })
      return
    }

    if (!domain.verifiedAt) {
      await ctx.db.update(serviceDomains).set({ verifiedAt: new Date(), tlsVerifiedAt: null }).where(eq(serviceDomains.id, domain.id))
      await invalidateRouteHosts(ctx, [domain.host])
    }
    await setState(ctx, config.id, { state: 'CONFIGURING_INGRESS', ownershipVerified: true, lastError: null })

    if (!(await caaAllowsLetsEncrypt(domain.host))) {
      await setState(ctx, config.id, { state: 'FAILED', lastError: 'CAA records on this domain do not allow Let\'s Encrypt', tlsStatus: 'blocked', nextRetryAt: new Date(Date.now() + 15 * 60_000) })
      return
    }

    await setState(ctx, config.id, { state: 'PROVISIONING_TLS', tlsStatus: 'pending' })
    const tls = dns.targetA.length > 0 ? await inspectDomainTls(domain.host, dns.targetA[0]!) : { ok: false, error: 'Fleet ingress has no public A record' }
    if (!tls.ok) {
      const retry = config.retryCount + 1
      const reason = tls.error ?? 'HTTPS certificate is not ready'
      await setState(ctx, config.id, {
        state: retry >= 40 ? 'FAILED' : 'PROVISIONING_TLS',
        lastError: retry >= 40 ? `HTTPS certificate was not issued in time: ${reason}` : `Waiting for the HTTPS certificate: ${reason}`,
        retryCount: retry,
        nextRetryAt: new Date(Date.now() + backoffMs(retry)),
        tlsStatus: 'pending',
      })
      return
    }
    await ctx.db.update(serviceDomains).set({ tlsVerifiedAt: new Date(), certificateExpiresAt: tls.expiresAt ?? null }).where(eq(serviceDomains.id, domain.id))
    await setState(ctx, config.id, {
      state: 'ACTIVE', tlsStatus: 'active', lastError: null, lastVerifiedAt: new Date(), retryCount: 0, nextRetryAt: new Date(Date.now() + 60 * 60_000),
    })
  } catch (error) {
    const retryAfter = error instanceof CloudflareApiError ? error.retryAfterMs : undefined
    const [config] = await ctx.db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.id, configId)).limit(1)
    if (!config) return
    const retry = config.retryCount + 1
    await setState(ctx, config.id, {
      state: retry >= 12 ? 'FAILED' : config.state,
      lastError: (error as Error).message,
      retryCount: retry,
      nextRetryAt: new Date(Date.now() + (retryAfter ?? backoffMs(retry))),
    })
  } finally {
    await ctx.redis.eval(
      "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
      1, key, owner,
    )
  }
}

export async function recheckActiveDomain(ctx: AppContext, configId: string): Promise<void> {
  const [config] = await ctx.db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.id, configId)).limit(1)
  if (!config || (config.state !== 'ACTIVE' && config.state !== 'DEGRADED')) return
  const [domain] = await ctx.db.select().from(serviceDomains).where(eq(serviceDomains.id, config.domainId)).limit(1)
  if (!domain) return
  const dns = await domainDns(domain.host, domain.challenge, ingressTarget(ctx.config.INGRESS_ZONE))
  const tls = dns.ownership && dns.routing && dns.targetA[0] ? await inspectDomainTls(domain.host, dns.targetA[0]) : null
  if (tls?.ok) {
    await ctx.db.update(serviceDomains).set({ verifiedAt: domain.verifiedAt ?? new Date(), tlsVerifiedAt: new Date(), certificateExpiresAt: tls.expiresAt ?? null }).where(eq(serviceDomains.id, domain.id))
    await setState(ctx, config.id, { state: 'ACTIVE', lastVerifiedAt: new Date(), lastError: null, tlsStatus: 'active', nextRetryAt: new Date(Date.now() + 60 * 60_000) })
    return
  }
  await setState(ctx, config.id, {
    state: 'DEGRADED', tlsStatus: 'unverified', ownershipVerified: dns.ownership,
    lastError: !dns.ownership ? 'Ownership TXT is missing' : !dns.routing ? 'Routing records no longer point at Fleet' : 'HTTPS check failed',
    lastVerifiedAt: new Date(),
    nextRetryAt: new Date(Date.now() + 5 * 60_000),
  })
}

export async function dueProvisioningIds(ctx: AppContext): Promise<string[]> {
  const now = new Date()
  const rows = await ctx.db.select({ id: domainDnsConfigs.id, state: domainDnsConfigs.state }).from(domainDnsConfigs)
    .where(or(
      and(eq(domainDnsConfigs.state, 'VERIFYING_OWNERSHIP'), or(isNull(domainDnsConfigs.nextRetryAt), lte(domainDnsConfigs.nextRetryAt, now))),
      and(eq(domainDnsConfigs.state, 'WAITING_FOR_PROPAGATION'), or(isNull(domainDnsConfigs.nextRetryAt), lte(domainDnsConfigs.nextRetryAt, now))),
      and(eq(domainDnsConfigs.state, 'CONFIGURING_INGRESS'), or(isNull(domainDnsConfigs.nextRetryAt), lte(domainDnsConfigs.nextRetryAt, now))),
      and(eq(domainDnsConfigs.state, 'PROVISIONING_TLS'), or(isNull(domainDnsConfigs.nextRetryAt), lte(domainDnsConfigs.nextRetryAt, now))),
      and(eq(domainDnsConfigs.state, 'DEGRADED'), or(isNull(domainDnsConfigs.nextRetryAt), lte(domainDnsConfigs.nextRetryAt, now))),
      and(eq(domainDnsConfigs.state, 'ACTIVE'), or(isNull(domainDnsConfigs.nextRetryAt), lte(domainDnsConfigs.nextRetryAt, now))),
      and(eq(domainDnsConfigs.state, 'CONFIGURING_DNS'), or(isNull(domainDnsConfigs.nextRetryAt), lte(domainDnsConfigs.nextRetryAt, now))),
      and(eq(domainDnsConfigs.state, 'FAILED'), or(isNull(domainDnsConfigs.nextRetryAt), lte(domainDnsConfigs.nextRetryAt, now))),
    ))
  return rows.map((row) => row.id)
}

export async function resumeStalledProvisioning(ctx: AppContext): Promise<number> {
  const staleBefore = new Date(Date.now() - 15 * 60_000)
  const rows = await ctx.db.select({ id: domainDnsConfigs.id }).from(domainDnsConfigs)
    .where(and(
      or(...STALLED_STATES.map((state) => eq(domainDnsConfigs.state, state))),
      lte(domainDnsConfigs.updatedAt, staleBefore),
    ))
  if (!rows.length) return 0
  await ctx.db.update(domainDnsConfigs).set({ nextRetryAt: new Date(), retryCount: 0, updatedAt: new Date() })
    .where(and(
      or(...rows.map((row) => eq(domainDnsConfigs.id, row.id))),
    ))
  return rows.length
}

export async function removeManagedRecords(ctx: AppContext, domainId: string, actorUserId?: string): Promise<number> {
  const [config] = await ctx.db.select().from(domainDnsConfigs).where(eq(domainDnsConfigs.domainId, domainId)).limit(1)
  if (!config?.connectionId || !config.zoneId) return 0
  const { provider } = await connectionToken(ctx, config.connectionId)
  let removed = 0
  // Older versions also recorded pre-existing records as managed.
  const created = await ctx.db.select({ id: dnsChangeAudits.providerRecordId }).from(dnsChangeAudits)
    .where(and(eq(dnsChangeAudits.domainId, domainId), eq(dnsChangeAudits.operation, 'create'), eq(dnsChangeAudits.result, 'ok')))
  const owned = new Set(created.map(row => row.id))
  for (const managed of config.managedRecords) {
    if (!owned.has(managed.id)) continue
    const current = (await provider.listRecords(config.zoneId, managed.name)).find((record) => record.id === managed.id)
    if (!current) continue
    const same = current.type === managed.type && current.content.replace(/\.$/, '') === managed.content.replace(/\.$/, '')
    if (!same) continue
    await provider.deleteRecord(config.zoneId, managed.id)
    removed++
    await ctx.db.insert(dnsChangeAudits).values({
      orgId: config.orgId, actorUserId, domainId, connectionId: config.connectionId,
      hostname: config.hostname, operation: 'delete', providerRecordId: managed.id,
      previous: current, next: null, result: 'removed_with_domain',
    })
  }
  return removed
}

export { ACTIVE_WORK, STALLED_STATES }
