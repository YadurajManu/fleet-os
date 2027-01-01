import { normalizeDomain } from '../ingress/domains.js'
import { lookupPublic } from './lookup.js'

export type ProviderDetection = {
  host: string
  zone: string | null
  nameservers: string[]
  provider: 'cloudflare' | 'unknown'
  domainConnect: boolean
  automatic: boolean
}

export type NsResolver = (name: string) => Promise<string[]>
export type TxtResolver = (name: string) => Promise<string[]>

const defaultNs: NsResolver = async (name) => {
  const found = await lookupPublic(name, 'NS')
  if (found.nxdomain || !found.values.length) throw new Error('no NS')
  return found.values
}
const defaultTxt: TxtResolver = async (name) => (await lookupPublic(name, 'TXT')).values

function isCloudflareNs(ns: string): boolean {
  const host = ns.replace(/\.$/, '').toLowerCase()
  return host === 'ns.cloudflare.com' || host.endsWith('.ns.cloudflare.com')
}

/** Walk labels until a zone answers with NS records. The registrable domain is not assumed. */
export async function detectDnsProvider(
  input: string,
  resolvers: { ns?: NsResolver; txt?: TxtResolver } = {},
): Promise<ProviderDetection> {
  const host = normalizeDomain(input)
  const resolve = resolvers.ns ?? defaultNs
  const txt = resolvers.txt ?? defaultTxt
  const labels = host.split('.')
  let zone: string | null = null
  let nameservers: string[] = []
  for (let i = 0; i < labels.length - 1; i++) {
    const candidate = labels.slice(i).join('.')
    try {
      const found = (await resolve(candidate)).map((ns) => ns.replace(/\.$/, '').toLowerCase())
      if (found.length) {
        zone = candidate
        nameservers = found
        break
      }
    } catch {
      /* not a zone cut */
    }
  }
  const provider = nameservers.some(isCloudflareNs) ? 'cloudflare' : 'unknown'
  let domainConnect = false
  if (zone) {
    try {
      const records = await txt(`_domainconnect.${zone}`)
      domainConnect = records.length > 0
    } catch {
      domainConnect = false
    }
  }
  return {
    host,
    zone,
    nameservers,
    provider,
    domainConnect,
    automatic: provider === 'cloudflare',
  }
}
