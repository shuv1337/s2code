import type {
  HistoryEvictionReport,
  HistoryEvictionSettings,
  HistoryEvictionSkipReason,
  HistoryEvictionVerifyFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type * as SessionRecall from "../mcp/SessionRecallService.ts";
import { readStorage } from "../persistence/DatabaseMaintenance.ts";
import { threadsShownByLiveForks } from "./ProjectionMaintenance.ts";
import { makeEvictedTurnItemStub } from "./ThreadBodyStub.ts";
import { serializeThreadExport } from "./ThreadExportFormat.ts";
import { verifyThreadExport } from "./ThreadExportReader.ts";
import { readThreadExportSnapshot } from "./ThreadExportSnapshot.ts";

const PAYLOAD_PAGE_ITEMS = 20;
// Each check decompresses a whole export and runs sess-recall once.
const MAX_VERIFIED_THREADS = 50;
// A real marker is exactly this long, so a stub made with it has the size the stored one will.
const PLACEHOLDER_DIGEST = "0".repeat(64);

const SKIP_REASONS = {
  unreadable: 0,
  already_evicted: 0,
  override_active: 0,
  not_settled: 0,
  pinned: 0,
  preserved: 0,
  snoozed: 0,
  guest_shared: 0,
  limit_recovery: 0,
  handoff_pending: 0,
  pr_watched: 0,
  scheduled_task: 0,
  active_work: 0,
  pending_effect: 0,
  live_parent_task: 0,
  shown_by_fork: 0,
  top_level_off: 0,
  too_recent: 0,
  quiet_window: 0,
  viewed: 0,
  nothing_to_evict: 0,
  descendant_pending: 0,
} satisfies Record<HistoryEvictionSkipReason, number>;

const VERIFY_FAILURES = {
  export_missing: 0,
  export_stale: 0,
  export_unreadable: 0,
  archive_path_unsupported: 0,
  not_archived: 0,
  archive_unavailable: 0,
} satisfies Record<HistoryEvictionVerifyFailure, number>;

const parsePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

type AskArchive = SessionRecall.SessionRecallService["Service"]["verify"];

interface EvictionCutoffs {
  readonly now: string;
  readonly childSettledBefore: string;
  readonly topLevelSettledBefore: string | null;
  readonly unchangedSince: string;
}

interface ThreadRow {
  readonly thread_id: ThreadId;
  readonly is_child: number;
  readonly ledger_state: string | null;
  readonly reason: HistoryEvictionSkipReason | null;
}

interface PlannedThread {
  readonly threadId: ThreadId;
  readonly isChild: boolean;
}

interface EvictionPlan {
  /** Every eligible thread, in the order to evict them. */
  readonly eligible: ReadonlyArray<PlannedThread>;
  readonly skipped: Readonly<Record<HistoryEvictionSkipReason, number>>;
}

// A read-only open of a database from before the ledger runs no migration to add it.
const readLedger = Effect.fn("ThreadBodyEviction.readLedger")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_v2_body_archive'
  `;
  const rows = sql`${
    tables.length === 0
      ? sql`SELECT NULL AS thread_id, NULL AS state WHERE 0`
      : sql`SELECT thread_id, state FROM orchestration_v2_body_archive`
  }`;
  const counts = yield* sql<{ readonly state: string; readonly count: number }>`
    SELECT state, COUNT(*) AS count FROM (${rows}) GROUP BY state
  `;
  const count = (state: string) => counts.find((row) => row.state === state)?.count ?? 0;
  return {
    rows,
    counts: {
      evicting: count("evicting"),
      evicted: count("evicted"),
      aborted: count("aborted"),
      restoring: count("restoring"),
      restored: count("restored"),
      restoreFailed: count("restore_failed"),
    },
  };
}, NodeSqliteClient.readOnly);
type Ledger = Effect.Success<ReturnType<typeof readLedger>>;

/** Every thread that is not deleted, with the first thread-level rule that keeps its bodies. */
const classifyThreads = Effect.fn("ThreadBodyEviction.classifyThreads")(function* (
  cutoffs: EvictionCutoffs,
  ledger: Ledger,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<ThreadRow>`
    WITH RECURSIVE shown(thread_id) AS (${threadsShownByLiveForks(sql)}),
    ledger(thread_id, state) AS (${ledger.rows}),
    thread AS (
      SELECT thread_id, updated_at, p,
        json_extract(p, '$.settledAt') AS settled_at,
        json_extract(p, '$.lineage.relationshipToParent') IS 'subagent'
          OR json_type(p, '$.delegatedFrom') IS 'object' AS is_child
      FROM (
        SELECT thread_id, updated_at,
          CASE WHEN json_valid(payload_json) THEN payload_json END AS p
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
      )
    )
    SELECT thread.thread_id, is_child, ledger.state AS ledger_state,
      CASE
        WHEN p IS NULL THEN 'unreadable'
        -- Each of these can still hold stubs, and only a restore may touch those.
        WHEN ledger.state IN ('evicting', 'evicted', 'restoring', 'restore_failed')
          THEN 'already_evicted'
        WHEN json_extract(p, '$.settledOverride') = 'active' THEN 'override_active'
        WHEN settled_at IS NULL THEN 'not_settled'
        WHEN json_extract(p, '$.pinnedAt') IS NOT NULL THEN 'pinned'
        WHEN json_extract(p, '$.autoSettleDisabledAt') IS NOT NULL THEN 'preserved'
        WHEN json_extract(p, '$.snoozedUntil') > ${cutoffs.now} THEN 'snoozed'
        WHEN json_extract(p, '$.guestShare') IS NOT NULL THEN 'guest_shared'
        WHEN json_extract(p, '$.limitRecovery.autoResume') = 1 THEN 'limit_recovery'
        WHEN json_extract(p, '$.handoff.state') IN ('pending', 'departing') THEN 'handoff_pending'
        WHEN EXISTS (
          SELECT 1 FROM json_each(p, '$.pullRequests') AS link
          WHERE json_extract(link.value, '$.watch') IS NOT NULL
        ) THEN 'pr_watched'
        WHEN EXISTS (
          SELECT 1 FROM scheduled_tasks AS task
          WHERE task.enabled = 1
            AND thread.thread_id IN (task.thread_id, task.pending_outcome_thread_id)
        ) THEN 'scheduled_task'
        WHEN EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS item
          WHERE item.thread_id = thread.thread_id
            AND item.status IN ('pending', 'running', 'waiting')
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_nodes AS node
          WHERE node.thread_id = thread.thread_id
            AND node.status IN ('pending', 'starting', 'running', 'waiting')
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS run
          WHERE run.thread_id = thread.thread_id
            AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
          WHERE request.thread_id = thread.thread_id AND request.status = 'pending'
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_threads AS provider
          WHERE provider.thread_id = thread.thread_id
            AND CASE WHEN json_valid(payload_json)
              THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0 ELSE 0 END
        ) THEN 'active_work'
        WHEN EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = thread.thread_id AND effect.status IN ('pending', 'running')
        ) THEN 'pending_effect'
        WHEN EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
          WHERE task.child_thread_id = thread.thread_id
            AND (
              task.status IN ('idle', 'pending', 'running', 'waiting')
              OR task.completion_delivery_state = 'claimed'
            )
            AND parent.deleted_at IS NULL
        ) THEN 'live_parent_task'
        WHEN thread.thread_id IN (SELECT thread_id FROM shown WHERE thread_id IS NOT NULL)
          THEN 'shown_by_fork'
        WHEN NOT is_child AND ${cutoffs.topLevelSettledBefore} IS NULL THEN 'top_level_off'
        WHEN settled_at >= CASE WHEN is_child
          THEN ${cutoffs.childSettledBefore} ELSE ${cutoffs.topLevelSettledBefore} END
          THEN 'too_recent'
        WHEN thread.updated_at >= ${cutoffs.unchangedSince} THEN 'quiet_window'
      END AS reason
    FROM thread
    LEFT JOIN ledger ON ledger.thread_id = thread.thread_id
    ORDER BY is_child DESC, settled_at ASC, thread.thread_id ASC
  `;
}, NodeSqliteClient.readOnly);

const readChildren = Effect.fn("ThreadBodyEviction.readChildren")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const edges = yield* sql<{ readonly parent: string; readonly child: ThreadId }>`
    SELECT thread_id AS parent, child_thread_id AS child
    FROM orchestration_v2_projection_subagents
    WHERE child_thread_id IS NOT NULL
    UNION
    SELECT parent, child FROM (
      SELECT CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.parentThreadId') END AS parent,
        thread_id AS child
      FROM orchestration_v2_projection_threads
    )
    WHERE parent IS NOT NULL
  `;
  return Map.groupBy(edges, (edge) => edge.parent);
}, NodeSqliteClient.readOnly);

/**
 * The sizes each of a thread's items would have before and after eviction, a page at a time.
 * Whether an item can become a stub depends on its content, so the payload itself has to be read.
 */
const makeStubSizes = Effect.fn("ThreadBodyEviction.makeStubSizes")(function* (evictedAt: string) {
  const sql = yield* SqlClient.SqlClient;
  const marker = {
    exportSha256: PLACEHOLDER_DIGEST,
    exportRevision: PLACEHOLDER_DIGEST,
    evictedAt,
  };

  // Untraced: it runs for every page of every thread inside the caller's span.
  const readPage = Effect.fnUntraced(function* (itemIds: ReadonlyArray<string>) {
    const rows = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id IN ${sql.in(itemIds)}
    `;
    return rows.flatMap(({ payload_json: stored }) => {
      const stub = Option.flatMap(parsePayload(stored), (payload) =>
        makeEvictedTurnItemStub(payload, marker),
      );
      if (Option.isNone(stub)) return [];
      const payloadBytes = Buffer.byteLength(stored, "utf8");
      return [{ payloadBytes, stubBytes: Buffer.byteLength(JSON.stringify(stub.value), "utf8") }];
    });
  }, NodeSqliteClient.readOnly);

  // Untraced for the same reason. The filters only skip rows that can never become a stub.
  const readItemIds = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<{ readonly turn_item_id: string }>`
      SELECT turn_item_id FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
        AND type IN ('command_execution', 'dynamic_tool', 'reasoning')
        AND status IN ('completed', 'failed', 'cancelled', 'interrupted')
        AND octet_length(payload_json) >= 1024
    `;
    return rows.map((row) => row.turn_item_id);
  }, NodeSqliteClient.readOnly);

  const hasAny = Effect.fnUntraced(function* (threadId: ThreadId) {
    const itemIds = yield* readItemIds(threadId);
    for (let start = 0; start < itemIds.length; start += PAYLOAD_PAGE_ITEMS) {
      const page = yield* readPage(itemIds.slice(start, start + PAYLOAD_PAGE_ITEMS));
      if (page.length > 0) return true;
    }
    return false;
  });

  const total = Effect.fnUntraced(function* (threadId: ThreadId) {
    const itemIds = yield* readItemIds(threadId);
    const sum = { items: 0, payloadBytes: 0, estStubBytes: 0 };
    for (let start = 0; start < itemIds.length; start += PAYLOAD_PAGE_ITEMS) {
      const page = yield* readPage(itemIds.slice(start, start + PAYLOAD_PAGE_ITEMS));
      for (const { payloadBytes, stubBytes } of page) {
        sum.items += 1;
        sum.payloadBytes += payloadBytes;
        sum.estStubBytes += stubBytes;
      }
    }
    return sum;
  });

  return { hasAny, total };
});
type StubSizes = Effect.Success<ReturnType<typeof makeStubSizes>>;

/**
 * Splits every thread that is not deleted into those whose bodies may be evicted and those that
 * keep them. Leaves come first: a parent waits until no descendant has a body left to evict.
 */
const planEviction = Effect.fn("ThreadBodyEviction.planCandidates")(function* (
  cutoffs: EvictionCutoffs,
  ledger: Ledger,
  stubs: StubSizes,
  isViewed: (threadId: ThreadId) => boolean,
) {
  const rows = yield* classifyThreads(cutoffs, ledger);
  const children = yield* readChildren();
  const byId = new Map(rows.map((row) => [row.thread_id, row]));
  const evictable = new Map<ThreadId, boolean>();
  const hasBodies = Effect.fnUntraced(function* (threadId: ThreadId) {
    const known = evictable.get(threadId);
    if (known !== undefined) return known;
    const found = yield* stubs.hasAny(threadId);
    evictable.set(threadId, found);
    return found;
  });

  const waitsForDescendant = Effect.fnUntraced(function* (threadId: ThreadId) {
    const seen = new Set<string>([threadId]);
    const queue: Array<string> = [threadId];
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      for (const { child } of children.get(next) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        queue.push(child);
        const row = byId.get(child);
        // A deleted descendant has no row here, but its own children still count.
        if (row === undefined || row.ledger_state === "evicted") continue;
        if (yield* hasBodies(child)) return true;
      }
    }
    return false;
  });

  const eligible: Array<PlannedThread> = [];
  const skipped = { ...SKIP_REASONS };
  for (const row of rows) {
    const threadId = row.thread_id;
    const reason =
      row.reason ??
      (isViewed(threadId)
        ? "viewed"
        : !(yield* hasBodies(threadId))
          ? "nothing_to_evict"
          : (yield* waitsForDescendant(threadId))
            ? "descendant_pending"
            : undefined);
    if (reason === undefined) eligible.push({ threadId, isChild: row.is_child !== 0 });
    else skipped[reason] += 1;
  }
  return { eligible, skipped } satisfies EvictionPlan;
});

/** Where the archive files the export, or none when it lies outside the archived home folder. */
const archivePathOf = Effect.fn("ThreadBodyEviction.archivePathOf")(
  function* (filePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.realPath(yield* HostProcess.HomeDirectory);
    const relative = path.relative(home, yield* fs.realPath(filePath));
    return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
      ? Option.none<string>()
      : Option.some(`home/${relative.split(path.sep).join("/")}`);
  },
  Effect.option,
  Effect.map(Option.flatten),
);

/** Proves one thread's export matches the database, and that the archive holds the same bytes. */
const verifyArchive = Effect.fn("ThreadBodyEviction.verifyArchive")(
  function* (threadId: ThreadId, stateDir: string, host: string, askArchive: AskArchive) {
    const snapshot = yield* readThreadExportSnapshot(threadId);
    if (Option.isNone(snapshot)) return "export_stale";
    const current = yield* serializeThreadExport(snapshot.value);
    if (current._tag === "Skipped") return "export_stale";
    const exported = yield* verifyThreadExport({
      stateDir,
      threadId,
      exportRevision: current.exportRevision,
    });
    const logicalPath = yield* archivePathOf(exported.filePath);
    if (Option.isNone(logicalPath)) return "archive_path_unsupported";
    const answer = yield* askArchive({
      host,
      logicalPath: logicalPath.value,
      sha256: exported.exportSha256,
    });
    if (answer.verified) return "verified";
    return answer.reason === "digest_or_file_missing" ? "not_archived" : "archive_unavailable";
  },
  Effect.catchTags({
    SessionRecallError: () => Effect.succeed("archive_unavailable" as const),
    ThreadExportReadError: ({ reason }) =>
      Effect.succeed(
        reason === "missing"
          ? ("export_missing" as const)
          : reason === "revision_mismatch"
            ? ("export_stale" as const)
            : ("export_unreadable" as const),
      ),
    ThreadExportFormatError: () => Effect.succeed("export_unreadable" as const),
    ThreadExportStoredJsonError: () => Effect.succeed("export_unreadable" as const),
  }),
);

const verifyBatch = Effect.fn("ThreadBodyEviction.verifyBatch")(function* (
  batch: ReadonlyArray<PlannedThread>,
  stateDir: string,
  archiveHost: string | undefined,
  askArchive: AskArchive,
) {
  const host = archiveHost ?? (yield* HostProcess.Hostname).toLowerCase();
  const failed = { ...VERIFY_FAILURES };
  let checked = 0;
  let verified = 0;
  for (const { threadId } of batch.slice(0, MAX_VERIFIED_THREADS)) {
    const outcome = yield* verifyArchive(threadId, stateDir, host, askArchive);
    checked += 1;
    if (outcome === "verified") verified += 1;
    else failed[outcome] += 1;
    // It will not answer for the next thread either.
    if (outcome === "archive_unavailable") break;
  }
  return { checked, verified, failed, unchecked: batch.length - checked };
});

export interface HistoryEvictionReportInput {
  readonly settings: HistoryEvictionSettings;
  /** The server's own state folder, which holds the thread exports. */
  readonly stateDir: string;
  /** Only the running server knows who has a thread open. */
  readonly isViewed?: (threadId: ThreadId) => boolean;
  /** Given, the report also checks the threads it would evict first against the archive. */
  readonly askArchive?: AskArchive | undefined;
}

/** What evicting thread bodies would do now. It only reads, so it is safe on a live database. */
export const makeHistoryEvictionReport = Effect.fn("ThreadBodyEviction.report")(function* ({
  settings,
  stateDir,
  isViewed = () => false,
  askArchive,
}: HistoryEvictionReportInput) {
  const now = yield* DateTime.now;
  const generatedAt = DateTime.formatIso(now);
  const daysAgo = (days: number) => DateTime.formatIso(DateTime.subtract(now, { days }));
  const cutoffs: EvictionCutoffs = {
    now: generatedAt,
    childSettledBefore: daysAgo(settings.childAfterDays),
    topLevelSettledBefore:
      settings.topLevelAfterDays === null ? null : daysAgo(settings.topLevelAfterDays),
    unchangedSince: DateTime.formatIso(DateTime.subtract(now, { hours: settings.quietHours })),
  };
  const ledger = yield* readLedger();
  const stubs = yield* makeStubSizes(generatedAt);
  const plan = yield* planEviction(cutoffs, ledger, stubs, isViewed);

  const { evicting, evicted, restoring, restoreFailed } = ledger.counts;
  const room =
    settings.maxThreads === null
      ? plan.eligible.length
      : Math.max(0, settings.maxThreads - evicting - evicted - restoring - restoreFailed);
  const batch = plan.eligible.slice(0, room);
  const cohort = Effect.fnUntraced(function* (name: "children" | "top_level") {
    const mine = (thread: PlannedThread) => thread.isChild === (name === "children");
    const threads = batch.filter(mine);
    const sizes = yield* Effect.forEach(threads, ({ threadId }) => stubs.total(threadId));
    const sum = (key: keyof (typeof sizes)[number]) =>
      sizes.reduce((total, size) => total + size[key], 0);
    return {
      cohort: name,
      eligibleThreads: plan.eligible.filter(mine).length,
      threads: threads.length,
      items: sum("items"),
      payloadBytes: sum("payloadBytes"),
      estStubBytes: sum("estStubBytes"),
      reclaimableBytes: sum("payloadBytes") - sum("estStubBytes"),
    };
  });
  const cohorts = [yield* cohort("children"), yield* cohort("top_level")];

  return {
    mode: settings.mode,
    generatedAt,
    cutoffs: {
      childSettledBefore: cutoffs.childSettledBefore,
      topLevelSettledBefore: cutoffs.topLevelSettledBefore,
      unchangedSince: cutoffs.unchangedSince,
    },
    maxThreads: settings.maxThreads,
    cohorts,
    skipped: plan.skipped,
    ledger: ledger.counts,
    storage: yield* readStorage.pipe(NodeSqliteClient.readOnly),
    verification:
      askArchive === undefined
        ? null
        : yield* verifyBatch(batch, stateDir, settings.archiveHost, askArchive),
  } satisfies HistoryEvictionReport;
});
