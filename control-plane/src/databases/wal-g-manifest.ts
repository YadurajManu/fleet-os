import { createHash } from 'node:crypto'
import { addAbortSignal, type Readable } from 'node:stream'
import {
  GetObjectCommand,
  paginateListObjectsV2,
  type S3Client,
} from '@aws-sdk/client-s3'
import { z } from 'zod'

const objectLimit = 10_000
const segmentBytes = z
  .number()
  .int()
  .min(2 ** 20)
  .max(2 ** 30)
  .refine((size) => Number.isInteger(Math.log2(size)))
const segmentName = z.string().regex(/^[0-9A-F]{24}$/)
export const walCoverageBounds = z.object({
  walFirstSegment: segmentName,
  walLastSegment: segmentName,
  walSegmentSizeBytes: segmentBytes,
})

function segmentSequence(timeline: string, size: number) {
  const perLog = 2n ** 32n / BigInt(size)
  return {
    name(index: bigint) {
      return (
        timeline +
        [index / perLog, index % perLog]
          .map((part) => part.toString(16).toUpperCase().padStart(8, '0'))
          .join('')
      )
    },
    index(name: string) {
      const log = BigInt(`0x${name.slice(8, 16)}`)
      const segment = BigInt(`0x${name.slice(16, 24)}`)
      if (segment >= perLog || !name.startsWith(timeline)) return null
      return log * perLog + segment
    },
    end: 2n ** 32n * perLog,
  }
}

export async function inspectWalCoverage(
  client: S3Client,
  bucket: string,
  archivePrefix: string,
  bounds: z.infer<typeof walCoverageBounds>,
  signal: AbortSignal,
) {
  const timeline = bounds.walFirstSegment.slice(0, 8)
  const sequence = segmentSequence(timeline, bounds.walSegmentSizeBytes)
  const first = sequence.index(bounds.walFirstSegment)
  const required = sequence.index(bounds.walLastSegment)
  if (
    timeline === '00000000' ||
    first === null ||
    required === null ||
    required < first
  )
    throw new Error('wal_g_wal_bounds_invalid')

  const directory = `${archivePrefix}/wal_005/`
  let next = first
  const result = (
    firstMissingSegment: string | null,
    scanLimitReached = false,
  ) => ({
    timeline,
    firstSegment: bounds.walFirstSegment,
    baseRequiredThroughSegment: bounds.walLastSegment,
    lastContiguousSegment: next > first ? sequence.name(next - 1n) : null,
    firstMissingSegment,
    baseCovered: next > required,
    scanLimitReached,
  })
  let inspected = 0
  for await (const page of paginateListObjectsV2(
    { client, pageSize: 1000 },
    {
      Bucket: bucket,
      Prefix: directory + timeline,
      StartAfter: directory + bounds.walFirstSegment,
    },
    { abortSignal: signal },
  )) {
    for (const object of page.Contents ?? []) {
      if (++inspected > objectLimit) return result(null, true)
      if (!object.Key?.startsWith(directory)) continue
      const match = /^([0-9A-F]{24})\.lz4$/.exec(
        object.Key.slice(directory.length),
      )
      if (!match?.[1] || !object.Size) continue
      const index = sequence.index(match[1])
      if (index === null || index < next) continue
      if (index > next) return result(sequence.name(next))
      next++
      if (next === sequence.end) return result(null)
    }
  }
  return result(sequence.name(next))
}

function walBounds(
  sentinel: string,
  backupName: string,
  segmentSizeBytes: number,
) {
  // The WAL-G sentinel stores uint64 LSNs as JSON numbers.
  const metadata = JSON.parse(
    sentinel,
    (key: string, value: unknown, context?: { source?: string }) =>
      key === 'LSN' || key === 'FinishLSN' ? context?.source : value,
  ) as Record<string, unknown> | null
  const start = metadata?.LSN
  const finish = metadata?.FinishLSN
  if (
    typeof start !== 'string' ||
    typeof finish !== 'string' ||
    !/^\d{1,20}$/.test(start) ||
    !/^\d{1,20}$/.test(finish) ||
    metadata?.DeltaFrom !== undefined
  )
    throw new Error('wal_g_wal_bounds_invalid')
  if (!segmentBytes.safeParse(segmentSizeBytes).success)
    throw new Error('wal_g_wal_segment_size_invalid')

  const startLsn = BigInt(start)
  const endLsn = BigInt(finish)
  if (startLsn === 0n || endLsn <= startLsn || endLsn >= 2n ** 64n)
    throw new Error('wal_g_wal_bounds_invalid')
  const namedSegment = /^base_([0-9A-F]{24})(?:_[0-9A-F]+)?$/.exec(
    backupName,
  )?.[1]
  if (!namedSegment || namedSegment.startsWith('00000000'))
    throw new Error('wal_g_wal_timeline_invalid')
  const timeline = namedSegment.slice(0, 8)
  const segmentSize = BigInt(segmentSizeBytes)
  const sequence = segmentSequence(timeline, segmentSizeBytes)
  const hex = (value: bigint) => value.toString(16).toUpperCase()
  const first = startLsn / segmentSize
  // A record that ends at a segment boundary belongs to the previous segment.
  const last = (endLsn - 1n) / segmentSize
  if (
    sequence.name(first) !== namedSegment ||
    last - first >= BigInt(objectLimit)
  )
    throw new Error('wal_g_wal_bounds_invalid')

  const segments = Array.from({ length: Number(last - first + 1n) }, (_, i) =>
    sequence.name(first + BigInt(i)),
  )
  const formatLsn = (lsn: bigint) =>
    `${hex(lsn >> 32n)}/${hex(lsn & 0xffffffffn)}`
  return {
    segments,
    wal: {
      walStartLsn: formatLsn(startLsn),
      walFinishLsn: formatLsn(endLsn),
      walFirstSegment: namedSegment,
      walLastSegment: sequence.name(last),
      walSegmentSizeBytes: segmentSizeBytes,
    },
  }
}

export async function readWalGBaseManifest(
  client: S3Client,
  bucket: string,
  archivePrefix: string,
  backupName: string,
  segmentSizeBytes: number,
  signal: AbortSignal,
) {
  if (!/^base_[A-Za-z0-9_-]{1,180}$/.test(backupName))
    throw new Error('wal_g_backup_name_invalid')
  const prefix = `${archivePrefix}/basebackups_005/${backupName}`
  const sentinel = `${prefix}_backup_stop_sentinel.json`
  const manifest: { key: string; sizeBytes: number; checksumSha256: string }[] =
    []

  async function read(key: string, expectedSize?: number, etag?: string) {
    if (manifest.length >= objectLimit)
      throw new Error('wal_g_backup_manifest_too_large')
    const object = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, IfMatch: etag }),
      { abortSignal: signal },
    )
    if (!object.Body) throw new Error('wal_g_backup_object_missing')
    const hash = createHash('sha256')
    const contents = key === sentinel ? ([] as Buffer[]) : undefined
    let sizeBytes = 0
    for await (const chunk of addAbortSignal(signal, object.Body as Readable)) {
      sizeBytes += chunk.length
      if (contents) {
        if (sizeBytes > 256 * 1024)
          throw new Error('wal_g_backup_sentinel_too_large')
        contents.push(Buffer.from(chunk))
      }
      hash.update(chunk)
    }
    if (
      sizeBytes === 0 ||
      sizeBytes !== object.ContentLength ||
      (expectedSize !== undefined && sizeBytes !== expectedSize)
    )
      throw new Error('wal_g_backup_object_size_invalid')
    manifest.push({ key, sizeBytes, checksumSha256: hash.digest('hex') })
    return contents ? Buffer.concat(contents).toString('utf8') : ''
  }

  const { segments, wal } = walBounds(
    await read(sentinel),
    backupName,
    segmentSizeBytes,
  )
  for await (const page of paginateListObjectsV2(
    { client },
    { Bucket: bucket, Prefix: `${prefix}/` },
    { abortSignal: signal },
  )) {
    for (const item of page.Contents ?? []) {
      if (!item.Key?.startsWith(`${prefix}/`) || item.Size === undefined)
        throw new Error('wal_g_backup_listing_invalid')
      await read(item.Key, item.Size, item.ETag)
    }
  }
  if (!manifest.some(({ key }) => key.startsWith(`${prefix}/tar_partitions/`)))
    throw new Error('wal_g_backup_payload_missing')

  // Fleet's maintained WAL-G runtime uses the pinned default LZ4 codec.
  for (const segment of segments)
    await read(`${archivePrefix}/wal_005/${segment}.lz4`)

  return {
    manifest,
    objectPrefix: prefix,
    sizeBytes: manifest.reduce((total, entry) => total + entry.sizeBytes, 0),
    wal,
  }
}
