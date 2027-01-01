import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lasted, renderCrash, type Crash } from '../src/commands/crash.js'

const crash: Crash = {
  deploymentId: 'abcdef12-3456-7890-abcd-ef1234567890',
  cause: 'out of memory (exit 137)',
  exitCode: 137,
  oomKilled: true,
  restarts: 4,
  memoryLimitMb: 256,
  startedAt: '2027-01-01T02:00:30Z',
  finishedAt: '2027-01-01T02:00:42Z',
  activatedAt: '2027-01-01T02:00:00Z',
  capturedAt: new Date().toISOString(),
  nodeName: 'vps-1',
  gitSha: 'ffffffffffff',
  logs: 'loading model\nallocating\n',
  rolledBackTo: { id: '12345678-0000-0000-0000-000000000000', gitSha: 'a20a9f4cccc', automatic: true },
}

test('a crash reads as cause, circumstances, then output', () => {
  const out = renderCrash('api', crash)
  assert.match(out, /api.* failed 42s after going live · .*out of memory \(exit 137\)/)
  assert.match(out, /limit 256/)
  assert.match(out, /restarted 4 times · automatically rolled back to a20a9f4/)
  assert.match(out, /abcdef12 · node vps-1/)
  assert.ok(out.endsWith('loading model\nallocating'))
})

test('facts that are not known are left out rather than guessed', () => {
  const out = renderCrash('api', {
    ...crash, activatedAt: null, startedAt: null, memoryLimitMb: null, restarts: 0, rolledBackTo: null, nodeName: null, logs: '',
  })
  assert.doesNotMatch(out, /after|limit|restarted|rolled back|node|null/)
  assert.match(out, /printed nothing/)
})

test('a rollback without a commit is named by its deployment', () => {
  const out = renderCrash('api', { ...crash, restarts: 1, rolledBackTo: { ...crash.rolledBackTo!, gitSha: null, automatic: false } })
  assert.match(out, /restarted 1 time · rolled back to 12345678/)
})

test('durations stay readable, and clock skew says nothing', () => {
  const at = (seconds: number) => new Date(Date.UTC(2027, 0, 1) + seconds * 1000).toISOString()
  assert.equal(lasted(at(0), at(42)), '42s')
  assert.equal(lasted(at(0), at(600)), '10m')
  assert.equal(lasted(at(0), at(18_000)), '5h')
  assert.equal(lasted(at(3), at(0)), null)
  assert.equal(lasted(null, at(0)), null)
})
