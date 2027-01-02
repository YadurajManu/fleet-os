import { test } from 'node:test'
import assert from 'node:assert/strict'
import { followCnameChain, lookupPublic, PUBLIC_RESOLVERS, type DnsResult, type DnsType, type LookupFn } from '../src/dns/lookup.js'
import { domainDns, inspectDomainTls } from '../src/ingress/domains.js'
import { provisioningStages } from '../src/dns/provision.js'

function answer(name: string, type: DnsType, data: string) {
  return { name, type, ttl: 60, data }
}

function ok(server: string, answers: DnsResult['answers']): DnsResult {
  return { rcode: 0, nxdomain: false, truncated: false, answers, authority: [], server }
}

function nx(server: string): DnsResult {
  return { rcode: 3, nxdomain: true, truncated: false, answers: [], authority: [], server }
}

function universe(opts: { stalePublic?: boolean; failServers?: string[]; chain?: Record<string, string> } = {}): LookupFn {
  const chain = opts.chain ?? { 'excel.yaduraj.me': 'fleetregistry.example.com' }
  return async (name, type, server) => {
    if (opts.failServers?.includes(server)) throw new Error(`${server} unavailable`)
    const host = name.toLowerCase()
    const authoritative = server === '198.51.100.53' || server === '198.51.100.54'
    if (type === 'NS' && (host === 'yaduraj.me' || host === 'example.com')) {
      return ok(server, [answer(host, 'NS', host === 'yaduraj.me' ? 'ns.yaduraj.test' : 'ns.example.test')])
    }
    if (type === 'A' && host === 'ns.yaduraj.test') return ok(server, [answer(host, 'A', '198.51.100.53')])
    if (type === 'A' && host === 'ns.example.test') return ok(server, [answer(host, 'A', '198.51.100.54')])
    if (!authoritative && opts.stalePublic && (host === 'excel.yaduraj.me' || host === '_fleet-challenge.excel.yaduraj.me')) {
      return nx(server)
    }
    if (type === 'TXT' && host === '_fleet-challenge.excel.yaduraj.me') {
      return ok(server, [answer(host, 'TXT', 'fleet-verification=abc')])
    }
    if (type === 'CNAME' && chain[host]) return ok(server, [answer(host, 'CNAME', chain[host]!)])
    if (type === 'A' && host === 'fleetregistry.example.com') return ok(server, [answer(host, 'A', '203.0.113.10')])
    if (type === 'A' && host === 'apex.example.com') return ok(server, [answer(host, 'A', '203.0.113.10')])
    if (type === 'AAAA') return ok(server, [])
    if (type === 'CNAME' || type === 'A' || type === 'TXT') return ok(server, [])
    return ok(server, [])
  }
}

test('CNAME chains resolve to the final address and reject loops', async () => {
  const lookup = {
    cname: async (name: string) => ({ values: name === 'a.example.com' ? ['b.example.com'] : name === 'b.example.com' ? ['c.example.com'] : [], nxdomain: false }),
    addresses: async (name: string) => ({ a: name === 'c.example.com' ? ['203.0.113.10'] : [], aaaa: [], nxdomain: false }),
  }
  const followed = await followCnameChain('a.example.com', lookup)
  assert.deepEqual(followed.chain, ['a.example.com', 'b.example.com', 'c.example.com'])
  assert.deepEqual(followed.a, ['203.0.113.10'])
  assert.equal(followed.cycle, false)

  const loop = await followCnameChain('a.example.com', {
    cname: async (name) => ({ values: name === 'a.example.com' ? ['b.example.com'] : ['a.example.com'], nxdomain: false }),
    addresses: async () => ({ a: [], aaaa: [], nxdomain: false }),
  })
  assert.equal(loop.cycle, true)
})

test('stale recursive NXDOMAIN does not hide authoritative publication', async () => {
  const dns = await domainDns('excel.yaduraj.me', 'fleet-verification=abc', 'fleetregistry.example.com', universe({ stalePublic: true }))
  assert.equal(dns.ownership, true)
  assert.equal(dns.routing, true)
  assert.equal(dns.publication, 'published')
  assert.equal(dns.recursive, 'stale')
  assert.deepEqual(dns.cnameChain, ['excel.yaduraj.me', 'fleetregistry.example.com'])
  assert.deepEqual(dns.actualA, ['203.0.113.10'])
})

test('apex A records match the configured ingress without a CNAME', async () => {
  const dns = await domainDns('apex.example.com', null, 'fleetregistry.example.com', universe())
  assert.equal(dns.routing, true)
  assert.deepEqual(dns.cnameChain, ['apex.example.com'])
})

test('public resolver failures fall through to the next configured server', async () => {
  const query = universe({ failServers: [PUBLIC_RESOLVERS[0]!, PUBLIC_RESOLVERS[1]!] })
  const found = await lookupPublic('fleetregistry.example.com', 'A', query)
  assert.deepEqual(found.values, ['203.0.113.10'])
  assert.ok(found.servers.includes(PUBLIC_RESOLVERS[2]!))
})

test('TLS inspection fails closed when the handshake cannot complete', async () => {
  const tls = await inspectDomainTls('excel.yaduraj.me', '127.0.0.1', 400)
  assert.equal(tls.ok, false)
  assert.ok(tls.error)
})

test('dashboard stages follow backend provisioning state rather than a timer', () => {
  const stages = provisioningStages({
    state: 'PROVISIONING_TLS',
    connectionId: 'conn',
    managedRecords: [{ id: '1' }],
    ownershipVerified: true,
    tlsStatus: 'pending',
    verifiedAt: new Date(),
    tlsVerifiedAt: null,
  })
  assert.equal(stages.find((stage) => stage.id === 'cloudflare')?.done, true)
  assert.equal(stages.find((stage) => stage.id === 'routing')?.done, true)
  assert.equal(stages.find((stage) => stage.id === 'tls')?.current, true)
  assert.equal(stages.find((stage) => stage.id === 'https')?.done, false)
})

test('cached or unrelated TXT records cannot prove ownership', async () => {
  const base = universe()
  const query: LookupFn = async (name, type, server, recursive) =>
    type === 'TXT' && !recursive
      ? ok(server, [answer('other.example.com', 'TXT', 'fleet-verification=abc')])
      : base(name, type, server, recursive)
  const result = await domainDns('excel.yaduraj.me', 'fleet-verification=abc', 'fleetregistry.example.com', query)
  assert.equal(result.ownership, false)
})

test('DNS and TLS probes reject non-public destinations before connecting', async () => {
  const { queryNameserver } = await import('../src/dns/lookup.js')
  for (const ip of ['127.0.0.1', '169.254.169.254', '172.16.0.1', '10.0.0.1', '::1', 'localhost']) {
    await assert.rejects(queryNameserver('example.com', 'A', ip, false), /public IPv4/)
    assert.match((await inspectDomainTls('example.com', ip)).error!, /public ingress/)
  }
})

test('replies must match transaction, question and authority', async () => {
  const { validateReply } = await import('../src/dns/lookup.js')
  const packet = Buffer.from('12340000000100000000000003666f6f0000010001', 'hex')
  const reply = Buffer.from(packet)
  reply.writeUInt16BE(0x8000, 2)
  assert.throws(() => validateReply(reply, packet, false), /authoritative/)
  reply.writeUInt16BE(0x8400, 2)
  validateReply(reply, packet, false)
  for (const offset of [0, 13, 18]) {
    const bad = Buffer.from(reply)
    bad[offset] = 0xff
    assert.throws(() => validateReply(bad, packet, false), /question/)
  }
})
