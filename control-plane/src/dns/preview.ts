import { createHash } from 'node:crypto'
import type { DesiredRecord, DnsRecord } from './provider.js'

export type RecordChange = {
  action: 'keep' | 'create' | 'replace' | 'conflict'
  desired: DesiredRecord
  existing: DnsRecord[]
  reason: string
}

export type DnsPreview = {
  host: string
  zone: string
  apex: boolean
  changes: RecordChange[]
  unrelated: DnsRecord[]
  conflicts: RecordChange[]
  alreadyConfigured: boolean
}

const ROUTING_TYPES = new Set(['A', 'AAAA', 'CNAME'])

export function desiredFleetRecords(opts: {
  host: string
  zone: string
  challenge: string
  target: string
  targetAddresses: string[]
}): DesiredRecord[] {
  const apex = opts.host === opts.zone
  const records: DesiredRecord[] = [
    { type: 'TXT', name: `_fleet-challenge.${opts.host}`, content: opts.challenge, proxied: false },
  ]
  if (apex) {
    for (const address of opts.targetAddresses) {
      records.push({ type: 'A', name: opts.host, content: address, proxied: false })
    }
  } else {
    records.push({ type: 'CNAME', name: opts.host, content: opts.target, proxied: false })
  }
  return records
}

function sameContent(record: DnsRecord, desired: DesiredRecord): boolean {
  const content = desired.type === 'TXT' ? record.content.replace(/^"|"$/g, '') : record.content.replace(/\.$/, '').toLowerCase()
  const wanted = desired.type === 'TXT' ? desired.content : desired.content.replace(/\.$/, '').toLowerCase()
  return record.type === desired.type && content === wanted && record.proxied !== true
}

export function previewDnsChanges(opts: {
  host: string
  zone: string
  desired: DesiredRecord[]
  existing: DnsRecord[]
}): DnsPreview {
  const names = new Set(opts.desired.map((record) => record.name))
  const relevant = opts.existing.filter((record) => names.has(record.name))
  const unrelated = opts.existing.filter((record) => !names.has(record.name))
  const changes: RecordChange[] = []

  for (const desired of opts.desired) {
    const atName = relevant.filter((record) => record.name === desired.name)
    const matching = atName.filter((record) => sameContent(record, desired))
    if (matching.length) {
      changes.push({ action: 'keep', desired, existing: matching, reason: 'Already matches the Fleet configuration' })
      continue
    }
    if (desired.type === 'TXT') {
      changes.push({ action: 'create', desired, existing: atName, reason: 'Add the ownership challenge without removing other TXT records' })
      continue
    }
    const blockers = atName.filter((record) => ROUTING_TYPES.has(record.type) || record.type === desired.type)
    if (blockers.length) {
      changes.push({
        action: 'conflict',
        desired,
        existing: blockers,
        reason: `Existing ${blockers.map((record) => record.type).join(', ')} records on ${desired.name} must be replaced`,
      })
      continue
    }
    changes.push({ action: 'create', desired, existing: [], reason: 'Create the routing record' })
  }

  const conflicts = changes.filter((change) => change.action === 'conflict')
  return {
    host: opts.host,
    zone: opts.zone,
    apex: opts.host === opts.zone,
    changes,
    unrelated,
    conflicts,
    alreadyConfigured: changes.every((change) => change.action === 'keep'),
  }
}

// Bind destructive confirmation to the provider account, zone and records displayed.
export function previewRevision(plan: { connectionId: string; zoneId: string; preview: DnsPreview }): string {
  const changes = plan.preview.changes.map(({ action, desired, existing }) => ({
    action, desired, existing: [...existing].sort((a, b) => a.id.localeCompare(b.id)),
  }))
  return createHash('sha256').update(JSON.stringify([plan.connectionId, plan.zoneId, changes])).digest('hex')
}
