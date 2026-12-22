import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt } from "./baseSchemas.ts";

const HistoryEvictionMode = Schema.Literals(["off", "dry_run", "on"]);
const HistoryArchiveHost = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,62}$/));

/** Which settled threads may have their large tool bodies moved out of the database. */
const HistoryEvictionSettings = Schema.Struct({
  /** No build evicts yet: every mode only allows the read-only report. */
  mode: HistoryEvictionMode.pipe(Schema.withDecodingDefault(Effect.succeed("off" as const))),
  childAfterDays: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(7))),
  /** Null leaves every top-level thread alone. */
  topLevelAfterDays: Schema.NullOr(NonNegativeInt).pipe(
    Schema.withDecodingDefault(Effect.succeed(30)),
  ),
  quietHours: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(24))),
  /** The most threads that may be evicted at once in total. Null is no limit. */
  maxThreads: Schema.NullOr(NonNegativeInt).pipe(Schema.withDecodingDefault(Effect.succeed(50))),
  /** The name the archive files this machine under. Absent, it is the lowercase hostname. */
  archiveHost: Schema.optionalKey(HistoryArchiveHost),
});
export type HistoryEvictionSettings = typeof HistoryEvictionSettings.Type;

/** Off, the server writes no thread exports and runs no export work. */
const HistoryOffloadSettings = Schema.Struct({
  offload: Schema.Struct({
    enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    eviction: HistoryEvictionSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
}).pipe(Schema.withDecodingDefault(Effect.succeed({})));

export const HistoryOffloadSettingsFields = { history: HistoryOffloadSettings } as const;

export const HistoryOffloadSettingsPatchFields = {
  history: Schema.optionalKey(
    Schema.Struct({
      offload: Schema.optionalKey(
        Schema.Struct({
          enabled: Schema.optionalKey(Schema.Boolean),
          eviction: Schema.optionalKey(
            Schema.Struct({
              mode: Schema.optionalKey(HistoryEvictionMode),
              childAfterDays: Schema.optionalKey(NonNegativeInt),
              topLevelAfterDays: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
              quietHours: Schema.optionalKey(NonNegativeInt),
              maxThreads: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
              archiveHost: Schema.optionalKey(HistoryArchiveHost),
            }),
          ),
        }),
      ),
    }),
  ),
} as const;

/** Why a thread keeps its bodies. A thread counts once, under the first that applies. */
export const HistoryEvictionSkipReason = Schema.Literals([
  "unreadable",
  "already_evicted",
  "override_active",
  "not_settled",
  "pinned",
  "preserved",
  "snoozed",
  "guest_shared",
  "limit_recovery",
  "handoff_pending",
  "pr_watched",
  "scheduled_task",
  "active_work",
  "pending_effect",
  "live_parent_task",
  "shown_by_fork",
  "top_level_off",
  "too_recent",
  "quiet_window",
  "viewed",
  "nothing_to_evict",
  "descendant_pending",
]);
export type HistoryEvictionSkipReason = typeof HistoryEvictionSkipReason.Type;

export const HistoryEvictionVerifyFailure = Schema.Literals([
  "export_missing",
  "export_stale",
  "export_unreadable",
  "archive_path_unsupported",
  "not_archived",
  "archive_unavailable",
]);
export type HistoryEvictionVerifyFailure = typeof HistoryEvictionVerifyFailure.Type;

/** What eviction would do now. Making one changes nothing. */
export const HistoryEvictionReport = Schema.Struct({
  mode: HistoryEvictionMode,
  generatedAt: IsoDateTime,
  cutoffs: Schema.Struct({
    childSettledBefore: IsoDateTime,
    topLevelSettledBefore: Schema.NullOr(IsoDateTime),
    unchangedSince: IsoDateTime,
  }),
  maxThreads: Schema.NullOr(NonNegativeInt),
  cohorts: Schema.Array(
    Schema.Struct({
      cohort: Schema.Literals(["children", "top_level"]),
      eligibleThreads: NonNegativeInt,
      /** The eligible threads `maxThreads` still has room for. Everything below counts only these. */
      threads: NonNegativeInt,
      items: NonNegativeInt,
      payloadBytes: NonNegativeInt,
      estStubBytes: NonNegativeInt,
      reclaimableBytes: NonNegativeInt,
    }),
  ),
  skipped: Schema.Record(HistoryEvictionSkipReason, NonNegativeInt),
  ledger: Schema.Struct({
    evicting: NonNegativeInt,
    evicted: NonNegativeInt,
    aborted: NonNegativeInt,
    restoring: NonNegativeInt,
    restored: NonNegativeInt,
    restoreFailed: NonNegativeInt,
  }),
  storage: Schema.Struct({
    databaseBytes: NonNegativeInt,
    reclaimableBytes: NonNegativeInt,
    autoVacuum: NonNegativeInt,
  }),
  /** Null unless asked for. */
  verification: Schema.NullOr(
    Schema.Struct({
      checked: NonNegativeInt,
      verified: NonNegativeInt,
      failed: Schema.Record(HistoryEvictionVerifyFailure, NonNegativeInt),
      /** Left out by the per-report limit, or because the archive stopped answering. */
      unchecked: NonNegativeInt,
    }),
  ),
});
export type HistoryEvictionReport = typeof HistoryEvictionReport.Type;
