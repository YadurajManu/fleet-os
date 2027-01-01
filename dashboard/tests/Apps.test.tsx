/** @jsxRuntime automatic @jsxImportSource react */
import test from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { AuthProvider } from '../src/lib/auth.tsx'
import { session, type Service, type StoreApp } from '../src/lib/api.ts'
import { freeName, installsOf } from '../src/lib/store.ts'
import Apps from '../src/pages/Apps.tsx'
import AppDetail from '../src/pages/AppDetail.tsx'

const app = (slug: string, name: string, extra: Partial<StoreApp> = {}): StoreApp => ({
  slug, name, tagline: `${name} tagline`, description: `${name} description`, category: 'Productivity',
  website: 'https://example.test', image: `vendor/${slug}:1.0.0`, ramMb: 256, database: null, keepsData: true,
  login: 'generated', next: 'Sign in.', ...extra,
})
const catalog = {
  categories: ['Productivity', 'Data'],
  apps: [app('linkding', 'Linkding'), app('nocodb', 'NocoDB', { category: 'Data' })],
}
const service = (name: string, image: string, project = 'apps') => ({ id: name, name, image, project }) as Service

test('installs are matched by image, and a suggested name is one nobody uses', () => {
  const linkding = catalog.apps[0]!
  const services = [
    service('linkding', 'vendor/linkding:0.9.0'),
    service('links', 'vendor/linkding@sha256:abc'),
    service('mine', 'vendor/linkding:1.0.0', 'web'),
    service('linkding-2-db', 'postgres:16'),
  ]
  assert.deepEqual(installsOf(linkding, services).map((s) => s.name), ['linkding', 'links'])
  assert.equal(freeName(linkding, []), 'linkding')
  assert.equal(freeName(linkding, services), 'linkding-3')
})

async function render(path: string, run: (host: HTMLElement, posts: Array<{ path: string; body: unknown }>) => Promise<void>) {
  const original = globalThis.fetch
  session.set({ accessToken: 'test', refreshToken: 'test', email: 'test@example.com' })
  const posts: Array<{ path: string; body: unknown }> = []
  globalThis.fetch = async (input, init) => {
    const url = String(input).replace(/^\/api/, '')
    if (init?.method === 'POST') posts.push({ path: url, body: JSON.parse(String(init.body)) })
    const body =
      url === '/auth/me' ? { user: { email: 'test@example.com', emailVerifiedAt: '2026-01-01' } }
      : url === '/fleets' ? { fleets: [{ id: `apps-${path}`, name: 'homelab', role: 'owner' }] }
      : url === '/apps' ? catalog
      : url.endsWith('/placement-map') ? { nodes: [
          { id: 'small', name: 'pi', status: 'online', freeRamMb: 100, services: [] },
          { id: 'large', name: 'server', status: 'online', freeRamMb: 4000, services: [] },
          { id: 'gone', name: 'laptop', status: 'offline', freeRamMb: 9000, services: [] },
        ] }
      : url.endsWith('/apps') ? { app: 'linkding', service: { id: 's1', name: 'linkding', url: 'https://linkding.example.test' }, database: null,
          login: { kind: 'generated', username: 'admin', password: 'only-shown-once', secret: 'LINKDING_ADMIN_PASSWORD' } }
      : url.endsWith('/services') ? { services: [] }
      : { progress: null }
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={[path]}>
          <AuthProvider>
            <Routes>
              <Route path="/apps" element={<Apps />} />
              <Route path="/apps/:slug" element={<AppDetail />} />
            </Routes>
          </AuthProvider>
        </MemoryRouter>
      )
    )
    await run(host, posts)
  } finally {
    act(() => root.unmount())
    host.remove()
    globalThis.fetch = original
  }
}

test('the store lists every app and filters by category', () =>
  render('/apps', async (host) => {
    const names = () => [...host.querySelectorAll('li h2')].map((h) => h.textContent)
    assert.deepEqual(names(), ['Linkding', 'NocoDB'])
    const data = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Data')!
    await act(async () => data.click())
    assert.deepEqual(names(), ['NocoDB'])
    assert.equal(data.getAttribute('aria-pressed'), 'true')
  }))

test('installing picks the roomiest machine and shows the password once', () =>
  render('/apps/linkding', async (host, posts) => {
    const radios = [...host.querySelectorAll<HTMLInputElement>('input[type=radio]')]
    assert.deepEqual(radios.map((r) => [r.value, r.checked, r.disabled]), [
      ['small', false, true], ['large', true, false], ['gone', false, true],
    ])
    const submit = host.querySelector<HTMLButtonElement>('button[type=submit]')!
    await act(async () => submit.click())
    assert.deepEqual(posts.at(-1), { path: '/fleets/apps-/apps/linkding/apps', body: { app: 'linkding', name: 'linkding', node: 'large' } })
    assert.match(host.textContent ?? '', /Save this now\. It is shown once\./)
    assert.match(host.textContent ?? '', /only-shown-once/)
  }))
