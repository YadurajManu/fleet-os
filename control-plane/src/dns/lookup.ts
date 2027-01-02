import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { connect as connectTcp, BlockList, isIPv4 } from 'node:net'

/** Public recursive resolvers used only for custom-domain verification. */
export const PUBLIC_RESOLVERS = ['1.1.1.1', '1.0.0.1', '8.8.8.8', '8.8.4.4'] as const

export const DNS_TIMEOUT_MS = 2000
export const MAX_CNAME_HOPS = 8

export type DnsType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'NS' | 'CAA'

export type DnsAnswer = {
  name: string
  type: DnsType | number
  ttl: number
  data: string
}

export type DnsResult = {
  rcode: number
  nxdomain: boolean
  truncated: boolean
  answers: DnsAnswer[]
  authority: DnsAnswer[]
  server: string
}

export type LookupFn = (name: string, type: DnsType, server: string, recursive: boolean) => Promise<DnsResult>

const TYPE_CODE: Record<DnsType, number> = { A: 1, NS: 2, CNAME: 5, TXT: 16, AAAA: 28, CAA: 257 }
const CODE_TYPE: Record<number, DnsType | undefined> = { 1: 'A', 2: 'NS', 5: 'CNAME', 16: 'TXT', 28: 'AAAA', 257: 'CAA' }

function encodeName(name: string): Buffer {
  const labels = name.replace(/\.$/, '').toLowerCase().split('.').filter(Boolean)
  const parts: Buffer[] = []
  for (const label of labels) {
    const bytes = Buffer.from(label, 'ascii')
    if (bytes.length > 63) throw new Error('DNS label is too long')
    parts.push(Buffer.from([bytes.length]), bytes)
  }
  parts.push(Buffer.from([0]))
  return Buffer.concat(parts)
}

function decodeName(buf: Buffer, offset: number): { name: string; offset: number } {
  const labels: string[] = []
  let jumped = false
  let cursor = offset
  let end = offset
  const seen = new Set<number>()
  for (let hops = 0; hops < 20; hops++) {
    if (cursor >= buf.length) throw new Error('DNS name is truncated')
    const len = buf[cursor]!
    if (len === 0) {
      if (!jumped) end = cursor + 1
      break
    }
    if ((len & 0xc0) === 0xc0) {
      if (cursor + 1 >= buf.length) throw new Error('DNS pointer is truncated')
      const pointer = ((len & 0x3f) << 8) | buf[cursor + 1]!
      if (seen.has(pointer)) throw new Error('DNS name pointer loop')
      seen.add(pointer)
      if (!jumped) end = cursor + 2
      jumped = true
      cursor = pointer
      continue
    }
    const start = cursor + 1
    const stop = start + len
    if (stop > buf.length) throw new Error('DNS label is truncated')
    labels.push(buf.subarray(start, stop).toString('ascii'))
    cursor = stop
    if (!jumped) end = cursor
  }
  return { name: labels.join('.').toLowerCase(), offset: end }
}

function encodeQuery(name: string, type: DnsType, recursive: boolean): Buffer {
  const id = randomBytes(2)
  const flags = Buffer.alloc(2)
  flags.writeUInt16BE(recursive ? 0x0100 : 0x0000)
  const counts = Buffer.alloc(8)
  counts.writeUInt16BE(1, 0)
  const question = Buffer.concat([encodeName(name), Buffer.from([0, TYPE_CODE[type], 0, 1])])
  return Buffer.concat([id, flags, counts, question])
}

function readRecords(buf: Buffer, offset: number, count: number): { records: DnsAnswer[]; offset: number } {
  const records: DnsAnswer[] = []
  let cursor = offset
  for (let i = 0; i < count; i++) {
    const decoded = decodeName(buf, cursor)
    cursor = decoded.offset
    if (cursor + 10 > buf.length) throw new Error('DNS record header is truncated')
    const typeCode = buf.readUInt16BE(cursor)
    const ttl = buf.readUInt32BE(cursor + 4)
    const rdlength = buf.readUInt16BE(cursor + 8)
    cursor += 10
    if (cursor + rdlength > buf.length) throw new Error('DNS record data is truncated')
    const rdata = buf.subarray(cursor, cursor + rdlength)
    cursor += rdlength
    const type = CODE_TYPE[typeCode] ?? typeCode
    let data = ''
    if (type === 'A' && rdlength === 4) data = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`
    else if (type === 'AAAA' && rdlength === 16) {
      const parts: string[] = []
      for (let p = 0; p < 16; p += 2) parts.push(rdata.readUInt16BE(p).toString(16))
      data = parts.join(':')
    } else if (type === 'CNAME' || type === 'NS') data = decodeName(buf, cursor - rdlength).name
    else if (type === 'TXT') {
      const chunks: string[] = []
      let p = 0
      while (p < rdata.length) {
        const size = rdata[p]!
        chunks.push(rdata.subarray(p + 1, p + 1 + size).toString('utf8'))
        p += 1 + size
      }
      data = chunks.join('')
    } else if (type === 'CAA' && rdata.length >= 2) {
      const tagLen = rdata[1]!
      const tag = rdata.subarray(2, 2 + tagLen).toString('ascii')
      const value = rdata.subarray(2 + tagLen).toString('utf8')
      data = `${tag}=${value}`
    } else data = rdata.toString('hex')
    records.push({ name: decoded.name, type, ttl, data })
  }
  return { records, offset: cursor }
}

export function parseDnsResponse(buf: Buffer, server: string): DnsResult {
  if (buf.length < 12) throw new Error('DNS response is truncated')
  const flags = buf.readUInt16BE(2)
  const qd = buf.readUInt16BE(4)
  const an = buf.readUInt16BE(6)
  const ns = buf.readUInt16BE(8)
  let offset = 12
  for (let i = 0; i < qd; i++) {
    offset = decodeName(buf, offset).offset + 4
  }
  const answers = readRecords(buf, offset, an)
  const authority = readRecords(buf, answers.offset, ns)
  const rcode = flags & 0x0f
  return {
    rcode,
    nxdomain: rcode === 3,
    truncated: Boolean(flags & 0x0200),
    answers: answers.records,
    authority: authority.records,
    server,
  }
}

const reserved = new BlockList()
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
]) {
  const [ip, prefix] = cidr.split('/')
  reserved.addSubnet(ip!, Number(prefix))
}

export function publicIPv4(ip: string): boolean {
  return isIPv4(ip) && !reserved.check(ip)
}

export function validateReply(reply: Buffer, packet: Buffer, recursive: boolean): void {
  if (reply.length < packet.length || reply.readUInt16BE(0) !== packet.readUInt16BE(0)
    || (reply.readUInt16BE(2) & 0xf800) !== 0x8000 || reply.readUInt16BE(4) !== 1
    || !reply.subarray(12, packet.length).equals(packet.subarray(12))) {
    throw new Error('DNS reply does not match the question')
  }
  if (!recursive && !(reply.readUInt16BE(2) & 0x0400)) throw new Error('Expected authoritative DNS reply')
}

function queryUdp(server: string, packet: Buffer, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4')
    const timer = setTimeout(() => finish(new Error('DNS query timed out')), timeoutMs)
    let closed = false
    const finish = (error?: Error, response?: Buffer) => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.close()
      if (error) reject(error)
      else resolve(response!)
    }
    socket.once('error', (error) => finish(error))
    socket.once('message', (message) => finish(undefined, message))
    socket.connect(53, server, () => {
      if (!closed) socket.send(packet, (error) => { if (error) finish(error) })
    })
  })
}

function queryTcp(server: string, packet: Buffer, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ host: server, port: 53 })
    const chunks: Buffer[] = []
    let needed = 0
    const timer = setTimeout(() => finish(new Error('DNS query timed out')), timeoutMs)
    let closed = false
    const finish = (error?: Error, response?: Buffer) => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.destroy()
      if (error) reject(error)
      else resolve(response!)
    }

    socket.once('error', (error) => finish(error))
    socket.once('connect', () => {
      const framed = Buffer.alloc(2 + packet.length)
      framed.writeUInt16BE(packet.length, 0)
      packet.copy(framed, 2)
      socket.write(framed)
    })
    socket.on('data', (chunk) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      const buf = Buffer.concat(chunks)
      if (!needed && buf.length >= 2) needed = buf.readUInt16BE(0) + 2
      if (needed && buf.length >= needed) finish(undefined, buf.subarray(2, needed))
    })
    socket.once('end', () => {
      if (!needed) finish(new Error(`TCP DNS ${server} closed early`))
    })
  })
}

export async function queryNameserver(
  name: string,
  type: DnsType,
  server: string,
  recursive: boolean,
  timeoutMs = DNS_TIMEOUT_MS,
): Promise<DnsResult> {
  if (!publicIPv4(server)) throw new Error('DNS server must be a public IPv4 address')
  const parse = (reply: Buffer) => {
    validateReply(reply, packet, recursive)
    return parseDnsResponse(reply, server)
  }
  const packet = encodeQuery(name, type, recursive)
  try {
    const udp = parse(await queryUdp(server, packet, timeoutMs))
    if (!udp.truncated) return udp
  } catch {
    /* fall through to TCP */
  }
  const tcp = parse(await queryTcp(server, packet, timeoutMs + 1000))
  if (tcp.truncated) throw new Error('Incomplete DNS reply')
  return tcp
}

function values(result: DnsResult, type: DnsType, name: string): string[] {
  if (result.rcode !== 0) throw new Error('DNS query failed with code ' + result.rcode)
  let owner = name.toLowerCase().replace(/\.$/, '')
  if (type === 'A' || type === 'AAAA') {
    for (let hop = 0; hop <= MAX_CNAME_HOPS; hop++) {
      const aliases = result.answers.filter(r => r.name === owner && r.type === 'CNAME')
      if (!aliases.length) break
      if (aliases.length !== 1 || hop === MAX_CNAME_HOPS) throw new Error('Invalid DNS alias chain')
      owner = aliases[0]!.data
    }
  }
  return result.answers.filter((answer) => answer.name === owner && answer.type === type).map((answer) => answer.data)
}

export async function lookupPublic(
  name: string,
  type: DnsType,
  query: LookupFn = queryNameserver,
): Promise<{ values: string[]; nxdomain: boolean; servers: string[]; errors: string[] }> {
  const errors: string[] = []
  const seen: string[] = []
  let nxdomainVotes = 0
  let success: string[] | null = null
  for (const server of PUBLIC_RESOLVERS) {
    try {
      const result = await query(name, type, server, true)
      seen.push(server)
      if (result.nxdomain) {
        nxdomainVotes++
        continue
      }
      const found = values(result, type, name)
      if (found.length) {
        success = found
        break
      }
      if (result.rcode === 0) {
        success = found
        break
      }
    } catch (error) {
      errors.push(`${server}: ${(error as Error).message}`)
    }
  }
  if (success) return { values: success, nxdomain: false, servers: seen, errors }
  if (nxdomainVotes > 0 && nxdomainVotes === seen.length) return { values: [], nxdomain: true, servers: seen, errors }
  if (seen.length) return { values: [], nxdomain: false, servers: seen, errors }
  throw new Error(`Public DNS lookup failed for ${name} ${type}: ${errors.join('; ') || 'no resolver answered'}`)
}

async function resolveNsAddresses(nsHosts: string[], query: LookupFn): Promise<string[]> {
  const addresses: string[] = []
  for (const host of nsHosts) {
    try {
      const lookup = await lookupPublic(host, 'A', query)
      addresses.push(...lookup.values)
    } catch {
      /* try the next nameserver host */
    }
  }
  return [...new Set(addresses)]
}

export async function findAuthoritativeServers(
  host: string,
  query: LookupFn = queryNameserver,
): Promise<{ zone: string; nameservers: string[]; addresses: string[] } | null> {
  const labels = host.replace(/\.$/, '').toLowerCase().split('.')
  for (let i = 0; i < labels.length - 1; i++) {
    const zone = labels.slice(i).join('.')
    try {
      const ns = await lookupPublic(zone, 'NS', query)
      if (!ns.values.length) continue
      const nameservers = ns.values.map((value) => value.replace(/\.$/, '').toLowerCase())
      const addresses = await resolveNsAddresses(nameservers, query)
      if (addresses.length) return { zone, nameservers, addresses }
    } catch {
      /* keep walking toward the TLD */
    }
  }
  return null
}

export async function lookupAuthoritative(
  name: string,
  type: DnsType,
  query: LookupFn = queryNameserver,
): Promise<{ values: string[]; nxdomain: boolean; servers: string[]; zone: string | null; errors: string[] }> {
  const auth = await findAuthoritativeServers(name, query)
  if (!auth) return { values: [], nxdomain: false, servers: [], zone: null, errors: ['no authoritative nameserver answered'] }
  const errors: string[] = []
  for (const server of auth.addresses) {
    try {
      const result = await query(name, type, server, false)
      if (result.nxdomain) return { values: [], nxdomain: true, servers: [server], zone: auth.zone, errors }
      const found = values(result, type, name)
      // Authoritative answers may return a CNAME when we asked for A/AAAA/TXT.
      if (found.length || result.answers.some((answer) => answer.type === 'CNAME') || result.rcode === 0) {
        return { values: found, nxdomain: false, servers: [server], zone: auth.zone, errors }
      }
    } catch (error) {
      errors.push(`${server}: ${(error as Error).message}`)
    }
  }
  return { values: [], nxdomain: false, servers: [], zone: auth.zone, errors }
}

export type ChainLookup = {
  cname: (name: string) => Promise<{ values: string[]; nxdomain: boolean }>
  addresses: (name: string) => Promise<{ a: string[]; aaaa: string[]; nxdomain: boolean }>
}

export async function followCnameChain(host: string, lookup: ChainLookup): Promise<{
  chain: string[]
  final: string
  a: string[]
  aaaa: string[]
  cycle: boolean
  nxdomain: boolean
}> {
  const chain = [host.toLowerCase()]
  let current = host.toLowerCase()
  for (let hop = 0; hop < MAX_CNAME_HOPS; hop++) {
    const cname = await lookup.cname(current)
    if (new Set(cname.values).size > 1) throw new Error('Conflicting CNAME records')
    if (cname.values.length) {
      const next = cname.values[0]!.replace(/\.$/, '').toLowerCase()
      if (chain.includes(next)) return { chain: [...chain, next], final: next, a: [], aaaa: [], cycle: true, nxdomain: false }
      chain.push(next)
      current = next
      continue
    }
    const addresses = await lookup.addresses(current)
    return {
      chain,
      final: current,
      a: addresses.a,
      aaaa: addresses.aaaa,
      cycle: false,
      nxdomain: cname.nxdomain && addresses.nxdomain && addresses.a.length === 0,
    }
  }
  return { chain, final: current, a: [], aaaa: [], cycle: true, nxdomain: false }
}

export async function resolvePublicAddresses(host: string, query: LookupFn = queryNameserver): Promise<string[]> {
  const lookup = await lookupPublic(host, 'A', query)
  return lookup.values
}
