import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import {
  createContext,
  closeContext,
  type AppContext,
} from '../src/api/context.js'
import { loadConfig } from '../src/config.js'
import { buildServer } from '../src/server.js'
import {
  databaseBackups,
  databaseBackupTargets,
  orgs,
  tenantDatabases,
  users,
} from '../src/db/schema.js'
import { databaseBackupPrefix } from '../src/databases/engines.js'
import { readWalGBaseManifest } from '../src/databases/wal-g-manifest.js'

const endpoint = process.env.FLEET_DB_MINIO_ENDPOINT!
const accessKeyId = process.env.FLEET_DB_MINIO_ACCESS_KEY!
const secretAccessKey = process.env.FLEET_DB_MINIO_SECRET_KEY!
const bucket = `fleet-db-${randomUUID()}`
const prefix = `probe-${randomUUID()}`
const unrelatedKey = 'unrelated/keep.txt'
let ctx: AppContext
let app: FastifyInstance
let fleetId = ''
let orgId = ''
let userId = ''
let accessToken = ''
let targetId = ''
const s3 = new S3Client({
  endpoint,
  forcePathStyle: true,
  region: 'us-east-1',
  credentials: { accessKeyId, secretAccessKey },
  maxAttempts: 1,
})

before(async () => {
  assert.ok(
    endpoint && accessKeyId && secretAccessKey,
    'MinIO test credentials are missing',
  )
  ctx = createContext(loadConfig())
  app = await buildServer(ctx)
  const signup = await app.inject({
    method: 'POST',
    url: '/auth/signup',
    payload: {
      email: `database-backup-target-docker-${randomUUID()}@example.test`,
      password: 'database-backup-target-docker-password',
    },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const account = signup.json()
  fleetId = account.fleet.id
  orgId = account.org.id
  userId = account.user.id
  accessToken = account.accessToken
  await s3.send(new CreateBucketCommand({ Bucket: bucket }))
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: unrelatedKey,
      Body: 'preserve me',
    }),
  )
})

after(async () => {
  if (fleetId) {
    await app.close()
    if (targetId)
      await ctx.db
        .delete(databaseBackupTargets)
        .where(eq(databaseBackupTargets.id, targetId))
    await ctx.db.delete(orgs).where(eq(orgs.id, orgId))
    await ctx.db.delete(users).where(eq(users.id, userId))
    await closeContext(ctx)
  }
  await s3
    .send(new DeleteObjectCommand({ Bucket: bucket, Key: unrelatedKey }))
    .catch(() => {})
  await s3.send(new DeleteBucketCommand({ Bucket: bucket })).catch(() => {})
  s3.destroy()
})

test('target connectivity writes, reads, verifies and removes only its MinIO probe object', async () => {
  const base = `/fleets/${fleetId}/projects/backup-target-docker/backup-targets`
  const created = await app.inject({
    method: 'POST',
    url: base,
    headers: { authorization: `Bearer ${accessToken}` },
    payload: {
      name: 'minio',
      endpoint,
      bucket,
      prefix,
      credentials: { accessKeyId, secretAccessKey },
      isDefault: true,
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  assert.equal(created.body.includes(accessKeyId), false)
  assert.equal(created.body.includes(secretAccessKey), false)
  targetId = created.json().id

  const tested = await app.inject({
    method: 'POST',
    url: `${base}/${targetId}/test`,
    headers: { authorization: `Bearer ${accessToken}` },
  })
  assert.equal(tested.statusCode, 200, tested.body)
  assert.equal(tested.json().ok, true)
  assert.equal(tested.body.includes(accessKeyId), false)
  assert.equal(tested.body.includes(secretAccessKey), false)

  const probeObjects = await s3.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: `${prefix}/.fleet-test/`,
    }),
  )
  assert.equal(probeObjects.KeyCount, 0)
  const preserved = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: unrelatedKey }),
  )
  assert.equal(await preserved.Body!.transformToString(), 'preserve me')

  const [target] = await ctx.db
    .select()
    .from(databaseBackupTargets)
    .where(eq(databaseBackupTargets.id, targetId))
  assert.ok(target!.lastTestedAt)
})

test('WAL-G inventory requires the exact base and all WAL segments through its finish LSN', async () => {
  const archive = `${prefix}/generation-1`
  const first = '0000000100200000000000FF'
  const last = '000000010020000100000000'
  const name = `base_${first}`
  const base = `${archive}/basebackups_005/${name}`
  const sentinel = `${base}_backup_stop_sentinel.json`
  const payload = `${base}/tar_partitions/part_001.tar.lz4`
  const lastWal = `${archive}/wal_005/${last}.lz4`
  const entries = [
    [sentinel, `{"LSN":${0x200000ff000029n},"FinishLSN":${0x20000101000000n}}`],
    [payload, 'base partition bytes'],
    [`${archive}/wal_005/${first}.lz4`, 'first WAL segment'],
    [lastWal, 'last WAL segment'],
    [`${base}-another/tar_partitions/part_001.tar.lz4`, 'another base'],
    [`${archive}/wal_005/000000010020000100000001.lz4`, 'later WAL'],
    [`${archive}/wal_005/000000020020000100000000.lz4`, 'another timeline'],
  ] as const
  const inventory = () =>
    readWalGBaseManifest(
      s3,
      bucket,
      archive,
      name,
      16 * 1024 * 1024,
      AbortSignal.timeout(10_000),
    )
  const remove = (key: string) =>
    s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
  const upload = ([Key, Body]: (typeof entries)[number]) =>
    s3.send(new PutObjectCommand({ Bucket: bucket, Key, Body }))
  try {
    for (const entry of entries.slice(1))
      if (entry[0] !== lastWal) await upload(entry)
    await assert.rejects(inventory(), { name: 'NoSuchKey' })
    await upload(entries[0])
    await assert.rejects(inventory(), { name: 'NoSuchKey' })
    await upload(entries[3])
    const result = await inventory()
    assert.equal(result.objectPrefix, base)
    assert.deepEqual(result.wal, {
      walStartLsn: '200000/FF000029',
      walFinishLsn: '200001/1000000',
      walFirstSegment: first,
      walLastSegment: last,
      walSegmentSizeBytes: 16 * 1024 * 1024,
    })
    const expected = entries.slice(0, 4)
    assert.deepEqual(
      result.manifest,
      expected.map(([key, body]) => ({
        key,
        sizeBytes: Buffer.byteLength(body),
        checksumSha256: createHash('sha256').update(body).digest('hex'),
      })),
    )
    assert.equal(
      result.sizeBytes,
      expected.reduce((size, [, body]) => size + Buffer.byteLength(body), 0),
    )
    await remove(payload)
    await assert.rejects(inventory(), /wal_g_backup_payload_missing/)
  } finally {
    await Promise.all(entries.map(([key]) => remove(key)))
  }
})

test('WAL coverage API reports the first gap in the selected base timeline', async () => {
  const project = 'backup-target-docker'
  const databaseId = randomUUID()
  const backupId = randomUUID()
  const path = `/fleets/${fleetId}/projects/${project}/databases/${databaseId}/backups/${backupId}/wal-coverage`
  const headers = { authorization: `Bearer ${accessToken}` }
  const first = '0000000100000000000000FF'
  const required = '000000010000000100000000'
  const next = '000000010000000100000001'
  const later = '000000010000000100000002'
  const archive = databaseBackupPrefix(prefix, fleetId, databaseId, 1)
  const key = (segment: string) => `${archive}/wal_005/${segment}.lz4`
  const segments = [
    first,
    required,
    next,
    later,
    '000000010000000000000100', // impossible segment index for 16 MiB WAL
    '000000020000000100000001', // same position on a different timeline
  ]
  const write = (segment: string) =>
    s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key(segment),
        Body: 'WAL object',
      }),
    )

  await ctx.db.insert(tenantDatabases).values({
    id: databaseId,
    fleetId,
    project,
    name: 'wal-coverage',
    engine: 'postgres',
    version: '17',
    volumeName: `wal-coverage-${databaseId}`,
    memoryMb: 512,
    cpu: 0.5,
    diskMb: 1024,
  })
  const recoveryPoint = {
    format: 'wal-g-v1',
    backupName: `base_${first}`,
    walFirstSegment: first,
    walLastSegment: required,
    walSegmentSizeBytes: 16 * 1024 * 1024,
  }
  try {
    await ctx.db.insert(databaseBackups).values({
      id: backupId,
      databaseId,
      targetId,
      generation: 1,
      engine: 'postgres',
      engineVersion: '17',
      kind: 'base',
      state: 'complete',
      objectPrefix: `${archive}/basebackups_005/base_${first}`,
      recoveryPoint,
      verifiedAt: new Date(),
    })
    const read = async () => {
      const res = await app.inject({ url: path, headers })
      assert.equal(res.statusCode, 200, res.body)
      assert.equal(res.headers['cache-control'], 'no-store')
      return res.json()
    }
    assert.equal((await app.inject({ url: path })).statusCode, 401)
    assert.equal(
      (
        await app.inject({
          url: path.replace(project, 'wrong-project'),
          headers,
        })
      ).statusCode,
      404,
    )
    await Promise.all(
      segments
        .filter((segment) => segment !== first && segment !== next)
        .map(write),
    )
    const missingBase = await read()
    assert.equal(missingBase.baseCovered, false)
    assert.equal(missingBase.lastContiguousSegment, null)
    assert.equal(missingBase.firstMissingSegment, first)

    await write(first)
    assert.deepEqual(await read(), {
      backupId,
      timeline: '00000001',
      firstSegment: first,
      baseRequiredThroughSegment: required,
      lastContiguousSegment: required,
      firstMissingSegment: next,
      baseCovered: true,
      scanLimitReached: false,
    })
    await write(next)
    const extended = await read()
    assert.equal(extended.lastContiguousSegment, later)
    assert.equal(extended.firstMissingSegment, '000000010000000100000003')

    await ctx.db
      .update(databaseBackups)
      .set({
        recoveryPoint: {
          format: recoveryPoint.format,
          backupName: recoveryPoint.backupName,
        },
      })
      .where(eq(databaseBackups.id, backupId))
    const older = await app.inject({ url: path, headers })
    assert.equal(older.statusCode, 409, older.body)
    assert.equal(older.json().error.code, 'database_wal_bounds_unavailable')
  } finally {
    await ctx.db.delete(databaseBackups).where(eq(databaseBackups.id, backupId))
    await ctx.db
      .delete(tenantDatabases)
      .where(eq(tenantDatabases.id, databaseId))
    await Promise.all(
      segments.map((segment) =>
        s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key(segment) })),
      ),
    )
  }
})
