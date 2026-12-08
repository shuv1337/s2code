# Upstream sync

Run the preflight daily at 09:35 Pacific and post one canvas card with the behind count, conflicts by
bucket, and gate status. The daily run opens no PR. Start a sync PR when a stable upstream tag
ships, the fork is more than 300 commits behind, there are more than 40 conflicts, or it has been
more than three days since the last sync. Aim to stay within three days and 1,000 commits. Keep one
sync PR open at a time, prefer a built nightly tag, and keep its pinned SHA through review.

From the fork checkout with the `upstream` remote, weave merge driver, and workspace dependencies set up:

1. Run `node scripts/upstream-sync-preflight.ts inventory --upstream <ref>` (`upstream/main` by
   default). It refreshes `upstream/main` and upstream tags before pinning the target, then writes
   `inventory.json` and `work-order.md` to `.cache/sync/<sha>/`. Use the reported SHA for the merge in
   a separate sync worktree.
2. Inside that merge, run `node scripts/upstream-sync-preflight.ts resolve-mechanical`. It stages
   mechanical results. Resolve the work order, including docs and marketing locales, then rerun the
   resolver for catalogs, the lockfile, or budget measurements that were waiting on source conflicts.
   Lockfile installation is offline, skips lifecycle scripts, and requires the dependencies in the
   local pnpm store. If catalog regeneration reports a missing fork-only key, check whether the
   source was intentionally removed before staging its removal.
   Desktop catalogs are in the i18n bucket and are resolved by the builder. Take upstream `version`
   bumps in the release `package.json` manifests (`apps/{server,desktop,web}` and
   `packages/contracts`) while preserving `"private": true` and fork-only fields on
   `apps/server/package.json`.
3. Run `node scripts/upstream-sync-preflight.ts gate --upstream <sha>` on the resolved tree before
   review. It reports each check and fails if any fail. `--base <ref>` overrides `origin/main` for
   inventory and the gate. On plain fork main, the test check audits the fork baseline; once the
   pinned target is being merged or is in `HEAD`, it also checks for its added tests.
   The relay check allows the two exact links from the historical fork and rejoin; new snapshots must
   point to the preceding snapshot. Run `vp run i18n:check` and the normal changed-file checks
   before pushing.

Record the behind count, conflicts, model spend, and review rounds in the sync lead note.
