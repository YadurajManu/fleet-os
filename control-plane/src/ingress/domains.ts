import { randomBytes } from 'node:crypto'
import { domainToASCII } from 'node:url'
import { connect } from 'node:tls'
import {
  followCnameChain, lookupAuthoritative, lookupPublic, queryNameserver, resolvePublicAddresses,
  type LookupFn,
} from '../dns/lookup.js'

const label = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/

export function normalizeDomain(input: string): string {
  const raw = input.trim()
  if (/[\s/:?#*]/.test(raw) || raw.includes('://')) {
    throw new Error('Enter a hostname such as app.example.com, without https://, a port, path, or wildcard')
  }
  const ascii = domainToASCII(raw)
  const host = (ascii || raw).toLowerCase()
  if (host.length > 253 || !host.includes('.') || host.endsWith('.') ||
      host.split('.').some((part) => !label.test(part)) ||
      !/^[a-z]{2,}$/.test(host.split('.').at(-1)!) ||
      /\.(?:localhost|local|internal|test|invalid)$/.test(host) ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    throw new Error('Enter a hostname such as app.example.com, without https://, a port, path, or wildcard')
  }
  return host
}

export function domainKind(host: string, zone: string): 'managed_alias' | 'custom' {
  const suffix = `.${zone.toLowerCase()}`
  if (host.endsWith(suffix)) {
    if (host.slice(0, -suffix.length).includes('.')) {
      throw new Error(`Fleet addresses must be one label below ${zone}`)
    }
    const reserved = /^(fleet|fleetapi|fleetapp|fleetregistry|fleetbuilds|www|api|admin)$/
    if (reserved.test(host.slice(0, -suffix.length))) throw new Error('That Fleet address is reserved')
    return 'managed_alias'
  }
  if (host === zone.toLowerCase()) throw new Error('The Fleet ingress zone is reserved')
  return 'custom'
}

export function newDomainChallenge(): string {
  return `fleet-verification=${randomBytes(24).toString('hex')}`
}

export type DomainDnsEvidence = {
  ownership: boolean
  routing: boolean
  actualA: string[]
  actualAAAA: string[]
  targetA: string[]
  actualTxt: string[]
  cnameChain: string[]
  publication: 'published' | 'unpublished' | 'unknown'
  recursive: 'propagated' | 'stale' | 'unknown'
  detail: string | null
}

type TxtObservation = { values: string[]; nxdomain: boolean }

async function observeTxt(name: string, query: LookupFn): Promise<{
  authoritative: TxtObservation
  recursive: TxtObservation
  errors: string[]
}> {
  const errors: string[] = []
  let authoritative: TxtObservation = { values: [], nxdomain: false }
  try {
    const found = await lookupAuthoritative(name, 'TXT', query)
    authoritative = { values: found.values, nxdomain: found.nxdomain }
    errors.push(...found.errors)
  } catch (error) {
    errors.push((error as Error).message)
  }
  let recursive: TxtObservation = { values: [], nxdomain: false }
  try {
    const found = await lookupPublic(name, 'TXT', query)
    recursive = { values: found.values, nxdomain: found.nxdomain }
    errors.push(...found.errors)
  } catch (error) {
    errors.push((error as Error).message)
  }
  return { authoritative, recursive, errors }
}

async function observeChain(host: string, query: LookupFn, source: 'authoritative' | 'public') {
  return followCnameChain(host, {
    async cname(name) {
      if (source === 'authoritative') {
        const found = await lookupAuthoritative(name, 'CNAME', query)
        if (found.values.length || found.nxdomain || found.zone) return { values: found.values, nxdomain: found.nxdomain }
      }
      const found = await lookupPublic(name, 'CNAME', query)
      return { values: found.values, nxdomain: found.nxdomain }
    },
    async addresses(name) {
      if (source === 'authoritative') {
        const [a, aaaa] = await Promise.all([
          lookupAuthoritative(name, 'A', query),
          lookupAuthoritative(name, 'AAAA', query),
        ])
        if (a.zone || a.values.length || aaaa.values.length) {
          return { a: a.values, aaaa: aaaa.values, nxdomain: a.nxdomain && aaaa.nxdomain }
        }
      }
      const [a, aaaa] = await Promise.all([
        lookupPublic(name, 'A', query),
        lookupPublic(name, 'AAAA', query),
      ])
      return { a: a.values, aaaa: aaaa.values, nxdomain: a.nxdomain && aaaa.nxdomain }
    },
  })
}

function routingMatches(actualA: string[], actualAAAA: string[], targetA: string[]): boolean {
  return actualA.length > 0 && actualA.every((ip) => targetA.includes(ip)) && actualAAAA.length === 0 && targetA.length > 0
}

/**
 * Verify custom-domain DNS without using the operating system resolver cache.
 * Authoritative publication is enough to proceed; one stale recursive NXDOMAIN
 * cannot block provisioning.
 */
export async function domainDns(
  host: string,
  challenge: string | null,
  target: string,
  query: LookupFn = queryNameserver,
): Promise<DomainDnsEvidence> {
  let ownership = false
  let actualTxt: string[] = []
  let detail: string | null = null
  if (challenge) {
    const txt = await observeTxt(`_fleet-challenge.${host}`, query)
    actualTxt = txt.authoritative.values.length ? txt.authoritative.values : txt.recursive.values
    const authoritativeMatch = txt.authoritative.values.includes(challenge)
    const recursiveMatch = txt.recursive.values.includes(challenge)
    // Ownership stays strict: an authoritative mismatch wins over a recursive hit.
    if (txt.authoritative.values.length) ownership = authoritativeMatch
    else if (!txt.authoritative.nxdomain) ownership = recursiveMatch
    if (!ownership) {
      detail = txt.authoritative.nxdomain || (!txt.authoritative.values.length && txt.recursive.nxdomain)
        ? 'Authoritative DNS has not published the ownership TXT record yet'
        : 'Ownership TXT does not match the expected Fleet challenge'
    }
  } else ownership = true

  let targetA: string[] = []
  try {
    const authTarget = await lookupAuthoritative(target, 'A', query)
    targetA = authTarget.values.length ? authTarget.values : await resolvePublicAddresses(target, query)
  } catch {
    try { targetA = await resolvePublicAddresses(target, query) } catch { targetA = [] }
  }

  let publication: DomainDnsEvidence['publication'] = 'unknown'
  let recursive: DomainDnsEvidence['recursive'] = 'unknown'
  let actualA: string[] = []
  let actualAAAA: string[] = []
  let cnameChain: string[] = [host]
  let routing = false

  try {
    const published = await observeChain(host, query, 'authoritative')
    cnameChain = published.chain
    if (published.cycle) {
      publication = 'published'
      detail = `CNAME chain for ${host} is circular: ${published.chain.join(' → ')}`
    } else if (published.nxdomain || (published.a.length === 0 && published.chain.length === 1)) {
      publication = 'unpublished'
      if (ownership && !detail) detail = `Authoritative DNS has not published routing for ${host} yet`
    } else {
      publication = 'published'
      actualA = published.a
      actualAAAA = published.aaaa
      routing = routingMatches(published.a, published.aaaa, targetA)
      if (!routing && ownership && !detail) {
        detail = published.aaaa.length
          ? `${host} still has AAAA records; custom domains need DNS-only A/CNAME to Fleet`
          : `${host} resolves to ${published.a.join(', ') || 'no A records'}, which does not match Fleet ingress`
      }
    }
  } catch (error) {
    publication = 'unknown'
    if (!detail) detail = `Authoritative routing lookup failed: ${(error as Error).message}`
  }

  try {
    const propagated = await observeChain(host, query, 'public')
    if (propagated.cycle) recursive = 'stale'
    else if (routingMatches(propagated.a, propagated.aaaa, targetA)) recursive = 'propagated'
    else recursive = 'stale'
    if (!actualA.length && propagated.a.length) {
      actualA = propagated.a
      actualAAAA = propagated.aaaa
      cnameChain = propagated.chain
    }
  } catch {
    recursive = 'unknown'
  }

  // Reliable routing evidence is authoritative publication that matches ingress.
  // Recursive lag is reported, but it does not override a correct authoritative answer.
  if (publication !== 'published') routing = false
  if (publication === 'unknown' && recursive === 'propagated' && routingMatches(actualA, actualAAAA, targetA)) {
    routing = true
    if (ownership) detail = 'Authoritative nameservers were unreachable; public resolvers already show the Fleet ingress'
  }

  return { ownership, routing, actualA, actualAAAA, targetA, actualTxt, cnameChain, publication, recursive, detail }
}

export type TlsInspect = { ok: boolean; error: string | null }

/** Verify the public ingress presents a trusted certificate for this exact name. */
export async function inspectDomainTls(host: string, targetAddress: string, timeoutMs = 45_000): Promise<TlsInspect> {
  return new Promise((resolve) => {
    const socket = connect({ host: targetAddress, port: 443, servername: host, rejectUnauthorized: true, timeout: timeoutMs })
    let settled = false
    const done = (ok: boolean, error: string | null) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({ ok, error })
    }
    socket.once('secureConnect', () => {
      if (!socket.authorized) done(false, socket.authorizationError ? String(socket.authorizationError) : 'Certificate is not trusted for this hostname')
      else done(true, null)
    })
    socket.once('error', (error) => done(false, error.message))
    socket.once('timeout', () => done(false, 'TLS handshake timed out while waiting for the certificate'))
  })
}

export async function domainTls(host: string, targetAddress: string): Promise<boolean> {
  return (await inspectDomainTls(host, targetAddress)).ok
}
