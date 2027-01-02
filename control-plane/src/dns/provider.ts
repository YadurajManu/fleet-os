export type DnsRecord = {
  id: string
  type: string
  name: string
  content: string
  proxied?: boolean
  ttl?: number
}

export type DnsZone = {
  id: string
  name: string
  accountId: string | null
  accountName: string | null
  status: string | null
}

export type DesiredRecord = {
  type: 'TXT' | 'CNAME' | 'A'
  name: string
  content: string
  proxied: false
}

export type DnsProvider = {
  id: 'cloudflare'
  listZones(): Promise<DnsZone[]>
  findZonesForHost(host: string): Promise<DnsZone[]>
  listRecords(zoneId: string, name?: string): Promise<DnsRecord[]>
  applyBatch(zoneId: string, deleteIds: string[], posts: DesiredRecord[]): Promise<DnsRecord[]>
  createRecord(zoneId: string, record: DesiredRecord): Promise<DnsRecord>
  updateRecord(zoneId: string, recordId: string, record: DesiredRecord): Promise<DnsRecord>
  deleteRecord(zoneId: string, recordId: string): Promise<void>
  validate(): Promise<{ ok: boolean; accountId: string | null; accountName: string | null; error?: string }>
}
