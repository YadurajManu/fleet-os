/** @jsxRuntime automatic @jsxImportSource react */
import test from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { AuthProvider } from '../src/lib/auth.tsx'
import { session } from '../src/lib/api.ts'
import StudioHome from '../src/pages/studio/StudioHome.tsx'
import NewProject from '../src/pages/studio/NewProject.tsx'

test('studio home lists real projects and the new project action', async () => {
  const original = globalThis.fetch
  session.set({ accessToken: 'test', refreshToken: 'test', email: 'test@example.com' })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/auth/me')) return new Response(JSON.stringify({ user: { email: 'test@example.com', emailVerifiedAt: '2026-01-01' } }), { status: 200, headers: { 'content-type': 'application/json' } })
    if (url.includes('/fleets') && !url.includes('/studio/')) return new Response(JSON.stringify({ fleets: [{ id: 'fleet-1', name: 'homelab', role: 'owner' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    if (url.includes('/studio/projects')) {
      return new Response(JSON.stringify({ projects: [{ name: 'excalidraw', source: 'github', repo: 'acme/excalidraw', branch: 'main', services: [{ id: '1', name: 'web', hostname: 'web.example' }], environments: [{ id: 'e1', name: 'production', kind: 'production' }] }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ services: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => { root.render(<MemoryRouter><AuthProvider><StudioHome /></AuthProvider></MemoryRouter>) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    assert.match(host.textContent ?? '', /excalidraw/)
    assert.match(host.textContent ?? '', /New project/)
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
    globalThis.fetch = original
  }
})

test('new project offers only functional sources', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    session.set({ accessToken: 'test', refreshToken: 'test', email: 'test@example.com' })
    await act(async () => { root.render(<MemoryRouter><AuthProvider><NewProject /></AuthProvider></MemoryRouter>) })
    assert.match(host.textContent ?? '', /Import GitHub repository/)
    assert.match(host.textContent ?? '', /Deploy a Docker image/)
    assert.match(host.textContent ?? '', /Import Docker Compose/)
    assert.doesNotMatch(host.textContent ?? '', /Coming soon/)
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
  }
})
