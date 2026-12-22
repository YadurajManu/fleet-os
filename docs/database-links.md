# Database links and release migrations

## Private connections

A linked service uses its existing database URLs. Fleet prefers local placement. To enable placement on another node, use Fleet agent 0.6.0 or newer and set an HTTPS `PUBLIC_API_URL`. Build the connector with the following command from the repository root.

```sh
FLEET_DB_PLATFORMS=linux/amd64,linux/arm64 node deploy/databases/build.mjs connector:1
```

Publish the OCI archive in `deploy/databases/.build/connector-1.tar` under `$REGISTRY_URL/fleet-databases/connector:1`. Set `DATABASE_CONNECTOR_DIGEST` to the published index digest including the `sha256:` prefix and restart the control plane. An empty digest disables remote placement. Keep it configured while remote releases are active.

Each remote deployment gets a private Docker network. The connector relays PostgreSQL, PgBouncer or Redis connections over authenticated WebSockets to the database agent. It publishes no host ports. Unlinking revokes active sessions on the next authorization check, normally within five seconds. Redeploy after link changes. The database agent supports eight simultaneous tunnel sessions shared with administrative connections, with a one-hour session lifetime. Use small connection pools and reconnect on disconnect.

## PostgreSQL migrations

An admin can choose **Before deployment** on a PostgreSQL app link, or use CLI 0.30.0. Migrations are off by default. The following examples are alternatives.

```sh
fleet db migrate orders api --tool prisma
fleet db migrate orders api --tool drizzle
fleet db migrate orders api --tool custom --timeout 180 -- npm run migrate
fleet db migrate orders api --tool off
```

Include the migration files and local CLI in the release image. The image must run on the database node. The task uses the service environment and sets both `DATABASE_URL` and `DIRECT_URL` to the direct owner connection for that link. Only enable migrations for trusted images. Keep credentials out of command arguments. The default timeout is 120 seconds, with a maximum of 600.

Assign a backup target and create a verified base backup with `fleet db backup orders --base`. Before rolling out a new image, Fleet creates a named restore point and checks archive continuity through that WAL segment. A failed check or task blocks rollout. Use backward-compatible migrations because the old release continues serving during the task. Schema changes can persist after a failed migration or deployment. With multiple linked databases the tasks run sequentially and earlier changes persist if a later task fails.

Inspect the deployment failure and migration audit entries for the base backup ID and restore point. To investigate recovery, restore into a separate empty target and verify it before switching traffic. Replace the example identifiers with those from the audit entry.

```sh
fleet db restore orders BACKUP_ID --into orders-recovery --to name:RESTORE_POINT
```

## Runtime credentials and rotation

With agent 0.7.0 and CLI 0.31.0, PostgreSQL services receive their assigned role on both pooled and direct URLs. The control plane repairs legacy owner URLs in linked secrets at startup. Redeploy existing containers marked for restart to replace their environment. Migration tasks alone receive the direct owner URL for the database being migrated. Treat historical copies of older environments as sensitive.

An administrator can use **Recovery and access** on a database or run the following commands.

```sh
fleet db rotate orders --confirm orders
fleet db maintenance orders
fleet db migrations orders
```

Rotation changes app and read-only credentials. Update external clients separately. Fleet stages alternate logins, checks both new logins, refreshes linked secrets and starts overlapping releases from the current images. The old logins stay valid until replacement releases are running. Established sessions can outlive a password change. A running service with a persistent volume cannot safely overlap. Stop it before requesting rotation and start it afterward.

If a rollout fails, fix and redeploy that service, then retry rotation to retire the previous credentials. Keep the database agent connected. Lifecycle operations are blocked while credentials are being replaced. Do not delete rotation metadata. It holds encrypted retry state.

**Migration activity** shows recent events, elapsed time, exit codes and recovery commands. Raw command output is excluded to keep service secrets out of history. A recovery command assumes an empty, separately provisioned database named `recovery`. Review the backup and target before running it.

## Restore drills

```sh
fleet db drill orders
fleet db drill orders 7
fleet db maintenance orders
fleet db drill orders off
```

Use a manual run or choose an interval of 1 to 90 days. The scheduler runs on the control plane and waits for a connected agent. Reserve enough CPU, memory and disk on the database node for an extra database of the same size. The latest verified backup for the current generation is restored into a temporary database with fresh credentials. PostgreSQL checks its index catalog after recovery. Durable Redis validates the RDB and checks that the restored server returns a numeric key count. These checks do not validate application business rules.

A restored PostgreSQL copy uses loopback during credential replacement and cannot publish WAL to the source archive. Cleanup requires an agent receipt marking the database as disposable. If the agent disconnects, reconnect it to allow cleanup to finish. A successful drill is reported after cleanup.
