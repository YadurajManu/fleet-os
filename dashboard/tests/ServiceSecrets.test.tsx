/** @jsxRuntime automatic @jsxImportSource react */
import test from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { AuthProvider } from '../src/lib/auth.tsx'
import { session, type Service } from '../src/lib/api.ts'
import ServiceSecrets from '../src/components/ServiceSecrets.tsx'

const baseService: Service = {
  id: 'svc-1',
  name: 'api',
  project: 'demo',
  repoUrl: null,
  image: 'ghcr.io/example/api:latest',
  secretRefs: ['DATABASE_URL', 'API_KEY', 'MISSING_KEY'],
  buildSecretRefs: ['NPM_TOKEN'],
  buildContext: null,
  placementPolicy: 'flexible',
  pinnedNodeId: null,
  requestRamMb: 512,
  observedRamPeakMb: null,
  observedRamSince: null,
  discoveredHealth: null,
  healthDisabled: false,
  healthCheckPath: null,
  requiresGpu: false,
  persistentVolume: false,
  volumeName: null,
  hostname: null,
  domain: null,
  replicas: 1,
  minReliabilityTier: 'standard',
  compatibleArches: [],
  current: null,
  last: null,
  recentFailures: 0,
}

test('ServiceSecrets distinguishes missing, service, fleet, and unused keys and deletes only scoped keys', async () => {
  const original = globalThis.fetch
  session.set({ accessToken: 'test', refreshToken: 'test', email: 'test@example.com' })
  let deletedPath: string | undefined
  globalThis.fetch = async (input, init) => {
    const path = String(input).replace(/^\/api/, '')
    if (init?.method === 'DELETE') {
      deletedPath = path
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } })
    }
    const body = path === '/auth/me'
      ? { user: { email: 'test@example.com', emailVerifiedAt: '2026-01-01' } }
      : path === '/fleets'
        ? { fleets: [{ id: 'f1', name: 'Main', role: 'owner' }] }
        : path === '/fleets/f1/secrets'
          ? {
              secrets: [
                { key: 'DATABASE_URL', scope: 'fleet', service: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' },
                { key: 'API_KEY', scope: 'service', service: 'api', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
                { key: 'LEGACY_TOKEN', scope: 'service', service: 'api', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
              ],
            }
          : {}
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
  }
  const host = document.createElement('div')
  const root = createRoot(host)
  const settle = () => new Promise(resolve => setTimeout(resolve, 25))
  try {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <AuthProvider>
            <ServiceSecrets service={baseService} canEdit />
          </AuthProvider>
        </MemoryRouter>
      )
      await settle()
    })
    const text = host.textContent ?? ''
    assert.match(text, /2 missing/)
    assert.match(text, /MISSING_KEY/)
    assert.match(text, /NPM_TOKEN/)
    assert.match(text, /set · service/)
    assert.match(text, /set · fleet/)
    assert.match(text, /unused/)
    assert.match(text, /LEGACY_TOKEN/)
    assert.match(text, /manage in fleet/)

    // Remove the service-scoped API_KEY
    const removeButtons = [...host.querySelectorAll('button')].filter(b => b.textContent === 'remove')
    assert.equal(removeButtons.length, 2) // API_KEY and LEGACY_TOKEN only
    await act(async () => { removeButtons[0]!.click(); await settle() })
    const confirm = [...host.querySelectorAll('button')].find(b => b.textContent === 'Remove')!
    assert.ok(confirm)
    await act(async () => { confirm.click(); await settle() })
    assert.equal(deletedPath, '/services/svc-1/secrets/API_KEY')
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = original
    session.clear()
  }
})
