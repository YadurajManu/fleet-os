import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildDeploymentTimeline } from '../src/api/deploy-timeline.js'

test('buildDeploymentTimeline marks completed stages for a running deployment', () => {
  const stages = buildDeploymentTimeline({
    id: 'd1',
    status: 'running',
    gitSha: 'abcdef1234567890',
    imageTags: ['registry/app@sha256:1234567890abcdef1234567890abcdef'],
    startedAt: '2026-12-30T00:00:00.000Z',
    activatedAt: '2026-12-30T00:01:00.000Z',
    finishedAt: '2026-12-30T00:01:05.000Z',
    nodeName: 'vps-1',
  })

  assert.equal(stages.length, 7)
  assert.ok(stages.every((s) => s.status === 'done'))
  assert.match(stages[0]!.detail ?? '', /abcdef1/)
  assert.match(stages[2]!.detail ?? '', /sha256:1234567890ab/)
  assert.match(stages[3]!.detail ?? '', /vps-1/)
  assert.match(stages[6]!.detail ?? '', /live and serving/)
})

test('buildDeploymentTimeline highlights active build progress and failure reason', () => {
  const active = buildDeploymentTimeline(
    {
      id: 'd2',
      status: 'building',
      gitSha: '111111122222222',
      startedAt: '2026-12-30T00:00:00.000Z',
    },
    {
      phase: 'building',
      step: 3,
      ofSteps: 8,
      platform: 'linux/amd64',
      builder: 'vps-1',
      detail: 'RUN npm ci',
    }
  )
  assert.equal(active[0]!.status, 'done')
  assert.equal(active[1]!.status, 'active')
  assert.match(active[1]!.detail ?? '', /step 3\/8.*linux\/amd64.*vps-1.*RUN npm ci/)
  assert.equal(active[2]!.status, 'pending')

  const failed = buildDeploymentTimeline(
    {
      id: 'd3',
      status: 'failed',
      startedAt: '2026-12-30T00:00:00.000Z',
      finishedAt: '2026-12-30T00:00:20.000Z',
      nodeName: 'vps-1',
      imageTags: ['registry/app@sha256:deadbeef'],
      failureReason: 'health check returned 503',
    },
    null
  )
  assert.equal(failed[5]!.status, 'failed')
  assert.equal(failed[6]!.status, 'failed')
  assert.match(failed[6]!.detail ?? '', /health check returned 503/)
})
