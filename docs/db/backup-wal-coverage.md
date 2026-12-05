# Check archived WAL coverage

Send an authenticated GET request with fleet database read access.

```text
/fleets/{fleetId}/projects/{project}/databases/{databaseId}/backups/{backupId}/wal-coverage
```

Use a completed PostgreSQL base backup with recorded WAL bounds. Fleet scans its original backup target, database generation, and timeline, beginning at the first segment required by the base.

| Field | Meaning |
| --- | --- |
| `firstSegment` | First WAL segment required by the base. |
| `baseRequiredThroughSegment` | Last WAL segment required to reach base consistency. |
| `lastContiguousSegment` | Last consecutive archived segment found. Null means the first required segment was absent. |
| `firstMissingSegment` | First expected segment absent from the listing, including segments PostgreSQL may still be writing. Null means the scan stopped at its limit or reached the end of the segment address space. |
| `baseCovered` | The listing contains every segment the base needs to reach consistency. |
| `scanLimitReached` | The scan reached its 10,000-object limit before finding a gap or the end of the listing. |

The result describes nonempty archive objects visible to the backup target at the time of the request. The scan stops at the first gap, stays on one timeline, and does not read object contents or replay WAL. Use a restore test to verify that a timestamp or named restore point is reachable.

An older backup without recorded WAL bounds returns `database_wal_bounds_unavailable`. Create a new base backup to check coverage.
