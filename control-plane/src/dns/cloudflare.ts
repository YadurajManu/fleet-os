import type { DesiredRecord, DnsProvider, DnsRecord, DnsZone } from './provider.js'

const API = 'https://api.cloudflare.com/client/v4'

type CfEnvelope<T> = {
  success: boolean
  errors?: Array<{ message?: string; code?: number }>
  result?: T
  result_info?: { page: number; total_pages: number }
}

export class CloudflareApiError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) {
    super(message)
  }
}

async function cfFetch<T>(token: string, path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<T> {
  const response = await fetchImpl(`${API}${path}`, {
    signal: AbortSignal.timeout(12_000),
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  })
  if (response.status === 429) {
    const retry = Number(response.headers.get('retry-after') ?? '30')
    throw new CloudflareApiError('Cloudflare rate-limited this request', 429, Math.max(1, retry) * 1000)
  }
  const payload = await response.json().catch(() => ({})) as CfEnvelope<T>
  if (!response.ok || payload.success === false) {
    const message = payload.errors?.map((e) => e.message).filter(Boolean).join('; ') || `Cloudflare API error (${response.status})`
    throw new CloudflareApiError(message, response.status)
  }
  return payload.result as T
}

function zoneFrom(raw: { id: string; name: string; status?: string; account?: { id?: string; name?: string } }): DnsZone {
  return {
    id: raw.id,
    name: raw.name.toLowerCase(),
    accountId: raw.account?.id ?? null,
    accountName: raw.account?.name ?? null,
    status: raw.status ?? null,
  }
}

function recordFrom(raw: { id: string; type: string; name: string; content: string; proxied?: boolean; ttl?: number }): DnsRecord {
  return {
    id: raw.id,
    type: raw.type,
    name: raw.name.replace(/\.$/, '').toLowerCase(),
    content: raw.content.replace(/\.$/, ''),
    proxied: raw.proxied,
    ttl: raw.ttl,
  }
}

export function createCloudflareProvider(token: string, fetchImpl: typeof fetch = fetch): DnsProvider {
  return {
    id: 'cloudflare',
    async listZones() {
      const zones: DnsZone[] = []
      for (let page = 1; page <= 20; page++) {
        const result = await cfFetch<Array<{ id: string; name: string; status?: string; account?: { id?: string; name?: string } }>>(
          token, `/zones?page=${page}&per_page=50`, { method: 'GET' }, fetchImpl,
        )
        zones.push(...(result ?? []).map(zoneFrom))
        if (!result || result.length < 50) break
      }
      return zones
    },
    async findZonesForHost(host: string) {
      const labels = host.toLowerCase().split('.')
      const matches: DnsZone[] = []
      for (let i = 0; i < labels.length - 1; i++) {
        const name = labels.slice(i).join('.')
        const result = await cfFetch<Array<{ id: string; name: string; status?: string; account?: { id?: string; name?: string } }>>(
          token, `/zones?name=${encodeURIComponent(name)}`, { method: 'GET' }, fetchImpl,
        )
        for (const zone of result ?? []) {
          if (!matches.some((item) => item.id === zone.id)) matches.push(zoneFrom(zone))
        }
      }
      return matches.sort((a, b) => b.name.length - a.name.length)
    },
    async listRecords(zoneId: string, name?: string) {
      const query = name ? `?name=${encodeURIComponent(name)}&per_page=100` : '?per_page=100'
      const result = await cfFetch<Array<{ id: string; type: string; name: string; content: string; proxied?: boolean; ttl?: number }>>(
        token, `/zones/${zoneId}/dns_records${query}`, { method: 'GET' }, fetchImpl,
      )
      return (result ?? []).map(recordFrom)
    },
    async applyBatch(zoneId, deleteIds, records) {
      if (!records.length) {
        if (deleteIds.length) throw new Error('Refusing a replacement without new DNS records')
        return []
      }
      const deletes = [...new Set(deleteIds)].map(id => ({ id }))
      const posts = records.map(record => ({ ...record, ttl: 1 }))
      const result = await cfFetch<{ posts: DnsRecord[] }>(token, `/zones/${zoneId}/dns_records/batch`, {
        method: 'POST', body: JSON.stringify({ deletes, posts }),
      }, fetchImpl)
      if (!Array.isArray(result?.posts) || result.posts.length !== posts.length || result.posts.some(r => !r.id))
        throw new Error('Incomplete Cloudflare response. Refresh the preview before retrying.')
      return result.posts.map(recordFrom)
    },
    async createRecord(zoneId: string, record: DesiredRecord) {
      const result = await cfFetch<{ id: string; type: string; name: string; content: string; proxied?: boolean; ttl?: number }>(
        token, `/zones/${zoneId}/dns_records`, {
          method: 'POST',
          body: JSON.stringify({ type: record.type, name: record.name, content: record.content, ttl: 1, proxied: false }),
        }, fetchImpl,
      )
      return recordFrom(result)
    },
    async updateRecord(zoneId: string, recordId: string, record: DesiredRecord) {
      const result = await cfFetch<{ id: string; type: string; name: string; content: string; proxied?: boolean; ttl?: number }>(
        token, `/zones/${zoneId}/dns_records/${recordId}`, {
          method: 'PUT',
          body: JSON.stringify({ type: record.type, name: record.name, content: record.content, ttl: 1, proxied: false }),
        }, fetchImpl,
      )
      return recordFrom(result)
    },
    async deleteRecord(zoneId: string, recordId: string) {
      await cfFetch(token, `/zones/${zoneId}/dns_records/${recordId}`, { method: 'DELETE' }, fetchImpl)
    },
    async validate() {
      try {
        const zones = await this.listZones()
        const first = zones[0]
        return { ok: true, accountId: first?.accountId ?? null, accountName: first?.accountName ?? null }
      } catch (error) {
        return { ok: false, accountId: null, accountName: null, error: (error as Error).message }
      }
    },
  }
}

/** Restricted API tokens can be checked without listing every zone first. */
export async function verifyCloudflareApiToken(token: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const response = await fetchImpl(`${API}/user/tokens/verify`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
  })
  const payload = await response.json().catch(() => ({})) as CfEnvelope<{ status?: string }>
  if (!response.ok || payload.success === false || payload.result?.status !== 'active') {
    throw new CloudflareApiError(payload.errors?.[0]?.message || 'That Cloudflare API token is not active', response.status || 400)
  }
}
