import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectLogDeployment } from '../src/api/service-logs.js'

test('selectLogDeployment selects latest, previous failed/superseded, or exact deployment id', () => {
  const history = [
    { id: 'd-running', status: 'running' },
    { id: 'd-failed', status: 'failed' },
    { id: 'd-old', status: 'superseded' },
  ]

  assert.equal(selectLogDeployment(history)?.id, 'd-running')
  assert.equal(selectLogDeployment(history, { previous: true })?.id, 'd-failed')
  assert.equal(selectLogDeployment(history, { deploymentId: 'd-old' })?.id, 'd-old')
  assert.equal(selectLogDeployment(history, { deploymentId: 'd-missing' }), undefined)

  // When the latest deployment itself failed, previous returns the earlier superseded one if asked.
  const latestFailed = [
    { id: 'd-fail-new', status: 'failed' },
    { id: 'd-prev-ok', status: 'superseded' },
  ]
  assert.equal(selectLogDeployment(latestFailed)?.id, 'd-fail-new')
  assert.equal(selectLogDeployment(latestFailed, { previous: true })?.id, 'd-fail-new')

  // Single running deployment has no previous target.
  assert.equal(selectLogDeployment([{ id: 'only', status: 'running' }], { previous: true }), undefined)
})
