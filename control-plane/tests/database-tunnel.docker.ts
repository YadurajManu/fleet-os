import { storedCredentials } from '../src/databases/lifecycle.js'
import { buildEnv } from '../src/secrets/store.js'
import { maintenanceTick } from '../src/databases/maintenance.js'
import { runReleaseMigrations } from '../src/databases/migrations.js'
import { connectorSpec } from '../src/databases/connector.js'
import { expireSnapshots } from '../src/databases/retention.js'
import test from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { createContext, closeContext } from '../src/api/context.js'
import { loadConfig } from '../src/config.js'
import {
  services,
  deployments,
  databaseLinks,
  orgs,
  fleets,
  nodes,
  tenantDatabases,
  databaseMaintenance,
  databaseCredentials,
  databaseBackups,
  databaseBackupSchedules,
  databaseBackupTargets,
  databaseOperations,
  orgMembers,
  users,
  auditLog,
} from '../src/db/schema.js'
import { buildServer } from '../src/server.js'
import type { FastifyInstance } from 'fastify'
import { revokeSessions } from '../src/auth/tokens.js'
import { DatabaseWorker } from '../src/databases/worker.js'
import {
  enqueueDatabaseOperation,
  claimDatabaseOperation,
} from '../src/databases/operations.js'
import { streamDatabaseProgress } from '../src/databases/progress.js'

import { resolve } from 'node:path'
import { readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import {
  randomBytes,
  randomUUID,
  createHash,
  createDecipheriv,
  hkdfSync,
} from 'node:crypto'
import { createServer } from 'node:http'
import { createConnection, createServer as createTCPServer } from 'node:net'
import { once } from 'node:events'
import { spawn, execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket, { WebSocketServer } from 'ws'
import postgresClient from 'postgres'
import { TunnelRegistry } from '../src/tunnel/registry.js'
import { DatabaseTunnel } from '../src/databases/tunnel.js'
import {
  databaseBackupPrefix,
  postgresEngine,
  redisEngine,
} from '../src/databases/engines.js'
import { sealSecret } from '../src/lib/crypto.js'
import type { AppContext } from '../src/api/context.js'
import {
  CreateBucketCommand,
  PutObjectCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  type GetObjectCommandOutput,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3'

const workerMode = process.env.FLEET_DB_WORKER_TEST === '1'
const docker = (args: string[]) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
async function until(check: () => boolean) {
  const end = Date.now() + 30000
  while (!check()) {
    if (Date.now() > end) throw new Error('Tunnel fixture did not become ready')
    await delay(20)
  }
}
function resp(parts: Buffer[]) {
  return Buffer.concat([
    Buffer.from(`*${parts.length}\r\n`),
    ...parts.flatMap((part) => [
      Buffer.from(`$${part.length}\r\n`),
      part,
      Buffer.from('\r\n'),
    ]),
  ])
}
function decryptBackup(context: AppContext, backupId: string, object: Buffer) {
  assert.equal(object.subarray(0, 8).toString(), 'FLEETDB1')
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(context.config.SECRETS_MASTER_KEY, 'base64'),
      Buffer.from(backupId),
      Buffer.from('fleet-database-backup-v1'),
      32,
    ),
  )
  const decipher = createDecipheriv('aes-256-gcm', key, object.subarray(8, 20))
  decipher.setAuthTag(object.subarray(-16))
  return Buffer.concat([
    decipher.update(object.subarray(20, -16)),
    decipher.final(),
  ])
}

test(
  'real agents and Docker service transfer private Redis traffic, drop and reconnect at 100 ms RTT',
  { timeout: 420000 },
  async (t) => {
    const fixtureConfig = workerMode ? loadConfig() : null
    const fleetId = randomUUID(),
      nodeId = randomUUID(),
      serviceNodeId = randomUUID(),
      id = randomUUID(),
      postgresId = randomUUID(),
      restoreTargetId = randomUUID(),
      redisRestoreTargetId = randomUUID()
    const token = randomBytes(32).toString('base64url')
    const registry = new TunnelRegistry({
      builds: {},
    } as unknown as AppContext)
    const relay = new DatabaseTunnel(registry)
    const server = createServer(),
      wss = new WebSocketServer({ server })
    const peers: ReturnType<typeof spawn>[] = []
    wss.on('connection', (socket, request) => {
      const selected =
        request.headers.authorization === `Bearer ${token}-db`
          ? nodeId
          : request.headers.authorization === `Bearer ${token}-app`
            ? serviceNodeId
            : null
      if (!selected) {
        socket.close()
        return
      }
      // Delay each direction by 50 ms while retaining actual WebSocket framing/order.
      const send = socket.send.bind(socket)
      socket.send = ((data: string) => {
        setTimeout(() => {
          if (socket.readyState === 1) send(data)
        }, 50)
      }) as typeof socket.send
      const emit = socket.emit.bind(socket)
      socket.emit = ((event: string, ...args: unknown[]) => {
        if (event === 'message') {
          setTimeout(() => emit(event, ...args), 50)
          return true
        }
        return emit(event, ...args)
      }) as typeof socket.emit
      registry.register(selected, socket)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const image = docker([
      'image',
      'inspect',
      '--format',
      '{{index .RepoDigests 0}}',
      'fleet-db-build/redis:7',
    ])
    const identity = {
      id,
      nodeId,
      fleetId,
      project: 'tunnel-e2e',
      generation: 1,
    }
    const testSubnet = `10.255.${Number.parseInt(id.slice(0, 2), 16) % 240}.0/24`
    const workerContext = fixtureConfig ? createContext(fixtureConfig) : null
    const orgId = randomUUID()
    if (workerContext) workerContext.tunnels = registry
    let worker: DatabaseWorker | undefined
    let restartedWorker: DatabaseWorker | undefined
    let api: FastifyInstance | undefined
    let cliProcess: ReturnType<typeof spawn> | undefined
    let postgresCliProcess: ReturnType<typeof spawn> | undefined
    let connectAccount:
      | { user: { id: string }; org: { id: string }; accessToken: string }
      | undefined
    let backupS3: S3Client | undefined
    let backupBucket = ''
    const backupObjectKeys: string[] = []
    const credentials = redisEngine.credentials()
    const auth = resp([
      Buffer.from('AUTH'),
      Buffer.from(credentials.app.username),
      Buffer.from(credentials.app.password),
    ])
    const platform = `linux/${process.arch === 'arm64' ? 'arm64' : 'amd64'}`
    const plan = redisEngine.plan({
      id,
      fleetId,
      project: identity.project,
      name: 'tunnel',
      version: '7',
      mode: 'durable',
      allocation: { memoryMb: 512, diskMb: 10240 },
      credentials,
      images: { primary: image },
    })
    const postgresIdentity = {
      id: postgresId,
      nodeId,
      fleetId,
      project: identity.project,
      generation: 1,
    }
    const postgresCredentials = postgresEngine.credentials()
    const postgresPlan = postgresEngine.plan({
      id: postgresId,
      fleetId,
      project: identity.project,
      name: 'tunnel-postgres',
      version: '17',
      mode: 'standard',
      allocation: { memoryMb: 512, diskMb: 10240 },
      credentials: postgresCredentials,
      images: {
        primary: docker([
          'image',
          'inspect',
          '--format',
          '{{index .RepoDigests 0}}',
          'fleet-db-build/postgres:17',
        ]),
        pooler: docker([
          'image',
          'inspect',
          '--format',
          '{{index .RepoDigests 0}}',
          'fleet-db-build/pgbouncer:1',
        ]),
      },
    })
    // Repeat runs can exhaust Docker Desktop's predefined address pools.
    docker([
      'network',
      'create',
      '--driver',
      'bridge',
      '--subnet',
      testSubnet,
      '--label',
      `io.fleet.database-fleet=${fleetId}`,
      '--label',
      `io.fleet.database-project=${plan.network}`,
      plan.network,
    ])
    const proxy = createTCPServer((socket) => {
      const stream = relay.open(
        { identity, role: 'database', port: 6379, timeoutMs: 30000 },
        new AbortController().signal,
      )
      stream.on('error', () => socket.destroy())
      socket.on('error', () => stream.destroy())
      socket.pipe(stream).pipe(socket)
    })
    try {
      const peerBinary = resolve('../deploy/databases/.build/tunnel-tests')
      execFileSync(
        'go',
        ['test', '-c', '-o', peerBinary, './internal/tunnel'],
        { cwd: '../agent', stdio: 'ignore' },
      )
      for (const [peerId, suffix] of [
        [nodeId, 'db'],
        [serviceNodeId, 'app'],
      ]) {
        const child = spawn(
          peerBinary,
          ['-test.run=^TestDatabaseTunnelPeer$', '-test.count=1'],
          {
            cwd: '../agent',
            env: {
              ...process.env,
              FLEET_DB_TUNNEL_FIXTURE: JSON.stringify({
                URL: `http://127.0.0.1:${address.port}`,
                Token: `${token}-${suffix}`,
                NodeID: peerId,
                FleetID: fleetId,
              }),
            },
            stdio: ['pipe', 'ignore', 'ignore'],
          },
        )
        peers.push(child)
      }
      await until(() => registry.has(nodeId) && registry.has(serviceNodeId))
      if (workerContext) {
        const [current] = await workerContext.sql<
          { name: string }[]
        >`select current_database() as name`
        assert.match(current!.name, /(?:^test_|_test$)/)
        await workerContext.db
          .insert(orgs)
          .values({ id: orgId, name: 'worker-fixture' })
        await workerContext.db
          .insert(fleets)
          .values({ id: fleetId, orgId, name: 'worker-fixture' })
        await workerContext.db.insert(nodes).values({
          id: nodeId,
          fleetId,
          name: 'database-node',
          cpuCores: 6,
          ramMb: 4096,
          diskMb: 100000,
          agentTokenHash: createHash('sha256')
            .update(token + '-db')
            .digest('hex'),
          arch: process.arch,
          buildCacheFreeBytes: 100 * 1024 ** 3,
          taskRun: true,
          platform,
          databaseCapabilities: [
            'database.migration.v1',
            'database.maintenance.v1',
            'database.runtime.v1',
            'database.exec.v1',
            'database.redis-restore.v1',
            'database.postgres-time.v1',
          ],
        })
        await workerContext.db.insert(tenantDatabases).values({
          id,
          fleetId,
          project: identity.project,
          name: 'tunnel',
          images: { primary: image },
          engine: 'redis',
          version: '7',
          mode: 'durable',
          nodeId,
          volumeName: `fleet-db-${id}-data`,
          memoryMb: 512,
          cpu: 0.5,
          diskMb: 10240,
        })
        await workerContext.db.insert(databaseCredentials).values(
          (['owner', 'app', 'readonly'] as const).map((role) => ({
            databaseId: id,
            role,
            generation: 1,
            encryptedValue: sealSecret(
              JSON.stringify(credentials[role]),
              workerContext.config.SECRETS_MASTER_KEY,
            ),
          })),
        )
        await workerContext.db.insert(tenantDatabases).values({
          id: postgresId,
          fleetId,
          project: identity.project,
          name: 'tunnel-postgres',
          engine: 'postgres',
          version: '17',
          mode: 'standard',
          status: 'running',
          desiredState: 'running',
          nodeId,
          volumeName: `fleet-db-${postgresId}-data`,
          memoryMb: 512,
          cpu: 0.5,
          diskMb: 10240,
          images: {
            primary: postgresPlan.containers.find(
              (container) => container.role === 'database',
            )!.image,
            pooler: postgresPlan.containers.find(
              (container) => container.role === 'pooler',
            )!.image,
          },
        })
        await workerContext.db.insert(databaseCredentials).values(
          (['owner', 'app', 'readonly'] as const).map((role) => ({
            databaseId: postgresId,
            role,
            generation: 1,
            encryptedValue: sealSecret(
              JSON.stringify(postgresCredentials[role]),
              workerContext.config.SECRETS_MASTER_KEY,
            ),
          })),
        )
        await relay.runOperation(
          {
            id: randomUUID(),
            action: 'provision',
            identity: postgresIdentity,
            bootstrap: postgresPlan.bootstrap,
            readiness: postgresPlan.readiness,
            containers: postgresPlan.containers.map((container) => ({
              initialize: true,
              identity: postgresIdentity,
              network: postgresPlan.network,
              volume: `fleet-db-${postgresId}-data`,
              dataPath: postgresPlan.dataPath,
              platform,
              cpu: 0.5,
              container,
            })),
          },
          new AbortController().signal,
        )
        const scope = { fleetId, project: identity.project, databaseId: id }
        const runtimeIntent = {
          identity,
          readiness: { ...plan.readiness, stdin: plan.readiness.stdin ?? '' },
          containers: plan.containers.map((container) => ({
            initialize: true,
            identity,
            network: plan.network,
            volume: `fleet-db-${id}-data`,
            dataPath: plan.dataPath,
            platform,
            cpu: 0.5,
            container,
          })),
        }
        const created = await enqueueDatabaseOperation(
          workerContext,
          scope,
          'create',
          'create',
          runtimeIntent,
        )
        worker = new DatabaseWorker(workerContext)
        assert.equal(await worker.tick(), true)
        api = await buildServer(workerContext)
        const signup = await api.inject({
          method: 'POST',
          url: '/auth/signup',
          payload: {
            email: `database-connect-${randomUUID()}@example.test`,
            password: 'database-connect-test-password',
          },
        })
        assert.equal(signup.statusCode, 201, signup.body)
        const account = signup.json() as NonNullable<typeof connectAccount>
        connectAccount = account
        await workerContext.db.insert(orgMembers).values({
          orgId,
          userId: account.user.id,
          role: 'admin',
        })
        if (process.env.FLEET_DB_BACKUP_TEST === '1') {
          const endpoint = process.env.FLEET_DB_MINIO_ENDPOINT!
          const accessKeyId = process.env.FLEET_DB_MINIO_ACCESS_KEY!
          const secretAccessKey = process.env.FLEET_DB_MINIO_SECRET_KEY!
          backupBucket = `fleet-db-backup-${randomUUID()}`
          backupS3 = new S3Client({
            endpoint,
            forcePathStyle: true,
            region: 'us-east-1',
            credentials: { accessKeyId, secretAccessKey },
            maxAttempts: 1,
          })
          await backupS3.send(new CreateBucketCommand({ Bucket: backupBucket }))
          const targets = `/fleets/${fleetId}/projects/${identity.project}/backup-targets`
          const targetResponse = await api.inject({
            method: 'POST',
            url: targets,
            headers: { authorization: `Bearer ${account.accessToken}` },
            payload: {
              name: 'docker-backup',
              endpoint,
              bucket: backupBucket,
              prefix: 'e2e',
              credentials: { accessKeyId, secretAccessKey },
              isDefault: true,
            },
          })
          assert.equal(targetResponse.statusCode, 201, targetResponse.body)
          const targetId = targetResponse.json().id as string
          // WAL-G uses container DNS; the control plane reads via the mapped port.
          docker([
            'network',
            'connect',
            '--alias',
            'minio',
            postgresPlan.network,
            process.env.FLEET_DB_MINIO_CONTAINER!,
          ])
          await workerContext.db
            .update(databaseBackupTargets)
            .set({ endpoint: 'http://minio:9000' })
            .where(eq(databaseBackupTargets.id, targetId))
          const assigned = await api.inject({
            method: 'PUT',
            url: `${targets.replace('/backup-targets', '')}/databases/${postgresId}/backup-target`,
            headers: { authorization: `Bearer ${account.accessToken}` },
            payload: { targetId },
          })
          assert.equal(assigned.statusCode, 200, assigned.body)
          const restarted = await api.inject({
            method: 'POST',
            url: `${targets.replace('/backup-targets', '')}/databases/${postgresId}/actions`,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': randomUUID(),
            },
            payload: { action: 'restart' },
          })
          assert.equal(restarted.statusCode, 202, restarted.body)
          assert.equal(await worker.tick(), true)
          const [restartOperation] = await workerContext.db
            .select({ state: databaseOperations.state })
            .from(databaseOperations)
            .where(eq(databaseOperations.id, restarted.json().operation.id))
          assert.equal(restartOperation!.state, 'succeeded')
          await workerContext.db
            .update(databaseBackupTargets)
            .set({ endpoint })
            .where(eq(databaseBackupTargets.id, targetId))
          docker([
            'exec',
            '-e',
            `PGPASSWORD=${postgresCredentials.owner.password}`,
            `fleet-db-${postgresId}-database`,
            'psql',
            '-X',
            '-v',
            'ON_ERROR_STOP=1',
            '-U',
            postgresCredentials.owner.username,
            '-d',
            'tunnel_postgres',
            '-c',
            "CREATE TABLE restore_marker (value text NOT NULL); INSERT INTO restore_marker VALUES ('restored-from-verified-backup');",
          ])
          const sample = await api.inject({
            method: 'GET',
            url: `${targets.replace('/backup-targets', '')}/databases/${postgresId}/metrics`,
            headers: { authorization: `Bearer ${account.accessToken}` },
          })
          assert.equal(sample.statusCode, 200, sample.body)
          assert.ok(sample.json().metrics.size_bytes > 0)
          assert.ok(Array.isArray(sample.json().metrics.slow))
          const backupUrl = `${targets.replace('/backup-targets', '')}/databases/${postgresId}/backups`
          const queued = await api.inject({
            method: 'POST',
            url: backupUrl,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': randomUUID(),
            },
          })
          assert.equal(queued.statusCode, 202, queued.body)
          assert.equal(await worker.tick(), true)
          const backupId = queued.json().backupId as string
          backupObjectKeys.push(
            `e2e/databases/${postgresId}/${backupId}/data.enc`,
          )
          const [backup] = await workerContext.db
            .select()
            .from(databaseBackups)
            .where(eq(databaseBackups.id, backupId))
          assert.equal(
            backup!.state,
            'complete',
            `backup failed with ${backup!.errorCode ?? 'no error code'}`,
          )
          assert.ok(backup!.verifiedAt)
          const object = await backupS3.send(
            new GetObjectCommand({
              Bucket: backupBucket,
              Key: backup!.manifest[0]!.key,
            }),
          )
          const sealed = Buffer.from(await object.Body!.transformToByteArray())
          const dump = decryptBackup(workerContext, backupId, sealed)
          assert.equal(dump.subarray(0, 5).toString(), 'PGDMP')
          assert.equal(sealed.length, backup!.sizeBytes)
          const baseQueued = await api.inject({
            method: 'POST',
            url: `${targets.replace('/backup-targets', '')}/databases/${postgresId}/base-backups`,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': randomUUID(),
            },
          })
          assert.equal(baseQueued.statusCode, 202, baseQueued.body)
          assert.equal(await worker.tick(), true)
          const baseBackupId = baseQueued.json().backupId as string
          const [baseBackup] = await workerContext.db
            .select()
            .from(databaseBackups)
            .where(eq(databaseBackups.id, baseBackupId))
          assert.equal(
            baseBackup!.state,
            'complete',
            `WAL-G base backup failed with ${baseBackup!.errorCode ?? 'no error code'}`,
          )
          assert.match(String(baseBackup!.recoveryPoint.backupName), /^base_/)
          assert.ok(baseBackup!.verifiedAt)
          assert.match(
            String(baseBackup!.recoveryPoint.walStartLsn),
            /^[0-9A-F]+\/[0-9A-F]+$/,
          )
          assert.ok(
            baseBackup!.manifest.some(({ key }) => key.includes('/wal_005/')),
          )
          assert.ok(
            baseBackup!.manifest.some(({ key }) =>
              key.includes('/tar_partitions/'),
            ),
          )
          assert.equal(
            baseBackup!.sizeBytes,
            baseBackup!.manifest.reduce(
              (bytes, entry) => bytes + entry.sizeBytes,
              0,
            ),
          )
          for (const entry of baseBackup!.manifest) {
            const storedObject: GetObjectCommandOutput = await backupS3.send(
              new GetObjectCommand({ Bucket: backupBucket, Key: entry.key }),
            )
            const bytes = await storedObject.Body!.transformToByteArray()
            assert.equal(bytes.byteLength, entry.sizeBytes)
            assert.equal(
              createHash('sha256').update(bytes).digest('hex'),
              entry.checksumSha256,
            )
          }
          const walPrefix = databaseBackupPrefix('e2e', fleetId, postgresId, 1)
          let continuationToken: string | undefined
          do {
            const objects = await backupS3.send(
              new ListObjectsV2Command({
                Bucket: backupBucket,
                Prefix: walPrefix,
                ContinuationToken: continuationToken,
              }),
            )
            for (const object of objects.Contents ?? [])
              if (object.Key) backupObjectKeys.push(object.Key)
            continuationToken = objects.NextContinuationToken
          } while (continuationToken)
          assert.ok(backupObjectKeys.some((key) => key.startsWith(walPrefix)))
          const sourceSql = (query: string) =>
            docker([
              'exec',
              '-e',
              `PGPASSWORD=${postgresCredentials.owner.password}`,
              `fleet-db-${postgresId}-database`,
              'psql',
              '-XAt',
              '-v',
              'ON_ERROR_STOP=1',
              '-U',
              postgresCredentials.owner.username,
              '-d',
              'tunnel_postgres',
              '-c',
              query,
            ])
          const [migrator] = await workerContext.db
            .insert(services)
            .values({
              fleetId,
              project: identity.project,
              name: 'release-migration',
              requestRamMb: 128,
            })
            .returning()
          const headers = { authorization: `Bearer ${account.accessToken}` }
          const linksUrl = backupUrl.replace('/backups', '/links')
          const linked = await api.inject({
            method: 'POST',
            url: linksUrl,
            headers,
            payload: { serviceId: migrator!.id },
          })
          assert.ok(linked.statusCode < 300, linked.body)
          const [service] = await workerContext.db
            .select()
            .from(services)
            .where(eq(services.id, migrator!.id))
          const configure = async (command: string[]) => {
            const configured = await api!.inject({
              method: 'PUT',
              url: linksUrl + '/' + migrator!.id + '/migration',
              headers,
              payload: { tool: 'custom', command },
            })
            assert.equal(configured.statusCode, 200, configured.body)
            const [release] = await workerContext.db
              .insert(deployments)
              .values({ serviceId: migrator!.id, nodeId })
              .returning()
            await runReleaseMigrations(
              workerContext,
              service!,
              release!.id,
              'postgres:16-alpine',
              orgId,
            )
          }
          await configure([
            'sh',
            '-ec',
            'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "CREATE TABLE release_marker(id int)"',
          ])
          assert.equal(sourceSql('SELECT count(*) FROM release_marker'), '0')
          await assert.rejects(
            configure(['sh', '-c', 'exit 7']),
            /Migration failed.*restore point name:fleet_/,
          )
          await workerContext.db
            .delete(services)
            .where(eq(services.id, migrator!.id))
          t.diagnostic(
            'release tasks ran on the PostgreSQL network with verified WAL checkpoints and failed closed on exit 7',
          )
          const maintenanceUrl = backupUrl.replace('/backups', '/maintenance')
          const maintain = async (
            url: string,
            payload: Record<string, unknown>,
          ) => {
            const response = await api!.inject({
              method: 'POST',
              url,
              headers,
              payload,
            })
            assert.equal(response.statusCode, 200, response.body)
            await maintenanceTick(workerContext, new AbortController().signal)
            await maintenanceTick(workerContext, new AbortController().signal)
            const status = await api!.inject({ method: 'GET', url, headers })
            assert.equal(status.statusCode, 200, status.body)
            assert.ok(!status.body.includes('fleet_owner'))
            return status.json()
          }
          await workerContext.db
            .update(databaseBackupTargets)
            .set({ endpoint: 'http://minio:9000' })
            .where(eq(databaseBackupTargets.id, targetId))
          const drillSchedule = await maintain(maintenanceUrl, {
            action: 'schedule',
            days: 7,
          })
          assert.equal(drillSchedule.intervalDays, 7)
          await workerContext.db
            .update(databaseMaintenance)
            .set({ nextDrillAt: new Date(Date.now() - 1) })
            .where(eq(databaseMaintenance.databaseId, postgresId))
          await maintenanceTick(workerContext, new AbortController().signal)
          const drill = (
            await api.inject({ method: 'GET', url: maintenanceUrl, headers })
          ).json()
          assert.ok(
            new Date(drill.nextDrillAt).getTime() > Date.now() + 6 * 86400000,
          )
          assert.ok(
            drill.history.some((e: { exitCode: number }) => e.exitCode === 7),
          )
          assert.equal(drill.drillStatus, 'succeeded', JSON.stringify(drill))
          await workerContext.db
            .update(databaseBackupTargets)
            .set({ endpoint })
            .where(eq(databaseBackupTargets.id, targetId))
          t.diagnostic(
            'disposable PostgreSQL restore and integrity check passed',
          )
          sourceSql('CREATE TABLE before_cutoff(id int)')
          const cutoff = sourceSql(
            `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          )
          const previousWal = docker([
            'exec',
            '-e',
            `PGPASSWORD=${postgresCredentials.owner.password}`,
            `fleet-db-${postgresId}-database`,
            'psql',
            '-X',
            '-A',
            '-t',
            '-U',
            postgresCredentials.owner.username,
            '-d',
            'tunnel_postgres',
            '-c',
            "SELECT COALESCE(last_archived_wal, '') FROM pg_stat_archiver",
          ])
          docker([
            'exec',
            '-e',
            `PGPASSWORD=${postgresCredentials.owner.password}`,
            `fleet-db-${postgresId}-database`,
            'psql',
            '-X',
            '-v',
            'ON_ERROR_STOP=1',
            '-U',
            postgresCredentials.owner.username,
            '-d',
            'tunnel_postgres',
            '-c',
            "SELECT pg_create_restore_point('fleet_before_pitr_marker'); CREATE TABLE pitr_marker (value text); INSERT INTO pitr_marker VALUES ('must-be-rewound'); SELECT pg_switch_wal();",
          ])
          const archiveDeadline = Date.now() + 60000
          while (true) {
            const archivedWal = docker([
              'exec',
              '-e',
              `PGPASSWORD=${postgresCredentials.owner.password}`,
              `fleet-db-${postgresId}-database`,
              'psql',
              '-X',
              '-A',
              '-t',
              '-U',
              postgresCredentials.owner.username,
              '-d',
              'tunnel_postgres',
              '-c',
              "SELECT COALESCE(last_archived_wal, '') FROM pg_stat_archiver",
            ])
            if (archivedWal && archivedWal !== previousWal) break
            if (Date.now() > archiveDeadline)
              throw new Error('WAL segment did not reach the MinIO archive')
            await delay(500)
          }
          await workerContext.db
            .update(databaseBackupTargets)
            .set({ endpoint: 'http://minio:9000' })
            .where(eq(databaseBackupTargets.id, targetId))
          const pitrQueued = await api.inject({
            method: 'POST',
            url: `${backupUrl}/${baseBackupId}/restore`,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': randomUUID(),
            },
            payload: {
              targetDatabaseId: postgresId,
              confirmation: 'tunnel-postgres',
              recoveryTarget: {
                type: 'name',
                value: 'fleet_before_pitr_marker',
              },
            },
          })
          assert.equal(pitrQueued.statusCode, 202, pitrQueued.body)
          let pitrAgentError = ''
          const pitrTunnel = (worker as unknown as { tunnel: DatabaseTunnel })
            .tunnel
          const runPitrOperation = pitrTunnel.runOperation.bind(pitrTunnel)
          pitrTunnel.runOperation = (operation, signal) =>
            runPitrOperation(operation, signal).catch((error: unknown) => {
              pitrAgentError =
                error instanceof Error ? error.message : 'unknown'
              throw error
            })
          assert.equal(await worker.tick(), true)
          const [pitrOperation] = await workerContext.db
            .select({
              state: databaseOperations.state,
              errorCode: databaseOperations.errorCode,
              progress: databaseOperations.progress,
              checkpoint: databaseOperations.checkpoint,
            })
            .from(databaseOperations)
            .where(eq(databaseOperations.id, pitrQueued.json().operationId))
          assert.equal(
            pitrOperation!.state,
            'succeeded',
            `PITR operation failed at ${JSON.stringify(pitrOperation!.checkpoint)} (${pitrOperation!.progress}%) with ${pitrOperation!.errorCode ?? 'unknown error'}; agent: ${pitrAgentError}`,
          )
          assert.equal(
            docker([
              'exec',
              '-e',
              `PGPASSWORD=${postgresCredentials.owner.password}`,
              `fleet-db-${postgresId}-database`,
              'psql',
              '-X',
              '-A',
              '-t',
              '-U',
              postgresCredentials.owner.username,
              '-d',
              'tunnel_postgres',
              '-c',
              "SELECT count(*) FROM pg_class WHERE relname = 'pitr_marker'",
            ]),
            '0',
          )
          docker([
            'exec',
            '-e',
            `PGPASSWORD=${postgresCredentials.owner.password}`,
            `fleet-db-${postgresId}-database`,
            'psql',
            '-X',
            '-v',
            'ON_ERROR_STOP=1',
            '-U',
            postgresCredentials.owner.username,
            '-d',
            'tunnel_postgres',
            '-c',
            "CREATE TABLE restore_rollback_marker (value text); INSERT INTO restore_rollback_marker VALUES ('keep-current-data');",
          ])
          await workerContext.db
            .update(databaseBackups)
            .set({
              recoveryPoint: {
                ...baseBackup!.recoveryPoint,
                backupName: 'base_missing_restore_rollback_test',
              },
            })
            .where(eq(databaseBackups.id, baseBackupId))
          const failedPitr = await api.inject({
            method: 'POST',
            url: `${backupUrl}/${baseBackupId}/restore`,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': randomUUID(),
            },
            payload: {
              targetDatabaseId: postgresId,
              confirmation: 'tunnel-postgres',
            },
          })
          assert.equal(failedPitr.statusCode, 202, failedPitr.body)
          assert.equal(await worker.tick(), true)
          const [failedPitrOperation] = await workerContext.db
            .select({ state: databaseOperations.state })
            .from(databaseOperations)
            .where(eq(databaseOperations.id, failedPitr.json().operationId))
          assert.equal(failedPitrOperation!.state, 'failed')
          await workerContext.db
            .update(databaseBackups)
            .set({ recoveryPoint: baseBackup!.recoveryPoint })
            .where(eq(databaseBackups.id, baseBackupId))
          const [rolledBackDatabase] = await workerContext.db
            .select({ status: tenantDatabases.status })
            .from(tenantDatabases)
            .where(eq(tenantDatabases.id, postgresId))
          assert.equal(rolledBackDatabase!.status, 'running')
          assert.equal(
            docker([
              'exec',
              '-e',
              `PGPASSWORD=${postgresCredentials.owner.password}`,
              `fleet-db-${postgresId}-database`,
              'psql',
              '-X',
              '-A',
              '-t',
              '-U',
              postgresCredentials.owner.username,
              '-d',
              'tunnel_postgres',
              '-c',
              'SELECT value FROM restore_rollback_marker',
            ]),
            'keep-current-data',
          )
          t.diagnostic(
            'failed WAL-G fetch restored the original data volume and kept the database running',
          )
          t.diagnostic(
            'verified Fleet-managed WAL-G point-in-time restore in the owned PostgreSQL volume',
          )
          await workerContext.db
            .update(databaseBackupTargets)
            .set({ endpoint })
            .where(eq(databaseBackupTargets.id, targetId))
          await workerContext.db
            .update(databaseBackupSchedules)
            .set({ nextRunAt: new Date(Date.now() - 1000) })
            .where(eq(databaseBackupSchedules.databaseId, postgresId))
          restartedWorker = new DatabaseWorker(workerContext)
          assert.equal(await restartedWorker.tick(), true)
          const [scheduledBackup] = await workerContext.db
            .select()
            .from(databaseBackups)
            .where(
              and(
                eq(databaseBackups.databaseId, postgresId),
                eq(databaseBackups.label, 'scheduled-daily'),
              ),
            )
          assert.equal(scheduledBackup!.state, 'complete')
          assert.equal(scheduledBackup!.kind, 'base')
          assert.ok(scheduledBackup!.verifiedAt)
          assert.ok(scheduledBackup!.manifest.length > 1)
          const [schedule] = await workerContext.db
            .select()
            .from(databaseBackupSchedules)
            .where(eq(databaseBackupSchedules.databaseId, postgresId))
          assert.ok(schedule!.nextRunAt.getTime() > Date.now())
          assert.ok(schedule!.lastQueuedAt)
          const [scheduledAudit] = await workerContext.db
            .select()
            .from(auditLog)
            .where(
              and(
                eq(auditLog.action, 'database.backup.created'),
                eq(auditLog.targetId, postgresId),
                eq(auditLog.actorKind, 'system'),
              ),
            )
          assert.ok(scheduledAudit)
          await restartedWorker.close()
          restartedWorker = undefined
          const downloaded = await api.inject({
            method: 'GET',
            url: `${backupUrl}/${backupId}/download`,
            headers: { authorization: `Bearer ${account.accessToken}` },
          })
          assert.equal(downloaded.statusCode, 200, downloaded.body)
          assert.equal(
            downloaded.headers['content-type'],
            'application/octet-stream',
          )
          assert.match(
            downloaded.headers['content-disposition']!,
            new RegExp(`${backupId}\\.dump`),
          )
          assert.deepEqual(downloaded.rawPayload, dump)
          const [downloadAudit] = await workerContext.db
            .select()
            .from(auditLog)
            .where(
              and(
                eq(auditLog.action, 'database.backup.downloaded'),
                eq(auditLog.targetId, postgresId),
              ),
            )
          assert.equal(downloadAudit!.actorUserId, account.user.id)
          assert.equal(downloadAudit!.metadata?.backupId, backupId)

          const restoreCredentials = postgresEngine.credentials()
          const restorePlan = postgresEngine.plan({
            id: restoreTargetId,
            fleetId,
            project: identity.project,
            name: 'tunnel-restore-target',
            version: '17',
            mode: 'standard',
            allocation: { memoryMb: 512, diskMb: 10240 },
            credentials: restoreCredentials,
            images: {
              primary: postgresPlan.containers.find(
                (container) => container.role === 'database',
              )!.image,
              pooler: postgresPlan.containers.find(
                (container) => container.role === 'pooler',
              )!.image,
            },
          })
          const restoreIdentity = { ...postgresIdentity, id: restoreTargetId }
          await workerContext.db.insert(tenantDatabases).values({
            id: restoreTargetId,
            fleetId,
            project: identity.project,
            name: 'tunnel-restore-target',
            engine: 'postgres',
            version: '17',
            mode: 'standard',
            status: 'running',
            desiredState: 'running',
            nodeId,
            volumeName: `fleet-db-${restoreTargetId}-data`,
            memoryMb: 512,
            cpu: 0.5,
            diskMb: 10240,
            images: {
              primary: restorePlan.containers.find(
                (container) => container.role === 'database',
              )!.image,
              pooler: restorePlan.containers.find(
                (container) => container.role === 'pooler',
              )!.image,
            },
          })
          await workerContext.db.insert(databaseCredentials).values(
            (['owner', 'app', 'readonly'] as const).map((role) => ({
              databaseId: restoreTargetId,
              role,
              generation: 1,
              encryptedValue: sealSecret(
                JSON.stringify(restoreCredentials[role]),
                workerContext.config.SECRETS_MASTER_KEY,
              ),
            })),
          )
          await relay.runOperation(
            {
              id: randomUUID(),
              action: 'provision',
              identity: restoreIdentity,
              bootstrap: restorePlan.bootstrap,
              readiness: restorePlan.readiness,
              containers: restorePlan.containers.map((container) => ({
                initialize: true,
                identity: restoreIdentity,
                network: restorePlan.network,
                volume: `fleet-db-${restoreTargetId}-data`,
                dataPath: restorePlan.dataPath,
                platform,
                cpu: 0.5,
                container,
              })),
            },
            new AbortController().signal,
          )
          const restoreQueued = await api.inject({
            method: 'POST',
            url: `${backupUrl}/${backupId}/restore`,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': randomUUID(),
            },
            payload: { targetDatabaseId: restoreTargetId },
          })
          assert.equal(restoreQueued.statusCode, 202, restoreQueued.body)
          assert.equal(
            (
              await workerContext.db
                .select({ status: tenantDatabases.status })
                .from(tenantDatabases)
                .where(eq(tenantDatabases.id, restoreTargetId))
            )[0]!.status,
            'restoring',
          )
          assert.equal(await worker.tick(), true)
          const [restoreOperation] = await workerContext.db
            .select({ state: databaseOperations.state })
            .from(databaseOperations)
            .where(eq(databaseOperations.id, restoreQueued.json().operationId))
          assert.equal(restoreOperation!.state, 'succeeded')
          assert.equal(
            docker([
              'exec',
              '-e',
              `PGPASSWORD=${restoreCredentials.owner.password}`,
              `fleet-db-${restoreTargetId}-database`,
              'psql',
              '-X',
              '-A',
              '-t',
              '-U',
              restoreCredentials.owner.username,
              '-d',
              'tunnel_restore_target',
              '-c',
              'SELECT value FROM restore_marker',
            ]),
            'restored-from-verified-backup',
          )
          docker([
            'exec',
            '-e',
            `PGPASSWORD=${restoreCredentials.owner.password}`,
            `fleet-db-${restoreTargetId}-database`,
            'psql',
            '-X',
            '-v',
            'ON_ERROR_STOP=1',
            '-U',
            restoreCredentials.owner.username,
            '-d',
            'tunnel_restore_target',
            '-c',
            'DROP TABLE restore_marker',
          ])
          await workerContext.db
            .update(databaseBackupTargets)
            .set({ endpoint: 'http://minio:9000' })
            .where(eq(databaseBackupTargets.id, targetId))
          const baseIntoNewTarget = await api.inject({
            method: 'POST',
            url: `${backupUrl}/${baseBackupId}/restore`,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': randomUUID(),
            },
            payload: {
              targetDatabaseId: restoreTargetId,
              recoveryTarget: { type: 'time', value: cutoff },
            },
          })
          assert.equal(
            baseIntoNewTarget.statusCode,
            202,
            baseIntoNewTarget.body,
          )
          assert.equal(await worker.tick(), true)
          const [baseIntoNewOperation] = await workerContext.db
            .select({ state: databaseOperations.state })
            .from(databaseOperations)
            .where(
              eq(databaseOperations.id, baseIntoNewTarget.json().operationId),
            )
          assert.equal(
            baseIntoNewOperation!.state,
            'succeeded',
            'WAL-G base restore into a separate database should succeed',
          )
          assert.equal(
            docker([
              'exec',
              '-e',
              `PGPASSWORD=${restoreCredentials.owner.password}`,
              `fleet-db-${restoreTargetId}-database`,
              'psql',
              '-X',
              '-A',
              '-t',
              '-U',
              restoreCredentials.owner.username,
              '-d',
              'tunnel_restore_target',
              '-c',
              "SELECT value, to_regclass('before_cutoff') IS NOT NULL, to_regclass('pitr_marker') IS NULL FROM restore_marker",
            ]),
            'restored-from-verified-backup|t|t',
          )
          t.diagnostic(
            'verified WAL-G base restore into a separate PostgreSQL database with target credentials',
          )
          await workerContext.db
            .update(databaseBackupTargets)
            .set({ endpoint })
            .where(eq(databaseBackupTargets.id, targetId))
          const unsafeRestore = await api.inject({
            method: 'POST',
            url: `${backupUrl}/${backupId}/restore`,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': randomUUID(),
            },
            payload: { targetDatabaseId: restoreTargetId },
          })
          assert.equal(unsafeRestore.statusCode, 202, unsafeRestore.body)
          assert.equal(await worker.tick(), true)
          const [unsafeOperation] = await workerContext.db
            .select({ state: databaseOperations.state })
            .from(databaseOperations)
            .where(eq(databaseOperations.id, unsafeRestore.json().operationId))
          assert.equal(unsafeOperation!.state, 'failed')
          const [afterUnsafeRestore] = await workerContext.db
            .select({ status: tenantDatabases.status })
            .from(tenantDatabases)
            .where(eq(tenantDatabases.id, restoreTargetId))
          assert.equal(afterUnsafeRestore!.status, 'running')
          assert.equal(
            docker([
              'exec',
              '-e',
              `PGPASSWORD=${restoreCredentials.owner.password}`,
              `fleet-db-${restoreTargetId}-database`,
              'psql',
              '-X',
              '-A',
              '-t',
              '-U',
              restoreCredentials.owner.username,
              '-d',
              'tunnel_restore_target',
              '-c',
              'SELECT value FROM restore_marker',
            ]),
            'restored-from-verified-backup',
          )
          backupObjectKeys.push(
            `e2e/databases/${postgresId}/${backupId}/data.enc`,
          )
          t.diagnostic(
            'verified encrypted backup restored into a new PostgreSQL database over the agent tunnel',
          )

          const redisAssignment = await api.inject({
            method: 'PUT',
            url: `${targets.replace('/backup-targets', '')}/databases/${id}/backup-target`,
            headers: { authorization: `Bearer ${account.accessToken}` },
            payload: { targetId },
          })
          assert.equal(redisAssignment.statusCode, 200, redisAssignment.body)
          docker([
            'exec',
            '-e',
            `REDISCLI_AUTH=${credentials.owner.password}`,
            `fleet-db-${id}-database`,
            'redis-cli',
            '--user',
            credentials.owner.username,
            'SET',
            'restore_marker',
            'restored-from-rdb',
          ])
          const redisQueued = await api.inject({
            method: 'POST',
            url: `${targets.replace('/backup-targets', '')}/databases/${id}/backups`,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': randomUUID(),
            },
          })
          assert.equal(redisQueued.statusCode, 202, redisQueued.body)
          assert.equal(await worker.tick(), true)
          const redisBackupId = redisQueued.json().backupId as string
          const [redisBackup] = await workerContext.db
            .select()
            .from(databaseBackups)
            .where(eq(databaseBackups.id, redisBackupId))
          assert.equal(
            redisBackup!.state,
            'complete',
            `Redis backup failed with ${redisBackup!.errorCode ?? 'no error code'}`,
          )
          const redisObject = await backupS3.send(
            new GetObjectCommand({
              Bucket: backupBucket,
              Key: redisBackup!.manifest[0]!.key,
            }),
          )
          const rdb = decryptBackup(
            workerContext,
            redisBackupId,
            Buffer.from(await redisObject.Body!.transformToByteArray()),
          )
          assert.equal(rdb.subarray(0, 5).toString(), 'REDIS')
          assert.equal(
            docker([
              'exec',
              `fleet-db-${id}-database`,
              'sh',
              '-c',
              'find /tmp -maxdepth 1 -name "fleet-db-backup-*.rdb" -print',
            ]),
            '',
          )
          backupObjectKeys.push(`e2e/databases/${id}/${redisBackupId}/data.enc`)
          const redisRestoreCredentials = redisEngine.credentials()
          const redisRestorePlan = redisEngine.plan({
            id: redisRestoreTargetId,
            fleetId,
            project: identity.project,
            name: 'tunnel-redis-restore',
            version: '7',
            mode: 'durable',
            allocation: { memoryMb: 512, diskMb: 10240 },
            credentials: redisRestoreCredentials,
            images: { primary: image },
          })
          const redisRestoreIdentity = {
            ...identity,
            id: redisRestoreTargetId,
          }
          await workerContext.db.insert(tenantDatabases).values({
            id: redisRestoreTargetId,
            fleetId,
            project: identity.project,
            name: 'tunnel-redis-restore',
            engine: 'redis',
            version: '7',
            mode: 'durable',
            status: 'running',
            desiredState: 'running',
            nodeId,
            volumeName: `fleet-db-${redisRestoreTargetId}-data`,
            memoryMb: 512,
            cpu: 0.5,
            diskMb: 10240,
            images: {
              primary: redisRestorePlan.containers[0]!.image,
            },
          })
          await workerContext.db.insert(databaseCredentials).values(
            (['owner', 'app', 'readonly'] as const).map((role) => ({
              databaseId: redisRestoreTargetId,
              role,
              generation: 1,
              encryptedValue: sealSecret(
                JSON.stringify(redisRestoreCredentials[role]),
                workerContext.config.SECRETS_MASTER_KEY,
              ),
            })),
          )
          await relay.runOperation(
            {
              id: randomUUID(),
              action: 'provision',
              identity: redisRestoreIdentity,
              bootstrap: redisRestorePlan.bootstrap,
              readiness: redisRestorePlan.readiness,
              containers: redisRestorePlan.containers.map((container) => ({
                initialize: true,
                identity: redisRestoreIdentity,
                network: redisRestorePlan.network,
                volume: `fleet-db-${redisRestoreTargetId}-data`,
                dataPath: redisRestorePlan.dataPath,
                platform,
                cpu: 0.5,
                container,
              })),
            },
            new AbortController().signal,
          )
          const redisRestoreUrl = `${targets.replace('/backup-targets', '')}/databases/${id}/backups/${redisBackupId}/restore`
          const redisRestoreQueued = await api.inject({
            method: 'POST',
            url: redisRestoreUrl,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': randomUUID(),
            },
            payload: { targetDatabaseId: redisRestoreTargetId },
          })
          assert.equal(
            redisRestoreQueued.statusCode,
            202,
            redisRestoreQueued.body,
          )
          assert.equal(await worker.tick(), true)
          const [redisRestoreOperation] = await workerContext.db
            .select({ state: databaseOperations.state })
            .from(databaseOperations)
            .where(
              eq(databaseOperations.id, redisRestoreQueued.json().operationId),
            )
          assert.equal(redisRestoreOperation!.state, 'succeeded')
          assert.equal(
            docker([
              'exec',
              '-e',
              `REDISCLI_AUTH=${redisRestoreCredentials.owner.password}`,
              `fleet-db-${redisRestoreTargetId}-database`,
              'redis-cli',
              '--user',
              redisRestoreCredentials.owner.username,
              'GET',
              'restore_marker',
            ]),
            'restored-from-rdb',
          )
          t.diagnostic(
            'verified durable Redis RDB restore into a separate database',
          )
          await workerContext.db
            .update(databaseBackupSchedules)
            .set({ nextRunAt: new Date(Date.now() - 1000) })
            .where(eq(databaseBackupSchedules.databaseId, id))
          restartedWorker = new DatabaseWorker(workerContext)
          assert.equal(await restartedWorker.tick(), true)
          const [scheduledRedisBackup] = await workerContext.db
            .select()
            .from(databaseBackups)
            .where(
              and(
                eq(databaseBackups.databaseId, id),
                eq(databaseBackups.label, 'scheduled-daily'),
              ),
            )
          assert.equal(scheduledRedisBackup!.state, 'complete')
          assert.equal(scheduledRedisBackup!.kind, 'rdb')
          assert.ok(scheduledRedisBackup!.verifiedAt)
          assert.equal(scheduledRedisBackup!.scheduled, true)
          assert.equal(redisBackup!.scheduled, false)
          const retentionUrl =
            redisRestoreUrl.split('/backups/')[0] + '/retention'
          const policy = await api.inject({
            method: 'PUT',
            url: retentionUrl,
            headers: { authorization: `Bearer ${account.accessToken}` },
            payload: { confirmation: 'tunnel', days: 7 },
          })
          assert.equal(policy.statusCode, 200, policy.body)
          const oldKeys = []
          for (let age = 1; age <= 8; age++) {
            const oldId = randomUUID()
            const objectPrefix = `e2e/databases/${id}/${oldId}`
            const key = objectPrefix + '/data.enc'
            const bytes = Buffer.from('retention-test')
            await backupS3.send(
              new PutObjectCommand({
                Key: key,
                Bucket: backupBucket,
                Body: bytes,
              }),
            )
            backupObjectKeys.push(key)
            oldKeys.push(key)
            const createdAt = new Date(Date.now() - age * 86400000 + 60000)
            await workerContext.db.insert(databaseBackups).values({
              ...scheduledRedisBackup!,
              id: oldId,
              operationId: null,
              createdAt,
              verifiedAt: createdAt,
              objectPrefix,
              manifest: [
                {
                  key,
                  sizeBytes: bytes.length,
                  checksumSha256: createHash('sha256')
                    .update(bytes)
                    .digest('hex'),
                },
              ],
            })
          }
          await expireSnapshots(
            workerContext,
            id,
            scheduledRedisBackup!.id,
            AbortSignal.timeout(10000),
          )
          const remaining = await backupS3.send(
            new ListObjectsV2Command({
              Bucket: backupBucket,
              Prefix: `e2e/databases/${id}/`,
            }),
          )
          const kept = new Set(remaining.Contents?.map((o) => o.Key))
          assert.ok(kept.has(redisBackup!.manifest[0]!.key))
          assert.ok(kept.has(scheduledRedisBackup!.manifest[0]!.key))
          assert.ok(!kept.has(oldKeys.pop()))
          assert.ok(oldKeys.every((key) => kept.has(key)))
          t.diagnostic(
            'verified scheduled retention preserves manual and recent RDB objects',
          )
          await restartedWorker.close()
          restartedWorker = undefined
          t.diagnostic('encrypted Redis RDB uploaded and verified in MinIO')
          t.diagnostic(
            'encrypted PostgreSQL dump uploaded and verified in MinIO',
          )
          const databaseBase = `/fleets/${fleetId}/projects/${identity.project}/databases`
          const finalBackupId = backupId
          const deletionKey = randomUUID()
          const deletion = await api.inject({
            method: 'POST',
            url: `${databaseBase}/${postgresId}/delete`,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': deletionKey,
            },
            payload: {
              confirmation: 'tunnel-postgres',
              backupId: finalBackupId,
            },
          })
          assert.equal(deletion.statusCode, 202, deletion.body)
          assert.equal(deletion.json().database.status, 'deleting')
          t.diagnostic('verified backup accepted and delete queued')
          assert.equal(await worker.tick(), true)
          t.diagnostic('delete worker returned')
          let deleteOperation
          for (let attempt = 0; attempt < 4; attempt++) {
            ;[deleteOperation] = await workerContext.db
              .select({
                state: databaseOperations.state,
                errorCode: databaseOperations.errorCode,
              })
              .from(databaseOperations)
              .where(eq(databaseOperations.id, deletion.json().operation.id))
            if (
              deleteOperation!.state === 'succeeded' ||
              deleteOperation!.state === 'failed'
            )
              break
            if (deleteOperation!.state === 'running') {
              await until(() => workerContext.tunnels.has(nodeId))
              await workerContext.db
                .update(databaseOperations)
                .set({
                  leaseExpiresAt: sql`clock_timestamp() - interval '1 second'`,
                })
                .where(eq(databaseOperations.id, deletion.json().operation.id))
            }
            await worker.tick()
          }
          assert.deepEqual(
            deleteOperation,
            {
              state: 'succeeded',
              errorCode: null,
            },
            'delete operation must reconcile after its lease resumes',
          )
          t.diagnostic('delete operation committed')
          const replayedDelete = await api.inject({
            method: 'POST',
            url: `${databaseBase}/${postgresId}/delete`,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': deletionKey,
            },
            payload: {
              confirmation: 'tunnel-postgres',
              backupId: finalBackupId,
            },
          })
          assert.equal(replayedDelete.statusCode, 202, replayedDelete.body)
          assert.equal(
            replayedDelete.json().operation.id,
            deletion.json().operation.id,
          )
          const [deleted] = await workerContext.db
            .select({
              status: tenantDatabases.status,
              deletedAt: tenantDatabases.deletedAt,
              purgeAfter: tenantDatabases.purgeAfter,
            })
            .from(tenantDatabases)
            .where(eq(tenantDatabases.id, postgresId))
          assert.equal(deleted!.status, 'deleting')
          assert.ok(deleted!.deletedAt)
          assert.ok(deleted!.purgeAfter! > new Date())
          assert.equal(
            docker([
              'ps',
              '-aq',
              '--filter',
              `name=fleet-db-${postgresId}-database`,
            ]),
            '',
          )
          docker(['volume', 'inspect', `fleet-db-${postgresId}-data`])
          const undelete = await api.inject({
            method: 'POST',
            url: `${databaseBase}/${postgresId}/restore-deleted`,
            headers: { authorization: `Bearer ${account.accessToken}` },
          })
          assert.equal(undelete.statusCode, 200, undelete.body)
          assert.equal(undelete.json().database.status, 'stopped')
          assert.equal(undelete.json().database.deletedAt, null)
          const restoreStart = await api.inject({
            method: 'POST',
            url: `${databaseBase}/${postgresId}/actions`,
            headers: {
              authorization: `Bearer ${account.accessToken}`,
              'idempotency-key': randomUUID(),
            },
            payload: { action: 'start' },
          })
          assert.equal(restoreStart.statusCode, 202, restoreStart.body)
          assert.equal(await worker.tick(), true)
          const [started] = await workerContext.db
            .select({ state: databaseOperations.state })
            .from(databaseOperations)
            .where(eq(databaseOperations.id, restoreStart.json().operation.id))
          assert.equal(started!.state, 'succeeded')
          assert.equal(
            docker([
              'exec',
              '-e',
              `PGPASSWORD=${postgresCredentials.owner.password}`,
              `fleet-db-${postgresId}-database`,
              'psql',
              '-X',
              '-A',
              '-t',
              '-U',
              postgresCredentials.owner.username,
              '-d',
              'tunnel_postgres',
              '-c',
              'SELECT value FROM restore_marker',
            ]),
            'restored-from-verified-backup',
          )
          const redisMaintenance =
            redisRestoreUrl.split('/backups/')[0] + '/maintenance'
          const redisDrill = await maintain(redisMaintenance, {
            action: 'drill',
          })
          assert.equal(
            redisDrill.drillStatus,
            'succeeded',
            JSON.stringify(redisDrill),
          )
          for (let turn = 0; turn < 2; turn++) {
            const result = await maintain(
              redisMaintenance.replace(id, redisRestoreTargetId),
              { action: 'rotate', confirmation: 'tunnel-redis-restore' },
            )
            assert.equal(
              result.rotationStatus,
              'succeeded',
              JSON.stringify(result),
            )
          }
          const [consumer] = await workerContext.db
            .insert(services)
            .values({
              fleetId,
              project: identity.project,
              name: 'rotate-consumer',
              image: 'postgres:16-alpine',
            })
            .returning()
          const linkedForRotation = await api.inject({
            method: 'POST',
            url: linksUrl,
            headers,
            payload: { serviceId: consumer!.id },
          })
          assert.ok(linkedForRotation.statusCode < 300, linkedForRotation.body)
          const [original] = await workerContext.db
            .insert(deployments)
            .values({
              serviceId: consumer!.id,
              status: 'running',
              nodeId,
              imageTags: ['postgres:16-alpine'],
            })
            .returning()
          const rotation = await maintain(maintenanceUrl, {
            action: 'rotate',
            confirmation: 'tunnel-postgres',
          })
          assert.equal(
            rotation.rotationStatus,
            'rolling',
            JSON.stringify(rotation),
          )
          assert.equal(
            sourceSql(
              "SELECT rolcanlogin FROM pg_roles WHERE rolname='fleet_app'",
            ),
            't',
          )
          const [refreshed] = await workerContext.db
            .select()
            .from(services)
            .where(eq(services.id, consumer!.id))
          const resolved = await buildEnv(workerContext, fleetId, refreshed!)
          assert.ok(
            resolved.env.DIRECT_URL?.startsWith('postgresql://fleet_app_alt:'),
          )
          const [replacement] = await workerContext.db
            .select()
            .from(deployments)
            .where(
              and(
                eq(deployments.serviceId, consumer!.id),
                eq(deployments.status, 'deploying'),
              ),
            )
          assert.ok(replacement)
          await workerContext.db
            .update(deployments)
            .set({ status: 'superseded' })
            .where(eq(deployments.id, original!.id))
          await workerContext.db
            .update(deployments)
            .set({ status: 'running' })
            .where(eq(deployments.id, replacement.id))
          await maintenanceTick(workerContext, new AbortController().signal)
          await workerContext.db
            .delete(services)
            .where(eq(services.id, consumer!.id))
          assert.equal(
            sourceSql(
              "SELECT rolcanlogin FROM pg_roles WHERE rolname='fleet_app'",
            ),
            'f',
          )
          assert.equal(
            (
              await maintain(maintenanceUrl, {
                action: 'rotate',
                confirmation: 'tunnel-postgres',
              })
            ).rotationStatus,
            'succeeded',
          )
          assert.equal(
            sourceSql(
              "SELECT rolcanlogin FROM pg_roles WHERE rolname='fleet_app'",
            ),
            't',
          )
          t.diagnostic(
            'typed delete retained the Docker data volume and undelete recovered its rows',
          )
        }
        const apiUrl = await api.listen({ port: 0, host: '127.0.0.1' })
        const [remoteDb] = await workerContext.db
          .select()
          .from(tenantDatabases)
          .where(eq(tenantDatabases.id, postgresId))
        const [appService] = await workerContext.db
          .insert(services)
          .values({ fleetId, project: identity.project, name: 'test-remote' })
          .returning()
        await workerContext.db.insert(nodes).values({
          id: serviceNodeId,
          fleetId,
          name: 'app-node',
          cpuCores: 2,
          ramMb: 4096,
          diskMb: 100000,
          agentTokenHash: createHash('sha256')
            .update(token + '-app')
            .digest('hex'),
          arch: process.arch,
        })
        const [release] = await workerContext.db
          .insert(deployments)
          .values({
            serviceId: appService!.id,
            nodeId: serviceNodeId,
            status: 'running',
          })
          .returning()
        const [link] = await workerContext.db
          .insert(databaseLinks)
          .values({
            databaseId: postgresId,
            serviceId: appService!.id,
            envKeys: {},
          })
          .returning()
        Object.assign(workerContext.config, {
          PUBLIC_API_URL: 'https://test.invalid',
          REGISTRY_URL: 'registry.invalid',
          DATABASE_CONNECTOR_DIGEST: 'sha256:' + 'a'.repeat(64),
        })
        const spec = connectorSpec(
          workerContext.config,
          release!.id,
          serviceNodeId,
          link!.id,
          remoteDb!,
        )!
        const openRemote = () =>
          new WebSocket(
            apiUrl.replace(/^http:/, 'ws:') +
              new URL(spec.url).pathname +
              '/5432',
            { headers: { Authorization: 'Bearer ' + spec.token } },
          )
        const connectRemote = async () => {
          const remote = openRemote()
          await once(remote, 'open', { signal: AbortSignal.timeout(5000) })
          remote.send(Buffer.from('0000000804d2162f', 'hex'))
          assert.match((await once(remote, 'message'))[0].toString(), /^[NS]$/)
          return remote
        }
        const full = await Promise.all(Array.from({ length: 8 }, connectRemote))
        const overflow = openRemote()
        const [code] = await once(overflow, 'close', {
          signal: AbortSignal.timeout(7000),
        })
        assert.equal(code, 1013)
        const dropped = Promise.all(
          full.map((socket) =>
            once(socket, 'close', { signal: AbortSignal.timeout(10000) }),
          ),
        )
        registry.close(nodeId)
        await dropped
        await until(() => registry.has(nodeId))
        const remote = await connectRemote()
        t.diagnostic(
          'eight private sessions survived saturation, disconnect released all slots and a new PostgreSQL connection succeeded',
        )
        await workerContext.db
          .delete(databaseLinks)
          .where(eq(databaseLinks.id, link!.id))
        await once(remote, 'close', { signal: AbortSignal.timeout(10000) })
        t.diagnostic(
          'cross-node deployment reached PostgreSQL and unlink closed its socket',
        )
        await workerContext.db
          .delete(services)
          .where(eq(services.id, appService!.id))
        const connectUrl = new URL(
          `/fleets/${fleetId}/projects/${identity.project}/databases/${id}/connect`,
          apiUrl,
        )
        connectUrl.protocol = 'ws:'
        const unauthorized = new WebSocket(connectUrl)
        const unauthorizedStatus = await new Promise<number>(
          (resolve, reject) => {
            unauthorized.once('unexpected-response', (_request, response) => {
              response.resume()
              resolve(response.statusCode ?? 0)
            })
            unauthorized.once('error', reject)
          },
        )
        assert.equal(unauthorizedStatus, 401)
        t.diagnostic('unauthenticated database WebSocket rejected')
        const portProbe = createTCPServer()
        portProbe.listen(0, '127.0.0.1')
        await once(portProbe, 'listening')
        const portProbeAddress = portProbe.address()
        assert.ok(portProbeAddress && typeof portProbeAddress !== 'string')
        const localPort = portProbeAddress.port
        await new Promise<void>((resolve, reject) =>
          portProbe.close((error) => (error ? reject(error) : resolve())),
        )
        const cli = spawn(
          'node',
          [
            '--import',
            'tsx',
            'src/index.ts',
            'db',
            'connect',
            'tunnel',
            '--project',
            identity.project,
            '--port',
            String(localPort),
          ],
          {
            cwd: '../cli',
            env: {
              ...process.env,
              FLEET_API: apiUrl,
              FLEET_TOKEN: account.accessToken,
              FLEET_ID: fleetId,
              FLEET_CONFIG: `/tmp/fleet-db-connect-${id}.json`,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        cliProcess = cli
        const cliOutput: Buffer[] = []
        const cliErrors: Buffer[] = []
        cli.stdout?.on('data', (chunk) => cliOutput.push(chunk))
        cli.stderr?.on('data', (chunk) => cliErrors.push(Buffer.from(chunk)))
        cli.once('error', (error) => {
          throw error
        })
        await until(() =>
          Buffer.concat(cliOutput)
            .toString()
            .includes(`127.0.0.1:${localPort}`),
        )
        t.diagnostic('local CLI forwarder is listening')
        const localClient = createConnection({
          host: '127.0.0.1',
          port: localPort,
        })
        await once(localClient, 'connect')
        t.diagnostic('local client connected to CLI forwarder')
        const streamOutput: Buffer[] = []
        localClient.on('error', (error) =>
          t.diagnostic(`local client socket error: ${error.message}`),
        )
        localClient.on('data', (chunk) => streamOutput.push(Buffer.from(chunk)))
        localClient.write(auth)
        localClient.write(resp([Buffer.from('PING')]))
        const pongDeadline = Date.now() + 30000
        while (
          !Buffer.concat(streamOutput).includes(Buffer.from('+PONG\r\n')) &&
          Date.now() < pongDeadline
        )
          await delay(20)
        assert.ok(
          Buffer.concat(streamOutput).includes(Buffer.from('+PONG\r\n')),
          Buffer.concat(cliErrors).toString(),
        )
        t.diagnostic('local CLI forwarder completed Redis PING')
        assert.ok(Buffer.concat(streamOutput).includes(Buffer.from('+OK\r\n')))
        const execOutput: Buffer[] = []
        const execProcess = spawn(
          'node',
          [
            '--import',
            'tsx',
            'src/index.ts',
            'db',
            'exec',
            'tunnel',
            '--project',
            identity.project,
            '--',
            'PING',
          ],
          {
            cwd: '../cli',
            env: {
              ...process.env,
              FLEET_API: apiUrl,
              FLEET_TOKEN: account.accessToken,
              FLEET_ID: fleetId,
              FLEET_CONFIG: `/tmp/fleet-db-exec-${id}.json`,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        const execErrors: Buffer[] = []
        execProcess.stderr?.on('data', (chunk) =>
          execErrors.push(Buffer.from(chunk)),
        )
        execProcess.stdout?.on('data', (chunk) =>
          execOutput.push(Buffer.from(chunk)),
        )
        const execExit = await once(execProcess, 'exit')
        assert.equal(execExit[0], 0, Buffer.concat(execErrors).toString())
        assert.match(Buffer.concat(execOutput).toString(), /PONG/)
        t.diagnostic(
          'authenticated CLI db exec completed Redis PING over the tunnel',
        )
        const postgresOutput: Buffer[] = []
        const postgresErrors: Buffer[] = []
        const postgresExec = spawn(
          'node',
          [
            '--import',
            'tsx',
            'src/index.ts',
            'db',
            'exec',
            'tunnel-postgres',
            '--project',
            identity.project,
            '-c',
            'SELECT 1',
          ],
          {
            cwd: '../cli',
            env: {
              ...process.env,
              FLEET_API: apiUrl,
              FLEET_TOKEN: account.accessToken,
              FLEET_ID: fleetId,
              FLEET_CONFIG: `/tmp/fleet-db-psql-exec-${id}.json`,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        postgresExec.stdout?.on('data', (chunk) =>
          postgresOutput.push(Buffer.from(chunk)),
        )
        postgresExec.stderr?.on('data', (chunk) =>
          postgresErrors.push(Buffer.from(chunk)),
        )
        const postgresExit = await once(postgresExec, 'exit')
        assert.equal(
          postgresExit[0],
          0,
          Buffer.concat(postgresErrors).toString(),
        )
        assert.match(Buffer.concat(postgresOutput).toString(), /1/)
        t.diagnostic(
          'authenticated CLI db exec completed Postgres SELECT 1 over the tunnel',
        )
        const runDump = async (databaseName: string, outputPath: string) => {
          const dumpProcess = spawn(
            'node',
            [
              '--import',
              'tsx',
              'src/index.ts',
              'db',
              'dump',
              databaseName,
              outputPath,
              '--project',
              identity.project,
            ],
            {
              cwd: '../cli',
              env: {
                ...process.env,
                FLEET_API: apiUrl,
                FLEET_TOKEN: account.accessToken,
                FLEET_ID: fleetId,
                FLEET_CONFIG: `/tmp/fleet-db-dump-${id}-${databaseName}.json`,
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          )
          const stdout: Buffer[] = []
          const stderr: Buffer[] = []
          dumpProcess.stdout?.on('data', (chunk) =>
            stdout.push(Buffer.from(chunk)),
          )
          dumpProcess.stderr?.on('data', (chunk) =>
            stderr.push(Buffer.from(chunk)),
          )
          const [exitCode] = await once(dumpProcess, 'exit')
          return {
            exitCode,
            stdout: Buffer.concat(stdout),
            stderr: Buffer.concat(stderr),
          }
        }
        const dump = async (databaseName: string, extension: string) => {
          const outputPath = `/tmp/fleet-db-${id}-${databaseName}.${extension}`
          const result = await runDump(databaseName, outputPath)
          assert.equal(result.exitCode, 0, result.stderr.toString())
          assert.match(result.stdout.toString(), /Database dump saved/)
          const mode = statSync(outputPath).mode & 0o777
          assert.equal(mode, 0o600)
          const data = readFileSync(outputPath)
          unlinkSync(outputPath)
          return data
        }
        const pgDump = await dump('tunnel-postgres', 'dump')
        assert.equal(pgDump.subarray(0, 5).toString(), 'PGDMP')
        const redisDump = await dump('tunnel', 'rdb')
        assert.equal(redisDump.subarray(0, 5).toString(), 'REDIS')
        const exportAudit = await workerContext!.db
          .select()
          .from(auditLog)
          .where(eq(auditLog.action, 'database.export.started'))
        assert.equal(exportAudit.length, 2)
        assert.deepEqual(
          exportAudit.map((entry) => entry.metadata?.format).sort(),
          ['pg_dump_custom', 'redis_rdb'],
        )
        const existingPath = `/tmp/fleet-db-${id}-existing.dump`
        writeFileSync(existingPath, 'preserve existing file')
        const refusedDump = await runDump('tunnel-postgres', existingPath)
        assert.notEqual(refusedDump.exitCode, 0)
        assert.equal(
          readFileSync(existingPath, 'utf8'),
          'preserve existing file',
        )
        unlinkSync(existingPath)
        t.diagnostic(
          'CLI streamed real Postgres custom and Redis RDB exports to mode-0600 files',
        )
        const postgresPortProbe = createTCPServer()
        postgresPortProbe.listen(0, '127.0.0.1')
        await once(postgresPortProbe, 'listening')
        const postgresPortAddress = postgresPortProbe.address()
        assert.ok(
          postgresPortAddress && typeof postgresPortAddress !== 'string',
        )
        const postgresPort = postgresPortAddress.port
        await new Promise<void>((resolve, reject) =>
          postgresPortProbe.close((error) =>
            error ? reject(error) : resolve(),
          ),
        )
        const postgresCli = spawn(
          'node',
          [
            '--import',
            'tsx',
            'src/index.ts',
            'db',
            'connect',
            'tunnel-postgres',
            '--project',
            identity.project,
            '--port',
            String(postgresPort),
          ],
          {
            cwd: '../cli',
            env: {
              ...process.env,
              FLEET_API: apiUrl,
              FLEET_TOKEN: account.accessToken,
              FLEET_ID: fleetId,
              FLEET_CONFIG: `/tmp/fleet-db-psql-connect-${id}.json`,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        postgresCliProcess = postgresCli
        const postgresCliOutput: Buffer[] = []
        postgresCli.stdout?.on('data', (chunk) =>
          postgresCliOutput.push(Buffer.from(chunk)),
        )
        await until(() =>
          Buffer.concat(postgresCliOutput)
            .toString()
            .includes(`127.0.0.1:${postgresPort}`),
        )
        const currentLogin = (await storedCredentials(workerContext, remoteDb!))
          .app
        if (process.env.FLEET_DB_BACKUP_TEST === '1') {
          const stale = postgresClient({
            host: '127.0.0.1',
            port: postgresPort,
            username: postgresCredentials.app.username,
            password: postgresCredentials.app.password,
            database: 'tunnel_postgres',
            max: 1,
          })
          try {
            await assert.rejects(async () => {
              await stale`SELECT 1`
            }, /password authentication failed/)
          } finally {
            await stale.end()
          }
          t.diagnostic(
            'rotated PostgreSQL login rejected the original password',
          )
        }
        const psql = postgresClient({
          host: '127.0.0.1',
          port: postgresPort,
          username: currentLogin.username,
          password: currentLogin.password,
          database: 'tunnel_postgres',
          max: 1,
        })
        try {
          const [row] = await psql`SELECT 1 AS value`
          assert.equal(row!.value, 1)
        } finally {
          await psql.end()
        }
        const postgresCliExit = once(postgresCli, 'exit')
        postgresCli.kill('SIGINT')
        await postgresCliExit
        postgresCliProcess = undefined
        t.diagnostic(
          'Postgres protocol query succeeded through CLI local TCP forwarding',
        )
        const disconnected = once(localClient, 'close')
        await revokeSessions(workerContext.redis, account.user.id)
        await disconnected
        const cliExit = once(cli, 'exit')
        cli.kill('SIGINT')
        await cliExit
        cliProcess = undefined
        const [finished] = await workerContext.db
          .select()
          .from(databaseOperations)
          .where(eq(databaseOperations.id, created.id))
        assert.equal(finished!.state, 'succeeded')
        const restartIntent = {
          identity,
          readiness: { ...plan.readiness, stdin: plan.readiness.stdin ?? '' },
        }
        const restart = await enqueueDatabaseOperation(
          workerContext,
          scope,
          'restart',
          'restart',
          restartIntent,
        )
        const claimed = await claimDatabaseOperation(workerContext, ['restart'])
        assert.equal(claimed!.operation.id, restart.id)
        await relay.runOperation(
          { ...restartIntent, id: restart.id, action: 'restart' },
          new AbortController().signal,
        )
        const startedAt = docker([
          'inspect',
          '--format',
          '{{.State.StartedAt}}',
          `fleet-db-${id}-database`,
        ])
        await worker.close()
        await workerContext.db
          .update(databaseOperations)
          .set({ leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(databaseOperations.id, restart.id))
        worker = new DatabaseWorker(workerContext)
        assert.equal(await worker.tick(), true)
        const [resumed] = await workerContext.db
          .select()
          .from(databaseOperations)
          .where(eq(databaseOperations.id, restart.id))
        assert.equal(resumed!.state, 'succeeded')
        assert.equal(resumed!.attempts, 2)
        assert.equal(
          docker([
            'inspect',
            '--format',
            '{{.State.StartedAt}}',
            `fleet-db-${id}-database`,
          ]),
          startedAt,
        )
        const abort = new AbortController()
        const progress = []
        for await (const event of streamDatabaseProgress(
          workerContext,
          scope,
          abort.signal,
        )) {
          progress.push(event)
          if (event.operationId === restart.id && event.code === 'succeeded') {
            abort.abort()
            break
          }
        }
        assert.ok(progress.some((event) => event.code === 'checkpoint'))
        assert.equal(progress.at(-1)!.progress, 100)
        assert.ok(
          !JSON.stringify(progress).includes(credentials.owner.password),
        )
      } else {
        await relay.runOperation(
          {
            id: randomUUID(),
            action: 'provision',
            identity,
            readiness: plan.readiness,
            containers: plan.containers.map((container) => ({
              initialize: true,
              identity,
              network: plan.network,
              volume: `fleet-db-${id}-data`,
              dataPath: plan.dataPath,
              platform,
              cpu: 0.5,
              container,
            })),
          },
          new AbortController().signal,
        )
      }
      const payload = randomBytes(2 * 1024 * 1024)
      const request = Buffer.concat([
        auth,
        resp([Buffer.from('SET'), Buffer.from('payload'), payload]),
        resp([Buffer.from('GET'), Buffer.from('payload')]),
      ])
      const transfer = async () => {
        const stream = relay.open(
          { identity, role: 'database', port: 6379, timeoutMs: 30000 },
          new AbortController().signal,
        )
        const output: Buffer[] = []
        stream.on('data', (chunk) => output.push(chunk))
        const finished = once(stream, 'end')
        stream.end(request)
        await finished
        const data = Buffer.concat(output)
        assert.ok(data.includes(payload))
        stream.destroy()
      }
      const started = performance.now()
      await transfer()
      const elapsedMs = performance.now() - started
      t.diagnostic(
        JSON.stringify({
          bytes: payload.length,
          rttMs: 100,
          elapsedMs,
          stopAndWaitMinimumMs: 12800,
        }),
      )
      assert.ok(elapsedMs < 12800 / 2)
      proxy.listen(0, '127.0.0.1')
      await once(proxy, 'listening')
      const endpoint = proxy.address()
      assert.ok(endpoint && typeof endpoint !== 'string')
      const service = await registry.runTask(
        serviceNodeId,
        {
          service: 'tunnel-client',
          image: JSON.parse(
            readFileSync(
              new URL(
                '../../deploy/databases/images.lock.json',
                import.meta.url,
              ),
              'utf8',
            ),
          ).redis,
          platform,
          command: [
            'sh',
            '-c',
            `redis-cli --raw --user fleet_app -h host.docker.internal -p ${endpoint.port} GET payload | sha256sum`,
          ],
          env: { REDISCLI_AUTH: credentials.app.password },
          registry_auth: null,
          memory_bytes: 128 * 1048576,
          timeout_ms: 30000,
        },
        new AbortController().signal,
      )
      assert.equal(service.exitCode, 0)
      assert.ok(
        service.output.includes(
          createHash('sha256')
            .update(Buffer.concat([payload, Buffer.from('\n')]))
            .digest('hex'),
        ),
      )
      const dropped = relay.open(
        { identity, role: 'database', port: 6379, timeoutMs: 30000 },
        new AbortController().signal,
      )
      const interrupted = once(dropped, 'error')
      await once(dropped, 'ready')
      dropped.write(
        Buffer.concat([
          auth,
          resp([
            Buffer.from('SET'),
            Buffer.from('interrupted'),
            randomBytes(8 * 1024 * 1024),
          ]),
        ]),
        () => {},
      )
      await delay(100)
      registry.close(nodeId)
      await interrupted
      await until(() => registry.has(nodeId))
      await transfer()
    } finally {
      if (backupS3) {
        for (const key of backupObjectKeys)
          await backupS3
            .send(new DeleteObjectCommand({ Bucket: backupBucket, Key: key }))
            .catch(() => {})
        if (backupBucket)
          await backupS3
            .send(new DeleteBucketCommand({ Bucket: backupBucket }))
            .catch(() => {})
        backupS3.destroy()
      }
      cliProcess?.kill('SIGTERM')
      postgresCliProcess?.kill('SIGTERM')
      if (api) await api.close()
      await worker?.close()
      await restartedWorker?.close()
      relay.close()
      registry.close(nodeId)
      registry.close(serviceNodeId)
      for (const child of peers) {
        child.stdin?.end()
        child.kill('SIGTERM')
      }
      proxy.close()
      for (const socket of wss.clients) socket.terminate()
      wss.close()
      server.close()
      for (const databaseId of [
        id,
        postgresId,
        restoreTargetId,
        redisRestoreTargetId,
      ]) {
        const containers = docker([
          'ps',
          '-aq',
          '--filter',
          `label=io.fleet.database=${databaseId}`,
        ])
        if (containers) docker(['rm', '-f', ...containers.split(/\s+/)])
        const volumes = docker([
          'volume',
          'ls',
          '-q',
          '--filter',
          `label=io.fleet.database=${databaseId}`,
        ])
        if (volumes) docker(['volume', 'rm', ...volumes.split(/\s+/)])
      }
      try {
        docker(['network', 'rm', plan.network])
      } catch {}
      if (workerContext) {
        await workerContext.db
          .delete(databaseBackups)
          .where(sql`${databaseBackups.databaseId} in (${id}, ${postgresId})`)
        await workerContext.db
          .delete(databaseBackupTargets)
          .where(eq(databaseBackupTargets.fleetId, fleetId))
        await workerContext.db
          .delete(tenantDatabases)
          .where(
            sql`${tenantDatabases.id} in (${id}, ${postgresId}, ${restoreTargetId}, ${redisRestoreTargetId})`,
          )
        await workerContext.db.delete(orgs).where(eq(orgs.id, orgId))
        if (connectAccount) {
          await workerContext.db
            .delete(orgs)
            .where(eq(orgs.id, connectAccount.org.id))
          await workerContext.db
            .delete(users)
            .where(eq(users.id, connectAccount.user.id))
        }
        await closeContext(workerContext)
      }
    }
  },
)
