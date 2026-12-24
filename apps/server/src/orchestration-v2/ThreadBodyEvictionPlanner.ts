import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HistoryEvictionReport,
  HistoryEvictionSettings,
  HistoryEvictionSkipReason,
  HistoryEvictionVerifyFailure,
} from "@t3tools/contracts/historyOffload";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type * as SessionRecall from "../mcp/SessionRecallService.ts";
import { readStorage } from "../persistence/DatabaseMaintenance.ts";
import { threadsShownByLiveForks } from "./ProjectionMaintenance.ts";
import { LEDGER_STATES_WITH_STUBS, makeEvictedTurnItemStub } from "./ThreadBodyStub.ts";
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
  override_active: 0,
  not_settled: 0,
  limit_recovery: 0,
  handoff_pending: 0,
  pr_watched: 0,
  scheduled_task: 0,
  active_work: 0,
  pending_effect: 0,
  live_parent_task: 0,
  quiet_window: 0,
  already_evicted: 0,
  pinned: 0,
  preserved: 0,
  snoozed: 0,
  guest_shared: 0,
  shown_by_fork: 0,
  top_level_off: 0,
  too_recent: 0,
  viewed: 0,
  nothing_to_evict: 0,
  descendant_pending: 0,
} satisfies Record<HistoryEvictionSkipReason, number>;

/** Rules that keep a settled, quiet thread's bodies. Any other rule means it may still change. */
const AT_REST_REASONS: ReadonlySet<HistoryEvictionSkipReason> = new Set([
  "already_evicted",
  "pinned",
  "preserved",
  "snoozed",
  "guest_shared",
  "shown_by_fork",
  "top_level_off",
  "too_recent",
]);

const VERIFY_FAILURES = {
  export_missing: 0,
  export_stale: 0,
  export_unreadable: 0,
  archive_path_unsupported: 0,
  not_archived: 0,
  archive_unavailable: 0,
  invalid_request: 0,
} satisfies Record<HistoryEvictionVerifyFailure, number>;

const parsePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

type AskArchive = SessionRecall.SessionRecallService["Service"]["verify"];

export interface EvictionCutoffs {
  readonly now: string;
  readonly childSettledBefore: string;
  readonly topLevelSettledBefore: string | null;
  readonly unchangedSince: string;
}

/** The cutoffs a pass at `now` compares a thread against under `settings`. */
export const evictionCutoffs = (
  now: DateTime.Utc,
  settings: Pick<HistoryEvictionSettings, "childAfterDays" | "topLevelAfterDays" | "quietHours">,
): EvictionCutoffs => {
  const daysAgo = (days: number) => DateTime.formatIso(DateTime.subtract(now, { days }));
  return {
    now: DateTime.formatIso(now),
    childSettledBefore: daysAgo(settings.childAfterDays),
    topLevelSettledBefore:
      settings.topLevelAfterDays === null ? null : daysAgo(settings.topLevelAfterDays),
    unchangedSince: DateTime.formatIso(DateTime.subtract(now, { hours: settings.quietHours })),
  };
};

interface ThreadRow {
  readonly thread_id: ThreadId;
  readonly is_child: number;
  readonly ledger_state: string | null;
  readonly reason: HistoryEvictionSkipReason | null;
}

export interface PlannedThread {
  readonly threadId: ThreadId;
  readonly isChild: boolean;
}

interface EvictionPlan {
  /** The threads to evict next, in order. */
  readonly batch: ReadonlyArray<PlannedThread>;
  /** Threads that pass every rule in the query, left unread because the batch was full. */
  readonly unread: ReadonlyArray<PlannedThread>;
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

/**
 * Every thread that is not deleted, with the first thread-level rule that keeps its bodies. The
 * rules about activity come first, so that no other rule hides from a parent that this is active.
 */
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
        WHEN json_extract(p, '$.settledOverride') = 'active' THEN 'override_active'
        WHEN settled_at IS NULL THEN 'not_settled'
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
              OR task.completion_delivery_state IN ('pending', 'claimed')
            )
            AND parent.deleted_at IS NULL
        ) THEN 'live_parent_task'
        WHEN thread.updated_at >= ${cutoffs.unchangedSince} THEN 'quiet_window'
        WHEN ledger.state IN ${sql.in(LEDGER_STATES_WITH_STUBS)} THEN 'already_evicted'
        WHEN json_extract(p, '$.pinnedAt') IS NOT NULL THEN 'pinned'
        WHEN json_extract(p, '$.autoSettleDisabledAt') IS NOT NULL THEN 'preserved'
        WHEN json_extract(p, '$.snoozedUntil') > ${cutoffs.now} THEN 'snoozed'
        WHEN json_extract(p, '$.guestShare') IS NOT NULL THEN 'guest_shared'
        WHEN thread.thread_id IN (SELECT thread_id FROM shown WHERE thread_id IS NOT NULL)
          THEN 'shown_by_fork'
        WHEN NOT is_child AND ${cutoffs.topLevelSettledBefore} IS NULL THEN 'top_level_off'
        WHEN settled_at >= CASE WHEN is_child
          THEN ${cutoffs.childSettledBefore} ELSE ${cutoffs.topLevelSettledBefore} END
          THEN 'too_recent'
      END AS reason
    FROM thread
    LEFT JOIN ledger ON ledger.thread_id = thread.thread_id
    ORDER BY is_child DESC, settled_at ASC, thread.thread_id ASC
  `;
}, NodeSqliteClient.readOnly);

interface ChildEdge {
  readonly parent: string;
  /** Null for a task that ran in another environment, whose thread this server cannot see. */
  readonly child: ThreadId | null;
  readonly deleted: number;
}

const readChildren = Effect.fn("ThreadBodyEviction.readChildren")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const edges = yield* sql<ChildEdge>`
    SELECT edge.parent, edge.child, thread.deleted_at IS NOT NULL AS deleted
    FROM (
      SELECT thread_id AS parent, child_thread_id AS child
      FROM orchestration_v2_projection_subagents
      WHERE child_thread_id IS NOT NULL
        OR CASE WHEN json_valid(payload_json)
          THEN json_type(payload_json, '$.remoteChild') = 'object' END
      UNION
      SELECT CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.parentThreadId') END AS parent,
        thread_id AS child
      FROM orchestration_v2_projection_threads
    ) AS edge
    LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = edge.child
    WHERE edge.parent IS NOT NULL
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

const makeDescendantWaiter = (
  rows: ReadonlyArray<ThreadRow>,
  children: ReadonlyMap<string, ReadonlyArray<ChildEdge>>,
  stubs: StubSizes,
) => {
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
      for (const { child, deleted } of children.get(next) ?? []) {
        if (child === null) return true;
        if (seen.has(child)) continue;
        seen.add(child);
        queue.push(child);
        // A deleted descendant has no bodies to wait for, but its own children still count.
        if (deleted !== 0) continue;
        const row = byId.get(child);
        if (row === undefined) return true;
        if (row.reason !== null && !AT_REST_REASONS.has(row.reason)) return true;
        if (row.ledger_state === "evicted") continue;
        // Bodies may be on their way in or out.
        if (row.reason === "already_evicted") return true;
        if (yield* hasBodies(child)) return true;
      }
    }
    return false;
  });
  return { waitsForDescendant, hasBodies };
};

/**
 * Picks up to `room` threads whose bodies may be evicted, and counts why others keep theirs. It
 * reads no more bodies once the batch is full. Leaves come first: a parent waits until every
 * descendant is known to be at rest with no body left to evict.
 */
const planEviction = Effect.fn("ThreadBodyEviction.planCandidates")(function* (
  cutoffs: EvictionCutoffs,
  ledger: Ledger,
  stubs: StubSizes,
  isViewed: (threadId: ThreadId) => boolean,
  room: number,
  exclude?: ReadonlySet<ThreadId>,
) {
  const rows = yield* classifyThreads(cutoffs, ledger);
  const children = yield* readChildren();
  const { waitsForDescendant, hasBodies } = makeDescendantWaiter(rows, children, stubs);

  const batch: Array<PlannedThread> = [];
  const unread: Array<PlannedThread> = [];
  const skipped = { ...SKIP_REASONS };
  for (const row of rows) {
    const thread = { threadId: row.thread_id, isChild: row.is_child !== 0 };
    if (row.reason !== null) skipped[row.reason] += 1;
    else if (exclude?.has(row.thread_id) === true) continue;
    else if (batch.length >= room) unread.push(thread);
    else if (isViewed(thread.threadId)) skipped.viewed += 1;
    else if (!(yield* hasBodies(thread.threadId))) skipped.nothing_to_evict += 1;
    else if (yield* waitsForDescendant(thread.threadId)) skipped.descendant_pending += 1;
    else batch.push(thread);
  }
  return { batch, unread, skipped } satisfies EvictionPlan;
});

interface ScopedThreadRow {
  readonly thread_id: ThreadId | null;
  readonly is_target: number;
  readonly remote: number;
  readonly deleted: number;
  readonly thread_exists: number;
  readonly ledger_state: string | null;
  readonly reason: HistoryEvictionSkipReason | null;
}

/**
 * Re-checks one thread's rules on the current connection, for a write transaction about to stub
 * its rows. The query is scoped to the thread and only walks descendants and run-fork chains
 * reachable from it (using the root and live-fork indexes); the target's own ledger row is ignored
 * so an in-progress chunked install still passes.
 */
export const isThreadEligibleForEviction = Effect.fn("ThreadBodyEviction.isThreadEligible")(
  function* ({
    threadId,
    cutoffs,
    isViewed = () => false,
  }: {
    readonly threadId: ThreadId;
    readonly cutoffs: EvictionCutoffs;
    readonly isViewed?: (threadId: ThreadId) => boolean;
  }): Effect.fn.Return<boolean, SqlError.SqlError, SqlClient.SqlClient> {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<ScopedThreadRow>`
    WITH RECURSIVE
    root(root_thread_id) AS (
      SELECT COALESCE(
        (SELECT CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.rootThreadId') END
        FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}),
        ${threadId}
      )
    ),
    descendants(thread_id, remote) AS (
      SELECT task.child_thread_id, 0
      FROM orchestration_v2_projection_subagents AS task
      WHERE task.thread_id = ${threadId} AND task.child_thread_id IS NOT NULL
      UNION
      SELECT NULL, 1
      FROM orchestration_v2_projection_subagents AS task
      WHERE task.thread_id = ${threadId} AND task.child_thread_id IS NULL
        AND CASE WHEN json_valid(task.payload_json)
          THEN json_type(task.payload_json, '$.remoteChild') END = 'object'
      UNION
      SELECT child.thread_id, 0
      FROM orchestration_v2_projection_threads AS child
      WHERE json_valid(child.payload_json)
        AND json_extract(child.payload_json, '$.lineage.parentThreadId') = ${threadId}
        AND (
          CASE WHEN json_valid(child.payload_json)
            THEN json_extract(child.payload_json, '$.lineage.rootThreadId') END
            IN ((SELECT root_thread_id FROM root), ${threadId})
        )
      UNION
      SELECT next.child_thread_id, 0
      FROM descendants AS desc_parent
      JOIN orchestration_v2_projection_subagents AS next
        ON next.thread_id = desc_parent.thread_id
      WHERE desc_parent.remote = 0 AND next.child_thread_id IS NOT NULL
      UNION
      SELECT NULL, 1
      FROM descendants AS desc_parent
      JOIN orchestration_v2_projection_subagents AS next
        ON next.thread_id = desc_parent.thread_id
      WHERE desc_parent.remote = 0 AND next.child_thread_id IS NULL
        AND CASE WHEN json_valid(next.payload_json)
          THEN json_type(next.payload_json, '$.remoteChild') END = 'object'
      UNION
      SELECT child.thread_id, 0
      FROM descendants AS desc_parent
      JOIN orchestration_v2_projection_threads AS child
        ON json_valid(child.payload_json)
        AND json_extract(child.payload_json, '$.lineage.parentThreadId') = desc_parent.thread_id
      WHERE desc_parent.remote = 0
        AND (
          CASE WHEN json_valid(child.payload_json)
            THEN json_extract(child.payload_json, '$.lineage.rootThreadId') END
            IN ((SELECT root_thread_id FROM root), desc_parent.thread_id)
        )
    ),
    scope_ids(thread_id) AS (
      SELECT ${threadId}
      UNION
      SELECT descendant.thread_id
      FROM descendants AS descendant
      WHERE descendant.thread_id IS NOT NULL AND descendant.thread_id <> ${threadId}
    ),
    fork_chain(origin_thread_id, thread_id, root_thread_id) AS (
      SELECT
        scope_id.thread_id,
        scope_id.thread_id,
        COALESCE((
          SELECT CASE WHEN json_valid(thread.payload_json)
            THEN json_extract(thread.payload_json, '$.lineage.rootThreadId') END
          FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = scope_id.thread_id
        ), scope_id.thread_id)
      FROM scope_ids AS scope_id
      UNION
      SELECT
        chain.origin_thread_id,
        fork.thread_id,
        COALESCE(CASE WHEN json_valid(fork.payload_json)
          THEN json_extract(fork.payload_json, '$.lineage.rootThreadId') END,
          fork.thread_id)
      FROM fork_chain AS chain
      JOIN orchestration_v2_projection_threads AS fork
        ON (CASE WHEN json_valid(fork.payload_json)
            THEN json_extract(fork.payload_json, '$.lineage.rootThreadId') END)
            = chain.root_thread_id
        AND (CASE WHEN json_valid(fork.payload_json)
            THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END)
            = chain.thread_id
      WHERE (CASE WHEN json_valid(fork.payload_json)
          THEN json_extract(fork.payload_json, '$.forkedFrom.type') END) = 'run'
      UNION
      SELECT
        chain.origin_thread_id,
        fork.thread_id,
        COALESCE(CASE WHEN json_valid(fork.payload_json)
          THEN json_extract(fork.payload_json, '$.lineage.rootThreadId') END,
          fork.thread_id)
      FROM fork_chain AS chain
      JOIN orchestration_v2_projection_threads AS fork
        ON fork.deleted_at IS NULL
        AND (CASE WHEN json_valid(fork.payload_json)
          THEN json_extract(fork.payload_json, '$.forkedFrom.type') END) = 'run'
        AND (CASE WHEN json_valid(fork.payload_json)
          THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END)
          = chain.thread_id
    ),
    thread_scope(thread_id, updated_at, p, is_target, remote, deleted, thread_exists) AS (
      SELECT target.thread_id, target.updated_at, target.p, 1, 0, 0, 1
      FROM (
        SELECT thread_id, updated_at,
          CASE WHEN json_valid(payload_json) THEN payload_json END AS p
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId} AND deleted_at IS NULL
      ) AS target
      UNION ALL
      SELECT
        descendant.thread_id,
        thread.updated_at,
        CASE WHEN json_valid(thread.payload_json) THEN thread.payload_json END,
        0,
        descendant.remote,
        CASE WHEN thread.thread_id IS NULL THEN 0 ELSE (thread.deleted_at IS NOT NULL) END,
        CASE WHEN thread.thread_id IS NULL THEN 0 ELSE 1 END
      FROM descendants AS descendant
      LEFT JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = descendant.thread_id
      WHERE descendant.thread_id IS NULL OR descendant.thread_id <> ${threadId}
    )
    SELECT
      scope.thread_id, scope.is_target, scope.remote, scope.deleted, scope.thread_exists,
      scope.effective_state AS ledger_state,
      CASE
        WHEN scope.p IS NULL THEN 'unreadable'
        WHEN json_extract(scope.p, '$.settledOverride') = 'active' THEN 'override_active'
        WHEN scope.settled_at IS NULL THEN 'not_settled'
        WHEN json_extract(scope.p, '$.limitRecovery.autoResume') = 1 THEN 'limit_recovery'
        WHEN json_extract(scope.p, '$.handoff.state') IN ('pending', 'departing')
          THEN 'handoff_pending'
        WHEN EXISTS (
          SELECT 1 FROM json_each(scope.p, '$.pullRequests') AS link
          WHERE json_extract(link.value, '$.watch') IS NOT NULL
        ) THEN 'pr_watched'
        WHEN EXISTS (
          SELECT 1 FROM scheduled_tasks AS scheduled_task
          WHERE scheduled_task.enabled = 1
            AND scope.thread_id IN (
              scheduled_task.thread_id,
              scheduled_task.pending_outcome_thread_id
            )
        ) THEN 'scheduled_task'
        WHEN EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS item
          WHERE item.thread_id = scope.thread_id
            AND item.status IN ('pending', 'running', 'waiting')
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_nodes AS node
          WHERE node.thread_id = scope.thread_id
            AND node.status IN ('pending', 'starting', 'running', 'waiting')
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS run
          WHERE run.thread_id = scope.thread_id
            AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
          WHERE request.thread_id = scope.thread_id AND request.status = 'pending'
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_threads AS provider
          WHERE provider.thread_id = scope.thread_id
            AND CASE WHEN json_valid(provider.payload_json)
              THEN json_array_length(provider.payload_json, '$.pendingBackgroundTasks') > 0
              ELSE 0 END
        ) THEN 'active_work'
        WHEN EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = scope.thread_id
            AND effect.status IN ('pending', 'running')
        ) THEN 'pending_effect'
        WHEN EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          JOIN orchestration_v2_projection_threads AS parent
            ON parent.thread_id = task.thread_id
          WHERE task.child_thread_id = scope.thread_id
            AND (
              task.status IN ('idle', 'pending', 'running', 'waiting')
              OR task.completion_delivery_state IN ('pending', 'claimed')
            )
            AND parent.deleted_at IS NULL
        ) THEN 'live_parent_task'
        WHEN scope.updated_at >= ${cutoffs.unchangedSince} THEN 'quiet_window'
        WHEN scope.effective_state IN ${sql.in(LEDGER_STATES_WITH_STUBS)}
          THEN 'already_evicted'
        WHEN json_extract(scope.p, '$.pinnedAt') IS NOT NULL THEN 'pinned'
        WHEN json_extract(scope.p, '$.autoSettleDisabledAt') IS NOT NULL THEN 'preserved'
        WHEN json_extract(scope.p, '$.snoozedUntil') > ${cutoffs.now} THEN 'snoozed'
        WHEN json_extract(scope.p, '$.guestShare') IS NOT NULL THEN 'guest_shared'
        WHEN EXISTS (
          SELECT 1
          FROM fork_chain AS chain
          JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = chain.thread_id
          WHERE chain.origin_thread_id = scope.thread_id
            AND chain.thread_id <> scope.thread_id
            AND fork.deleted_at IS NULL
            AND (CASE WHEN json_valid(fork.payload_json)
              THEN json_extract(fork.payload_json, '$.forkedFrom.type') END) = 'run'
        ) OR EXISTS (
          SELECT 1
          FROM fork_chain AS chain
          JOIN orchestration_v2_projection_context_transfers AS transfer
            ON transfer.source_thread_id = chain.thread_id
          JOIN orchestration_v2_projection_threads AS target
            ON target.thread_id = transfer.target_thread_id
          WHERE chain.origin_thread_id = scope.thread_id
            AND transfer.type = 'merge_back'
            AND transfer.status = 'pending'
            AND target.deleted_at IS NULL
        ) THEN 'shown_by_fork'
        WHEN scope.is_child = 0 AND ${cutoffs.topLevelSettledBefore} IS NULL THEN 'top_level_off'
        WHEN scope.settled_at >= CASE WHEN scope.is_child = 1
          THEN ${cutoffs.childSettledBefore} ELSE ${cutoffs.topLevelSettledBefore} END
          THEN 'too_recent'
      END AS reason
    FROM (
      SELECT
        base.thread_id, base.is_target, base.remote, base.deleted, base.thread_exists,
        base.p, base.updated_at, base.is_child, base.settled_at,
        CASE WHEN base.is_target = 1 THEN NULL ELSE ledger.state END AS effective_state
      FROM (
        SELECT
          scope.*,
          CASE WHEN scope.p IS NOT NULL AND (
            json_extract(scope.p, '$.lineage.relationshipToParent') = 'subagent'
            OR json_type(scope.p, '$.delegatedFrom') = 'object'
          ) THEN 1 ELSE 0 END AS is_child,
          CASE WHEN scope.p IS NOT NULL
            THEN json_extract(scope.p, '$.settledAt') END AS settled_at
        FROM thread_scope AS scope
      ) AS base
      LEFT JOIN orchestration_v2_body_archive AS ledger
        ON ledger.thread_id = base.thread_id
    ) AS scope
  `.pipe(NodeSqliteClient.readOnly);
    const target = rows.find((row) => row.is_target === 1);
    if (target === undefined || target.reason !== null || isViewed(threadId)) return false;
    let stubs: StubSizes | undefined;
    for (const row of rows) {
      if (row.is_target === 1) continue;
      if (row.remote !== 0 || row.thread_exists === 0 || row.thread_id === null) return false;
      if (row.deleted !== 0) continue;
      if (row.reason !== null && !AT_REST_REASONS.has(row.reason)) return false;
      if (row.ledger_state === "evicted") continue;
      // Bodies may be on their way in or out.
      if (row.reason === "already_evicted") return false;
      stubs ??= yield* makeStubSizes(cutoffs.now);
      if (yield* stubs.hasAny(row.thread_id)) return false;
    }
    return true;
  },
);

export interface NextEvictionCandidate {
  /** The next thread to evict, or null when none is eligible or the canary cap is full. */
  readonly candidate: PlannedThread | null;
  readonly capReached: boolean;
}

/** One candidate for the background writer, honouring the canary cap and child-first order. */
export const selectNextEvictionCandidate = Effect.fn("ThreadBodyEviction.nextCandidate")(
  function* ({
    settings,
    isViewed = () => false,
    exclude,
  }: {
    readonly settings: HistoryEvictionSettings;
    readonly isViewed?: (threadId: ThreadId) => boolean;
    readonly exclude?: ReadonlySet<ThreadId>;
  }): Effect.fn.Return<NextEvictionCandidate, SqlError.SqlError, SqlClient.SqlClient> {
    const now = yield* DateTime.now;
    const cutoffs = evictionCutoffs(now, settings);
    const ledger = yield* readLedger();
    const used =
      ledger.counts.evicting +
      ledger.counts.evicted +
      ledger.counts.aborted +
      ledger.counts.restoring +
      ledger.counts.restoreFailed;
    const room =
      settings.maxThreads === null ? Number.POSITIVE_INFINITY : settings.maxThreads - used;
    if (room <= 0) return { candidate: null, capReached: true };
    const stubs = yield* makeStubSizes(cutoffs.now);
    const { batch } = yield* planEviction(cutoffs, ledger, stubs, isViewed, 1, exclude);
    return { candidate: batch[0] ?? null, capReached: false };
  },
);

/** Where the archive files the export, or none when it lies outside the archived home folder. */
export const archivePathOf = Effect.fn("ThreadBodyEviction.archivePathOf")(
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
    if (answer.reason === "digest_or_file_missing") return "not_archived";
    return answer.reason === "invalid_request" ? "invalid_request" : "archive_unavailable";
  },
  Effect.catchTags({
    SessionRecallError: ({ code }) =>
      Effect.succeed(
        code === "invalid_request"
          ? ("invalid_request" as const)
          : ("archive_unavailable" as const),
      ),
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
    // Neither an outage nor a request it refuses will go better for the next thread.
    if (outcome === "archive_unavailable" || outcome === "invalid_request") break;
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
  const cutoffs = evictionCutoffs(now, settings);
  const ledger = yield* readLedger();
  const stubs = yield* makeStubSizes(generatedAt);
  const { evicting, evicted, aborted, restoring, restoreFailed } = ledger.counts;
  const room =
    settings.maxThreads === null
      ? Number.POSITIVE_INFINITY
      : settings.maxThreads - evicting - evicted - aborted - restoring - restoreFailed;
  const { batch, unread, skipped } = yield* planEviction(cutoffs, ledger, stubs, isViewed, room);
  const cohort = Effect.fnUntraced(function* (name: "children" | "top_level") {
    const mine = (thread: PlannedThread) => thread.isChild === (name === "children");
    const threads = batch.filter(mine);
    const sizes = yield* Effect.forEach(threads, ({ threadId }) => stubs.total(threadId));
    const sum = (key: keyof (typeof sizes)[number]) =>
      sizes.reduce((total, size) => total + size[key], 0);
    return {
      cohort: name,
      threads: threads.length,
      unreadThreads: unread.filter(mine).length,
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
    skipped,
    ledger: ledger.counts,
    storage: yield* readStorage.pipe(NodeSqliteClient.readOnly),
    verification:
      askArchive === undefined
        ? null
        : yield* verifyBatch(batch, stateDir, settings.archiveHost, askArchive),
  } satisfies HistoryEvictionReport;
});
