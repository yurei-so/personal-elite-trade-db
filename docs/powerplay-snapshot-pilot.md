# PowerPlay snapshot pilot

The archive CLI stores immutable normalized snapshots in the separate
`eddb_archive` schema. The latest-state projection, dashboard and adapter
interfaces continue using their existing tables.

Build with `npm ci && npm run build`. From a working directory with the
target database configuration (or with explicit database environment
overrides), use the compiled CLI:

```sh
node /path/to/dist/database/powerplay-snapshots.js import /path/to/powerPlay.json.gz edsm
node /path/to/dist/database/powerplay-snapshots.js list
node /path/to/dist/database/powerplay-snapshots.js diff 1 2
```

Supply an ISO instant after the source argument only when the upstream snapshot
time is known. The CLI tracks when the import was made available locally.
Identity is the SHA-256 of the exact gzip plus the normalization version.
Duplicates with matching provenance reuse the same ID. Re-importing with a
conflicting provenance claim fails. Every import, including the initial DDL,
is atomic. Individual row timestamps remain available, but a timestamp-only
update is excluded from the semantic comparison. Presence on only one side of
the comparison does not imply a deletion. Diff displays up to 100 changes.

## Rollout gates

1. Keep the existing database and service boundary intact. Establish a
   100,000,000,000-byte hard ceiling for the dedicated PostgreSQL storage
   covering data, indexes, temporary files and WAL. On mpai the existing
   ext4 mount has no active quota. A dedicated size-bounded filesystem or an
   equivalent enforced per-project quota requires operator privileges.
   Avoid filling the filesystem during normal operation. Set early warnings
   and a writer admission threshold with headroom below the physical ceiling.
   Archives and backups outside that filesystem need independent retention.
2. Validate a fresh production backup with a scratch PostgreSQL 17 restore.
   If migrating to a bounded filesystem, stop the existing application and
   dedicated cluster only for the final consistent copy and cutover. Verify
   cluster identity, the original socket, both feeds and the read-only role.
   Retain the prior directory for rollback. Once new data has committed to
   the bounded cluster, preserve it before switching back.
3. Register two independently sourced and dated EDSM archives before using
   diffs for research. Keep unknown archive times explicit. The local pilot
   archive has 84,156 rows and differs in coverage from the previous live
   baseline of 100,545 rows. It should not be promoted into latest-state
   tables. The pilot's second snapshot was a controlled fixture.
4. Measure ingestion and comparison cost before extending the schema to
   station snapshots or exposing an archive API through the adapter.
