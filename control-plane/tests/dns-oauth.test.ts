import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { loadConfig } from '../src/config.js'
import { cloudflareAuthorizeUrl, newOAuthState, newPkce, exchangeAuthorizationCode } from '../src/dns/oauth.js'
import { detectDnsProvider } from '../src/dns/detect.js'
import { desiredFleetRecords, previewDnsChanges } from '../src/dns/preview.js'
import { createCloudflareProvider } from '../src/dns/cloudflare.js'
import { normalizeDomain } from '../src/ingress/domains.js'
import { sealDnsSecret, openDnsSecret } from '../src/dns/credentials.js'

const baseEnv = {
  DATABASE_URL: 'postgres://localhost/fleet',
  REDIS_URL: 'redis://localhost',
  JWT_SECRET: 'test-only-jwt-secret-not-used-anywhere-real',
  SECRETS_MASTER_KEY: 'ZmxlZXQtb3MtdGVzdC1tYXN0ZXIta2V5LTMyYnl0ZXM=',
}

test('Cloudflare authorize URL uses official endpoints, PKCE S256 and configured scopes', () => {
  const config = loadConfig({
    ...baseEnv,
    CLOUDFLARE_OAUTH_CLIENT_ID: 'client',
    CLOUDFLARE_OAUTH_CLIENT_SECRET: 'secret',
    CLOUDFLARE_OAUTH_REDIRECT_URI: 'https://fleetapp.example.com/api/integrations/cloudflare/callback',
  })
  const pkce = newPkce()
  const url = new URL(cloudflareAuthorizeUrl(config, { state: 'abc', challenge: pkce.challenge }))
  assert.equal(url.origin + url.pathname, 'https://dash.cloudflare.com/oauth2/auth')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('code_challenge'), pkce.challenge)
  assert.equal(url.searchParams.get('redirect_uri'), config.CLOUDFLARE_OAUTH_REDIRECT_URI)
  assert.match(url.searchParams.get('scope') ?? '', /zone\.read/)
  assert.equal(createHash('sha256').update(pkce.verifier).digest('base64url'), pkce.challenge)
  assert.ok(newOAuthState().length >= 32)
})

test('token exchange posts to the official token endpoint and never returns through the dashboard', async () => {
  const config = loadConfig({
    ...baseEnv,
    CLOUDFLARE_OAUTH_CLIENT_ID: 'client',
    CLOUDFLARE_OAUTH_CLIENT_SECRET: 'secret',
    CLOUDFLARE_OAUTH_REDIRECT_URI: 'https://fleetapp.example.com/api/integrations/cloudflare/callback',
  })
  let seen = ''
  const tokens = await exchangeAuthorizationCode(config, { code: 'code-1', verifier: 'verifier' }, async (url, init) => {
    seen = String(url)
    assert.equal(String((init?.headers as Record<string, string> | undefined)?.authorization ?? '').startsWith('Basic '), true)
    return new Response(JSON.stringify({ access_token: 'tok', refresh_token: 'ref', expires_in: 3600, scope: 'zone.read dns.write' }), { status: 200 })
  })
  assert.equal(seen, 'https://dash.cloudflare.com/oauth2/token')
  assert.equal(tokens.accessToken, 'tok')
  assert.equal(tokens.refreshToken, 'ref')
})

test('provider detection walks delegated zones and recognises Cloudflare nameservers', async () => {
  const detected = await detectDnsProvider('Excel.Yaduraj.Me', {
    ns: async (name) => {
      if (name === 'excel.yaduraj.me') throw new Error('no ns')
      if (name === 'yaduraj.me') return ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com']
      throw new Error('no ns')
    },
    txt: async () => [],
  })
  assert.equal(detected.host, 'excel.yaduraj.me')
  assert.equal(detected.zone, 'yaduraj.me')
  assert.equal(detected.provider, 'cloudflare')
  assert.equal(detected.automatic, true)
})

test('preview keeps matching records, preserves unrelated ones and flags routing conflicts', () => {
  const desired = desiredFleetRecords({
    host: 'excel.yaduraj.me', zone: 'yaduraj.me', challenge: 'fleet-verification=abc',
    target: 'fleetregistry.example.com', targetAddresses: ['203.0.113.10'],
  })
  const preview = previewDnsChanges({
    host: 'excel.yaduraj.me',
    zone: 'yaduraj.me',
    desired,
    existing: [
      { id: '1', type: 'MX', name: 'yaduraj.me', content: 'mail.example.com' },
      { id: '2', type: 'A', name: 'excel.yaduraj.me', content: '198.51.100.9', proxied: false },
      { id: '3', type: 'TXT', name: '_fleet-challenge.excel.yaduraj.me', content: 'fleet-verification=abc', proxied: false },
    ],
  })
  assert.equal(preview.changes.find((change) => change.desired.type === 'TXT')?.action, 'keep')
  assert.equal(preview.conflicts.length, 1)
  assert.equal(preview.unrelated[0]?.type, 'MX')
})

test('apex domains request A records rather than a CNAME', () => {
  const desired = desiredFleetRecords({
    host: 'yaduraj.me', zone: 'yaduraj.me', challenge: 'fleet-verification=abc',
    target: 'fleetregistry.example.com', targetAddresses: ['203.0.113.10', '203.0.113.11'],
  })
  assert.deepEqual(desired.map((record) => record.type), ['TXT', 'A', 'A'])
})

test('Cloudflare client lists zones and writes DNS-only records', async () => {
  const calls: string[] = []
  const provider = createCloudflareProvider('token', async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    if (String(url).includes('/zones?name=')) {
      return new Response(JSON.stringify({ success: true, result: [{ id: 'z1', name: 'yaduraj.me', account: { id: 'a1', name: 'Ada' } }] }), { status: 200 })
    }
    if (String(url).includes('/dns_records') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      assert.equal(body.proxied, false)
      return new Response(JSON.stringify({ success: true, result: { id: 'r1', ...body } }), { status: 200 })
    }
    return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 })
  })
  const zones = await provider.findZonesForHost('excel.yaduraj.me')
  assert.equal(zones[0]?.id, 'z1')
  const created = await provider.createRecord('z1', { type: 'CNAME', name: 'excel.yaduraj.me', content: 'fleetregistry.example.com', proxied: false })
  assert.equal(created.id, 'r1')
  assert.ok(calls.some((call) => call.includes('api.cloudflare.com/client/v4')))
})

test('internationalized hostnames normalize to punycode and wildcards stay rejected', () => {
  assert.equal(normalizeDomain('bücher.example'), 'xn--bcher-kva.example')
  assert.throws(() => normalizeDomain('*.example.com'))
})

test('DNS credentials seal and open with the configured key', () => {
  const config = loadConfig(baseEnv)
  const sealed = sealDnsSecret('cf-token', config)
  assert.equal(openDnsSecret(sealed, config), 'cf-token')
  assert.equal(JSON.stringify(sealed).includes('cf-token'), false)
})

test('record replacement confirmation is scoped to the exact preview and connection', async () => {
  const { previewRevision } = await import('../src/dns/preview.js')
  const host = 'app.example.com'
  const zone = 'example.com'
  const desired = desiredFleetRecords({ host, zone, target: 'fleet.example.org', targetAddresses: [], challenge: 'proof' })
  const existing = [{ id: 'one', name: host, type: 'A', content: '192.0.2.1' }]
  const plan = { connectionId: 'first', zoneId: 'zone', preview: previewDnsChanges({ host, zone, desired, existing }) }
  const revision = previewRevision(plan)
  assert.notEqual(previewRevision({ ...plan, connectionId: 'second' }), revision)
  assert.notEqual(previewRevision({ ...plan, zoneId: 'other' }), revision)
  existing[0]!.content = '192.0.2.2'
  assert.notEqual(previewRevision(plan), revision)
})

test('Cloudflare conflicts are replaced in a single batch without standalone deletes', async () => {
  const record = { type: 'A', name: 'example.com', content: '192.0.2.1', proxied: false } as const
  const methods: string[] = []
  const provider = createCloudflareProvider('test', async (url, init) => {
    methods.push(init!.method!)
    assert.match(String(url), /zones\/zone\/dns_records\/batch$/)
    assert.deepEqual(JSON.parse(String(init!.body)), { deletes: [{ id: 'old' }], posts: [{ ...record, ttl: 1 }] })
    if (methods.length === 1) return Response.json({ success: false }, { status: 400 })
    return Response.json({ success: true, result: { posts: [{ ...record, id: 'new' }] } })
  })
  await assert.rejects(provider.applyBatch('zone', ['old'], []), /without new/)
  await assert.rejects(provider.applyBatch('zone', ['old'], [record]), /400/)
  const created = await provider.applyBatch('zone', ['old', 'old'], [record])
  assert.equal(created[0]?.id, 'new')
  assert.deepEqual(methods, ['POST', 'POST'])
})
