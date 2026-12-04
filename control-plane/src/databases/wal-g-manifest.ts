import { createHash } from 'node:crypto'
import { addAbortSignal, type Readable } from 'node:stream'
import {
  GetObjectCommand,
  paginateListObjectsV2,
  type S3Client,
} from '@aws-sdk/client-s3'

export async function readWalGBaseManifest(
  client: S3Client,
  bucket: string,
  archivePrefix: string,
  backupName: string,
  signal: AbortSignal,
) {
  if (!/^base_[A-Za-z0-9_-]{1,180}$/.test(backupName))
    throw new Error('wal_g_backup_name_invalid')
  const prefix = `${archivePrefix}/basebackups_005/${backupName}`
  const sentinel = `${prefix}_backup_stop_sentinel.json`
  const manifest: { key: string; sizeBytes: number; checksumSha256: string }[] =
    []

  async function read(key: string, expectedSize?: number, etag?: string) {
    const object = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, IfMatch: etag }),
      { abortSignal: signal },
    )
    if (!object.Body) throw new Error('wal_g_backup_object_missing')
    const hash = createHash('sha256')
    let sizeBytes = 0
    for await (const chunk of addAbortSignal(signal, object.Body as Readable)) {
      sizeBytes += chunk.length
      hash.update(chunk)
    }
    if (
      sizeBytes === 0 ||
      sizeBytes !== object.ContentLength ||
      (expectedSize !== undefined && sizeBytes !== expectedSize)
    )
      throw new Error('wal_g_backup_object_size_invalid')
    manifest.push({ key, sizeBytes, checksumSha256: hash.digest('hex') })
  }

  await read(sentinel)
  for await (const page of paginateListObjectsV2(
    { client },
    { Bucket: bucket, Prefix: `${prefix}/` },
    { abortSignal: signal },
  )) {
    for (const item of page.Contents ?? []) {
      if (!item.Key?.startsWith(`${prefix}/`) || item.Size === undefined)
        throw new Error('wal_g_backup_listing_invalid')
      if (manifest.length >= 10_000)
        throw new Error('wal_g_backup_manifest_too_large')
      await read(item.Key, item.Size, item.ETag)
    }
  }
  if (!manifest.some(({ key }) => key.startsWith(`${prefix}/tar_partitions/`)))
    throw new Error('wal_g_backup_payload_missing')

  return {
    manifest,
    objectPrefix: prefix,
    sizeBytes: manifest.reduce((total, entry) => total + entry.sizeBytes, 0),
  }
}
