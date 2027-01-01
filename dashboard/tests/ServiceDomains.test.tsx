/** @jsxRuntime automatic @jsxImportSource react */
import test from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import ServiceDomains from '../src/components/ServiceDomains.tsx'

test('custom domain card offers Cloudflare connect after detection and keeps the manual DNS records', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/dns/detect')) {
      return new Response(JSON.stringify({ host: 'excel.yaduraj.me', provider: 'cloudflare', zone: 'yaduraj.me', automatic: true, oauthConfigured: true, nameservers: ['ada.ns.cloudflare.com'] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({
      managed: 'web.example.fleet',
      primary: 'web.example.fleet',
      target: 'fleetregistry.example.com',
      targetAddresses: ['203.0.113.10'],
      domains: [{
        id: '11111111-1111-1111-1111-111111111111',
        host: 'excel.yaduraj.me',
        kind: 'custom',
        source: 'api',
        challenge: 'fleet-verification=abc',
        verifiedAt: null,
        tlsVerifiedAt: null,
        primary: false,
        status: 'waiting_for_ownership',
        provisioning: { state: 'AWAITING_AUTHORIZATION', provider: null, zoneName: null, tlsStatus: null, lastVerifiedAt: null, lastError: null, detectedProvider: 'cloudflare', connectionId: null },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => { root.render(<ServiceDomains serviceId="svc" canEdit />) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    assert.match(host.textContent ?? '', /Connect with Cloudflare/)
    assert.match(host.textContent ?? '', /_fleet-challenge\.excel\.yaduraj\.me/)
    assert.match(host.textContent ?? '', /fleetregistry\.example\.com/)
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
    globalThis.fetch = original
  }
})
