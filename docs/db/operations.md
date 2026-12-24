# Database operations

The dashboard samples active databases once a minute while the detail page is open. Use Refresh for a fresh reading. The CLI reads the same live data.

```sh
fleet db metrics primary --json
fleet db replication primary --json
fleet db replica list primary
fleet db replica add primary primary-read-1
fleet db replica endpoint primary
fleet db replica failover primary on
fleet db replica promote primary REPLICA_ID --confirm primary
fleet db replica remove primary REPLICA_ID --confirm primary
fleet db slow primary
fleet db alerts primary
fleet db backup-health primary
fleet db backups primary
fleet db wal-coverage primary BACKUP_ID
```

The slow statement report uses PostgreSQL query IDs, calls and timing. It excludes SQL text. Alerts cover lock waits, archive failures, Redis persistence errors, and pressure at 90% of connection, memory or database size limits. Database size excludes other filesystem users. A failed sample means availability is unknown. Alerts and backup-health return a nonzero exit code when attention is needed.

The replication panel and `fleet db replication` show the current role, upstream receiver state and downstream streaming count. The largest downstream gap compares the local WAL position with PostgreSQL replay positions or the Redis replication offset with acknowledged offsets. A missing reading is unknown. A zero reading only describes the sample. It cannot establish that promotion is safe.

`fleet db alerts` flags a downstream gap of at least 16 MiB, missing lag for connected peers, non-streaming links and inactive PostgreSQL physical slots. Retained WAL measures distance to the oldest physical slot restart position. Check disk space before investigating a stalled slot.

Add one managed replica on a different connected node with `fleet db replica add`. PostgreSQL uses a physical replication slot and Redis uses its native read-only replica mode. A PostgreSQL replica uses the same database credentials as the primary. The first PostgreSQL replica request restarts the primary once to install replication access and enable `wal_log_hints`, which PostgreSQL needs for a safe rewind after promotion. A replica is a private read-only endpoint. Link a service to the replica with the `readonly` role, or use the host printed by `fleet db replica endpoint` from a service on that project network.

Promotion requires a fresh sample with one streaming replica and known lag at or below 16 MiB. Fleet asks the primary agent to stop its database and waits for the agent's completed stop receipt before promoting. The promoted node is restarted to remove its old read-only alias. Fleet then restarts the former primary as a replica. PostgreSQL uses `pg_rewind` with `wal_log_hints`; a failed rewind leaves the former primary stopped and marked failed. Linked services are pointed to the promoted database and marked for redeployment.

Automatic failover is opt-in. Fleet keeps recent low-lag samples and needs three consecutive failed primary metrics samples within a 15-second window. It promotes only when both agents are connected and the primary agent confirms a completed stop. It does not promote while the primary node is unreachable because Fleet cannot prove that the old primary is fenced. Redis replication and promotion remain asynchronous and may lose writes made after the last observed offset. Keep verified backups for both engines.

Daily backup health considers only verified base or RDB backups on the current target and generation. The freshness threshold allows two hours beyond the daily interval. Cache Redis has no durability expectation. A WAL listing cannot verify a requested time. Test recovery in a separate empty database of the same version before relying on a restore point.

```sh
fleet db restore primary BACKUP_ID --into rehearsal --to 2026-12-20T12:00:00Z
fleet db shell rehearsal
fleet db import rehearsal trusted.sql --confirm rehearsal
```

Import executes a trusted plain SQL file as the application role. It can change existing data, stops at the first error, and can leave earlier committed statements in place. It cannot read custom-format pg_dump archives. The PostgreSQL shell uses one session with error-stop behavior. End SQL with a semicolon and exit with `\q`. Redis opens a separate command session per line and accepts JSON arrays for arguments with spaces.

## Compatibility

Agent 0.5.0 advertises timestamp recovery and Redis RDB restore separately. Older agents need an upgrade before they can serve as targets for those operations. Redis recovery waits for the initial append-only file before restarting. Keep the previous binaries and checksums when updating the installer. Existing per-node and fleet upgrade policies continue to apply.

Linked applications use private Docker DNS. Until cross-node connections are supported, the scheduler requires the node that hosts all linked databases. If no node is eligible, check pinning, node capacity and database placement. No data is moved automatically.

## Scheduled snapshot retention

```sh
fleet db backup primary --base
fleet db retention primary
fleet db retention primary 30 --confirm primary
fleet db retention primary off --confirm primary
```

Retention is off by default. An administrator can set a window of 7 to 3650 days in the dashboard or CLI. The policy resets when the backup target changes. Only newly created scheduled snapshots are eligible. Existing records, manual snapshots, logical dumps and shared WAL are excluded. WAL storage can therefore continue to grow.

After a verified scheduled backup, the worker keeps at least seven verified snapshots in the current generation on the same target and PostgreSQL timeline. It skips expiration while a fleet restore is active. Each run processes up to four old snapshots. The worker records expiration before deleting the snapshot objects. If deletion is interrupted, the record shows cleanup pending and the worker retries after a later scheduled backup. Disabling expiration cannot recover an expired snapshot.
