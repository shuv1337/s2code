import type { ThreadExportSnapshot } from "../src/orchestration-v2/ThreadExportFormat.ts";
import type { AgentHomesInstance } from "../src/project/AgentHomesManifest.ts";

/**
 * The three synthetic threads behind `src/orchestration-v2/__fixtures__/thread-export-v1/`, which
 * the session indexer's tests read as well. Every value is invented. Changing anything here
 * changes the committed files: regenerate them as that folder's README says.
 */

const TOP_LEVEL_THREAD_ID = "019a0000-0000-7000-8000-000000000001";
const CHILD_THREAD_ID = "thread:delegated-task:command%3Amcp%3A019a0000%3Adelegate-task%3Aworker-1";
const UNSETTLED_THREAD_ID = "019a0000-0000-7000-8000-000000000003";

const THREAD_EXPORT_FIXTURE_SECRET = 'DB_PASSWORD="s2code-fixture-Passw0rd-123"';

const PROJECT = { path: "/fixture/projects/harbor", name: "Harbor" } as const;
const PROJECT_ID = "project-fixture-harbor";
const TOP_LEVEL_TITLE = "Add a retry to the harbor sync job";

const pad = (value: number) => String(value).padStart(2, "0");
const at = (minute: number, second = 0) => `2026-01-05T10:${pad(minute)}:${pad(second)}.000Z`;

/** Numbered lines, so a reader's head-and-tail cap can be checked against line boundaries. */
function filler(label: string, bytes: number): string {
  const lines: Array<string> = [];
  for (let length = 0, index = 1; length < bytes; index += 1) {
    const line = `${label} ${String(index).padStart(4, "0")}: the tide table has no entry for this berth`;
    lines.push(line);
    length += line.length + 1;
  }
  return `${lines.join("\n")}\n`;
}

// What the store keeps beside the exported fields. None of it may reach an export.
const viewState = {
  lastVisitedAt: at(40),
  opens: { count: 3, lastOpenedAt: at(40) },
  pinnedAt: null,
  pinOrderKey: null,
  activeOrderKey: "a0",
  activeOrderAt: at(1),
  snoozedUntil: null,
  snoozedAt: null,
  lastSnoozeWakeAt: null,
  linkedPullRequest: null,
  branchPullRequest: null,
  pullRequests: [],
  issues: [],
  guestShare: null,
};

function threadPayload(input: {
  readonly threadId: string;
  readonly title: string;
  readonly providerInstanceId: string;
  readonly model: string;
  readonly worktreePath: string | null;
  readonly activeProviderThreadId: string;
  readonly settledAt: string | null;
  readonly updatedAt: string;
  readonly lineage: Record<string, unknown>;
  readonly extra?: Record<string, unknown>;
}) {
  return {
    ...viewState,
    id: input.threadId,
    projectId: PROJECT_ID,
    title: input.title,
    titleRenamed: false,
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: input.providerInstanceId,
    modelSelection: { instanceId: input.providerInstanceId, model: input.model, options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: input.activeProviderThreadId,
    lineage: input.lineage,
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: input.updatedAt,
    archivedAt: null,
    deletedAt: null,
    settledAt: input.settledAt,
    settledOverride: input.settledAt === null ? null : "settled",
    unsettledAt: null,
    ...input.extra,
  };
}

function providerThread(input: {
  readonly providerThreadId: string;
  readonly threadId: string;
  readonly driver: string;
  readonly providerInstanceId: string;
  readonly nativeId: string;
  readonly strength?: "strong" | "none";
}): ThreadExportSnapshot["providerThreads"][number] {
  return {
    providerThreadId: input.providerThreadId,
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    payload: {
      id: input.providerThreadId,
      driver: input.driver,
      providerInstanceId: input.providerInstanceId,
      providerSessionId: null,
      appThreadId: input.threadId,
      ownerNodeId: null,
      nativeThreadRef: {
        driver: input.driver,
        nativeId: input.nativeId,
        strength: input.strength ?? "strong",
      },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      goal: null,
      contextUsage: null,
      nativeMetadata: null,
      pendingBackgroundTasks: [],
      createdAt: at(0),
      updatedAt: at(30),
    },
  };
}

function run(input: {
  readonly runId: string;
  readonly threadId: string;
  readonly ordinal: number;
  readonly providerInstanceId: string;
  readonly providerThreadId: string;
  readonly model: string;
  readonly status?: string;
  readonly requestedAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}): ThreadExportSnapshot["runs"][number] {
  const status = input.status ?? "completed";
  return {
    runId: input.runId,
    ordinal: input.ordinal,
    providerInstanceId: input.providerInstanceId,
    providerThreadId: input.providerThreadId,
    status,
    requestedAt: input.requestedAt,
    completedAt: input.completedAt,
    payload: {
      id: input.runId,
      threadId: input.threadId,
      ordinal: input.ordinal,
      providerInstanceId: input.providerInstanceId,
      modelSelection: { instanceId: input.providerInstanceId, model: input.model, options: [] },
      providerThreadId: input.providerThreadId,
      userMessageId: `message:${input.runId}:user`,
      rootNodeId: `node:${input.runId}`,
      activeAttemptId: `attempt:${input.runId}:1`,
      status,
      queuePosition: null,
      requestedAt: input.requestedAt,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      checkpointId: null,
      contextHandoffId: null,
    },
  };
}

function message(input: {
  readonly runId: string;
  readonly threadId: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}): ThreadExportSnapshot["messages"][number] {
  const messageId = `message:${input.runId}:${input.role}`;
  return {
    messageId,
    runId: input.runId,
    role: input.role,
    streaming: false,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    payload: {
      id: messageId,
      threadId: input.threadId,
      runId: input.runId,
      nodeId: `node:${input.runId}`,
      role: input.role,
      text: input.text,
      createdBy: input.role === "user" ? "user" : "agent",
      creationSource: input.role === "user" ? "web" : "provider",
      streaming: false,
      attachments: [],
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    },
  };
}

function turnItem(input: {
  readonly runId: string;
  readonly threadId: string;
  readonly providerThreadId: string;
  readonly ordinal: number;
  readonly type: string;
  readonly at: string;
  readonly body: Record<string, unknown>;
}): ThreadExportSnapshot["turnItems"][number] {
  const turnItemId = `turn-item:${input.runId}:${input.ordinal}`;
  return {
    turnItemId,
    runId: input.runId,
    ordinal: input.ordinal,
    type: input.type,
    status: "completed",
    updatedAt: input.at,
    payload: {
      id: turnItemId,
      type: input.type,
      threadId: input.threadId,
      runId: input.runId,
      nodeId: `node:${input.runId}`,
      providerThreadId: input.providerThreadId,
      providerTurnId: `provider-turn:${input.runId}`,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal,
      status: "completed",
      title: null,
      startedAt: input.at,
      completedAt: input.at,
      updatedAt: input.at,
      ...input.body,
    },
  };
}

const mirror = (
  role: "user" | "assistant",
  source: ThreadExportSnapshot["messages"][number],
): Record<string, unknown> => ({
  messageId: source.messageId,
  text: (source.payload as { readonly text: string }).text,
  ...(role === "user"
    ? { attachments: [], createdBy: "user", creationSource: "web", inputIntent: "message" }
    : { streaming: false, phase: "final" }),
});

function topLevelThread(): ThreadExportSnapshot {
  const threadId = TOP_LEVEL_THREAD_ID;
  const providerThreadId = "provider-thread:fixture-top-level";
  const instance = "opencode";
  const model = "fixture-model-large";
  const first = "run:fixture-top-level:1";
  const second = "run:fixture-top-level:2";
  const item = (
    runId: string,
    ordinal: number,
    type: string,
    minute: number,
    body: Record<string, unknown>,
  ) => turnItem({ runId, threadId, providerThreadId, ordinal, type, at: at(minute), body });
  const messages = [
    message({
      runId: first,
      threadId,
      role: "user",
      text: "The harbor sync job gives up after one timeout. Retry it three times with a pause in between.",
      createdAt: at(1),
    }),
    message({
      runId: first,
      threadId,
      role: "assistant",
      text: "I added a three-attempt retry with a two second pause to the sync job and a test for the timeout case.",
      createdAt: at(9),
    }),
    message({
      runId: second,
      threadId,
      role: "user",
      text: `Now run it against staging. Use ${THREAD_EXPORT_FIXTURE_SECRET} for the staging database.`,
      createdAt: at(20),
    }),
    message({
      runId: second,
      threadId,
      role: "assistant",
      text: "The staging run finished: two berths synced on the first attempt and one on the second.",
      createdAt: at(29),
    }),
  ] as const;
  const cappedHead = filler("staging log head", 5_000);
  const cappedTail = filler("staging log tail", 1_500);
  return {
    thread: {
      threadId,
      projectId: PROJECT_ID,
      title: TOP_LEVEL_TITLE,
      providerInstanceId: instance,
      createdAt: at(0),
      archivedAt: null,
      deletedAt: null,
      payload: threadPayload({
        threadId,
        title: TOP_LEVEL_TITLE,
        providerInstanceId: instance,
        model,
        worktreePath: "/fixture/worktrees/harbor-retry",
        activeProviderThreadId: providerThreadId,
        settledAt: at(30),
        updatedAt: at(40),
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      }),
    },
    project: PROJECT,
    providerThreads: [
      providerThread({
        providerThreadId,
        threadId,
        driver: "opencode",
        providerInstanceId: instance,
        nativeId: "ses_fixture0000000000000001",
      }),
    ],
    runs: [
      run({
        runId: first,
        threadId,
        ordinal: 1,
        providerInstanceId: instance,
        providerThreadId,
        model,
        requestedAt: at(1),
        startedAt: at(1, 2),
        completedAt: at(9),
      }),
      run({
        runId: second,
        threadId,
        ordinal: 2,
        providerInstanceId: instance,
        providerThreadId,
        model,
        requestedAt: at(20),
        startedAt: at(20, 1),
        completedAt: at(29),
      }),
    ],
    messages,
    turnItems: [
      item(first, 1, "user_message", 1, mirror("user", messages[0])),
      item(first, 2, "reasoning", 2, {
        text: filler("reasoning about the retry", 10_240),
        streaming: false,
      }),
      item(first, 3, "command_execution", 4, {
        input: "pnpm test --filter harbor-sync",
        output: filler("harbor-sync test output", 12_288),
        exitCode: 0,
      }),
      item(first, 4, "file_change", 6, {
        fileName: "src/sync/harborSync.ts",
        additions: 14,
        deletions: 3,
        diffStr: [
          "--- a/src/sync/harborSync.ts",
          "+++ b/src/sync/harborSync.ts",
          "@@ -10,3 +10,14 @@",
          "-  return fetchBerths();",
          "+  return retry(fetchBerths, { attempts: 3, pauseMs: 2000 });",
          "",
        ].join("\n"),
        changes: [{ operation: "update", path: "src/sync/harborSync.ts" }],
      }),
      item(first, 5, "assistant_message", 9, mirror("assistant", messages[1])),
      item(first, 6, "checkpoint", 9, {
        checkpointId: "checkpoint:fixture-top-level:1",
        scopeId: "checkpoint-scope:fixture-top-level:1",
        files: [{ path: "src/sync/harborSync.ts", additions: 14, deletions: 3 }],
        providerTurnId: null,
      }),
      item(second, 7, "user_message", 20, mirror("user", messages[2])),
      item(second, 8, "dynamic_tool", 22, {
        toolName: "mcp__harbor__list_berths",
        input: { region: "north", includeClosed: false },
        output: filler("berth listing", 8_192),
      }),
      // Trimmed when it was stored: the export keeps the marker and never trims again.
      item(second, 9, "dynamic_tool", 25, {
        toolName: "mcp__harbor__read_sync_log",
        input: { job: "harbor-sync", lines: 2000 },
        output: `${cappedHead}… [24 KB of output not stored; storage cap 8 KB] …\n${cappedTail}`,
      }),
      item(second, 10, "notification", 27, {
        title: "Staging sync finished",
        summary: "Three berths synced",
        detail: "Two on the first attempt, one on the second.",
        outcome: "success",
        source: { kind: "background-command" },
      }),
      item(second, 11, "assistant_message", 29, mirror("assistant", messages[3])),
    ],
  };
}

function childThread(): ThreadExportSnapshot {
  const threadId = CHILD_THREAD_ID;
  const providerThreadId = "provider-thread:fixture-child";
  const instance = "codex";
  const model = "fixture-model-small";
  const runId = "run:fixture-child:1";
  const title = "Check the retry pause against the harbor API limits";
  const messages = [
    message({
      runId,
      threadId,
      role: "user",
      text: "Read the harbor API notes and say whether a two second pause between retries is allowed.",
      createdAt: at(3),
    }),
    message({
      runId,
      threadId,
      role: "assistant",
      text: "The notes allow one request per second for each berth, so a two second pause is within the limit.",
      createdAt: at(5),
    }),
  ] as const;
  const item = (ordinal: number, type: string, minute: number, body: Record<string, unknown>) =>
    turnItem({ runId, threadId, providerThreadId, ordinal, type, at: at(minute), body });
  return {
    thread: {
      threadId,
      projectId: PROJECT_ID,
      title,
      providerInstanceId: instance,
      createdAt: at(3),
      archivedAt: null,
      deletedAt: null,
      payload: threadPayload({
        threadId,
        title,
        providerInstanceId: instance,
        model,
        worktreePath: "/fixture/worktrees/harbor-retry",
        activeProviderThreadId: providerThreadId,
        settledAt: at(6),
        updatedAt: at(6),
        lineage: {
          parentThreadId: TOP_LEVEL_THREAD_ID,
          relationshipToParent: "subagent",
          rootThreadId: TOP_LEVEL_THREAD_ID,
        },
        extra: {
          createdBy: "agent",
          creationSource: "mcp",
          delegatedFrom: {
            environmentId: "environment-fixture-local",
            threadId: TOP_LEVEL_THREAD_ID,
            title: TOP_LEVEL_TITLE,
          },
        },
      }),
    },
    project: PROJECT,
    providerThreads: [
      providerThread({
        providerThreadId,
        threadId,
        driver: "codex",
        providerInstanceId: instance,
        nativeId: "019a0000-0000-7000-8000-0000000000c1",
      }),
    ],
    runs: [
      run({
        runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instance,
        providerThreadId,
        model,
        requestedAt: at(3),
        startedAt: at(3, 1),
        completedAt: at(5),
      }),
    ],
    messages,
    turnItems: [
      item(1, "user_message", 3, mirror("user", messages[0])),
      item(2, "command_execution", 4, {
        input: "rg --line-number 'per second' docs/harbor-api.md",
        output: "12:Each berth accepts one request per second.\n",
        exitCode: 0,
      }),
      item(3, "assistant_message", 5, mirror("assistant", messages[1])),
    ],
  };
}

function unsettledThread(): ThreadExportSnapshot {
  const threadId = UNSETTLED_THREAD_ID;
  const instance = "opencode";
  const model = "fixture-model-large";
  const runId = "run:fixture-unsettled:1";
  const title = "Compare how each agent names a berth";
  const owned = (
    slug: string,
    driver: string,
    providerInstanceId: string,
    nativeId: string,
    strength?: "none",
  ) =>
    providerThread({
      providerThreadId: `provider-thread:fixture-unsettled:${slug}`,
      threadId,
      driver,
      providerInstanceId,
      nativeId,
      ...(strength === undefined ? {} : { strength }),
    });
  const providerThreadId = "provider-thread:fixture-unsettled:opencode";
  const messages = [
    message({
      runId,
      threadId,
      role: "user",
      text: "Ask each agent what it would call the northern berth and collect the answers.",
      createdAt: at(50),
    }),
  ] as const;
  return {
    thread: {
      threadId,
      projectId: PROJECT_ID,
      title,
      providerInstanceId: instance,
      createdAt: at(50),
      archivedAt: null,
      deletedAt: null,
      payload: threadPayload({
        threadId,
        title,
        providerInstanceId: instance,
        model,
        worktreePath: null,
        activeProviderThreadId: providerThreadId,
        settledAt: null,
        updatedAt: at(51),
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      }),
    },
    project: PROJECT,
    providerThreads: [
      owned("opencode", "opencode", instance, "ses_fixture0000000000000003"),
      owned("codex", "codex", "codex", "019a0000-0000-7000-8000-0000000000c3"),
      owned("claude", "claudeAgent", "claudeAgent", "11111111-1111-4111-8111-111111111111"),
      owned("antigravity", "antigravity", "antigravity", "22222222-2222-4222-8222-222222222222"),
      owned(
        "pi",
        "pi",
        "pi",
        "/fixture/pi/sessions/--fixture-projects-harbor--/2026-01-05T10-50-00-000Z_33333333-3333-4333-8333-333333333333.jsonl",
      ),
      owned("cursor", "cursor", "cursor", "agent-44444444-4444-4444-8444-444444444444"),
      owned("grok", "grok", "grok", "55555555-5555-4555-8555-555555555555"),
      owned("pending", "codex", "codex", "pending:run:fixture-unsettled:2", "none"),
    ],
    runs: [
      run({
        runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instance,
        providerThreadId,
        model,
        status: "running",
        requestedAt: at(50),
        startedAt: at(50, 1),
        completedAt: null,
      }),
    ],
    messages,
    turnItems: [
      turnItem({
        runId,
        threadId,
        providerThreadId,
        ordinal: 1,
        type: "user_message",
        at: at(50),
        body: mirror("user", messages[0]),
      }),
    ],
  };
}

export const threadExportFixtureSnapshots = {
  topLevel: topLevelThread(),
  child: childThread(),
  unsettled: unsettledThread(),
} as const;

export const agentHomesFixtureInstances: ReadonlyArray<AgentHomesInstance> = [
  { instanceId: "pi", driver: "pi", roots: ["/fixture/pi/sessions"] },
  { instanceId: "opencode", driver: "opencode", roots: [] },
  { instanceId: "grok", driver: "grok", roots: [] },
  { instanceId: "cursor", driver: "cursor", roots: [] },
  {
    instanceId: "codex_second",
    driver: "codex",
    roots: ["/fixture/state/providers/codex/codex_second/shadow", "/fixture/codex"],
  },
  { instanceId: "codex", driver: "codex", roots: ["/fixture/codex"] },
  {
    instanceId: "claudeAgent_second",
    driver: "claudeAgent",
    roots: ["/fixture/claude-second/projects"],
  },
  { instanceId: "claudeAgent", driver: "claudeAgent", roots: ["/fixture/claude/projects"] },
  {
    instanceId: "antigravity",
    driver: "antigravity",
    roots: ["/fixture/state/providers/antigravity/0f1e2d3c4b5a/antigravity-acp"],
  },
];
