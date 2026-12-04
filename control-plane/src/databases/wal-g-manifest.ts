import { createHash } from 'node:crypto'
import { addAbortSignal, type Readable } from 'node:stream'
import {
  GetObjectCommand,
  paginateListObjectsV2,
  type S3Client,
} from '@aws-sdk/client-s3'

const objectLimit = 10_000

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
  if (
    !Number.isInteger(segmentSizeBytes) ||
    segmentSizeBytes < 2 ** 20 ||
    segmentSizeBytes > 2 ** 30 ||
    (segmentSizeBytes & (segmentSizeBytes - 1)) !== 0
  )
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
  const segmentsPerLog = 2n ** 32n / segmentSize
  const hex = (value: bigint) => value.toString(16).toUpperCase()
  const segmentName = (segment: bigint) =>
    timeline +
    hex(segment / segmentsPerLog).padStart(8, '0') +
    hex(segment % segmentsPerLog).padStart(8, '0')
  const first = startLsn / segmentSize
  // A record that ends at a segment boundary belongs to the previous segment.
  const last = (endLsn - 1n) / segmentSize
  if (
    segmentName(first) !== namedSegment ||
    last - first >= BigInt(objectLimit)
  )
    throw new Error('wal_g_wal_bounds_invalid')

  const segments = Array.from({ length: Number(last - first + 1n) }, (_, i) =>
    segmentName(first + BigInt(i)),
  )
  const formatLsn = (lsn: bigint) =>
    `${hex(lsn >> 32n)}/${hex(lsn & 0xffffffffn)}`
  return {
    segments,
    wal: {
      walStartLsn: formatLsn(startLsn),
      walFinishLsn: formatLsn(endLsn),
      walFirstSegment: namedSegment,
      walLastSegment: segmentName(last),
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
