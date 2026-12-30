import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  explainBuilderRejections,
  planPlatforms,
  selectBuilder,
  buildCpuLimit,
  type Builder,
} from '../src/build/platforms.js'
import { filterNodes } from '../src/scheduler/placement.js'
import type { NodeSnapshot, ServiceSpec } from '../src/scheduler/types.js'
const node = (id: string, arch: string): NodeSnapshot => ({
  id,
  name: id,
  arch,
  platform: `linux/${arch}`,
  status: 'online',
  ramMb: 8192,
  cpuCores: 8,
  hasGpu: false,
  reliabilityTier: 'standard',
  tags: [],
  committedRamMb: 0,
})
const service: ServiceSpec = {
  id: 's',
  name: 's',
  placementPolicy: 'flexible',
  requestRamMb: 256,
  requestCpu: 0.25,
  requiresGpu: false,
  minReliabilityTier: 'standard',
  compatibleArches: [],
  affinity: [],
  antiAffinity: [],
  persistentVolume: false,
}
test('auto builds all eligible platforms, including failover nodes', () => {
  const nodes = [
    node('mac', 'arm64'),
    node('linux', 'amd64'),
    { ...node('offline', 'armv7'), status: 'offline' as const },
  ]
  assert.deepEqual(planPlatforms(service, nodes), [
    'linux/amd64',
    'linux/arm64',
  ])
  assert.deepEqual(
    planPlatforms({ ...service, placementArch: 'arm64' }, nodes),
    ['linux/arm64']
  )
})
test('manifest platform mismatch needs explicit emulation opt-in', () => {
  const pool = [node('mac', 'arm64'), node('linux', 'amd64')]
  const spec = { ...service, imagePlatforms: ['linux/amd64'] }
  assert.deepEqual(
    filterNodes(spec, pool).eligible.map((n) => n.id),
    ['linux']
  )
  assert.equal(
    filterNodes({ ...spec, allowEmulation: true }, pool).eligible.length,
    2
  )
  assert.deepEqual(
    filterNodes(
      { ...spec, allowEmulation: true, placementArch: 'arm64' },
      pool
    ).eligible.map((n) => n.id),
    ['mac']
  )
})
test('effective engine resources override host totals and include reservations', () => {
  const n = {
    ...node('mac', 'arm64'),
    effectiveCpu: 2,
    effectiveMemBytes: 512 * 1048576,
    committedRamMb: 400,
    committedCpu: 2,
  }
  assert.equal(filterNodes(service, [n]).eligible.length, 0)
})
const builder = (id: string, platform: string): Builder => ({
  id,
  platform,
  buildCacheFreeBytes: 100 * 1073741824,
  canBuild: true,
  connected: true,
  active: 0,
  maxConcurrentBuilds: 1,
  freeCpu: 4,
  freeMemBytes: 8 * 1073741824,
  load: 0.2,
  reliabilityScore: 0.5,
})
test('CPU allowances divide available capacity and gate fractional limits on agent support', () => {
  assert.equal(buildCpuLimit(0.25, 1, true), 250)
  assert.equal(buildCpuLimit(1, 2, true), 500)
  assert.equal(buildCpuLimit(8, 2, true), 2000)
  assert.equal(buildCpuLimit(1.5, 1, false), 1000)
  assert.equal(buildCpuLimit(0.25, 1, false), 0)
  assert.equal(buildCpuLimit(NaN, 1, true), 0)
  assert.equal(buildCpuLimit(1, 0, true), 0)
  const small = { ...builder('small', 'linux/arm64'), freeCpu: 0.25 }
  assert.equal(selectBuilder([small], 'linux/arm64', null), undefined)
  assert.equal(selectBuilder([{ ...small, supportsCpuMillis: true }], 'linux/arm64', null)?.id, 'small')
})
test('native selection, warm cache, opt-in, concurrency, and explicit QEMU fallback', () => {
  const mac = builder('mac', 'linux/arm64'),
    x86 = builder('x86', 'linux/amd64')
  assert.equal(selectBuilder([mac, x86], 'linux/arm64', 'x86')?.id, 'mac')
  assert.equal(selectBuilder([x86], 'linux/arm64', null), undefined)
  assert.equal(selectBuilder([x86], 'linux/arm64', null, true)?.id, 'x86')
  assert.equal(selectBuilder([mac], 'linux/amd64', null, true), undefined)
  assert.equal(
    selectBuilder([{ ...mac, canBuild: false }], 'linux/arm64', null),
    undefined
  )
  assert.equal(
    selectBuilder([{ ...mac, active: 1 }], 'linux/arm64', null),
    undefined
  )
  assert.equal(
    selectBuilder([mac, { ...mac, id: 'warm' }], 'linux/arm64', 'warm')?.id,
    'warm'
  )
})

test('builders preserve a disk reserve and account for concurrent build budgets', () => {
  const mac = builder('mac', 'linux/arm64')
  assert.equal(
    selectBuilder(
      [
        {
          ...mac,
          buildCacheFreeBytes: 24 * 1073741824,
          buildDiskReserveBytes: 5 * 1073741824,
        },
      ],
      'linux/arm64',
      null
    ),
    undefined
  )
  assert.equal(
    selectBuilder(
      [
        {
          ...mac,
          buildCacheFreeBytes: 40 * 1073741824,
          buildDiskReserveBytes: 5 * 1073741824,
          active: 1,
          maxConcurrentBuilds: 2,
        },
      ],
      'linux/arm64',
      null
    ),
    undefined
  )
  assert.equal(
    selectBuilder(
      [
        {
          ...mac,
          buildDiskBytes: 5 * 1073741824,
          buildCacheFreeBytes: 11 * 1073741824,
          buildDiskReserveBytes: 5 * 1073741824,
        },
      ],
      'linux/arm64',
      null
    )?.id,
    'mac'
  )
})
test('auto platforms include only nodes satisfying anti-affinity', () => {
  assert.deepEqual(
    planPlatforms(
      { ...service, antiAffinity: ['db'] },
      [node('mac', 'arm64'), node('pc', 'amd64')],
      { db: 'mac' }
    ),
    ['linux/amd64']
  )
})

test('small builders need modest idle CPU but still preserve minimum memory', () => {
  const small = { ...builder('small', 'linux/arm64'), supportsCpuMillis: true, freeCpu: 0.25, freeMemBytes: 1073741824 }
  assert.equal(selectBuilder([small], 'linux/arm64', null)?.id, 'small')
  assert.equal(selectBuilder([{ ...small, freeCpu: 0 }], 'linux/arm64', null), undefined)
  assert.equal(selectBuilder([{ ...small, freeMemBytes: 1073741823 }], 'linux/arm64', null), undefined)
})

test('explainBuilderRejections reports exact per-node reasons', () => {
  assert.deepEqual(explainBuilderRejections([], 'linux/amd64'), [
    'no nodes registered in this fleet',
  ])
  const vps: Builder = {
    ...builder('n1', 'linux/amd64'),
    name: 'vps-1',
    freeCpu: 0.5,
    supportsCpuMillis: false,
    freeMemBytes: 512 * 1048576,
    buildDiskBytes: 20 * 1073741824,
    buildDiskReserveBytes: 5 * 1073741824,
    buildCacheFreeBytes: 9 * 1073741824,
  }
  const mac: Builder = {
    ...builder('n2', 'linux/arm64'),
    name: 'mac-1',
    canBuild: false,
    connected: false,
  }
  const lines = explainBuilderRejections([vps, mac], 'linux/amd64')
  assert.equal(lines.length, 2)
  assert.match(lines[0]!, /^mac-1: not build-capable\/opted in, agent tunnel disconnected, platform linux\/arm64 != linux\/amd64$/)
  assert.match(lines[1]!, /^vps-1: free CPU 0\.50 insufficient for 1 slot\(s\) \(whole core required on older agent\), free memory 0\.5 GiB < 1\.0 GiB, disk headroom 4\.0 GiB < 20\.0 GiB budget/)
})
