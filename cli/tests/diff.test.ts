import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderManifestDiff, type ManifestDiffResponse } from '../src/commands/diff.js'

test('renderManifestDiff displays creates, field updates, unchanged, and orphaned services', () => {
  const sample: ManifestDiffResponse = {
    fleet: 'homelab',
    project: 'shop',
    valid: true,
    issues: [],
    services: [
      {
        name: 'api',
        action: 'update',
        changes: [
          { field: 'ramMb', before: 256, after: 512 },
          { field: 'env', before: { A: '1' }, after: { A: '1', B: '2' } },
        ],
      },
      { name: 'web', action: 'create', changes: [] },
      { name: 'cache', action: 'unchanged', changes: [] },
    ],
    orphaned: ['old-worker'],
    warnings: ['check health path'],
    summary: { create: 1, update: 1, unchanged: 1, orphaned: 1 },
  }

  const out = renderManifestDiff(sample)
  assert.match(out, /homelab/)
  assert.match(out, /shop/)
  assert.match(out, /api.*update/)
  assert.match(out, /ramMb/)
  assert.match(out, /256.*512/)
  assert.match(out, /web.*create/)
  assert.match(out, /cache.*unchanged/)
  assert.match(out, /old-worker.*not in manifest/)
  assert.match(out, /check health path/)
  assert.match(out, /1 create · 1 update · 1 unchanged · 1 orphaned/)
})
