# Database operations

The dashboard samples active databases once a minute while the detail page is open. Use Refresh for a fresh reading. The CLI reads the same live data.

```sh
fleet db metrics primary --json
fleet db slow primary
fleet db alerts primary
fleet db backup-health primary
fleet db backups primary
fleet db wal-coverage primary BACKUP_ID
```

The slow statement report uses PostgreSQL query IDs, calls and timing. It excludes SQL text. Alerts cover lock waits, archive failures, Redis persistence errors, and pressure at 90% of connection, memory or database size limits. Database size excludes other filesystem users. A failed sample means availability is unknown. Alerts and backup-health return a nonzero exit code when attention is needed.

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
