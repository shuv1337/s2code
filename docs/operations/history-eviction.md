# History eviction operations runbook

Stage A eviction moves large, settled tool and reasoning bodies out of `statev2.sqlite` into each
thread's verified local export, leaving a small preview stub in the row. The feature is dark by
default: `history.offload.eviction.mode` is `"off"` until an operator explicitly enables it.
`"off"` and `"dry_run"` perform zero SQLite writes.

## Before enabling

1. Confirm history offload is running and exports are current:
   `history.offload.enabled` must be `true` so B3 has written local exports and B5 has archived them.
2. Run the read-only report against the live server. It opens SQLite read-only and never writes:

   ```bash
   s2code history eviction-report --json --verify
   ```

   `--verify` also asks the session archive (`sess-recall verify`) about up to 50 candidate threads.
   Check that `verification.verified` grows and `failed` does not include `archive_unavailable`,
   `invalid_request`, or repeated `not_archived` results. Inspect `cohorts`, `skipped`, `ledger`, and
   `storage` in the JSON. The plain (non-`--json`) output summarizes the same report.

3. A database from before the archive ledger is readable without running migrations; the report
   still works and leaves the schema untouched.

## Canary rollout

Edit the server settings file under `history.offload.eviction` (or apply the same patch through the
server settings API). Start with a small canary cap and the default cutoffs (`childAfterDays: 7`,
`topLevelAfterDays: 30`, `quietHours: 24`):

```json
{
  "history": {
    "offload": {
      "enabled": true,
      "eviction": {
        "mode": "on",
        "maxThreads": 50
      }
    }
  }
}
```

`mode: "on"` starts the background eviction writer. It runs one thread at a time, commits at most 50
rows per transaction, and paces itself to a 10% duty cycle. It pauses when
`BackgroundPolicy.shouldRunHostWork` is false, free disk is below 1 GiB, the `-wal` file is above
256 MiB, or SQLite reports an error. Before entering any write transaction it verifies the local
export (symlink-safe path, fresh SHA-256 + zstd read, matching `exportRevision`), checks every
candidate payload round-trips losslessly, and requires central archive verification at
`location: "live" | "versions"`.

`maxThreads` counts every thread holding stubs in the ledger (`evicting`, `evicted`, `aborted`,
`restoring`, `restore_failed`). Once the cap is full the pass stops until a thread is restored or
the cap is raised. Raise `maxThreads` (for example `500`, then `null` for no cap) only after the
canary threads show clean `evicted` states and the report still verifies.

Circuit breakers:

| Condition                                                                   | Behavior                                                                                    |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Archive answer `digest_or_file_missing`                                     | Skip that thread only; retry it on a later pass.                                            |
| `nas_guard_failed`, `archive_unavailable`, `timeout`, `backend_unavailable` | Pause the whole pass for one hour.                                                          |
| `invalid_request`                                                           | Abort the pass and log an error; no further threads are attempted.                          |
| Mid-thread re-check or CAS failure                                          | Mark the ledger `aborted` and restore the partial stubs through `ThreadBodyRestoreService`. |

A server restart recovers leftover `evicting` / `aborted` ledger rows by marking them `aborted`
and restoring their stubbed rows before new work starts. Startup recovery is gated on mode `"on"`.

## Rollback to dry-run or off

Set `history.offload.eviction.mode` back to `"dry_run"` (read-only report only) or `"off"`. No new
evictions are written, and no existing stubs are changed. Restore archived threads when you want
their bodies back in SQLite.

## Manual restore escape hatch

On-demand reads rehydrate a stubbed body from its verified export without SQLite writes. Sends,
forks, rollbacks, handoffs, and other thread-mutating commands call `ensureRestored` first. To
restore explicitly without touching a thread, run on the server host while the server stays up:

```bash
s2code history restore --thread <thread-id>
s2code history restore --all
```

The command reads each thread's local export, verifies the export hash recorded in the stubs,
swaps the original bodies back, and records the ledger as `restored`. It reports any thread that
stayed archived and can be rerun to retry. The server's event safety net also restores any archived
thread that changes from another writer.

## Reclaiming freed pages offline

Stubbing shrinks live rows, but a database with `auto_vacuum=NONE` keeps those pages in the free
list. After the dry run and canary look healthy, schedule one offline maintenance window using the
existing `DatabaseMaintenance.compact` path:

- From Settings > Maintenance, choose **Reclaim freed database space** (web/desktop button
  **Reclaim**); on mobile the repair is **Reclaim database space**.
- On a host without the desktop app or service, run `s2code doctor --fix`, or `s2code doctor`
  interactively and select **Reclaim database space**.

`DatabaseMaintenance.compact` stops the background service or requires the manual server to be
stopped, checks free space (`1.1×` the live database size on the database volume and `1.1×` on the
temporary volume, `2.2×` combined when both are the same filesystem), prunes superseded events,
runs `VACUUM` with `PRAGMA auto_vacuum = INCREMENTAL`, rebuilds the search index, and checkpoints
and truncates the WAL. Follow the same preconditions as
[the maintenance docs](../user/background-service.md#reclaim-database-space). After that, the server
drains incremental free pages online through the existing storage reclaim path.

## Verification after a canary pass

```bash
s2code history eviction-report --json --verify
```

Check `ledger.evicted` against `maxThreads`, `verification.verified`, and that no thread remains in
`evicting` or `restoring` after a restart. Opening a stubbed item in any client rehydrates it from
the verified export; if the export is damaged or missing the item is shown unavailable and a
mutating command refuses with a retryable `ThreadBodyRestoreError` until the export is repaired or
`--all` restores it.
