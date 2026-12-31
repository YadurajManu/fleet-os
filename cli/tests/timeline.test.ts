import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderTimeline } from '../src/commands/timeline.js'

test('renderTimeline formats completed, active, failed, and warning entries', () => {
  const out = renderTimeline('api', {
    deployment: {
      id: 'abcdef12-3456-7890-abcd-ef1234567890',
      status: 'failed',
      nodeName: 'vps-1',
      startedAt: new Date(Date.now() - 30_000).toISOString(),
      warnings: ['image inspection skipped'],
    },
    timeline: [
      { key: 'queued', label: 'Queued', status: 'done', at: null, detail: 'commit abcdef1' },
      { key: 'building', label: 'Build image', status: 'done', at: null, detail: 'linux/amd64' },
      { key: 'pushing', label: 'Push to registry', status: 'skipped', at: null, detail: null },
      { key: 'health', label: 'Health check', status: 'failed', at: null, detail: '503 timeout' },
    ],
  })
  assert.match(out, /api/)
  assert.match(out, /abcdef12/)
  assert.match(out, /vps-1/)
  assert.match(out, /Queued/)
  assert.match(out, /Health check/)
  assert.match(out, /503 timeout/)
  assert.match(out, /image inspection skipped/)
})
