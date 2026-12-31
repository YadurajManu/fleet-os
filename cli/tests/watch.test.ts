import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderWatch, watchCommand } from '../src/commands/watch.js'

test('renderWatch shows nodes, services, deploying count, and recent events', () => {
  const out = renderWatch({
    fleetName: 'homelab',
    nodes: [
      { id: 'n1', name: 'vps-1', arch: 'amd64', platform: 'linux/amd64', status: 'online', live: true, canBuild: true, telemetry: { cpuPct: 42 } },
    ],
    services: [
      { id: 's1', name: 'api', current: { nodeName: 'vps-1', status: 'running' }, last: { status: 'running', failureReason: null, startedAt: new Date().toISOString(), nodeName: 'vps-1' }, recentFailures: 0 },
      { id: 's2', name: 'web', current: { nodeName: 'vps-1', status: 'deploying' }, last: { status: 'deploying', failureReason: null, startedAt: new Date().toISOString(), nodeName: 'vps-1' }, recentFailures: 1 },
    ],
    events: [
      { at: new Date().toISOString(), service: 'web', reason: 'manual_deploy', from: null, to: 'vps-1' },
    ],
    fetchedAt: new Date().toISOString(),
  })
  assert.match(out, /Fleet watch · homelab/)
  assert.match(out, /nodes 1\/1/)
  assert.match(out, /1 deploying/)
  assert.match(out, /vps-1/)
  assert.match(out, /builder/)
  assert.match(out, /42%/)
  assert.match(out, /Recent activity/)
  assert.match(out, /manual deploy/)
})

test('watchCommand rejects --json with a clear message', async () => {
  await assert.rejects(() => watchCommand.run([], { json: true }), /does not support --json/)
})
