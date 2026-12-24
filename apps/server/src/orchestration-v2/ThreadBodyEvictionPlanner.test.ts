import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  HistoryEvictionSettings,
  HistoryEvictionSkipReason,
  HistoryEvictionVerifyFailure,
} from "@t3tools/contracts/historyOffload";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import {
  makeDynamicToolItem,
  makePersistenceLayers,
  makeThread,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as SessionRecall from "../mcp/SessionRecallService.ts";
import * as EventSink from "./EventSink.ts";
import {
  evictionCutoffs,
  isThreadEligibleForEviction,
  makeHistoryEvictionReport,
} from "./ThreadBodyEvictionPlanner.ts";
import { makeEvictedTurnItemStub } from "./ThreadBodyStub.ts";
import { serializeThreadExport, THREAD_EXPORT_DIRECTORY } from "./ThreadExportFormat.ts";
import { readThreadExportSnapshot } from "./ThreadExportSnapshot.ts";
import { writeThreadExport } from "./ThreadExportWriter.ts";

const NOW = DateTime.makeUnsafe("2026-06-30T12:00:00.000Z");
const ago = (amount: { readonly days?: number; readonly hours?: number }) =>
  DateTime.subtract(NOW, amount);
const LONG_AGO = ago({ days: 60 });
const TARGET = ThreadId.make("thread:target");
const OTHER = ThreadId.make("thread:other");

const DEFAULTS: HistoryEvictionSettings = {
  mode: "dry_run",
  childAfterDays: 7,
  topLevelAfterDays: 30,
  quietHours: 24,
  maxThreads: 50,
};

const recallAnswer = (
  answer: Partial<SessionRecall.SessionRecallVerifyResult>,
): SessionRecall.SessionRecallVerifyResult => ({
  schema: "sess-verify.v1",
  corpus: "central",
  verified: false,
  location: null,
  firstVerifiedAt: null,
  indexedDigestMatch: false,
  reason: null,
  ...answer,
});

const layerTest = Layer.mergeAll(
  makePersistenceLayers().layerAll,
  NodeServices.layer,
  NodeCrypto.layer,
);

/** A top-level thread that settled long ago and holds one large tool result: eligible as it is. */
const seed = Effect.fnUntraced(function* (
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2AppThread> = {},
  output: unknown = "x".repeat(20_000),
) {
  yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
  const sink = yield* EventSink.EventSinkV2;
  const thread = makeThread(threadId, LONG_AGO, {
    settledOverride: "settled",
    settledAt: LONG_AGO,
    ...overrides,
  });
  const itemId = TurnItemId.make(`item:${threadId}`);
  const item = makeDynamicToolItem(threadId, itemId, thread.updatedAt, { output });
  yield* sink.write({ events: [threadCreatedEvent(`event:${threadId}`, thread)] });
  yield* sink.write({ events: [turnItemUpdatedEvent(`event:${itemId}`, item)] });
});

const childOf = (parentThreadId: ThreadId): Partial<OrchestrationV2AppThread> => ({
  lineage: { parentThreadId, relationshipToParent: "subagent", rootThreadId: parentThreadId },
});

const writeLedger = Effect.fnUntraced(function* (threadId: ThreadId, state: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_body_archive (
      thread_id, export_file_name, export_sha256, export_revision, archive_host,
      archive_logical_path, verified_at, verified_location, state, updated_at
    )
    VALUES (${threadId}, 'f', 's', 'r', 'h', 'home/f', 't', 'live', ${state}, 't')
  `;
});

const report = (
  settings: Partial<HistoryEvictionSettings> = {},
  options: { readonly isViewed?: (threadId: ThreadId) => boolean } = {},
) =>
  makeHistoryEvictionReport({
    settings: { ...DEFAULTS, ...settings },
    stateDir: "/unused",
    ...options,
  });

type Report = Effect.Success<ReturnType<typeof report>>;

/** How many threads are eligible, and the rules that kept the rest. */
const outcome = ({ cohorts, skipped }: Report) => ({
  eligible: cohorts.reduce((sum, cohort) => sum + cohort.threads, 0),
  skipped: Object.fromEntries(Object.entries(skipped).filter(([, count]) => count > 0)),
});

interface RuleCase {
  readonly rule: HistoryEvictionSkipReason | "eligible";
  readonly when: string;
  readonly thread?: Partial<OrchestrationV2AppThread>;
  readonly output?: unknown;
  readonly settings?: Partial<HistoryEvictionSettings>;
  readonly viewed?: boolean;
  readonly arrange?: Effect.Effect<
    unknown,
    SqlError.SqlError | Effect.Error<ReturnType<typeof seed>>,
    SqlClient.SqlClient | EventSink.EventSinkV2
  >;
  /** What happens to the other threads the case needs. */
  readonly others?: {
    readonly eligible?: number;
    readonly skipped?: Partial<Record<HistoryEvictionSkipReason, number>>;
  };
}

const run = <A, E>(
  statement: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) => Effect.flatMap(SqlClient.SqlClient, statement);

const active = { settledOverride: null, settledAt: null } as const;
const delegatedTask = (status: string, delivery: string | null) =>
  run(
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_subagents (
        subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
        updated_at, payload_json, completion_delivery_state
      )
      VALUES ('task', ${OTHER}, 'n', 'codex', ${TARGET}, 'app_owned', ${status}, 't', '{}', ${delivery})
    `,
  );
const subagentOf = (parent: ThreadId, child: string | null, payload: Record<string, unknown>) =>
  run(
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_subagents (
        subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
        updated_at, payload_json
      )
      VALUES (
        'task', ${parent}, 'n', 'codex', ${child}, 'app_owned', 'completed', 't',
        ${JSON.stringify(payload)}
      )
    `,
  );
const outboxEffect = (status: string) =>
  run(
    (sql) => sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        available_at, created_at, updated_at
      )
      VALUES ('e', 'c', ${TARGET}, 'x', '{}', ${status}, 't', 't', 't')
    `,
  );
const scheduledTask = (enabled: number, column: "thread_id" | "pending_outcome_thread_id") =>
  run(
    (sql) => sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, ${sql(column)},
        workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by,
        creation_source, created_at, updated_at, last_run_status, run_count
      )
      VALUES (
        's', 's', 'p', ${enabled}, '{}', 'p', ${TARGET}, '{}', '{}', 'r', 'i', 'user', 'web',
        't', 't', 'never', 0
      )
    `,
  );
const pullRequest = {
  provider: "github",
  repository: "acme/app",
  number: 1,
  url: "https://github.com/acme/app/pull/1",
  source: "agent",
  linkedAt: "2026-04-01T00:00:00.000Z",
  snapshot: null,
  stack: null,
};
/** Stored payload fields whose full contract shape the rule does not read. */
const patchThread = (patch: Record<string, unknown>) =>
  run(
    (sql) => sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_patch(payload_json, ${JSON.stringify(patch)})
      WHERE thread_id = ${TARGET}
    `,
  );

const deletedForkChains: ReadonlyArray<{
  readonly when: string;
  readonly arrange: NonNullable<RuleCase["arrange"]>;
}> = [
  {
    when: "a live fork shows a deleted intermediate fork's source",
    arrange: Effect.gen(function* () {
      const deletedFork = ThreadId.make("thread:deleted-intermediate-fork");
      yield* seed(deletedFork, {
        forkedFrom: { type: "run", threadId: TARGET, runId: RunId.make("run:deleted") },
        lineage: { parentThreadId: TARGET, relationshipToParent: "fork", rootThreadId: TARGET },
        deletedAt: LONG_AGO,
      });
      yield* seed(OTHER, {
        ...active,
        forkedFrom: { type: "run", threadId: deletedFork, runId: RunId.make("run:live") },
        lineage: {
          parentThreadId: deletedFork,
          relationshipToParent: "fork",
          rootThreadId: TARGET,
        },
      });
    }),
  },
  {
    when: "a pending merge-back through a deleted intermediate fork reads it",
    arrange: Effect.gen(function* () {
      const deletedFork = ThreadId.make("thread:deleted-merge-fork");
      yield* seed(deletedFork, {
        forkedFrom: { type: "run", threadId: TARGET, runId: RunId.make("run:deleted") },
        lineage: { parentThreadId: TARGET, relationshipToParent: "fork", rootThreadId: TARGET },
        deletedAt: LONG_AGO,
      });
      yield* seed(OTHER, active);
      yield* run(
        (sql) => sql`
          INSERT INTO orchestration_v2_projection_context_transfers (
            context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at,
            payload_json
          )
          VALUES ('m', ${deletedFork}, ${OTHER}, 'merge_back', 'pending', 't', '{}')
        `,
      );
    }),
  },
];

const rules: ReadonlyArray<RuleCase> = [
  { rule: "eligible", when: "it settled long ago" },
  { rule: "eligible", when: "a snooze has ended", thread: { snoozedUntil: ago({ hours: 1 }) } },
  { rule: "eligible", when: "its effects are done", arrange: outboxEffect("succeeded") },
  {
    rule: "eligible",
    when: "its scheduled task is off",
    arrange: scheduledTask(0, "thread_id"),
  },
  {
    rule: "eligible",
    when: "a pull request is linked but its watch ended",
    arrange: patchThread({ pullRequests: [{ ...pullRequest, endedWatch: { until: "merged" } }] }),
  },
  { rule: "eligible", when: "a restore finished", arrange: writeLedger(TARGET, "restored") },
  ...["evicting", "evicted", "aborted", "restoring", "restore_failed"].map((state): RuleCase => ({
    rule: "already_evicted",
    when: `its ledger row is ${state}`,
    arrange: writeLedger(TARGET, state),
  })),
  { rule: "override_active", when: "kept active", thread: { settledOverride: "active" } },
  { rule: "not_settled", when: "never settled", thread: active },
  { rule: "pinned", when: "pinned", thread: { pinnedAt: LONG_AGO } },
  { rule: "preserved", when: "auto-settle off", thread: { autoSettleDisabledAt: LONG_AGO } },
  { rule: "snoozed", when: "snoozed", thread: { snoozedUntil: DateTime.add(NOW, { days: 1 }) } },
  { rule: "guest_shared", when: "shared", arrange: patchThread({ guestShare: { id: "g" } }) },
  {
    rule: "limit_recovery",
    when: "it will resume itself",
    thread: {
      limitRecovery: {
        runId: RunId.make("run"),
        resetAt: "2026-07-01T00:00:00.000Z",
        autoResume: true,
      },
    },
  },
  ...(["pending", "departing"] as const).map((state): RuleCase => ({
    rule: "handoff_pending",
    when: `moving away (${state})`,
    thread: {
      handoff: { state, handoffId: "h", environmentId: EnvironmentId.make("env"), label: "vps" },
    },
  })),
  {
    rule: "pr_watched",
    when: "a pull request is watched",
    arrange: patchThread({
      pullRequests: [pullRequest, { ...pullRequest, number: 2, watch: { until: "merged" } }],
    }),
  },
  {
    rule: "scheduled_task",
    when: "a task posts to it",
    arrange: scheduledTask(1, "thread_id"),
  },
  {
    rule: "scheduled_task",
    when: "a task waits on its outcome",
    arrange: scheduledTask(1, "pending_outcome_thread_id"),
  },
  {
    rule: "active_work",
    when: "an item is running",
    arrange: run(
      (sql) => sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES ('live', ${TARGET}, 2, 'reasoning', 'running', 't', '{}')
      `,
    ),
  },
  {
    rule: "active_work",
    when: "a node is waiting",
    arrange: run(
      (sql) => sql`
        INSERT INTO orchestration_v2_projection_nodes (
          node_id, thread_id, root_node_id, kind, status, payload_json
        )
        VALUES ('n', ${TARGET}, 'n', 'tool_call', 'waiting', '{}')
      `,
    ),
  },
  {
    rule: "active_work",
    when: "a message is queued",
    arrange: run(
      (sql) => sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        )
        VALUES ('r', ${TARGET}, 1, 'codex', 'queued', 't', '{}')
      `,
    ),
  },
  {
    rule: "active_work",
    when: "a question is open",
    arrange: run(
      (sql) => sql`
        INSERT INTO orchestration_v2_projection_runtime_requests (
          runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
        )
        VALUES ('q', ${TARGET}, 'n', 'user_input', 'pending', 't', '{}')
      `,
    ),
  },
  {
    rule: "active_work",
    when: "a background task is running",
    arrange: run(
      (sql) => sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        )
        VALUES ('p', ${TARGET}, 'claude', 'idle', 't', '{"pendingBackgroundTasks":[{}]}')
      `,
    ),
  },
  { rule: "pending_effect", when: "an effect is queued", arrange: outboxEffect("pending") },
  {
    rule: "live_parent_task",
    when: "its parent still waits for it",
    thread: childOf(OTHER),
    arrange: Effect.andThen(seed(OTHER, active), delegatedTask("running", null)),
    others: { skipped: { not_settled: 1 } },
  },
  ...["pending", "claimed"].map((delivery): RuleCase => ({
    rule: "live_parent_task",
    when: `its result is not delivered (${delivery})`,
    thread: childOf(OTHER),
    arrange: Effect.andThen(seed(OTHER, active), delegatedTask("completed", delivery)),
    others: { skipped: { not_settled: 1 } },
  })),
  {
    rule: "shown_by_fork",
    when: "a live fork shows its history",
    arrange: seed(OTHER, {
      ...active,
      forkedFrom: { type: "run", threadId: TARGET, runId: RunId.make("run") },
    }),
    others: { skipped: { not_settled: 1 } },
  },
  ...deletedForkChains.map(({ when, arrange }): RuleCase => ({
    rule: "shown_by_fork",
    when,
    arrange,
    others: { skipped: { not_settled: 1 } },
  })),
  {
    rule: "shown_by_fork",
    when: "a merge-back still reads it",
    arrange: Effect.andThen(
      seed(OTHER, active),
      run(
        (sql) => sql`
          INSERT INTO orchestration_v2_projection_context_transfers (
            context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at,
            payload_json
          )
          VALUES ('m', ${TARGET}, ${OTHER}, 'merge_back', 'pending', 't', '{}')
        `,
      ),
    ),
    others: { skipped: { not_settled: 1 } },
  },
  { rule: "top_level_off", when: "only children", settings: { topLevelAfterDays: null } },
  {
    rule: "eligible",
    when: "only children, and it is one",
    thread: childOf(OTHER),
    settings: { topLevelAfterDays: null },
  },
  { rule: "too_recent", when: "top level, 29 days", thread: { settledAt: ago({ days: 29 }) } },
  { rule: "eligible", when: "top level, 31 days", thread: { settledAt: ago({ days: 31 }) } },
  {
    rule: "too_recent",
    when: "child, 6 days",
    thread: { ...childOf(OTHER), settledAt: ago({ days: 6 }) },
  },
  {
    rule: "eligible",
    when: "child, 8 days",
    thread: { ...childOf(OTHER), settledAt: ago({ days: 8 }) },
  },
  { rule: "quiet_window", when: "changed today", thread: { updatedAt: ago({ hours: 23 }) } },
  { rule: "viewed", when: "someone has it open", viewed: true },
  { rule: "nothing_to_evict", when: "its results are small", output: "short" },
  {
    // JSON text over the size limit, but an export could not give a lone surrogate back.
    rule: "nothing_to_evict",
    when: "its only large result cannot be restored exactly",
    output: `${"x".repeat(5000)}\ud800`,
  },
  {
    rule: "descendant_pending",
    when: "a child is not evicted yet",
    arrange: seed(OTHER, childOf(TARGET)),
    others: { eligible: 1 },
  },
  {
    rule: "descendant_pending",
    when: "a grandchild is not evicted, below a deleted child",
    arrange: Effect.gen(function* () {
      const deleted = ThreadId.make("thread:deleted-child");
      yield* seed(deleted, { ...childOf(TARGET), deletedAt: LONG_AGO });
      yield* seed(OTHER, childOf(deleted));
    }),
    others: { eligible: 1 },
  },
  {
    rule: "eligible",
    when: "its child is evicted",
    arrange: Effect.andThen(seed(OTHER, childOf(TARGET)), writeLedger(OTHER, "evicted")),
    others: { skipped: { already_evicted: 1 } },
  },
  {
    rule: "eligible",
    when: "its settled child has nothing to evict",
    arrange: seed(OTHER, childOf(TARGET), "short"),
    others: { skipped: { nothing_to_evict: 1 } },
  },
  {
    rule: "eligible",
    when: "its only child is deleted",
    arrange: seed(OTHER, { ...childOf(TARGET), deletedAt: LONG_AGO }),
  },
  {
    rule: "descendant_pending",
    when: "a child with nothing to evict is still active",
    arrange: seed(OTHER, { ...childOf(TARGET), ...active }, "short"),
    others: { skipped: { not_settled: 1 } },
  },
  {
    rule: "descendant_pending",
    when: "a child is active again, though evicted and pinned",
    arrange: Effect.andThen(
      seed(OTHER, { ...childOf(TARGET), ...active, pinnedAt: LONG_AGO }),
      writeLedger(OTHER, "evicted"),
    ),
    others: { skipped: { not_settled: 1 } },
  },
  {
    rule: "descendant_pending",
    when: "a child's restore is unfinished",
    arrange: Effect.andThen(seed(OTHER, childOf(TARGET), "short"), writeLedger(OTHER, "restoring")),
    others: { skipped: { already_evicted: 1 } },
  },
  {
    rule: "descendant_pending",
    when: "a child's thread is not in this database",
    arrange: subagentOf(TARGET, "thread:unknown", {}),
  },
  {
    rule: "descendant_pending",
    when: "a child ran in another environment",
    arrange: subagentOf(TARGET, null, { remoteChild: { environmentId: "env" } }),
  },
  {
    rule: "eligible",
    when: "a provider's own subagent has no thread",
    arrange: subagentOf(TARGET, null, {}),
  },
];

it.effect.each(rules)("$rule: $when", (rule) =>
  Effect.gen(function* () {
    yield* seed(TARGET, rule.thread, rule.output);
    if (rule.arrange !== undefined) yield* rule.arrange;
    const result = yield* report(rule.settings, {
      isViewed: (threadId) => rule.viewed === true && threadId === TARGET,
    });
    assert.deepEqual(outcome(result), {
      eligible: (rule.others?.eligible ?? 0) + (rule.rule === "eligible" ? 1 : 0),
      skipped: {
        ...rule.others?.skipped,
        ...(rule.rule === "eligible" ? {} : { [rule.rule]: 1 }),
      },
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(rules)("targeted guard matches $rule: $when", (rule) =>
  Effect.gen(function* () {
    yield* seed(TARGET, rule.thread, rule.output);
    if (rule.arrange !== undefined) yield* rule.arrange;
    const eligible = yield* isThreadEligibleForEviction({
      threadId: TARGET,
      cutoffs: evictionCutoffs(NOW, { ...DEFAULTS, ...rule.settings }),
      isViewed: (threadId) => rule.viewed === true && threadId === TARGET,
    });
    assert.equal(
      eligible,
      rule.rule === "eligible" ||
        rule.rule === "nothing_to_evict" ||
        rule.rule === "already_evicted",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(deletedForkChains)(
  "report and targeted guard agree on a deleted intermediate fork: $when",
  ({ arrange }) =>
    Effect.gen(function* () {
      yield* seed(TARGET);
      yield* arrange;
      const result = yield* report();
      assert.deepEqual(outcome(result), {
        eligible: 0,
        skipped: { shown_by_fork: 1, not_settled: 1 },
      });
      assert.isFalse(
        yield* isThreadEligibleForEviction({
          threadId: TARGET,
          cutoffs: evictionCutoffs(NOW, DEFAULTS),
        }),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "targeted guard blocks a deleted intermediate fork when the live fork is settled with no evictable body",
  () =>
    Effect.gen(function* () {
      const deletedFork = ThreadId.make("thread:deleted-intermediate-settled-fork");
      yield* seed(TARGET);
      yield* seed(deletedFork, {
        forkedFrom: { type: "run", threadId: TARGET, runId: RunId.make("run:deleted") },
        lineage: { parentThreadId: TARGET, relationshipToParent: "fork", rootThreadId: TARGET },
        deletedAt: LONG_AGO,
      });
      yield* seed(
        OTHER,
        {
          forkedFrom: { type: "run", threadId: deletedFork, runId: RunId.make("run:live") },
          lineage: {
            parentThreadId: deletedFork,
            relationshipToParent: "fork",
            rootThreadId: TARGET,
          },
        },
        "short",
      );
      const result = yield* report();
      assert.deepEqual(outcome(result), {
        eligible: 0,
        skipped: { shown_by_fork: 1, nothing_to_evict: 1 },
      });
      assert.isFalse(
        yield* isThreadEligibleForEviction({
          threadId: TARGET,
          cutoffs: evictionCutoffs(NOW, DEFAULTS),
        }),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("targeted eligibility uses indexed lookups on threads and turn items", () =>
  Effect.gen(function* () {
    yield* seed(TARGET);
    const sql = yield* SqlClient.SqlClient;
    const captured: Array<{ readonly query: string; readonly params: ReadonlyArray<unknown> }> = [];
    const capture: Statement.Transformer = (statement) => {
      const [query, params] = statement.compile();
      if (query.includes("thread_scope")) captured.push({ query, params });
      return Effect.succeed(statement);
    };
    yield* isThreadEligibleForEviction({
      threadId: TARGET,
      cutoffs: evictionCutoffs(NOW, DEFAULTS),
    }).pipe(Effect.provideService(Statement.CurrentTransformer, capture));
    const [guard] = captured;
    assert.isDefined(guard);
    if (guard === undefined) return;
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${guard.query}`,
      guard.params,
    );
    const details = plan.map(({ detail }) => detail);
    const allowedScans =
      /^SCAN (?:CONSTANT ROW|root|descendant|desc_parent|scope_id|chain|scope|scheduled_task|link VIRTUAL TABLE)(?:$|\s)/u;
    for (const detail of details) {
      assert.notMatch(detail, /^SCAN orchestration_v2_/u, detail);
      if (detail.startsWith("SCAN ")) assert.match(detail, allowedScans, detail);
    }
    for (const alias of [
      "fork",
      "child",
      "item",
      "node",
      "run",
      "request",
      "provider",
      "effect",
      "transfer",
      "thread",
      "ledger",
      "target",
      "next",
      "task",
      "parent",
    ]) {
      assert.isFalse(
        details.some((detail) => new RegExp(`^SCAN ${alias}(?:\\s|$)`, "u").test(detail)),
        JSON.stringify(details),
      );
      assert.isTrue(
        details.some((detail) => detail.startsWith(`SEARCH ${alias} USING `)),
        JSON.stringify(details),
      );
    }
    assert.isTrue(
      details.some((detail) => detail.startsWith("SEARCH fork USING INDEX ")),
      JSON.stringify(details),
    );
    assert.isTrue(
      details.some(
        (detail) =>
          detail.startsWith("SEARCH fork USING ") &&
          detail.includes("orchestration_v2_projection_threads_live_run_fork_idx"),
      ),
      JSON.stringify(details),
    );
    assert.isTrue(
      details.some(
        (detail) =>
          detail.startsWith("SEARCH fork USING ") &&
          detail.includes("orchestration_v2_projection_threads_root_thread_idx"),
      ),
      JSON.stringify(details),
    );
    assert.isTrue(
      details.some((detail) =>
        detail.includes("orchestration_v2_projection_context_transfers_pending_merge_back_idx"),
      ),
      JSON.stringify(details),
    );
    assert.isTrue(
      details.some((detail) =>
        detail.includes("orchestration_v2_projection_threads_root_thread_idx"),
      ),
      JSON.stringify(details),
    );
    assert.isTrue(
      details.some((detail) =>
        detail.includes("orchestration_v2_projection_turn_items_thread_type_idx"),
      ),
      JSON.stringify(details),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("fills the cap with children first, prices their real stubs, and reads no further", () =>
  Effect.gen(function* () {
    const child = ThreadId.make("thread:child");
    // Far older, so age alone would put it first. It has nothing to evict, but the cap is reached
    // before anything reads it to find that out.
    yield* seed(TARGET, { settledAt: ago({ days: 300 }) }, "short");
    yield* seed(child, { ...childOf(OTHER), settledAt: ago({ days: 10 }) });
    yield* seed(OTHER, { ...active });
    yield* writeLedger(OTHER, "aborted");

    const sql = yield* SqlClient.SqlClient;
    const [stored] = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE thread_id = ${child}
    `;
    const payloadJson = stored?.payload_json ?? "";
    const payloadBytes = Buffer.byteLength(payloadJson);
    const stub = makeEvictedTurnItemStub(JSON.parse(payloadJson), {
      exportSha256: "a".repeat(64),
      exportRevision: "b".repeat(64),
      evictedAt: DateTime.formatIso(NOW),
    });
    const stubBytes = Buffer.byteLength(JSON.stringify(Option.getOrThrow(stub)));

    // An unfinished eviction can hold stubs, so it takes one of the two places.
    assert.deepEqual((yield* report({ maxThreads: 2 })).cohorts, [
      {
        cohort: "children",
        threads: 1,
        unreadThreads: 0,
        items: 1,
        payloadBytes,
        estStubBytes: stubBytes,
        reclaimableBytes: payloadBytes - stubBytes,
      },
      {
        cohort: "top_level",
        threads: 0,
        unreadThreads: 1,
        items: 0,
        payloadBytes: 0,
        estStubBytes: 0,
        reclaimableBytes: 0,
      },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reports on a database from before the ledger, without adding it", () =>
  Effect.gen(function* () {
    yield* seed(TARGET);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE orchestration_v2_body_archive`;
    assert.deepEqual(outcome(yield* report()), { eligible: 1, skipped: {} });
    assert.deepEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE name = 'orchestration_v2_body_archive'`,
      [],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("counts a thread as verified only with a current export the archive holds", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-eviction-verify-" });
    const stateDir = path.join(home, ".s2code", "userdata");
    const transcriptsDir = path.join(stateDir, THREAD_EXPORT_DIRECTORY);
    yield* fs.makeDirectory(stateDir, { recursive: true });
    const names = ["archived", "unarchived", "stale", "missing"] as const;
    const ids = names.map((name) => ThreadId.make(`thread:${name}`));
    const files = new Map<string, string>();
    for (const [index, name] of names.entries()) {
      const threadId = ids[index]!;
      yield* seed(threadId, { settledAt: ago({ days: 100 - index }) });
      if (name === "missing") continue;
      const exported = yield* serializeThreadExport(
        Option.getOrThrow(yield* readThreadExportSnapshot(threadId)),
      );
      assert(exported._tag !== "Skipped");
      yield* writeThreadExport({
        transcriptsDir,
        fileName: exported.fileName,
        bytes: exported.bytes,
      });
      files.set(`home/.s2code/userdata/${THREAD_EXPORT_DIRECTORY}/${exported.fileName}`, name);
    }
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET title = 'Renamed since'
      WHERE thread_id = 'thread:stale'
    `;

    const verification = (askArchive: SessionRecall.SessionRecallService["Service"]["verify"]) =>
      makeHistoryEvictionReport({
        settings: { ...DEFAULTS, archiveHost: "box" },
        stateDir,
        askArchive,
      }).pipe(
        Effect.map((result) => ({
          ...result.verification,
          failed: Object.fromEntries(
            Object.entries(result.verification?.failed ?? {}).filter(([, count]) => count > 0),
          ) as Partial<Record<HistoryEvictionVerifyFailure, number>>,
        })),
        Effect.provideService(HostProcess.HomeDirectory, home),
      );

    assert.deepEqual(
      yield* verification(({ host, logicalPath }) =>
        Effect.succeed(
          host === "box" && files.get(logicalPath) === "archived"
            ? recallAnswer({ verified: true, location: "live" })
            : recallAnswer({ reason: "digest_or_file_missing" }),
        ),
      ),
      {
        checked: 4,
        verified: 1,
        failed: { not_archived: 1, export_stale: 1, export_missing: 1 },
        unchecked: 0,
      },
    );
    // An archive that is down answers for no thread, so the rest are not asked about.
    assert.deepEqual(
      yield* verification(() =>
        Effect.fail(new SessionRecall.SessionRecallError({ code: "timeout" })),
      ),
      { checked: 1, verified: 0, failed: { archive_unavailable: 1 }, unchecked: 3 },
    );
    // A refused request is a fault here, not an outage to wait out.
    for (const refuse of [
      Effect.fail(new SessionRecall.SessionRecallError({ code: "invalid_request" })),
      Effect.succeed(recallAnswer({ reason: "invalid_request" })),
    ]) {
      assert.deepEqual(yield* verification(() => refuse), {
        checked: 1,
        verified: 0,
        failed: { invalid_request: 1 },
        unchecked: 3,
      });
    }
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
