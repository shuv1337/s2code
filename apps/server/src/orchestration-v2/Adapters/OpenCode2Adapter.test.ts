import * as NodeURL from "node:url";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  ProjectId,
  type RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  ChatImageAttachment,
} from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  ProviderReplayEntry,
  OrchestrationV2AppThread,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { t3OrchestrationSystemPrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import {
  OPENCODE_2_STILL_STOPPING,
  OPENCODE_PROVIDER,
  t3McpServerName,
} from "@t3tools/provider-opencode/testing";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import {
  htmlRenderFromToolItem,
  sentMessageFromToolItem,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as TestClock from "effect/testing/TestClock";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { makeProviderEventRoutingState, routeProviderEvent } from "../RunExecutionService.ts";
import { openCode2ReplayAdapter } from "./OpenCode2Adapter.testkit.ts";
import type { McpServerTransport, ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import { type ProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import { openCode2ReplayRuntime } from "./OpenCode2Adapter.testkit.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as HandoffTestkit from "../../peer/handoff/ThreadHandoff.testkit.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as LaunchNotices from "../../mcp/LaunchNotices.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { mcpToolSession } from "../../mcp/AcpMcpStdioBridge.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as OrchestratorWeights from "../OrchestratorWeights.ts";
import * as ThreadLaunchService from "../ThreadLaunchService.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";

import { PROVIDER_RETRY_BUDGET_MS } from "@t3tools/provider-core/server/failure";

import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import * as Latch from "effect/Latch";

const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";
const CHILD = "ses_f1485c529ffea4URrYruwEg0Ja";
const MIDDLE = "ses_middle0000000000000000000";
const DEEP = "ses_grandchild00000000000000";
const WORK = "/work/opencode2";
const TITLE = "Prime check";
const PROMPT_ID = "msg_0eb735d41001NJee1EvVePJAK5";
const ASSISTANT = "msg_0eb735d5b001oAFVeY5jz3WD4Z";
const instanceId = ProviderInstanceId.make("opencode");
const threadId = ThreadId.make("thread:opencode2-adapter");
const providerSessionId = ProviderSessionId.make("provider-session:opencode2-adapter");
const STEER_MSG_ID = MessageId.make(`message:${threadId}:steer:1`);
const STEER_ID = `msg_t3_steer_${SESSION}:${STEER_MSG_ID}`;
const turnNativeId = (n: number, sentAt: DateTime.Utc) =>
  `msg_t3_turn_${SESSION}:attempt:${threadId}:${n}:${DateTime.toEpochMillis(sentAt)}`;
const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };
const defaultModel = { id: "big-pickle", providerID: "opencode", variant: "default" };
const testLayer = AdapterHarness.testLayer();

const policy = (
  runtimeMode: "full-access" | "auto" | "auto-accept-edits" | "approval-required" = "full-access",
  cwd = WORK,
) => ({
  runtimeMode,
  interactionMode: "default" as const,
  cwd,
});
const rule = (action: string, resource: string, effect: "allow" | "ask" | "deny") => ({
  action,
  resource,
  effect,
});
const out = (type: string, input?: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});
const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});
const req = (op: string, input?: unknown, res: unknown = null) => [out(op, input), reply(op, res)];
const reqData = (op: string, input: unknown, data: unknown) => req(op, input, { data });
const listMcp = (name: string, status: string, directory = WORK) =>
  req(
    "mcp.list",
    { "location[directory]": directory },
    {
      location: { directory },
      data: [{ name, status: { status, ...(status === "failed" ? { error: "timed out" } : {}) } }],
    },
  );
const ev = (
  type: string,
  data: Record<string, unknown>,
  label?: string,
  version = 1,
): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: {
    type: "sdk.event",
    event: {
      id: `evt_${type.replaceAll(".", "")}0000`,
      created: 1,
      type,
      ...(type.startsWith("rpc.") ? { location: { directory: WORK } } : {}),
      data,
      durable: { aggregateID: SESSION, seq: 1, version },
    },
  },
  ...(label === undefined ? {} : { label }),
});

const opencodeApiRules = [
  "* /api/experimental/automation*",
  "POST /api/session*",
  "PUT /api/session*",
  "PATCH /api/session*",
  "DELETE /api/session*",
  "POST /api/experimental/session*",
  "PUT /api/experimental/session*",
  "PATCH /api/experimental/session*",
  "DELETE /api/experimental/session*",
].map((resource) => rule("opencode_api", resource, "deny"));
const externalMcpRules = [
  rule("t3-code-*", "*", "deny"),
  rule("t3-code-c26f2f1fb6fbbcc2_*", "*", "allow"),
  rule("t3u-*", "*", "deny"),
];
const automationRules = [
  rule("automation_create", "*", "deny"),
  rule("automation_update", "*", "deny"),
  rule("automation_pause", "*", "deny"),
  rule("automation_resume", "*", "deny"),
  rule("automation_delete", "*", "deny"),
];
// Only a server T3 started lacks the desktop window OpenCode's browser tools need.
const browserRule = rule("browser", "*", "deny");
const mcpRules = [...externalMcpRules, browserRule, ...automationRules, ...opencodeApiRules];
const externalT3Rules = [rule("*", "*", "allow"), ...externalMcpRules, ...opencodeApiRules];
const t3Rules = [rule("*", "*", "allow"), ...mcpRules];
const buildPaths = [
  rule("external_directory", "/home/.local/share/opencode/tool-output/*", "allow"),
];
const supervisedRules = [
  rule("shell", "*", "ask"),
  rule("edit", "*", "ask"),
  rule("external_directory", "*", "ask"),
  ...buildPaths,
  ...mcpRules,
];
const sessionInfo = (ov: Record<string, unknown> = {}) => ({
  id: SESSION,
  title: TITLE,
  permissions: t3Rules,
  projectID: "global",
  model: defaultModel,
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1790656601394, updated: 1790656601394 },
  location: { directory: WORK },
  ...ov,
});
const modelCatalog = {
  location: { directory: WORK },
  data: [
    {
      id: "big-pickle",
      modelID: "big-pickle",
      providerID: "opencode",
      family: "big-pickle",
      name: "Big Pickle",
      compatibility: { reasoningField: "reasoning_content" },
      package: "@opencode/ai/providers/openai-compatible",
      settings: { apiKey: "public", baseURL: "https://opencode.ai/zen/v1", provider: "opencode" },
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [],
      time: { released: 1760659200000 },
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      status: "active",
      enabled: true,
      limit: { context: 200000, input: 160000, output: 32000 },
    },
  ],
};
const agentList = {
  location: { directory: WORK },
  data: [
    {
      id: "build",
      name: "Build",
      request: { settings: {}, headers: {}, body: {} },
      description: "Default.",
      mode: "primary",
      hidden: false,
      permissions: [rule("*", "*", "allow"), ...buildPaths],
    },
  ],
};
const userMsg = (id: string, text: string, created = 1) => ({
  id,
  time: { created },
  text,
  type: "user",
});
const idleMsg = (id: string, outcome: string, created = 2) => ({
  id,
  time: { created },
  type: "idle",
  outcome,
});
const msgList = (data: ReadonlyArray<unknown>, q: Record<string, unknown> = {}) =>
  req(
    "message.list",
    { sessionID: SESSION, order: "desc", limit: "1", ...q },
    { data, cursor: {} },
  );
const promptSeq = (text = "<any>", id?: string, sid = SESSION) =>
  reqData(
    "session.prompt",
    { sessionID: sid, ...(id ? { id } : {}), text },
    {
      id: id && id !== "<any>" ? id : PROMPT_ID,
      sessionID: sid,
      time: { created: 1790656601410 },
      type: "user",
      payload: { text: "hi" },
      delivery: "steer",
    },
  );
const steerSeq = (id: string, text: string, input: Record<string, unknown> | string = "<any>") =>
  reqData("session.prompt", input, {
    id,
    sessionID: SESSION,
    time: { created: 1790656601500 },
    type: "user",
    payload: { text },
    delivery: "steer",
  });
const undecodable = (name: string) =>
  req("session.prompt", "<any>", {
    status: 400,
    body: {
      _tag: "InvalidRequestError",
      message: `Image could not be decoded: ${name}`,
      field: "files",
    },
  });
const execStart = (sid = SESSION) => ev("session.execution.started", { sessionID: sid });
const execOk = (sid = SESSION) => ev("session.execution.succeeded", { sessionID: sid });
const execFail = (error: Record<string, unknown>, sid = SESSION) =>
  ev("session.execution.failed", { sessionID: sid, error });
const execInt = (sid = SESSION, extra: Record<string, unknown> = {}) =>
  ev("session.execution.interrupted", { sessionID: sid, ...extra });
const textEnded = (msg: string, text: string, sid = SESSION) =>
  ev("session.text.ended", { sessionID: sid, assistantMessageID: msg, ordinal: 0, text });
const reasoningEv = (
  step: "delta" | "ended",
  ordinal: number,
  data: Record<string, unknown> = {},
  sid = SESSION,
) =>
  ev(`session.reasoning.${step}`, {
    sessionID: sid,
    assistantMessageID: "msg_assistant_gap",
    ordinal,
    ...data,
  });
const delivered = (inboxID: string) =>
  ev("session.inbox.delivered", { sessionID: SESSION, inboxID });
const stepStarted = (msg = ASSISTANT, label?: string) =>
  ev(
    "session.step.started",
    {
      sessionID: SESSION,
      assistantMessageID: msg,
      agent: "build",
      model: defaultModel,
      started: 1,
    },
    label,
  );
const stepEnded = (tokens: Record<string, unknown>, finish = "stop", msg = ASSISTANT) =>
  ev("session.step.ended", {
    sessionID: SESSION,
    assistantMessageID: msg,
    finish,
    cost: 0,
    tokens,
  });
const CACHED_STEP_STARTED = 1_790_656_601_500;
const CACHED_STEP_EXPIRY = DateTime.formatIso(DateTime.makeUnsafe(CACHED_STEP_STARTED + 3_600_000));
const cachedStepStarted = (model: unknown = { providerID: "anthropic", id: "claude-opus-5-5" }) =>
  ev("session.step.started", {
    sessionID: SESSION,
    assistantMessageID: ASSISTANT,
    agent: "build",
    model,
    started: CACHED_STEP_STARTED,
  });
const retryEv = (attempt: number, delayMs: number, error: Record<string, unknown>) =>
  ev("session.retry.scheduled", {
    sessionID: SESSION,
    assistantMessageID: ASSISTANT,
    attempt,
    at: 1 + delayMs,
    error,
  });
const modelSel = (sid: string, id: string, variant?: string, label?: string) =>
  ev(
    "session.model.selected",
    { sessionID: sid, model: { providerID: "opencode", id, ...(variant ? { variant } : {}) } },
    label,
  );
const goalEv = (goal: unknown) => ev("rpc.opencode.goal.changed", { sessionID: SESSION, goal });
const interruptSeq = (sid = SESSION, interrupted = true) =>
  req("session.interrupt", { sessionID: sid }, { interrupted });
const activeSeq = (data: Record<string, unknown> = {}) =>
  reqData("session.active", undefined, data);
const messageGet = (
  id: string,
  found: Record<string, unknown> | "missing" = { text: "prompt", type: "user" },
) =>
  found === "missing"
    ? req(
        "session.message.get",
        { sessionID: SESSION, messageID: id },
        {
          status: 404,
          body: {
            _tag: "MessageNotFoundError",
            sessionID: SESSION,
            messageID: id,
            message: `Not found: ${id}`,
          },
        },
      )
    : reqData(
        "session.message.get",
        { sessionID: SESSION, messageID: id },
        { id, time: { created: 1 }, ...found },
      );
const revertSeq = (id: string, keptHead: string | null) => [
  ...reqData(
    "session.revert.stage",
    { sessionID: SESSION, messageID: id, files: false },
    { messageID: id, files: [] },
  ),
  ...req("session.revert.commit", { sessionID: SESSION }),
  ...msgList(keptHead === null ? [] : [userMsg(keptHead, "kept")], { type: "user" }),
];
const openRequests = (
  perms: ReadonlyArray<unknown> = [],
  forms: ReadonlyArray<unknown> = [],
  sid = SESSION,
) => [
  ...reqData("permission.list", { sessionID: sid }, perms),
  ...reqData("session.form.list", { sessionID: sid }, forms),
];
const dirResp = (data: unknown) => ({ location: { directory: WORK }, data });
const emptyShells = req("shell.list", "<any>", dirResp([]));
const shellOut = (output: string, cursor: number, size = cursor, q: unknown = "<any>") =>
  req("shell.output", q, dirResp({ output, cursor, size, truncated: false }));
const shellInfo = (id: string, ov: Record<string, unknown> = {}) => ({
  id,
  command: "sleep 600",
  status: "running",
  cwd: WORK,
  shell: "/bin/sh",
  file: "/remote/output",
  metadata: { sessionID: SESSION },
  time: { started: 1 },
  ...ov,
});
const commandSeq = (name: string, text = "", last: ReadonlyArray<unknown> = []) => [
  ...req("command.list", "<any>", dirResp([{ name }])),
  ...msgList(last),
  ...req("session.command", { sessionID: SESSION, name, text }),
];
const permReply = (requestID: string, sid = SESSION, decision = "once") =>
  req("permission.reply", { sessionID: sid, requestID, decision });
const formReply = (formID: string, answer: Record<string, unknown>, sid = SESSION) =>
  req("session.form.reply", { sessionID: sid, formID, answer });
const opening = [out("event.subscribe"), ...req("model.list", "<any>", modelCatalog)];
const dirModels = (dir: string) =>
  req(
    "model.list",
    { "location[directory]": dir },
    { ...modelCatalog, location: { directory: dir } },
  );
const instructionsPut = (sessionID: string, value = "<any>") =>
  req("session.instructions.entry.put", { sessionID, key: "t3-code", value });
const withInstructions = (
  entries: ReadonlyArray<ProviderReplayEntry>,
): ReadonlyArray<ProviderReplayEntry> => {
  const first = entries.findIndex(
    (e) =>
      e.type === "expect_outbound" &&
      typeof e.frame === "object" &&
      e.frame !== null &&
      "type" in e.frame &&
      [
        "session.prompt",
        "session.command",
        "session.compact",
        "command.list",
        "skill.list",
        "rpc.call",
      ].includes(String(e.frame.type)),
  );
  const after = entries.findLastIndex(
    (e, i) =>
      i < first &&
      e.type === "emit_inbound" &&
      typeof e.frame === "object" &&
      e.frame !== null &&
      "operation" in e.frame &&
      String(e.frame.operation).startsWith("mcp."),
  );
  const at = after < 0 ? first : after + 1;
  return first < 0
    ? entries
    : [...entries.slice(0, at), ...instructionsPut(SESSION), ...entries.slice(at)];
};

const baseProviderThread = (
  now: DateTime.Utc,
  ov: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make("provider-thread:opencode2-adapter"),
  driver: OPENCODE_PROVIDER,
  providerInstanceId: instanceId,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: SESSION, strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  ...ov,
});
const recordedTurn = (
  ptId: ProviderThreadId,
  key: string,
  ordinal: number,
  nativeId: string,
  now: DateTime.Utc,
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(`provider-turn:${key}`),
  providerThreadId: ptId,
  nodeId: NodeId.make(`node:${key}`),
  runAttemptId: RunAttemptId.make(`attempt:${key}`),
  nativeTurnRef: { driver: OPENCODE_PROVIDER, nativeId, strength: "weak" },
  ordinal,
  status: "completed",
  startedAt: now,
  completedAt: now,
});
const turnTarget = (cp: string, providerTurn: OrchestrationV2ProviderTurn) => ({
  type: "provider_turn" as const,
  checkpointId: CheckpointId.make(cp),
  appRunOrdinal: 1,
  providerTurn,
});

const shellAsk = {
  id: "per_0eb7c4d7e001Pyt8o50Vi4KrOO",
  sessionID: SESSION,
  action: "shell",
  resources: ["echo FIRST"],
  save: ["echo *"],
  source: { type: "tool", messageID: "msg_0eb7c4330001dYFQKuTpfD780v", id: "call_1" },
};
const colorForm = {
  id: "frm_0eb79ab35001fkvFECSh3wYNVD",
  sessionID: SESSION,
  title: "Questions",
  metadata: { kind: "question" },
  fields: [
    {
      key: "q0",
      title: "Color",
      description: "Which color?",
      type: "string",
      options: [{ value: "Red", label: "Red" }],
      custom: true,
    },
  ],
};
const nativeGoal = (status: "active" | "paused" | "complete") => ({
  id: "goal-1",
  objective: "Write proof.txt",
  status,
  rounds: 2,
  maxRounds: 100,
  boot: "boot-1",
  updatedAt: 1,
  reason: "Checked proof.txt",
});

type ReplayOpts = Parameters<typeof openCode2ReplayAdapter>[1];
type ResumedOpts = ReplayOpts & {
  readonly version?: "2.2.1" | "2.2.5" | "2.2.6";
  readonly shellRecovery?: ReadonlyArray<ProviderReplayEntry>;
  readonly lastRunOrdinal?: number;
  readonly pendingBackgroundTasks?: OrchestrationV2ProviderThread["pendingBackgroundTasks"];
  readonly goal?: OrchestrationV2ProviderThread["goal"];
  readonly supervised?: boolean;
  readonly appThreadId?: ThreadId;
};

const openHarness = Effect.fn("openHarness")(function* (
  entries: ReadonlyArray<ProviderReplayEntry>,
  opts?: ReplayOpts,
) {
  const adapter = yield* openCode2ReplayAdapter(entries, opts);
  return yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId,
    modelSelection: bigPickle,
    runtimePolicy: policy(),
  });
});

const openResumed = Effect.fn("openResumed")(function* (
  entries: ReadonlyArray<ProviderReplayEntry>,
  opts?: ResumedOpts,
) {
  const harness = yield* openHarness(
    [
      ...opening,
      ...reqData(
        "session.get",
        { sessionID: SESSION },
        sessionInfo({ permissions: opts?.external ? externalT3Rules : t3Rules }),
      ),
      ...openRequests(),
      ...(opts?.external ? [] : activeSeq()),
      ...(opts?.version === "2.2.5" || opts?.version === "2.2.6"
        ? req("rpc.call", "<any>", { output: null })
        : []),
      ...(opts?.shellRecovery ??
        (opts?.version === undefined
          ? []
          : opts.version === "2.2.6"
            ? req("job.list", { kind: "shell" }, { data: [] })
            : emptyShells)),
      ...withInstructions([
        ...(opts?.supervised
          ? [
              ...req("agent.list", "<any>", agentList),
              // T3's MCP rule holds a hash of the thread id.
              ...req(
                "session.update",
                opts.appThreadId === undefined
                  ? { sessionID: SESSION, permissions: supervisedRules }
                  : "<any>",
              ),
            ]
          : []),
        ...entries,
      ]),
    ],
    opts,
  );
  const existingProviderThread = baseProviderThread(yield* DateTime.now, {
    ...(opts?.lastRunOrdinal === undefined ? {} : { lastRunOrdinal: opts.lastRunOrdinal }),
    ...(opts?.goal === undefined ? {} : { goal: opts.goal }),
    ...(opts?.appThreadId === undefined ? {} : { appThreadId: opts.appThreadId }),
    ...(opts?.pendingBackgroundTasks === undefined
      ? {}
      : { pendingBackgroundTasks: opts.pendingBackgroundTasks }),
  });
  const thread = yield* harness.ensureThread({
    threadId,
    title: TITLE,
    modelSelection: bigPickle,
    runtimePolicy: policy(opts?.supervised ? "approval-required" : "full-access"),
    existingProviderThread,
  });
  return { harness, thread, session: harness.session };
});

const childCreated = (child: string, ov: Record<string, unknown> = {}) => ({
  sessionID: child,
  slug: "proud-canyon",
  version: "2.0.18",
  projectID: "global",
  parentID: SESSION,
  location: { directory: WORK },
  subpath: "",
  title: "Sleep",
  agent: "general",
  model: defaultModel,
  ...ov,
});
const toolOf = (sid: string, id: string, msg = "msg_assistant") => ({
  sessionID: sid,
  assistantMessageID: msg,
  id,
});
const toolOk = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  content: ReadonlyArray<Record<string, unknown>>,
  metadata: Record<string, unknown> = {},
  executed = false,
  resultLabel?: string,
  sid = SESSION,
) => {
  const t = toolOf(sid, id);
  return [
    ev("session.tool.input.started", { ...t, name }),
    ev("session.tool.called", { ...t, name, input, executed }),
    ev("session.tool.success", { ...t, content, metadata, executed }, resultLabel, 2),
  ];
};
const subagentStart = (
  sid: string,
  id: string,
  child: string,
  description: string,
  bg = true,
  instructions = "<any>",
) => {
  const t = toolOf(sid, id);
  return [
    ev("session.tool.input.started", { ...t, name: "subagent" }),
    ev("session.tool.called", {
      ...t,
      name: "subagent",
      input: { description, prompt: "work", ...(bg ? { background: true } : {}) },
      executed: false,
    }),
    ev("session.created", childCreated(child, { parentID: sid, title: description })),
    ...instructionsPut(child, instructions),
    ev("session.tool.progress", { ...t, metadata: { sessionID: child, status: "running" } }),
  ];
};
const bgLaunch = (child = CHILD) => [
  ...promptSeq(),
  execStart(),
  ...subagentStart(SESSION, "call-background", child, "Sleep"),
];
const returnedRunning = (id = "call-background", child = CHILD, sid = SESSION) =>
  ev(
    "session.tool.success",
    {
      ...toolOf(sid, id),
      content: [{ type: "text", text: "Working." }],
      metadata: { sessionID: child, status: "running" },
      executed: true,
    },
    undefined,
    2,
  );
const launchedAndRunning = [...bgLaunch(CHILD), returnedRunning(), execStart(CHILD)];
const callAgain = (id = "call-again", instructed: ReadonlyArray<ProviderReplayEntry> = []) => {
  const t = toolOf(SESSION, id);
  return [
    ev("session.tool.input.started", { ...t, name: "subagent" }),
    ev("session.tool.called", {
      ...t,
      name: "subagent",
      input: { description: "Again", prompt: "also", sessionID: CHILD, background: true },
      executed: false,
    }),
    ev("session.tool.progress", { ...t, metadata: { sessionID: CHILD, status: "running" } }),
    ...req("session.update", { sessionID: CHILD, permissions: "<any>" }),
    ...instructed,
    returnedRunning(id),
  ];
};
const subagentReport = (
  inboxID: string,
  text: string,
  o: { child?: string; sid?: string; desc?: string; state?: string } = {},
) => {
  const [child, desc, state] = [o.child ?? CHILD, o.desc ?? "Sleep", o.state ?? "completed"];
  return ev("session.inbox.enqueued", {
    inboxID,
    sessionID: o.sid ?? SESSION,
    item: {
      type: "synthetic",
      payload: {
        text: `<subagent sessionID="${child}" state="${state}" description="${desc}">\n${text}\n</subagent>`,
        description: desc,
        metadata: { source: "subagent", childID: child, agent: "General", state },
      },
      delivery: "steer",
    },
  });
};
const bgWake = (inboxID: string, text: string, child = CHILD) => [
  execOk(child),
  subagentReport(inboxID, text, { child }),
  execStart(),
  delivered(inboxID),
];
const stoppedReport = subagentReport("msg_report", "Subagent cancelled", { state: "cancelled" });
// The turn this report starts is stopped at once.
const stoppedWake = [stoppedReport, execStart(), ...interruptSeq(), execInt()];
const reconnected = (
  active: Record<string, unknown>,
  ended?: "succeeded",
  asst: Record<string, unknown> = {},
  steers: ReadonlyArray<string> = [],
  inventory: ReadonlyArray<ProviderReplayEntry> = [],
): ReadonlyArray<ProviderReplayEntry> => [
  { type: "runtime_exit", status: "success" },
  out("event.subscribe"),
  ...inventory,
  ...activeSeq(active),
  ...msgList(
    [
      ...(ended ? [idleMsg("msg_idle_gap", ended, 3)] : []),
      {
        id: "msg_assistant_gap",
        time: { created: 2 },
        type: "assistant",
        agent: "build",
        model: defaultModel,
        content: [
          { type: "text", text: "Sent while down." },
          {
            type: "tool",
            id: "call_gap",
            name: "shell",
            executed: true,
            state: {
              status: "completed",
              input: { command: "echo GAP" },
              content: [{ type: "text", text: "GAP" }],
              metadata: {},
            },
            time: { created: 2, ran: 2, completed: 2 },
          },
        ],
        finish: "stop",
        ...asst,
      },
      ...steers.toReversed().map((id) => userMsg(id, "steered", 2)),
      userMsg(PROMPT_ID, "hi"),
    ],
    { limit: "50" },
  ),
];
const startContinuation = (
  thread: AdapterHarness.ThreadHandle,
  offer: ProviderContinuationRequests.ProviderContinuationRequest,
  suffix = "wake",
) =>
  thread.startTurn(offer.detail ?? "", {
    runId: RunId.make(`run:opencode2-adapter:${suffix}`),
    runOrdinal: 2,
    providerTurnOrdinal: 2,
    attemptId: RunAttemptId.make(`attempt:opencode2-adapter:${suffix}`),
    messageId: offer.messageId!,
    createdBy: "agent",
    creationSource: "provider",
  });
const turnItemTags = (h: AdapterHarness.AdapterHarness) =>
  h.eventsOf("turn_item.updated").map((e) => `${e.turnItem.type}:${e.turnItem.status}`);
const errorItems = (h: AdapterHarness.AdapterHarness) =>
  h.eventsOf("turn_item.updated").flatMap((e) => (e.turnItem.type === "error" ? [e.turnItem] : []));
const asstTexts = (h: AdapterHarness.AdapterHarness, tid?: ProviderTurnId) =>
  h
    .turnItems()
    .flatMap((i) =>
      i.type === "assistant_message" && (!tid || i.providerTurnId === tid) ? [i.text] : [],
    );
const offerLayer =
  (onOffer: (r: ProviderContinuationRequests.ProviderContinuationRequest) => Effect.Effect<void>) =>
  <A, E, R>(eff: Effect.Effect<A, E, R>) =>
    Effect.provideService(eff, ProviderContinuationRequests.ProviderContinuationRequests, {
      offer: onOffer,
      take: Effect.never,
    });
const imgAttach = (hex: string, name: string, mimeType = "image/png") =>
  ChatImageAttachment.make({
    type: "image",
    id: ChatAttachmentId.make(`thread-opencode2-adapter-${hex}-1234-1234-1234-123456789abc`),
    name,
    mimeType,
    sizeBytes: 4,
  });
const setMcpSession = (
  mcp: McpProviderSessions.McpProviderSessions["Service"],
  tools?: Parameters<typeof mcp.set>[0]["tools"],
) =>
  mcp.set({
    environmentId: EnvironmentId.make("environment:opencode2-adapter"),
    threadId,
    providerSessionId: "mcp:opencode2-adapter",
    providerInstanceId: instanceId,
    endpoint: "http://127.0.0.1:3773/mcp",
    authorizationHeader: "Bearer thread-credential",
    browserToolsAvailable: false,
    ...(tools ? { tools } : {}),
  });

it.layer(testLayer)("OpenCode2 adapter", (it) => {
  it.effect("switches model and variant when changed", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed([
        ...req("session.switchModel", {
          sessionID: SESSION,
          model: { providerID: "openrouter", id: "deepseek/deepseek-v4-flash", variant: "high" },
        }),
        ...promptSeq(),
        execOk(),
      ]);
      assert.deepEqual(thread.currentProviderThread().nativeMetadata?.modelSelection, {
        ...bigPickle,
        options: [{ id: "variant", value: "default" }],
      });
      assert.isUndefined(bigPickle.options);
      assert.equal(
        (yield* thread.turn("hi", {
          modelSelection: {
            instanceId,
            model: "openrouter/deepseek/deepseek-v4-flash",
            options: [{ id: "variant", value: "high" }],
          },
        })).terminal.status,
        "completed",
      );
    }),
  );

  it.effect("denies edits outside the plan directory in plan mode and lifts it after", () =>
    Effect.gen(function* () {
      const planPaths = [
        ...buildPaths,
        rule("edit", "/home/.opencode/plan/*", "allow"),
        rule("external_directory", "/home/.opencode/plan/*", "allow"),
      ];
      const planRules = [
        rule("*", "*", "allow"),
        rule("edit", "*", "deny"),
        ...planPaths,
        ...mcpRules,
      ];
      const planAgents = {
        ...agentList,
        data: [
          ...agentList.data,
          {
            id: "plan",
            name: "Plan",
            request: { settings: {}, headers: {}, body: {} },
            description: "Plan.",
            mode: "primary",
            hidden: false,
            permissions: [
              rule("*", "*", "allow"),
              rule("external_directory", "*", "ask"),
              ...buildPaths,
              rule("edit", "*", "deny"),
              ...planPaths.slice(buildPaths.length),
            ],
          },
        ],
      };
      const harness = yield* openHarness([
        ...opening,
        ...req("agent.list", "<any>", planAgents),
        ...reqData(
          "session.create",
          { location: { directory: WORK }, model: "<any>", permissions: planRules },
          sessionInfo({ permissions: planRules }),
        ),
        ...req("session.switchAgent", { sessionID: SESSION, agent: "plan" }),
        ...withInstructions([
          ...promptSeq(),
          execOk(),
          ...reqData(
            "session.get",
            { sessionID: SESSION },
            sessionInfo({ permissions: planRules }),
          ),
          ...req("session.update", { sessionID: SESSION, permissions: t3Rules }),
          ...req("session.switchAgent", { sessionID: SESSION, agent: "build" }),
          ...promptSeq(),
          execOk(),
        ]),
      ]);
      const planPolicy = {
        runtimeMode: "full-access" as const,
        interactionMode: "plan" as const,
        cwd: WORK,
      };
      const thread = yield* harness.ensureThread({
        threadId,
        title: TITLE,
        modelSelection: bigPickle,
        runtimePolicy: planPolicy,
      });
      assert.equal(
        (yield* thread.turn("plan", { runtimePolicy: planPolicy })).terminal.status,
        "completed",
      );
      yield* harness.session.resumeThread({
        providerThread: thread.currentProviderThread(),
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      assert.equal(
        (yield* thread.turn("build", { runtimePolicy: policy() })).terminal.status,
        "completed",
      );
    }),
  );

  it.effect("omits unlisted catalog variants and preserves first-line prompt indentation", () =>
    Effect.gen(function* () {
      const fragment = '    if ready:\n        print("go")';
      const { thread } = yield* openResumed([...promptSeq(fragment), execOk()]);
      assert.equal(
        (yield* thread.turn(`\n${fragment}\n`, {
          modelSelection: { ...bigPickle, options: [{ id: "variant", value: "medium" }] },
        })).terminal.status,
        "completed",
      );
    }),
  );

  it.effect("resumes empty prompt and settles turns on their starting provider thread", () =>
    Effect.gen(function* () {
      const { harness, thread, session } = yield* openResumed([
        ...promptSeq(""),
        execOk(),
        ...promptSeq(),
        execOk(),
      ]);
      const base = {
        appThread: thread.appThread,
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      };
      yield* session.resumeTurn!({
        ...base,
        runId: RunId.make("run:r"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("att:r"),
        rootNodeId: NodeId.make("node:r"),
        providerThread: thread.currentProviderThread(),
        messageId: MessageId.make("msg:r"),
      });
      assert.equal(
        (yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 1)).status,
        "completed",
      );
      const forkedRow = {
        ...thread.currentProviderThread(),
        id: ProviderThreadId.make("provider-thread:opencode2-adapter:forked-run-row"),
      };
      yield* session.startTurn({
        ...base,
        runId: RunId.make("run:f"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("att:f"),
        rootNodeId: NodeId.make("node:f"),
        providerThread: forkedRow,
        message: AdapterHarness.turnMessage("hi"),
      });
      assert.equal(
        (yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2)).providerThreadId,
        forkedRow.id,
      );
    }),
  );

  // OpenCode types an empty balance as provider.quota (HTTP 402); usage windows arrive as 429.
  it.effect.each([
    [
      "provider_error",
      { type: "provider.quota", message: "Insufficient account funds", status: 402 },
      undefined,
    ],
    [
      "usage_limit",
      {
        type: "provider.quota",
        message: "Subscription quota exceeded.",
        status: 429,
        response: {
          body: JSON.stringify({
            type: "error",
            error: { type: "GoUsageLimitError", message: "Subscription quota exceeded." },
          }),
        },
      },
      undefined,
    ],
    [
      "usage_limit",
      {
        type: "provider.quota",
        message: "The usage limit has been reached",
        status: 429,
        response: {
          body: JSON.stringify({
            error: { type: "usage_limit_reached", resets_at: 1793114741, resets_in_seconds: 222 },
          }),
        },
      },
      "2026-10-27T15:25:41.000Z",
    ],
    [
      "usage_limit",
      { type: "provider.rate-limit", message: "Rate limit exceeded.", status: 429 },
      undefined,
    ],
    [
      "provider_error",
      {
        type: "provider.rate-limit",
        message: "The inference service is overloaded. Please try again later.",
        status: 429,
        response: { body: JSON.stringify({ error: { type: "server_error" } }) },
      },
      undefined,
    ],
  ] as const)("classifies quota/rate-limit failure as %s", ([failureClass, error, resetAt]) =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        retryEv(2, 2_000, error),
        execFail(error),
      ]);
      const { terminal } = yield* thread.turn("hi");
      assert.equal(terminal.status, "failed");
      assert.deepInclude(terminal.failure, {
        class: failureClass,
        message: error.message,
        code: error.type,
      });
      assert.equal(terminal.failure?.resetAt, resetAt);
      assert.equal(errorItems(harness)[0]?.failure?.class, failureClass);
    }),
  );

  it.effect("parses weekly limit resetAt and ends unknown interrupt reasons", () =>
    Effect.gen(function* () {
      const weekly =
        "You've hit your weekly limit · resets 9pm (Europe/Paris) Resets at 2026-11-02T20:00:00.000Z.";
      const { thread } = yield* openResumed([
        ...promptSeq(),
        execFail({ type: "provider.unknown", message: weekly }),
        ...promptSeq(),
        execInt(SESSION, { reason: "budget" }),
      ]);
      assert.deepEqual((yield* thread.turn("hi")).terminal.failure, {
        class: "usage_limit",
        code: "provider.unknown",
        message: weekly,
        retryable: null,
        resetAt: "2026-11-02T20:00:00.000Z",
      });
      assert.equal((yield* thread.turn("hi")).terminal.status, "interrupted");
    }),
  );

  it.effect("stops running turns on an external server when the session closes", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed([...promptSeq(), ...interruptSeq()], {
        external: true,
      });
      yield* thread.startTurn("hi");
    }),
  );

  it.effect.each([false, "failed", "burst", "thread", "poll", "stream"] as const)(
    "tracks native background shells after turn settlement (stop=%s)",
    (stop) =>
      Effect.gen(function* () {
        const stopped = stop === "thread" || stop === "poll";
        const shellID = "sh_background";
        const streamShell = shellInfo(shellID, { command: "echo retained" });
        const gate = makeProviderReplayGate(["shell-exit"]);
        const { harness, thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...toolOk(
              "call-shell",
              "shell",
              { command: "echo retained", background: true },
              [{ type: "text", text: "Launched" }],
              { shellID },
            ),
            ...shellOut("retained\n", 9),
            ...(stop === "poll" ? req("shell.output", "<any>", "<hang>") : []),
            ...(stop === "stream"
              ? [
                  { type: "runtime_exit", status: "success" } as const,
                  out("event.subscribe"),
                  ...req("shell.list", "<any>", dirResp([streamShell])),
                  ...req("shell.get", { id: shellID }, dirResp(streamShell)),
                  ...shellOut("reconnected\n", 21, 21, { id: shellID, cursor: "9" }),
                  ...activeSeq({ [SESSION]: { type: "running" } }),
                  ...msgList(
                    [
                      {
                        id: "msg_assistant",
                        time: { created: 2 },
                        type: "assistant",
                        agent: "build",
                        model: defaultModel,
                        content: [
                          {
                            type: "tool",
                            id: "call-shell",
                            name: "shell",
                            executed: false,
                            state: {
                              status: "completed",
                              input: { command: "echo retained", background: true },
                              content: [{ type: "text", text: "Launched" }],
                              metadata: { shellID },
                            },
                            time: { created: 2, ran: 2, completed: 2 },
                          },
                        ],
                        finish: "stop",
                      },
                      userMsg(PROMPT_ID, "hi"),
                    ],
                    { limit: "50" },
                  ),
                  ...openRequests(),
                ]
              : []),
            execOk(),
            ...(stop === "stream"
              ? shellOut("polled\n", 28, 28, { id: shellID, cursor: "21" })
              : []),
            ...(stopped
              ? []
              : [
                  ev(
                    "shell.exited",
                    { id: shellID, exit: stop === "failed" ? 7 : 0, status: "exited" },
                    "shell-exit",
                  ),
                ]),
            ...(stop === "burst"
              ? Array.from({ length: 5 }, (_, p) =>
                  shellOut(
                    p === 4 ? "x".repeat(65519) + "FINAL DIAGNOSTIC\n" : "x".repeat(65536),
                    9 + (p + 1) * 65536,
                    9 + 5 * 65536,
                    { cursor: String(9 + p * 65536) },
                  ),
                ).flat()
              : stop === "stream"
                ? shellOut("done\n", 33, 33, { id: shellID, cursor: "28" })
                : shellOut("", 9)),
            ...(stopped
              ? [
                  out("shell.remove", { id: shellID, "location[directory]": WORK }),
                  ev("shell.exited", { id: shellID, exit: 143, status: "exited" }),
                  reply("shell.remove", null),
                  ...(stop === "thread" ? interruptSeq(SESSION, false) : []),
                ]
              : []),
          ],
          { replayGate: gate, ...(stop === "stream" ? { version: "2.2.1" as const } : {}) },
        );
        const turn = yield* thread.startTurn("hi");
        if (stop === "poll") {
          yield* harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.type === "command_execution" && e.turnItem.output === "retained\n",
          );
          yield* TestClock.adjust("2 seconds");
        }
        yield* turn.awaitTerminal();
        const commandItemsOf = () =>
          harness
            .eventsOf("turn_item.updated")
            .flatMap((e) => (e.turnItem.type === "command_execution" ? [e.turnItem] : []));
        const commandCountAtLaunch = commandItemsOf().length;
        const pt = thread.currentProviderThread();
        assert.isTrue(yield* session.hasPendingBackgroundWorkForThread!(pt));
        const initialShell = pt.pendingBackgroundTasks?.find((t) => t.taskId === shellID);
        assert.isDefined(initialShell);
        assert.isUndefined(initialShell?.awaited);
        for (const awaited of [true, false, true]) {
          const seen = new Set(harness.events());
          assert.deepEqual(
            yield* session.awaitBackgroundTasks!({
              providerThread: pt,
              taskIds: [shellID, shellID, "sh_unknown"],
              awaited,
            }),
            { matched: [shellID] },
          );
          yield* harness.awaitEventOf(
            "provider_thread.updated",
            (e) =>
              !seen.has(e) &&
              e.providerThread.pendingBackgroundTasks?.some(
                (t) => t.taskId === shellID && (t.awaited === true) === awaited,
              ) === true,
          );
        }
        assert.deepEqual(
          yield* session.awaitBackgroundTasks!({
            providerThread: {
              ...pt,
              nativeThreadRef: {
                driver: OPENCODE_PROVIDER,
                nativeId: "ses_foreign",
                strength: "strong",
              },
            },
            taskIds: [shellID],
            awaited: false,
          }),
          { matched: [] },
        );
        const seen = new Set(harness.events());
        if (stop === "stream") {
          yield* TestClock.adjust("2 seconds");
          yield* harness.awaitEventOf("command_output.delta", (e) => e.chunk === "polled\n");
          gate.release("shell-exit");
        } else if (stop === "thread") yield* turn.interrupt({ requestRuntimeRestart: true });
        else if (stopped) yield* session.stopTask!({ providerThread: pt, taskId: shellID });
        else gate.release("shell-exit");
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => !seen.has(e) && e.providerThread.pendingBackgroundTasks?.length === 0,
        );
        assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(pt));
        assert.deepEqual(
          yield* session.awaitBackgroundTasks!({
            providerThread: pt,
            taskIds: [shellID],
            awaited: true,
          }),
          { matched: [], unmatchedKind: "finished" },
        );
        const commandItems = commandItemsOf();
        const finalCommand = commandItems.at(-1);
        // Polling and reconnect add no running command snapshots; only settlement writes another row.
        assert.equal(commandItems.length, commandCountAtLaunch + 1);
        // One running row stores output so the wire flags it fetchable for detail-only views.
        assert.lengthOf(
          commandItems.filter((i) => i.status === "running" && i.output !== undefined),
          1,
        );
        assert.deepEqual(
          harness.eventsOf("command_output.delta").map((d) => ({
            threadId: d.threadId,
            itemId: d.itemId,
            chunk: d.chunk,
            replace: d.replace,
          })),
          (stop === "stream" ? ["retained\n", "reconnected\n", "polled\n"] : ["retained\n"]).map(
            (chunk, index) => ({
              threadId,
              itemId: finalCommand?.id,
              chunk,
              replace: index === 0 ? true : undefined,
            }),
          ),
        );
        assert.deepInclude(finalCommand, {
          type: "command_execution",
          status: stopped ? "interrupted" : stop === "failed" ? "failed" : "completed",
          ...(stop === "failed" ? { exitCode: 7 } : {}),
          output:
            stop === "burst"
              ? "x".repeat(262127) + "FINAL DIAGNOSTIC\n"
              : stop === "stream"
                ? "retained\nreconnected\npolled\ndone\n"
                : "retained\n",
        });
        assert.isFalse(harness.turnItems().some((i) => i.type === "subagent"));
      }),
  );

  it.effect.each(["shell", "job", "fallback", "settled", "exited"] as const)(
    "recovers only owned native shells using %s inventory",
    (discovery) =>
      Effect.gen(function* () {
        const awaited = discovery === "job";
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const id = "sh_recovered";
        const info = shellInfo(id, {
          status: discovery === "settled" ? "exited" : "running",
          ...(discovery === "settled" ? { exit: 0 } : {}),
        });
        const inventory: Array<ProviderReplayEntry> = [
          ...(discovery === "shell"
            ? []
            : req(
                "job.list",
                { sessionID: SESSION, kind: "shell", descendants: "true" },
                discovery === "fallback"
                  ? { status: 404, body: {} }
                  : {
                      data: [
                        {
                          kind: "shell",
                          shellID: id,
                          sessionID: awaited ? "ses_descendant" : SESSION,
                          command: info.command,
                          status: discovery === "settled" ? "completed" : "running",
                        },
                      ],
                    },
              )),
          ...(discovery === "shell" || discovery === "fallback"
            ? req(
                "shell.list",
                "<any>",
                dirResp([info, shellInfo("sh_other", { metadata: { sessionID: "ses_other" } })]),
              )
            : []),
          ...req("shell.get", { id }, dirResp(info)),
          ...shellOut("retained", 8, 8, { id, cursor: "0" }),
        ];
        const gate = makeProviderReplayGate(["recovered-exit"]);
        const { harness, thread, session } = yield* openResumed(
          discovery === "settled"
            ? []
            : [
                ...(discovery === "exited"
                  ? [ev("shell.exited", { id, exit: 0, status: "exited" }, "recovered-exit")]
                  : []),
                ...shellOut(
                  discovery === "exited" ? " finished" : "",
                  discovery === "exited" ? 17 : 8,
                  discovery === "exited" ? 17 : 8,
                  { id, cursor: "8" },
                ),
                ...(discovery === "exited" ? [] : req("shell.remove", { id })),
              ],
          {
            version: discovery === "shell" ? "2.2.1" : "2.2.6",
            shellRecovery: inventory,
            external: true,
            ...(awaited
              ? {
                  lastRunOrdinal: 7,
                  pendingBackgroundTasks: [
                    {
                      taskId: id,
                      kind: "command" as const,
                      description: info.command,
                      awaited: true,
                    },
                  ],
                }
              : {}),
            replayGate: gate,
          },
        );
        const pt = thread.currentProviderThread();
        assert.deepEqual(
          pt.pendingBackgroundTasks ?? [],
          discovery === "settled"
            ? []
            : [
                {
                  taskId: id,
                  kind: "command",
                  description: info.command,
                  ...(awaited ? { awaited: true } : {}),
                },
              ],
        );
        assert.equal(
          yield* session.hasPendingBackgroundWorkForThread!(pt),
          discovery !== "settled",
        );
        yield* session.stopTask!({ providerThread: pt, taskId: "sh_other" });
        if (discovery === "exited") gate.release("recovered-exit");
        else yield* session.stopTask!({ providerThread: pt, taskId: id });
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "command_execution" && e.turnItem.status !== "running",
        );
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.sessionScoped === true && e.providerThread.pendingBackgroundTasks?.length === 0,
        );
        assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(pt));
        const cmds = harness
          .eventsOf("turn_item.updated")
          .flatMap((e) => (e.turnItem.type === "command_execution" ? [e.turnItem] : []));
        assert.equal(
          cmds.at(-1)?.status,
          discovery === "settled" || discovery === "exited" ? "completed" : "interrupted",
        );
        assert.equal(
          cmds.at(-1)?.output,
          discovery === "exited" ? "retained finished" : "retained",
        );
        assert.equal(cmds.at(-1)?.id, cmds[0]?.id);
        assert.isTrue(
          cmds.every(
            (c) => c.runId === (awaited ? idAllocator.derive.run({ threadId, ordinal: 7 }) : null),
          ),
        );
        const deltas = harness.eventsOf("command_output.delta").map((d) => ({
          threadId: d.threadId,
          itemId: d.itemId,
          chunk: d.chunk,
          replace: d.replace,
        }));
        assert.deepEqual(
          deltas,
          discovery === "settled"
            ? []
            : [
                {
                  threadId: cmds[0]!.threadId,
                  itemId: cmds[0]!.id,
                  chunk: "retained",
                  replace: true,
                },
              ],
        );
      }),
  );

  // "backfilled": history already holds the launch result when the stream comes back.
  it.effect.each(["waiting", "cleared", "unmarked", "backfilled"] as const)(
    "keeps a shell's wait state after reconnect when its launch result arrives late (%s)",
    (mark) =>
      Effect.gen(function* () {
        const info = shellInfo("sh_late");
        const version = mark === "waiting" ? "2.2.1" : "2.2.6";
        const moved = mark !== "waiting";
        const gate = makeProviderReplayGate(["launch", "exit"]);
        const offer =
          yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
        const launch = toolOk(
          "call-late",
          "shell",
          { command: info.command, ...(moved ? {} : { background: true }) },
          [{ type: "text", text: "Launched" }],
          { shellID: info.id },
          false,
          "launch",
        );
        const { harness, session, thread } = yield* openResumed(
          [
            ...promptSeq("<any>", PROMPT_ID),
            execStart(),
            ...(moved ? steerSeq(STEER_ID, "follow up") : []),
            ...launch.slice(0, 2),
            ...(moved
              ? [
                  ev("session.tool.progress", {
                    ...toolOf(SESSION, "call-late"),
                    metadata: { shellID: info.id },
                  }),
                  ...req("session.background", { sessionID: SESSION }),
                  delivered(STEER_ID),
                ]
              : []),
            ...reconnected(
              { [SESSION]: { type: "running" } },
              undefined,
              {
                content:
                  mark === "backfilled"
                    ? [
                        {
                          type: "tool",
                          id: "call-late",
                          name: "shell",
                          executed: false,
                          state: {
                            status: "completed",
                            input: { command: info.command },
                            content: [{ type: "text", text: "Launched" }],
                            metadata: { shellID: info.id },
                          },
                          time: { created: 2, ran: 2, completed: 2 },
                        },
                      ]
                    : [],
              },
              [],
              [
                ...(version === "2.2.1"
                  ? req("shell.list", "<any>", dirResp([info]))
                  : [
                      ...req("rpc.call", "<any>", { output: null }),
                      ...reqData("job.list", { kind: "shell" }, [
                        {
                          kind: "shell",
                          shellID: info.id,
                          sessionID: SESSION,
                          command: info.command,
                          status: "running",
                        },
                      ]),
                    ]),
                ...req("shell.get", { id: info.id }, dirResp(info)),
                ...shellOut("ready", 5),
              ],
            ),
            ...openRequests(),
            ...launch.slice(2),
            execOk(),
            ev("shell.exited", { id: info.id, exit: 0, status: "exited" }, "exit"),
            ...shellOut(" done", 10, 10, { id: info.id, cursor: "5" }),
            ev("session.inbox.enqueued", {
              sessionID: SESSION,
              inboxID: "msg_shell_report",
              item: {
                type: "synthetic",
                delivery: "steer",
                payload: {
                  text: "Shell finished",
                  metadata: { source: "shell", shellID: info.id, state: "completed" },
                },
              },
            }),
            execStart(),
            delivered("msg_shell_report"),
            textEnded("msg_reply", "Checks passed"),
            execOk(),
          ],
          { version, replayGate: gate },
        ).pipe(offerLayer((request) => Deferred.succeed(offer, request).pipe(Effect.asVoid)));
        const turn = yield* thread.startTurn("hi");
        if (moved) yield* turn.steer("follow up");
        yield* Effect.promise(() => gate.waitForReached("launch"));
        const setWait = (awaited: boolean) =>
          session.awaitBackgroundTasks!({
            providerThread: thread.currentProviderThread(),
            taskIds: [info.id],
            awaited,
            needsUserAction: awaited,
          });
        if (mark === "waiting" || mark === "cleared")
          assert.deepEqual(yield* setWait(true), { matched: [info.id] });
        if (mark === "cleared") assert.deepEqual(yield* setWait(false), { matched: [info.id] });
        gate.release("launch");
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, [
          {
            taskId: info.id,
            kind: "command",
            description: info.command,
            ...(mark === "waiting"
              ? { awaited: true, needsUserAction: true }
              : mark === "cleared"
                ? {}
                : { awaited: true }),
          },
        ]);
        gate.release("exit");
        const wake = yield* Deferred.await(offer);
        assert.equal(wake.detail, "Shell finished");
        const continuation = yield* startContinuation(thread, wake);
        assert.equal((yield* continuation.awaitTerminal()).status, "completed");
        assert.deepEqual(asstTexts(harness), ["Checks passed"]);
        assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, []);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        const commands = harness.turnItems().filter((item) => item.type === "command_execution");
        assert.isTrue(commands.every((item) => item.status === "completed"));
        assert.include(
          commands.map((item) => item.output),
          "ready done",
        );
      }),
  );

  it.effect.each(["exited", "stopped"] as const)(
    "does not resurrect a recovered shell when its launch result arrives after it %s",
    (end) =>
      Effect.gen(function* () {
        const info = shellInfo("sh_late");
        const gate = makeProviderReplayGate(["launch"]);
        const launch = toolOk(
          "call-late",
          "shell",
          { command: info.command },
          [{ type: "text", text: "Launched" }],
          { shellID: info.id },
          false,
          "launch",
        );
        const { harness, session, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...steerSeq(STEER_ID, "follow up"),
            ...launch.slice(0, 2),
            ev("session.tool.progress", {
              ...toolOf(SESSION, "call-late"),
              metadata: { shellID: info.id },
            }),
            ...req("session.background", { sessionID: SESSION }),
            delivered(STEER_ID),
            ...reconnected(
              { [SESSION]: { type: "running" } },
              undefined,
              { content: [] },
              [],
              [
                ...req("rpc.call", "<any>", { output: null }),
                ...reqData("job.list", { kind: "shell" }, [
                  {
                    kind: "shell",
                    shellID: info.id,
                    sessionID: SESSION,
                    command: info.command,
                    status: "running",
                  },
                ]),
                ...req("shell.get", { id: info.id }, dirResp(info)),
                ...shellOut("ready", 5),
              ],
            ),
            ...openRequests(),
            ...(end === "exited"
              ? [
                  ev("shell.exited", { id: info.id, exit: 0, status: "exited" }),
                  ...shellOut(" done", 10, 10, { id: info.id, cursor: "5" }),
                ]
              : [
                  ...shellOut("", 5, 5, { id: info.id, cursor: "5" }),
                  ...req("shell.remove", { id: info.id }),
                ]),
            ...launch.slice(2),
            execOk(),
          ],
          { version: "2.2.6", replayGate: gate },
        );
        const turn = yield* thread.startTurn("hi");
        yield* turn.steer("follow up");
        if (end === "stopped") {
          yield* harness.awaitEventOf(
            "provider_thread.updated",
            (event) =>
              event.providerThread.pendingBackgroundTasks?.some(
                (task) => task.taskId === info.id,
              ) === true,
          );
          yield* session.stopTask!({
            providerThread: thread.currentProviderThread(),
            taskId: info.id,
          });
        }
        yield* Effect.promise(() => gate.waitForReached("launch"));
        gate.release("launch");
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, []);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        assert.deepEqual(
          yield* session.awaitBackgroundTasks!({
            providerThread: thread.currentProviderThread(),
            taskIds: [info.id],
            awaited: true,
            needsUserAction: true,
          }),
          { matched: [], unmatchedKind: "finished" },
        );
        const commands = harness.turnItems().filter((item) => item.type === "command_execution");
        assert.deepEqual(
          commands.map((item) => ({ status: item.status, output: item.output })),
          [
            { status: "completed", output: "Launched" },
            {
              status: end === "exited" ? "completed" : "interrupted",
              output: end === "exited" ? "ready done" : "ready",
            },
          ],
        );
      }),
  );

  it.effect("recovers and stops shells launched on either side of a missed session move", () =>
    Effect.gen(function* () {
      const id = "sh_moved";
      const before = { id: "sh_original", "location[directory]": WORK };
      const moved = "/work/opencode2-moved";
      const target = { id, "location[directory]": moved };
      const info = shellInfo(id, { cwd: moved });
      const { harness, session, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execOk(),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...req("rpc.call", "<any>", { output: null }),
          ...reqData(
            "job.list",
            { kind: "shell" },
            [id, before.id].map((shellID) => ({
              kind: "shell",
              shellID,
              sessionID: SESSION,
              command: info.command,
              status: "running",
            })),
          ),
          ...req(
            "shell.get",
            { id, "location[directory]": WORK },
            {
              status: 404,
              body: { _tag: "ShellNotFoundError", id, message: "Not found" },
            },
          ),
          ...reqData(
            "session.get",
            { sessionID: SESSION },
            sessionInfo({ location: { directory: moved } }),
          ),
          ...req("shell.get", target, { location: { directory: moved }, data: info }),
          ...shellOut("ready", 5, 5, target),
          ...req("shell.get", before, dirResp(shellInfo(before.id))),
          ...shellOut("old", 3, 3, before),
          ...activeSeq(),
          ...shellOut("", 5, 5, { ...target, cursor: "5" }),
          ...req("shell.remove", target),
          ...shellOut("", 3, 3, { ...before, cursor: "3" }),
          ...req("shell.remove", before),
        ],
        { version: "2.2.6", processExit: Effect.never },
      );
      yield* thread.turn("hi");
      const { providerThread } = yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.pendingBackgroundTasks?.length === 2,
      );
      yield* session.stopTask!({ providerThread, taskId: id });
      yield* session.stopTask!({ providerThread, taskId: before.id });
      assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
    }),
  );

  it.effect.each(["remove", "lookup", "timeout"] as const)(
    "continues recovering and stopping native work when shell %s fails",
    (failure) =>
      Effect.gen(function* () {
        const ids = ["sh_unreachable", "sh_stoppable"] as const;
        const zOut = (id: string) => shellOut("", 0, 0, { id });
        const gate = makeProviderReplayGate(["recovery-pending", "polled"]);
        const recovery = yield* openResumed(
          [
            ...bgLaunch(CHILD),
            ...zOut(ids[0]),
            ...req(
              "shell.remove",
              { id: ids[0] },
              failure === "remove" ? { status: 500, body: {} } : null,
            ),
            ...zOut(ids[1]),
            ...req("shell.remove", { id: ids[1] }),
            ...interruptSeq(CHILD),
            ...interruptSeq(SESSION),
            execInt(),
            ...(failure === "remove"
              ? [...zOut(ids[0]), ...req("shell.remove", { id: ids[0] })]
              : []),
          ],
          {
            version: "2.2.1",
            replayGate: gate,
            shellRecovery: [
              ...req("shell.list", "<any>", dirResp(ids.map((id) => shellInfo(id)))),
              ...(failure === "timeout"
                ? [
                    ...req("shell.get", { id: ids[0] }, "<hang>"),
                    ev(
                      "session.execution.succeeded",
                      { sessionID: "ses_unrelated" },
                      "recovery-pending",
                    ),
                    ...ids.map((id) => out("shell.output", { id })),
                    ...ids.map(() =>
                      reply(
                        "shell.output",
                        dirResp({ output: "", cursor: 0, size: 0, truncated: false }),
                      ),
                    ),
                    ev("session.execution.succeeded", { sessionID: "ses_unrelated" }, "polled"),
                  ]
                : ids.flatMap((id) => [
                    ...req(
                      "shell.get",
                      { id },
                      id === ids[0] && failure === "lookup"
                        ? { status: 500, body: {} }
                        : dirResp(shellInfo(id)),
                    ),
                    ...(id === ids[0] && failure === "lookup" ? [] : zOut(id)),
                  ])),
            ],
          },
        ).pipe(Effect.forkScoped);
        if (failure === "timeout") {
          yield* Effect.promise(() => gate.waitForReached("recovery-pending"));
          yield* TestClock.adjust("5 seconds");
        }
        const { harness, thread, session } = yield* Fiber.join(recovery);
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.pendingBackgroundTasks?.length === 2,
        );
        assert.sameMembers(
          harness
            .turnItems()
            .flatMap((i) => (i.type === "command_execution" ? [i.nativeItemRef?.nativeId] : [])),
          [...ids],
        );
        if (failure === "timeout") {
          gate.release("recovery-pending");
          yield* Effect.promise(() => gate.waitForReached("polled"));
          gate.release("polled");
        }
        const turn = yield* thread.startTurn("hi");
        yield* harness.awaitEventOf("subagent.updated", (e) => e.subagent.childThreadId !== null);
        yield* turn.interrupt({ requestRuntimeRestart: true });
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        const pt = thread.currentProviderThread();
        assert.equal(yield* session.hasPendingBackgroundWorkForThread!(pt), failure === "remove");
        const isTaskRunning = yield* session.backgroundTaskProbeAfterStop!(pt);
        assert.equal(isTaskRunning(ids[0]), failure === "remove");
        assert.isFalse(isTaskRunning(ids[1]));
        if (failure === "remove") yield* session.stopTask!({ providerThread: pt, taskId: ids[0] });
        assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(pt));
      }),
  );

  it.effect.each([false, true])(
    "handles background subagents on interrupt (userStop=%s)",
    (userStop) =>
      Effect.gen(function* () {
        const { harness, thread, session } = yield* openResumed([
          ...bgLaunch(CHILD),
          ...(userStop ? interruptSeq(CHILD) : []),
          ...interruptSeq(SESSION),
          execInt(),
        ]);
        const mcp = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcp.clear(threadId));
        const turn = yield* thread.startTurn("hi");
        yield* harness.awaitEventOf("subagent.updated", (e) => e.subagent.childThreadId !== null);
        const childResult = { message: "Child note" };
        if (!userStop)
          yield* mcp.recordToolResult(threadId, "send_to_user", childResult, {
            sentMessage: childResult.message,
          });
        yield* turn.interrupt(
          userStop ? { requestRuntimeRestart: true } : { preserveBackgroundWork: true },
        );
        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, "interrupted");
        assert.equal(terminal.childTurnsContinue === true, !userStop);
        assert.equal(yield* session.hasPendingBackgroundWork!, !userStop);
        if (!userStop)
          assert.deepEqual(yield* mcp.takeToolResult(threadId, "send_to_user", childResult), {
            sentMessage: childResult.message,
          });
      }),
  );

  // regression: #66825
  it.effect.each([
    {
      work: "subagent",
      called: [],
      launch: [
        ...subagentStart(SESSION, "call-background", CHILD, "Sleep"),
        returnedRunning(),
        execStart(CHILD),
      ],
      stop: interruptSeq(CHILD),
      after: [execInt(CHILD), ...stoppedWake],
    },
    {
      work: "subagent, called before Stop,",
      called: subagentStart(SESSION, "call-background", CHILD, "Sleep").slice(0, 2),
      launch: [
        ...subagentStart(SESSION, "call-background", CHILD, "Sleep").slice(2),
        returnedRunning(),
        execStart(CHILD),
      ],
      stop: interruptSeq(CHILD),
      after: [execInt(CHILD), ...stoppedWake],
    },
    {
      work: "subagent that already reported",
      called: [],
      launch: [
        ...subagentStart(SESSION, "call-background", CHILD, "Sleep"),
        returnedRunning(),
        execStart(CHILD),
        execOk(CHILD),
        subagentReport("msg_report", "CHILD_OK"),
      ],
      stop: [],
      after: [execStart(), ...interruptSeq(), execInt()],
    },
    {
      work: "pair of shells",
      called: [],
      launch: ["sh_one", "sh_two"].flatMap((id) => [
        ...toolOk(
          `call-${id}`,
          "shell",
          { command: "sleep 600", background: true },
          [{ type: "text", text: "Launched" }],
          { shellID: id },
        ),
        ...shellOut("", 0),
      ]),
      // Both removals go out before either is answered.
      stop: [
        out("shell.output", "<any>"),
        out("shell.output", "<any>"),
        reply("shell.output", dirResp({ output: "", cursor: 0, size: 0, truncated: false })),
        reply("shell.output", dirResp({ output: "", cursor: 0, size: 0, truncated: false })),
        out("shell.remove", { id: "sh_one", "location[directory]": WORK }),
        out("shell.remove", { id: "sh_two", "location[directory]": WORK }),
        reply("shell.remove", null),
        reply("shell.remove", null),
      ],
      after: [],
    },
  ])(
    "stops a background $work launched while Stop is in flight",
    ({ called, launch, stop, after }) =>
      Effect.gen(function* () {
        const offered: Array<string | null> = [];
        const gate = makeProviderReplayGate(["settled"]);
        const { harness, thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...called,
            out("session.interrupt", { sessionID: SESSION }),
            ...launch,
            reply("session.interrupt", { interrupted: true }),
            execInt(),
            ...stop,
            ...after,
            ev("session.usage.updated", { sessionID: SESSION }, "settled"),
            ...promptSeq(),
            execStart(),
            execOk(),
          ],
          { replayGate: gate },
        ).pipe(offerLayer((request) => Effect.sync(() => void offered.push(request.detail))));
        const turn = yield* thread.startTurn("hi");
        yield* turn.awaitStarted();
        if (called.length > 0)
          yield* harness.awaitEventOf("subagent.updated", (e) => e.subagent.title === "Sleep");
        yield* turn.interrupt({ requestRuntimeRestart: true });
        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, "interrupted");
        assert.isUndefined(terminal.childTurnsContinue);
        const events = harness.events();
        const recordedEnd = events.findIndex(
          (e) =>
            e.type === "provider_turn.updated" &&
            e.providerTurn.runAttemptId !== null &&
            e.providerTurn.status === "interrupted",
        );
        assert.isAtLeast(recordedEnd, 0);
        // Slow cleanup must not extend the recorded turn.
        assert.isFalse(
          events
            .slice(0, recordedEnd)
            .some(
              (e) =>
                (e.type === "subagent.updated" && e.subagent.status === "interrupted") ||
                (e.type === "turn_item.updated" &&
                  e.turnItem.type === "command_execution" &&
                  e.turnItem.status === "interrupted"),
            ),
        );
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("settled")));
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        gate.release("settled");
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        assert.deepEqual(offered, []);
      }),
  );

  it.effect("updates a running background subagent's policy on mode change", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed([
        ...bgLaunch(CHILD),
        execOk(),
        ...req("agent.list", "<any>", agentList),
        ...req("session.update", { sessionID: SESSION, permissions: supervisedRules }),
        ...req("session.update", {
          sessionID: CHILD,
          permissions: [...supervisedRules.slice(0, 3), ...mcpRules],
        }),
        ...promptSeq(),
        execOk(),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.equal(
        (yield* thread.turn("hi", { runtimePolicy: policy("approval-required") })).terminal.status,
        "completed",
      );
    }),
  );

  it.effect(
    "settles a failed background subagent and keeps child status routed through parent run",
    () =>
      Effect.gen(function* () {
        const ids = yield* IdAllocator.IdAllocatorV2;
        const childPtId = ids.derive.providerThread({
          driver: OPENCODE_PROVIDER,
          nativeThreadId: CHILD,
          providerInstanceId: instanceId,
        });
        const { harness, thread, session } = yield* openResumed([
          ...launchedAndRunning,
          execOk(),
          execFail({ type: "provider.quota", message: "Rate limit." }, CHILD),
        ]);
        yield* thread.startTurn("hi");
        yield* harness.awaitEventOf(
          "subagent.updated",
          (e) => e.subagent.title === "Sleep" && e.subagent.status === "failed",
        );
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.id === thread.currentProviderThread().id &&
            e.providerThread.pendingBackgroundTasks?.length === 0,
        );
        const childUpdates = harness
          .eventsOf("provider_thread.updated")
          .filter(
            (e) => e.providerThread.id === childPtId && e.providerThread.ownerNodeId !== null,
          );
        assert.includeMembers(
          childUpdates.map((e) => e.providerThread.status),
          ["active", "idle"],
        );
        assert.isFalse(childUpdates.some((e) => e.sessionScoped === true));
        assert.isFalse(
          yield* session.hasPendingBackgroundWorkForThread!(thread.currentProviderThread()),
        );
      }),
  );

  it.effect("a subagent started after the turn ended has a thread the run takes in", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...launchedAndRunning,
        execOk(),
        ...subagentStart(CHILD, "call-deep", DEEP, "Deep"),
        returnedRunning("call-deep", DEEP, CHILD),
      ]);
      yield* thread.startTurn("hi");
      const { subagent: deep } = yield* harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.title === "Deep" && e.subagent.childThreadId !== null,
      );
      const { subagent: sleep } = yield* harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.title === "Sleep" && e.subagent.childThreadId !== null,
      );
      const events = harness.events();
      const root = events.find((e) => e.type === "provider_turn.updated");
      assert(root?.type === "provider_turn.updated" && root.providerTurn.runAttemptId !== null);
      assert(sleep.runId !== null);
      const identity = {
        threadId,
        runId: sleep.runId,
        attemptId: root.providerTurn.runAttemptId,
        providerThreadId: thread.currentProviderThread().id,
      };
      const created = (childThreadId: ThreadId | null) =>
        events.findIndex(
          (e) => e.type === "app_thread.created" && e.appThread.id === childThreadId,
        );
      const ended = events.findIndex((e) => e.type === "turn.terminal");
      assert.isAtLeast(ended, 0);
      assert.isAbove(created(deep.childThreadId), ended);

      let state = makeProviderEventRoutingState({ identity, providerTurnId: null });
      const taken = events.map((event) => {
        const [accepted, next] = routeProviderEvent(event, identity, state);
        state = next;
        return accepted;
      });
      assert.isTrue(taken[created(sleep.childThreadId)]);
      assert.isTrue(taken[created(deep.childThreadId)], "Deep's thread is dropped");
    }),
  );

  it.effect.each(["running", "finished"] as const)(
    "settles a second subagent call to a %s child with the right report",
    (state) =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openResumed(
          state === "running"
            ? [
                ...launchedAndRunning,
                ...callAgain(),
                execOk(),
                execOk(CHILD),
                subagentReport("msg_report", "CHILD_OK"),
              ]
            : [
                ...launchedAndRunning,
                execOk(CHILD),
                ...callAgain(),
                subagentReport("msg_report_1", "FIRST_OK"),
                execStart(CHILD),
                execOk(CHILD),
                execOk(),
                subagentReport("msg_report_2", "SECOND_OK"),
              ],
        );
        yield* thread.startTurn("hi");
        yield* harness.awaitEventOf(
          "subagent.updated",
          (e) => e.subagent.title === "Again" && e.subagent.status === "completed",
        );
        if (state === "running") {
          yield* harness.awaitEventOf(
            "subagent.updated",
            (e) => e.subagent.title === "Sleep" && e.subagent.status === "completed",
          );
          assert.deepEqual(
            Object.fromEntries(
              harness.subagents().map((s) => [s.title, { status: s.status, result: s.result }]),
            ),
            {
              Sleep: { status: "completed", result: "CHILD_OK" },
              Again: { status: "completed", result: "CHILD_OK" },
            },
          );
          return;
        }
        const all = harness.events();
        const secondIdx = all.findIndex(
          (e) =>
            e.type === "provider_turn.updated" &&
            e.providerTurn.nativeTurnRef?.nativeId === `${CHILD}:turn:2`,
        );
        assert.isAtLeast(secondIdx, 0);
        const before = new Map<string, { status: string; result: string | null }>();
        for (const e of all.slice(0, secondIdx))
          if (e.type === "subagent.updated" && e.subagent.title !== null)
            before.set(e.subagent.title, { status: e.subagent.status, result: e.subagent.result });
        assert.deepEqual(Object.fromEntries(before), {
          Sleep: { status: "completed", result: "FIRST_OK" },
          Again: { status: "running", result: null },
        });
        assert.deepInclude(
          harness.subagents().find((s) => s.title === "Again"),
          { status: "completed", result: "SECOND_OK" },
        );
      }),
  );

  it.effect("gives native subagents T3 Code's instructions without the thread's model", () =>
    Effect.gen(function* () {
      const forSubagents = buildRuntimeInstructions({ harness: "OpenCode" });
      const { thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...subagentStart(SESSION, "call-middle", MIDDLE, "Middle", true, forSubagents),
        returnedRunning("call-middle", MIDDLE),
        execStart(MIDDLE),
        ...subagentStart(MIDDLE, "call-deep", DEEP, "Deep", true, forSubagents),
        // A child of a session T3 Code does not own gets nothing.
        ev("session.created", childCreated(CHILD, { parentID: "ses_unowned" })),
        execOk(),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("stops a foreground subagent's background subagent after the turn ended", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<void>();
      const { harness, thread, session } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...subagentStart(SESSION, "call-middle", MIDDLE, "Middle", false),
        execStart(MIDDLE),
        ...subagentStart(MIDDLE, "call-deep", DEEP, "Deep", true),
        returnedRunning("call-deep", DEEP, MIDDLE),
        execStart(DEEP),
        execOk(MIDDLE),
        ev("session.tool.success", {
          ...toolOf(SESSION, "call-middle"),
          content: [{ type: "text", text: `<subagent sessionID="${MIDDLE}" state="completed">` }],
          metadata: { sessionID: MIDDLE, status: "completed", truncated: false },
          executed: false,
        }),
        execOk(),
        ...interruptSeq(DEEP),
        execInt(DEEP),
        subagentReport("msg_deep_report", "DEEP_OK", {
          child: DEEP,
          sid: MIDDLE,
          desc: "Deep",
          state: "cancelled",
        }),
        execStart(MIDDLE),
        ...interruptSeq(SESSION, false),
        ...interruptSeq(MIDDLE),
        execInt(MIDDLE),
        execStart(),
      ]).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
      const { turn, terminal } = yield* thread.turn("hi");
      assert.equal(terminal.status, "completed");
      assert.equal(harness.subagents().find((s) => s.title === "Deep")?.status, "running");
      assert.isTrue(
        yield* session.hasPendingBackgroundWorkForThread!(thread.currentProviderThread()),
      );
      yield* turn.interrupt({ requestRuntimeRestart: true });
      yield* Deferred.await(offered);
      assert.equal(harness.subagents().find((s) => s.title === "Deep")?.status, "interrupted");
      assert.deepEqual(
        harness
          .providerTurns()
          .flatMap((t) =>
            t.nativeTurnRef?.nativeId?.startsWith(`${MIDDLE}:turn:`)
              ? [t.nativeTurnRef.nativeId]
              : [],
          ),
        [`${MIDDLE}:turn:1`],
      );
    }),
  );

  it.effect.each([
    {
      when: "with the next message",
      afterStop: [execInt(CHILD), stoppedReport],
      next: [
        delivered("msg_report"),
        ...callAgain(),
        execStart(CHILD),
        execOk(),
        ...bgWake("msg_report_2", "AGAIN_OK"),
      ],
      again: ["completed"],
    },
    {
      when: "after a call that joined the stopped run",
      afterStop: [],
      next: [...callAgain(), execOk(), execInt(CHILD), ...stoppedWake, execStart()],
      again: ["interrupted"],
    },
  ])("tells a stopped subagent's old report from its next run when it comes $when", (row) =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<string | null>();
      const { harness, thread, session } = yield* openResumed([
        ...launchedAndRunning,
        ...interruptSeq(CHILD),
        // Interrupting the agent also drops the wake this report asked for.
        ...row.afterStop,
        ...interruptSeq(),
        execInt(),
        ...promptSeq(),
        execStart(),
        delivered(turnNativeId(2, yield* DateTime.now)),
        ...row.next,
      ]).pipe(
        offerLayer((request) => Deferred.succeed(offered, request.detail).pipe(Effect.asVoid)),
      );
      const turn = yield* thread.startTurn("hi");
      const { subagent } = yield* harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.childThreadId !== null,
      );
      yield* turn.interrupt({ requestRuntimeRestart: true });
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      // The child's end or cancellation report can still be in flight when Stop settles.
      const isTaskRunning = yield* session.backgroundTaskProbeAfterStop!(
        thread.currentProviderThread(),
      );
      assert.isFalse(isTaskRunning(subagent.nativeTaskRef!.nativeId!));
      if (row.afterStop.length > 0) assert.isFalse(yield* session.hasPendingBackgroundWork!);
      yield* thread.turn("go ahead");
      const detail = yield* Deferred.await(offered);
      if (row.again.includes("completed")) assert.include(detail, "AGAIN_OK");
      else assert.isNull(detail);
      assert.deepEqual(
        harness.subagents().map((each) => each.status),
        ["interrupted", ...row.again],
      );
    }),
  );

  it.effect("reports unanswered Stop as timeout and ignores its late end on the next turn", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["late-end"]);
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          ...req("session.interrupt", { sessionID: SESSION }, "<hang>"),
          ev("session.execution.succeeded", { sessionID: SESSION }, "late-end"),
          ...promptSeq(),
          execStart(),
          execFail({ type: "provider", message: "second turn failed" }),
        ],
        { replayGate: gate },
      );
      const t1 = yield* thread.startTurn("hi");
      const stop = yield* t1.interrupt().pipe(Effect.exit, Effect.forkScoped);
      yield* TestClock.adjust("11 seconds");
      const stopExit = yield* Fiber.join(stop);
      assert.propertyVal(
        Exit.isFailure(stopExit) ? Cause.squash(stopExit.cause) : { _tag: "ok" },
        "_tag",
        "ProviderAdapterInterruptTimeoutError",
      );
      gate.release("late-end");
      assert.equal((yield* t1.awaitTerminal()).status, "interrupted");
      assert.equal((yield* thread.turn("hi")).terminal.failure?.message, "second turn failed");
    }),
  );

  // regression: #65644
  it.effect("sends MCP app notes once with a turn or steer, and again after a compaction", () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = [];
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          ...steerSeq(STEER_ID, "follow up"),
          delivered(STEER_ID),
          execOk(),
          ...promptSeq(),
          execStart(),
          ev("session.compaction.ended", {
            sessionID: SESSION,
            reason: "auto",
            text: "",
            recent: "",
          }),
          execOk(),
          ...promptSeq(),
          execStart(),
          execOk(),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      const turn = yield* thread.startTurn("hi", {
        appContext: [{ key: "mcp_app_item-1", text: "The user picked BLUE" }],
      });
      yield* turn.awaitStarted();
      const appContext = [
        { key: "mcp_app_item-1", text: "The user picked BLUE" },
        { key: "mcp_app_item-2", text: "The user picked RED" },
      ];
      yield* turn.steer("follow up", { appContext });
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      for (const text of ["seen", "compacted"]) {
        const next = yield* thread.startTurn(text, { appContext });
        assert.equal((yield* next.awaitTerminal()).status, "completed");
      }
      const sent = prompts.map((prompt) => JSON.stringify(prompt));
      assert.deepEqual(
        sent.map((prompt) => [prompt.includes("picked BLUE"), prompt.includes("picked RED")]),
        [
          [true, false],
          [false, true],
          [false, false],
          [true, true],
        ],
      );
    }),
  );

  it.effect("sends a prompt under a new ID when a restored database repeats its attempt", () =>
    Effect.gen(function* () {
      const prompts: Array<{ readonly id?: unknown }> = [];
      const run = [...promptSeq("<any>", "<any>"), execStart(), execOk()];
      const { harness, thread } = yield* openResumed([...run, ...run], {
        onPrompt: (input) => prompts.push(input as { readonly id?: unknown }),
      });
      const attemptId = RunAttemptId.make(`attempt:${threadId}:1`);
      for (const text of ["Reply with TWO", "Reply with THREE"]) {
        const turn = yield* thread.startTurn(text, { attemptId });
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        // Rollback and fork cut at the stored ID, so it must be the one OpenCode was sent.
        const stored = harness.eventsOf("provider_turn.updated").at(-1)?.providerTurn.nativeTurnRef;
        assert.equal(stored?.nativeId, prompts.at(-1)?.id);
        yield* TestClock.adjust("1 second");
      }
      assert.lengthOf(prompts, 2);
      assert.notEqual(prompts[0]?.id, prompts[1]?.id);
    }),
  );

  // regression: #65216
  it.effect("ends a turn on Stop when OpenCode dropped it without an event", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...interruptSeq(SESSION, false),
        ...activeSeq(),
        ...activeSeq(),
        ...promptSeq(),
        execStart(),
        execOk(),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("keeps a turn open on Stop while its prompt has not started", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed([
        ...promptSeq(),
        ...interruptSeq(SESSION, false),
        ...interruptSeq(),
        execStart(),
        execInt(),
      ]);
      const turn = yield* thread.startTurn("hi");
      assert.isTrue(Exit.isFailure(yield* turn.interrupt().pipe(Effect.exit)));
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
    }),
  );

  it.effect("checks server after prompt 502 and reports still-stopping on next turn", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...req(
          "session.prompt",
          { sessionID: SESSION, text: "<any>" },
          { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
        ),
        ...activeSeq({ [SESSION]: { type: "running" } }),
        ...interruptSeq(),
      ]);
      yield* thread.startTurn("hi").pipe(Effect.ignore);
      assert.equal(
        (yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 1)).status,
        "failed",
      );
      assert.equal((yield* thread.turn("hi")).terminal.failure?.message, OPENCODE_2_STILL_STOPPING);
    }),
  );

  it.effect("marks the prompt dropped when a turn ends because OpenCode is still stopping", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...req(
          "session.prompt",
          { sessionID: SESSION, text: "<any>" },
          { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
        ),
        ...activeSeq({ [SESSION]: { type: "running" } }),
        ...interruptSeq(),
      ]);
      yield* thread.startTurn("hi").pipe(Effect.ignore);
      yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 1);
      const { terminal } = yield* thread.turn("hi");
      assert.equal(terminal.failure?.message, OPENCODE_2_STILL_STOPPING);
      assert.isTrue(terminal.promptDropped);
    }),
  );

  it.effect("moves session on worktree change and forgets thread when deleted outside T3", () =>
    Effect.gen(function* () {
      const target = "/work/opencode2-feature";
      const h = yield* openHarness(
        withInstructions([
          ...opening,
          ...dirModels(target),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...openRequests(),
          ...activeSeq(),
          ...req("session.move", { sessionID: SESSION, directory: target }),
          ...launchedAndRunning,
          ev("form.created", { form: { ...colorForm, sessionID: CHILD } }),
          execOk(),
          ...req("session.update", { sessionID: CHILD, permissions: "<any>" }),
          ...req(
            "session.prompt",
            { sessionID: SESSION, text: "<any>" },
            {
              status: 404,
              body: {
                _tag: "SessionNotFoundError",
                sessionID: SESSION,
                message: `Session not found: ${SESSION}`,
              },
            },
          ),
        ]),
      );
      const thread = yield* h.ensureThread({
        existingProviderThread: baseProviderThread(yield* DateTime.now),
        runtimePolicy: policy("full-access", target),
      });
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.equal(h.subagents()[0]?.status, "running");
      yield* thread.startTurn("hi").pipe(Effect.ignore);
      assert.deepInclude(yield* h.awaitEventOf("turn.terminal", (e) => e.status === "failed"), {
        threadDisposition: "broken",
      });
      assert.equal(h.subagents()[0]?.status, "failed");
      assert.deepEqual(
        h.requests().map((request) => request.status),
        ["cancelled"],
      );
      const again = yield* thread.startTurn("hi").pipe(Effect.flip);
      assert.equal(again._tag, "ProviderAdapterProtocolError");
      assert.include(again.message, "not registered");
    }),
  );

  it.effect.each([
    {
      name: "approval",
      request: ev("permission.asked", shellAsk),
      method: "permission.reply",
      body: { sessionID: SESSION, requestID: shellAsk.id, decision: "once" },
      response: { decision: "accept" as const },
      outcome: "Success",
    },
    {
      name: "form",
      request: ev("form.created", { form: colorForm }),
      method: "session.form.reply",
      body: { sessionID: SESSION, formID: colorForm.id, answer: { q0: "Red" } },
      response: { answers: { q0: "Red" } },
      outcome: "Failure",
    },
  ] as const)("ends the turn when the $name response cannot be delivered", (s) =>
    Effect.gen(function* () {
      const fail = { status: 500, body: { _tag: "UnknownError", message: "reply failed" } };
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          s.request,
          ...req(s.method, s.body, fail),
          ...req(s.method, s.body, fail),
          ...interruptSeq(),
        ],
        { supervised: true },
      );
      const turn = yield* thread.startTurn("hi", { runtimePolicy: policy("approval-required") });
      const r = yield* turn.awaitRequest();
      const response = yield* turn.respond({ requestId: r.id, ...s.response }).pipe(Effect.result);
      const ended = yield* turn.awaitTerminal();
      assert.equal(ended.status, "failed");
      assert.equal(
        ended.failure?.message,
        "OpenCode is waiting on a request S2Code couldn't answer.",
      );
      assert.equal(response._tag, s.outcome);
    }),
  );

  it.effect(
    "cancels unsupported forms, routes subagent approvals, and keeps session-scoped allows in rules",
    () =>
      Effect.gen(function* () {
        const child = "ses_f0e5aa64cffelFnoQRL0DAA9BH";
        const { thread } = yield* openResumed(
          [
            ...promptSeq(),
            ev(
              "session.created",
              childCreated(child, { title: "Echo", permissions: supervisedRules }),
            ),
            ...instructionsPut(child),
            ev("permission.asked", { ...shellAsk, sessionID: child }),
            ...permReply(shellAsk.id, child),
            ev("permission.replied", { sessionID: child, requestID: shellAsk.id, reply: "once" }),
            ev("permission.asked", shellAsk),
            ...req("session.update", {
              sessionID: SESSION,
              permissions: [
                ...supervisedRules.slice(0, 3),
                rule("shell", "echo *", "allow"),
                ...supervisedRules.slice(3),
              ],
            }),
            ...permReply(shellAsk.id),
            ev("form.created", {
              form: {
                id: colorForm.id,
                sessionID: SESSION,
                title: "MCP auth",
                metadata: { kind: "mcp" },
                fields: [
                  {
                    key: "authorization",
                    type: "external",
                    url: "https://example.com/authorize",
                    title: "Authorize",
                  },
                ],
              },
            }),
            ...req("session.form.cancel", { sessionID: SESSION, formID: colorForm.id }),
          ],
          { supervised: true },
        );
        const turn = yield* thread.startTurn("hi", { runtimePolicy: policy("approval-required") });
        const r1 = yield* turn.awaitRequest();
        assert.equal(r1.nativeRequestRef?.nativeId, shellAsk.id);
        yield* turn.respond({ requestId: r1.id, decision: "accept" });
        yield* turn.respond({
          requestId: (yield* turn.awaitRequest((r) => r.id !== r1.id)).id,
          decision: "acceptForSession",
        });
        const term = yield* turn.awaitTerminal();
        assert.equal(term.status, "failed");
        assert.include(term.failure?.message ?? "", "asked for a link to open");
      }),
  );

  it.effect("reads own attachments without asking and keeps asking for another thread's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-oc2-own-" });
      const attachmentsDir = `${root}/attachments`;
      yield* fs.makeDirectory(attachmentsDir);
      yield* fs.symlink(attachmentsDir, `${root}/link`);
      const own = "11111111-1111-4111-8111-111111111111";
      const other = "22222222-2222-4222-8222-222222222222";
      const readAsk = Effect.fnUntraced(function* (id: string, thread: string, folder: string) {
        const path = `${folder}/${thread}-45678901-1234-1234-1234-123456789abc-csv.csv`;
        yield* fs.writeFileString(path, "a,b");
        const t = toolOf(SESSION, `call_${id}`);
        return [
          ev("session.tool.input.started", { ...t, name: "read" }),
          ev("session.tool.called", { ...t, name: "read", input: { path }, executed: false }),
          ev("permission.asked", {
            id,
            sessionID: SESSION,
            action: "external_directory",
            resources: [`${folder}/*`],
            save: [`${folder}/*`],
            source: { type: "tool", messageID: "msg_assistant", id: t.id },
          }),
          ...permReply(id),
        ];
      });
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          ...(yield* readAsk("per_own", own, attachmentsDir)),
          // OpenCode repeats the path the model wrote, here through a link.
          ...(yield* readAsk("per_other", other, `${root}/link`)),
          execOk(),
        ],
        { supervised: true, attachmentsDir, appThreadId: ThreadId.make(own) },
      );
      const turn = yield* thread.startTurn("hi", { runtimePolicy: policy("approval-required") });
      const request = yield* turn.awaitRequest();
      assert.equal(request.nativeRequestRef?.nativeId, "per_other");
      // Were the shared folder saved for the session, the next expected frame would not match.
      yield* turn.respond({ requestId: request.id, decision: "acceptForSession" });
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  it.effect("allows a thread's extra roots except ones matching siblings", () =>
    Effect.gen(function* () {
      const permissions = [
        ...supervisedRules.slice(0, 3),
        rule("external_directory", "/repos/api/*", "allow"),
        ...supervisedRules.slice(3),
      ];
      const h = yield* openHarness([
        ...opening,
        ...req("agent.list", "<any>", agentList),
        ...reqData(
          "session.create",
          {
            location: { directory: WORK },
            model: { providerID: "opencode", id: "big-pickle" },
            permissions,
          },
          sessionInfo({ permissions }),
        ),
      ]);
      const created = yield* h.ensureThread({
        runtimePolicy: {
          ...policy("approval-required"),
          workspace: { folders: [], extraRoots: ["/repos/api/", "/repos/api?", "/repos/a*"] },
        },
      });
      assert.equal(created.currentProviderThread().nativeThreadRef?.nativeId, SESSION);
    }),
  );

  it.effect.each(["unread", "delivered", "cancelled"] as const)(
    "reports whether OpenCode read a steer before Stop (%s)",
    (receipt) =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openResumed([
          ...promptSeq(),
          execStart(),
          ...steerSeq(STEER_ID, "follow up"),
          ...(receipt === "delivered" ? [delivered(STEER_ID)] : []),
          ...interruptSeq(),
          ...(receipt === "cancelled"
            ? [ev("session.inbox.cancelled", { sessionID: SESSION, inboxID: STEER_ID })]
            : []),
          execInt(),
        ]);
        const turn = yield* thread.startTurn("hi");
        const messageId = yield* turn.steer("follow up");
        yield* turn.interrupt();
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        assert.deepEqual(
          harness.eventsOf("steer.updated").map((e) => [e.messageId, e.status]),
          receipt === "delivered"
            ? [
                [messageId, "pending"],
                [messageId, "completed"],
              ]
            : [[messageId, "pending"]],
        );
      }),
  );

  it.effect("keeps a steer accepted when moving a Code Mode script fails", () =>
    Effect.gen(function* () {
      const script = toolOk("call-script", "execute", { code: "work()" }, [
        { type: "text", text: "Done" },
      ]);
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...script.slice(0, 2),
        ev("session.tool.progress", {
          ...toolOf(SESSION, "call-script"),
          metadata: { background: true },
        }),
        textEnded(ASSISTANT, "Working"),
        ...steerSeq(STEER_ID, "follow up"),
        ...req(
          "session.background",
          { sessionID: SESSION },
          {
            status: 500,
            body: { _tag: "UnknownError", message: "Move failed" },
          },
        ),
        ...script.slice(2),
        delivered(STEER_ID),
        execOk(),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "Working",
      );
      yield* turn.steer("follow up");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(
        harness.eventsOf("steer.updated").map((e) => e.status),
        ["pending", "completed"],
      );
    }),
  );

  it.effect("moves a command to the background when it starts with a steer still unread", () =>
    Effect.gen(function* () {
      const shell = toolOk("call-shell", "shell", { command: "sleep 90" }, [
        { type: "text", text: "Done" },
      ]);
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...steerSeq(STEER_ID, "follow up"),
        ...shell.slice(0, 2),
        ev("session.tool.progress", {
          ...toolOf(SESSION, "call-shell"),
          metadata: { shellID: "sh_1" },
        }),
        ...req("session.background", { sessionID: SESSION }),
        ...shell.slice(2),
        delivered(STEER_ID),
        execOk(),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("follow up");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(
        harness.eventsOf("steer.updated").map((e) => e.status),
        ["pending", "completed"],
      );
    }),
  );

  it.effect("keeps waiting on a command that a steer moved to the background", () =>
    Effect.gen(function* () {
      const shell = toolOk(
        "call-shell",
        "shell",
        { command: "sleep 90" },
        [{ type: "text", text: "Moved to the background" }],
        { shellID: "sh_1", status: "running" },
      );
      const { thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...steerSeq(STEER_ID, "follow up"),
        ...shell.slice(0, 2),
        ev("session.tool.progress", {
          ...toolOf(SESSION, "call-shell"),
          metadata: { shellID: "sh_1" },
        }),
        ...req("session.background", { sessionID: SESSION }),
        ...shell.slice(2),
        ...shellOut("", 0),
        delivered(STEER_ID),
        execOk(),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("follow up");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, [
        { taskId: "sh_1", kind: "command", description: "sleep 90", awaited: true },
      ]);
    }),
  );

  it.effect("keeps waiting on a command that a steer moved while the connection was lost", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed(
        [
          ...promptSeq("<any>", PROMPT_ID),
          execStart(),
          ...steerSeq(STEER_ID, "follow up"),
          ev("session.tool.input.started", { ...toolOf(SESSION, "call-shell"), name: "shell" }),
          ev("session.tool.called", {
            ...toolOf(SESSION, "call-shell"),
            name: "shell",
            input: { command: "sleep 600" },
            executed: false,
          }),
          ev("session.tool.progress", {
            ...toolOf(SESSION, "call-shell"),
            metadata: { shellID: "sh_1" },
          }),
          ...req("session.background", { sessionID: SESSION }),
          // The connection drops before session.tool.success arrives.
          ...reconnected(
            { [SESSION]: { type: "running" } },
            undefined,
            {
              id: "msg_assistant",
              finish: undefined,
              content: [
                {
                  type: "tool",
                  id: "call-shell",
                  name: "shell",
                  executed: false,
                  state: {
                    status: "completed",
                    input: { command: "sleep 600" },
                    content: [{ type: "text", text: "Moved to the background" }],
                    metadata: { shellID: "sh_1", status: "running" },
                  },
                  time: { created: 2, ran: 2, completed: 2 },
                },
              ],
            },
            [],
            [
              ...req("shell.list", "<any>", dirResp([shellInfo("sh_1")])),
              ...req("shell.get", { id: "sh_1" }, dirResp(shellInfo("sh_1"))),
              ...shellOut("", 0),
            ],
          ),
          ...openRequests(),
          delivered(STEER_ID),
          execOk(),
        ],
        { version: "2.2.1" },
      );
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("follow up");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, [
        { taskId: "sh_1", kind: "command", description: "sleep 600", awaited: true },
      ]);
    }),
  );

  it.effect.each(["report", "stop"] as const)(
    "keeps a background script without a shell alive after its turn until %s",
    (end) =>
      Effect.gen(function* () {
        const jobID = "cm_script";
        const gate = makeProviderReplayGate(["script-result"]);
        const offer =
          yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...toolOk(
              "call-script",
              "execute",
              { code: "work()" },
              [{ type: "text", text: "Running" }],
              { jobID },
            ),
            execOk(),
            ...(end === "stop"
              ? [...req("job.cancel", { id: jobID }), ...interruptSeq(SESSION, false)]
              : [
                  ev(
                    "session.inbox.enqueued",
                    {
                      sessionID: SESSION,
                      inboxID: "msg_script",
                      item: {
                        type: "synthetic",
                        delivery: "steer",
                        payload: {
                          text: "Script done",
                          metadata: { source: "codemode", jobID, state: "completed" },
                        },
                      },
                    },
                    "script-result",
                  ),
                  execStart(),
                  delivered("msg_script"),
                  textEnded("msg_reply", "All done"),
                  execOk(),
                ]),
          ],
          { replayGate: gate },
        ).pipe(offerLayer((request) => Deferred.succeed(offer, request).pipe(Effect.asVoid)));
        const { turn } = yield* thread.turn("hi");
        const providerThread = thread.currentProviderThread();
        yield* session.unloadThread!({ providerThread });
        assert.isTrue(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
        assert.deepEqual(
          providerThread.pendingBackgroundTasks?.map((task) => task.taskId),
          [jobID],
        );
        if (end === "stop") yield* turn.interrupt({ requestRuntimeRestart: true });
        else {
          gate.release("script-result");
          const continuation = yield* startContinuation(thread, yield* Deferred.await(offer));
          assert.equal((yield* continuation.awaitTerminal()).status, "completed");
        }
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }),
  );

  it.effect("leaves an earlier turn's script running when another turn is interrupted", () =>
    Effect.gen(function* () {
      const jobID = "cm_script";
      const { thread, session } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...toolOk(
          "call-script",
          "execute",
          { code: "work()" },
          [{ type: "text", text: "Running" }],
          { jobID },
        ),
        execOk(),
        ...interruptSeq(SESSION, false),
      ]);
      yield* thread.turn("hi");
      const providerThread = thread.currentProviderThread();
      yield* session.interruptTurn({
        providerThread,
        providerTurnId: ProviderTurnId.make("another-turn"),
      });
      assert.isTrue(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
    }),
  );

  it.effect("retains a thread across failed script discovery on resume and reconnect", () =>
    Effect.gen(function* () {
      const query = { sessionID: SESSION, kind: "codemode", status: "running" };
      const unavailable = req("job.list", query, { status: 503, body: {} });
      const job = { kind: "codemode", sessionID: SESSION, status: "running" };
      const gate = makeProviderReplayGate(["disconnect"]);
      const inventory = [
        ...req("rpc.call", "<any>", { output: null }),
        ...reqData("job.list", { kind: "shell" }, []),
      ];
      const harness = yield* openHarness(
        [
          ...opening,
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...openRequests(),
          ...activeSeq(),
          ...inventory,
          ...unavailable,
          ...unavailable,
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...reqData("job.list", query, [
            { ...job, id: "cm_done" },
            { ...job, id: "cm_running" },
            { ...job, id: "cm_other", sessionID: CHILD },
          ]),
          ev("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_prior" }, "disconnect"),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...inventory,
          ...activeSeq(),
          ...unavailable,
          ...reqData("job.list", query, [{ ...job, id: "cm_running" }]),
          ...req("job.cancel", { id: "cm_running" }),
        ],
        { version: "2.3.1", replayGate: gate },
      );
      const { session } = harness;
      const thread = yield* harness.ensureThread({
        existingProviderThread: baseProviderThread(yield* DateTime.now),
      });
      const unresolved = thread.currentProviderThread();
      yield* session.unloadThread!({ providerThread: unresolved });
      assert.isTrue(yield* session.hasPendingBackgroundWorkForThread!(unresolved));
      const isTaskRunning = yield* session.backgroundTaskProbeAfterStop!({
        ...unresolved,
        pendingBackgroundTasks: [
          { taskId: "cm_running", kind: "background_task" },
          { taskId: "stopped", kind: "subagent" },
        ],
      });
      assert.isTrue(isTaskRunning("cm_running"));
      assert.isFalse(isTaskRunning("stopped"));
      const providerThread = yield* session.resumeThread({ providerThread: unresolved });
      assert.deepEqual(
        providerThread.pendingBackgroundTasks?.map((t) => t.taskId),
        ["cm_done", "cm_running"],
      );
      yield* session.unloadThread!({ providerThread });
      assert.isTrue(yield* session.hasPendingBackgroundWork!);
      gate.release("disconnect");
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) =>
          event.sessionScoped === true &&
          event.providerThread.pendingBackgroundTasks?.length === 1 &&
          event.providerThread.pendingBackgroundTasks[0]?.taskId === "cm_running",
      );
      yield* session.stopTask!({ providerThread, taskId: "cm_running" });
      assert.isFalse(yield* session.hasPendingBackgroundWork!);
    }),
  );

  it.effect("keeps a rejected steer unconfirmed through Stop", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...req("session.prompt", "<any>", {
          status: 400,
          body: { _tag: "InvalidRequestError", message: "Invalid prompt" },
        }),
        ...interruptSeq(),
        execInt(),
      ]);
      const turn = yield* thread.startTurn("hi");
      const result = yield* turn.steer("follow up").pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.deepEqual(
        harness.eventsOf("steer.updated").map((e) => e.status),
        ["pending"],
      );
    }),
  );

  it.effect.each(["before", "during"] as const)(
    "skips a retry when delivery arrives %s its skill lookup",
    (timing) =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const gate = makeProviderReplayGate(["late-receipt"]);
        const skill = {
          id: "greet",
          name: "greet",
          path: `${WORK}/.opencode/skills/greet/SKILL.md`,
          content: "Say hello.",
        };
        const skills = req("skill.list", { "location[directory]": WORK }, dirResp([skill]));
        let lookups = 0;
        const prompts: Array<unknown> = [];
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...skills,
            ...req("session.prompt", "<any>", {
              status: 500,
              body: { _tag: "UnknownError", message: "Lost reply" },
            }),
            ...(timing === "during" ? skills : []),
            ev(
              "session.inbox.delivered",
              { sessionID: SESSION, inboxID: STEER_ID },
              "late-receipt",
            ),
            textEnded(ASSISTANT, "Got it"),
            ...interruptSeq(),
            execInt(),
          ],
          {
            replayGate: gate,
            onPrompt: (input) => prompts.push(input),
            beforeResponse: (path) =>
              path === "/api/skill" && ++lookups === 2 ? Deferred.await(release) : Effect.void,
          },
        );
        const turn = yield* thread.startTurn("hi");
        const send = turn.steer("$greet again", { messageId: STEER_MSG_ID });
        assert.isTrue(Exit.isFailure(yield* Effect.exit(send)));
        const retry = timing === "during" ? yield* Effect.forkScoped(send) : undefined;
        gate.releaseAll();
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "Got it",
        );
        yield* Deferred.succeed(release, undefined);
        if (retry) yield* Fiber.join(retry);
        else yield* send;
        yield* turn.interrupt();
        yield* turn.awaitTerminal();
        assert.lengthOf(prompts, 2);
        assert.deepEqual(
          harness.eventsOf("steer.updated").map((e) => e.status),
          ["pending", "completed"],
        );
      }),
  );

  it.effect.each(["delivered", "answered", "pending", "cancelled"] as const)(
    "reconciles a %s steer after reconnect without losing its execution",
    (delivery) =>
      Effect.gen(function* () {
        const nextId = MessageId.make(`message:${threadId}:steer:2`);
        const nextInbox = `msg_t3_steer_${SESSION}:${nextId}`;
        const reconnect = reconnected(
          {},
          "succeeded",
          {},
          delivery === "delivered" || delivery === "answered" ? [STEER_ID, nextInbox] : [],
        );
        const atPromptStart = delivery === "delivered" || delivery === "pending" ? true : undefined;
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq("<any>", PROMPT_ID),
            ...(delivery === "pending" ? [goalEv(nativeGoal("active"))] : []),
            ...steerSeq(STEER_ID, "steered"),
            ...steerSeq(nextInbox, "steered"),
            ...(delivery === "answered"
              ? [textEnded("msg_assistant_gap", "Sent while down.")]
              : []),
            ...reconnect.slice(0, 2),
            ...(delivery === "pending"
              ? [...req("rpc.call", "<any>", { output: { unreadable: true } }), ...emptyShells]
              : []),
            ...reconnect.slice(2),
            ...(delivery === "cancelled"
              ? [
                  out("session.inbox.list", { sessionID: SESSION }),
                  reply("session.inbox.list", { data: [] }),
                  out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
                  reply("message.list", {
                    data: [
                      {
                        id: "msg_idle_gap",
                        time: { created: 3 },
                        type: "idle",
                        outcome: "succeeded",
                      },
                    ],
                    cursor: {},
                  }),
                ]
              : []),
            ...(delivery === "pending"
              ? [
                  execStart(),
                  delivered(STEER_ID),
                  delivered(nextInbox),
                  textEnded("msg_delayed_steer", "Steer processed"),
                  execOk(),
                ]
              : []),
          ],
          delivery === "pending" ? { version: "2.2.5" } : undefined,
        );
        const turn = yield* thread.startTurn("hi");
        yield* turn.steer("steered");
        yield* turn.steer("steered", { messageId: nextId });
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.deepEqual(
          harness.eventsOf("steer.updated").map((e) => [e.messageId, e.status, e.atPromptStart]),
          [
            [STEER_MSG_ID, "pending", undefined],
            [nextId, "pending", undefined],
            [STEER_MSG_ID, delivery === "cancelled" ? "cancelled" : "completed", atPromptStart],
            [nextId, delivery === "cancelled" ? "cancelled" : "completed", atPromptStart],
          ],
        );
        if (delivery === "pending") assert.include(asstTexts(harness), "Steer processed");
      }),
  );

  it.effect.each([
    "missing cancellation",
    "pending steer",
    "newer execution",
    "stalled prompt reply",
    "missing inbox events",
    "failed execution",
  ] as const)("settles a steered turn with a %s", (scenario) =>
    Effect.gen(function* () {
      const steerId = STEER_ID;
      const steer = {
        id: steerId,
        sessionID: SESSION,
        time: { created: 2 },
        type: "user",
        payload: { text: "steered" },
        delivery: "steer",
      };
      const inboxRequest = out("session.inbox.list", { sessionID: SESSION });
      const historyRequest = out("message.list", {
        sessionID: SESSION,
        order: "desc",
        limit: "50",
      });
      const inboxReads = yield* Queue.unbounded<void>();
      const retryDelays = [2, 4, 8, 16, 25, 25, 25];
      let reads = 0;
      const cancelled = scenario === "missing cancellation";
      const pending = scenario === "pending steer";
      const delayed = scenario === "stalled prompt reply";
      const missingEvents = scenario === "missing inbox events";
      const failed = scenario === "failed execution";
      const continues = pending || scenario === "newer execution";
      let holdPromptResponse = false;
      const gate = makeProviderReplayGate(["next-execution"]);
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq("<any>", PROMPT_ID),
          execStart(),
          out("session.prompt", { sessionID: SESSION, id: steerId, text: "steered" }),
          reply("session.prompt", { data: steer }),
          ...(delayed
            ? [
                ev("session.inbox.enqueued", {
                  sessionID: SESSION,
                  inboxID: steerId,
                  item: { type: "user", delivery: "steer", payload: { text: "steered" } },
                }),
              ]
            : []),
          failed
            ? ev("session.execution.failed", {
                sessionID: SESSION,
                error: { type: "provider.unknown", message: "Execution failed" },
              })
            : execOk(),
          ...(cancelled
            ? [
                inboxRequest,
                reply("session.inbox.list", { data: [steer] }),
                ...retryDelays.flatMap(() => [
                  inboxRequest,
                  reply("session.inbox.list", { data: [] }),
                  ev("server.heartbeat", {}),
                ]),
              ]
            : []),
          ...(failed
            ? []
            : [inboxRequest, reply("session.inbox.list", { data: pending ? [steer] : [] })]),
          ...(pending || failed
            ? []
            : [
                historyRequest,
                reply("message.list", {
                  data: [
                    ...(scenario === "newer execution"
                      ? [{ id: steerId, time: { created: 5 }, type: "user", text: "steered" }]
                      : []),
                    {
                      id: "msg_sessionexecutionsucceeded0000",
                      time: { created: 4 },
                      type: "idle",
                      outcome: "succeeded",
                    },
                    ...(missingEvents
                      ? [{ id: steerId, time: { created: 2 }, type: "user", text: "steered" }]
                      : []),
                  ],
                  cursor: {},
                }),
              ]),
          ...(continues
            ? [
                ev("session.execution.started", { sessionID: SESSION }, "next-execution"),
                ev("session.inbox.delivered", { sessionID: SESSION, inboxID: steerId }),
                ev("session.text.ended", {
                  sessionID: SESSION,
                  assistantMessageID: "msg_pending_steer_reply",
                  ordinal: 0,
                  text: "Pending steer processed",
                }),
                execOk(),
              ]
            : []),
        ],
        {
          replayGate: gate,
          beforeResponse: (path) => {
            if (holdPromptResponse && path === `/api/session/${SESSION}/prompt`) {
              return Effect.never;
            }
            if (cancelled && path === `/api/session/${SESSION}/inbox`) {
              reads += 1;
              const stalled = reads > 1 && reads <= 1 + retryDelays.length;
              const respond = stalled ? Effect.never : Effect.void;
              return Queue.offer(inboxReads, undefined).pipe(Effect.andThen(respond));
            }
            return Effect.void;
          },
        },
      );
      const turn = yield* thread.startTurn("hi");
      holdPromptResponse = delayed || missingEvents || cancelled || failed;
      const steering = yield* turn.steer("steered").pipe(Effect.result, Effect.forkScoped);
      if (cancelled) {
        yield* Queue.take(inboxReads);
        assert.deepInclude(yield* Fiber.join(steering), { _tag: "Success" });
        yield* TestClock.adjust("2 seconds");
        for (const delay of retryDelays) {
          yield* Queue.take(inboxReads);
          // The stalled read times out after five seconds, then the backoff runs.
          yield* TestClock.adjust(`${5 + delay} seconds`);
        }
      } else if (continues) {
        yield* Effect.promise(() => gate.waitForReached("next-execution"));
        yield* TestClock.adjust(0);
        gate.release("next-execution");
      }
      const terminal = yield* turn.awaitTerminal();
      assert.deepInclude(yield* Fiber.join(steering), { _tag: failed ? "Failure" : "Success" });
      assert.deepInclude(terminal, { status: failed ? "failed" : "completed" });
      if (continues) {
        assert.include(asstTexts(harness), "Pending steer processed");
        assert.deepEqual(
          harness.eventsOf("steer.updated").map((event) => event.status),
          ["pending", "completed"],
        );
      }
    }).pipe(
      // The midpoint of the backoff's jitter, so each delay is exact.
      Effect.provideService(Random.Random, {
        nextDoubleUnsafe: () => 0.5,
        nextIntUnsafe: () => 0,
      }),
    ),
  );

  it.effect("does not place a steer found in history after the answer it already got", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        execStart(),
        ...steerSeq(STEER_ID, "steered"),
        textEnded("msg_steer_reply", "Steer processed"),
        execOk(),
        out("session.inbox.list", { sessionID: SESSION }),
        reply("session.inbox.list", { data: [] }),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
        reply("message.list", {
          data: [
            {
              id: "msg_sessionexecutionsucceeded0000",
              time: { created: 4 },
              type: "idle",
              outcome: "succeeded",
            },
            { id: STEER_ID, time: { created: 2 }, type: "user", text: "steered" },
          ],
          cursor: {},
        }),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("steered");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.include(asstTexts(harness), "Steer processed");
      assert.deepEqual(
        harness.eventsOf("steer.updated").map((e) => [e.status, e.atPromptStart]),
        [
          ["pending", undefined],
          ["completed", undefined],
        ],
      );
    }),
  );

  it.effect.each([
    { answer: "refused", status: 400, tag: "InvalidRequestError" },
    { answer: "lost", status: 502, tag: "UnknownError" },
  ])("ends a turn whose first steer was $answer and second was read unseen", ({ status, tag }) =>
    Effect.gen(function* () {
      const lostMessage = MessageId.make("message:opencode2-adapter:lost-steer");
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        execStart(),
        ...req("session.prompt", "<any>", { status, body: { _tag: tag, message: "failed" } }),
        ...steerSeq(STEER_ID, "steered"),
        execOk(),
        ...reqData("session.inbox.list", { sessionID: SESSION }, []),
        ...msgList(
          [
            {
              id: "msg_sessionexecutionsucceeded0000",
              time: { created: 4 },
              type: "idle",
              outcome: "succeeded",
            },
            { id: STEER_ID, time: { created: 2 }, type: "user", text: "steered" },
          ],
          { limit: "50" },
        ),
      ]);
      const turn = yield* thread.startTurn("hi");
      const lost = yield* turn.steer("lost", { messageId: lostMessage }).pipe(Effect.result);
      assert.deepInclude(lost, { _tag: "Failure" });
      yield* turn.steer("steered");
      yield* harness
        .awaitEventOf(
          "steer.updated",
          (event) => event.messageId === STEER_MSG_ID && event.status === "completed",
        )
        .pipe(Effect.timeout("5 seconds"), TestClock.withLive);
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  it.effect("checks a second steer without restarting the current inbox read", () =>
    Effect.gen(function* () {
      const inboxRead = yield* Deferred.make<void>();
      const releaseInbox = yield* Deferred.make<void>();
      const firstMessage = MessageId.make("message:opencode2-adapter:first-steer");
      const secondMessage = MessageId.make("message:opencode2-adapter:second-steer");
      const inbox = [
        out("session.inbox.list", { sessionID: SESSION }),
        reply("session.inbox.list", { data: [] }),
      ];
      const history = [
        out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
        reply("message.list", {
          data: [
            {
              id: "msg_sessionexecutionsucceeded0000",
              time: { created: 4 },
              type: "idle",
              outcome: "succeeded",
            },
          ],
          cursor: {},
        }),
      ];
      const { thread } = yield* openResumed(
        [
          ...promptSeq("<any>", PROMPT_ID),
          execStart(),
          ...steerSeq(`msg_t3_steer_${SESSION}:${firstMessage}`, "steered"),
          execOk(),
          ...inbox,
          ...steerSeq(`msg_t3_steer_${SESSION}:${secondMessage}`, "steered"),
          ...history,
          ...inbox,
          ...history,
        ],
        {
          beforeResponse: (path) =>
            path !== `/api/session/${SESSION}/inbox`
              ? Effect.void
              : Deferred.succeed(inboxRead, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseInbox)),
                ),
        },
      );
      const turn = yield* thread.startTurn("hi");
      const send = (messageId: MessageId) => turn.steer("steered", { messageId });
      yield* send(firstMessage);
      yield* Deferred.await(inboxRead);
      yield* send(secondMessage);
      yield* Deferred.succeed(releaseInbox, undefined);
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  it.effect(
    "ends a turn finished during disconnect with the server's outcome and partial usage",
    () =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openResumed([
          ...promptSeq("<any>", PROMPT_ID),
          stepStarted("msg_before_gap"),
          stepEnded(
            { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
            "tool-calls",
            "msg_before_gap",
          ),
          ...reconnected({}, "succeeded"),
        ]);
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        assert.includeMembers(turnItemTags(harness), [
          "assistant_message:completed",
          "command_execution:completed",
        ]);
        const usage = harness
          .providerTurns()
          .findLast((t) => t.completedAt !== null)?.turnTokenUsage;
        assert.deepInclude(usage, { usageStatus: "partial", inputTokens: 100, outputTokens: 10 });
        assert.notProperty(usage, "models");
      }),
  );

  it.effect("shows a tool aborted during disconnect as interrupted, as the live stream does", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        ...reconnected({}, undefined, {
          content: [
            {
              type: "tool",
              id: "call_gap",
              name: "webfetch",
              executed: false,
              state: {
                status: "error",
                input: { url: "http://127.0.0.1/slow", format: "text" },
                error: { type: "aborted", message: "Tool execution interrupted" },
              },
              time: { created: 2, ran: 2, completed: 2 },
            },
          ],
          finish: undefined,
        }),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "interrupted");
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .filter((e) => e.turnItem.nativeItemRef?.nativeId === "call_gap")
          .map((e) => e.turnItem.status),
        ["interrupted"],
      );
    }),
  );

  it.effect(
    "reports a background subagent lost with the OpenCode server after its parent's turn",
    () =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openResumed([
          ...launchedAndRunning,
          execOk(),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...activeSeq(),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...promptSeq(),
          execOk(),
        ]);
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        yield* harness.awaitEventOf("subagent.updated", (e) => e.subagent.status === "interrupted");
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        assert.deepEqual(
          harness
            .eventsOf("background_work.lost")
            .flatMap((e) => e.tasks.map((task) => [e.threadId, task.taskId])),
          [[threadId, "call-background"]],
        );
      }),
  );

  it.effect.each(["exited", "dropped"] as const)(
    "reports a background command lost with the OpenCode server only if it exited: %s",
    (server) =>
      Effect.gen(function* () {
        const id = "sh_lost";
        const gate = makeProviderReplayGate(["server-gone"]);
        const { harness, thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...toolOk(
              "call-shell",
              "shell",
              { command: "sleep 600", background: true },
              [{ type: "text", text: "Launched" }],
              { shellID: id },
            ),
            ...shellOut("", 0),
            execOk(),
            ev("session.execution.succeeded", { sessionID: "ses_unrelated" }, "server-gone"),
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            ...emptyShells,
            ...req(
              "shell.get",
              { id },
              { status: 404, body: { _tag: "ShellNotFoundError", id, message: "Not found" } },
            ),
            ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
            ...promptSeq(),
            execOk(),
          ],
          {
            version: "2.2.1",
            replayGate: gate,
            ...(server === "dropped" ? { processExit: Effect.never } : {}),
          },
        );
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        yield* session.awaitBackgroundTasks!({
          providerThread: thread.currentProviderThread(),
          taskIds: [id],
          awaited: true,
        });
        gate.release("server-gone");
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "command_execution" && e.turnItem.status === "interrupted",
        );
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        assert.deepEqual(
          harness
            .eventsOf("background_work.lost")
            .flatMap((e) =>
              e.tasks.map((task) => [e.threadId, task.taskId, task.awaited === true]),
            ),
          server === "exited" ? [[threadId, id, true]] : [],
        );
      }),
  );

  it.effect("keeps a thread loaded until its lost background command is reported", () =>
    Effect.gen(function* () {
      const id = "sh_lost";
      const attempts = yield* Queue.unbounded<void>();
      const { harness, thread, session } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          ...toolOk(
            "call-shell",
            "shell",
            { command: "sleep 600", background: true },
            [{ type: "text", text: "Launched" }],
            { shellID: id },
          ),
          ...shellOut("", 0),
          execOk(),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...emptyShells,
          ...req(
            "shell.get",
            { id },
            { status: 404, body: { _tag: "ShellNotFoundError", id, message: "Not found" } },
          ),
          ...req("session.active", undefined, { status: 503, body: { message: "Recovering" } }),
          ...activeSeq(),
        ],
        {
          version: "2.2.1",
          beforeResponse: (p) =>
            p === "/api/session/active"
              ? Queue.offer(attempts, undefined).pipe(Effect.asVoid)
              : Effect.void,
        },
      );
      yield* Queue.take(attempts);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      const providerThread = thread.currentProviderThread();
      yield* Queue.take(attempts);
      assert.isTrue(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
      assert.isTrue(yield* session.hasPendingBackgroundWork!);
      yield* session.unloadThread!({ providerThread });
      yield* TestClock.adjust("30 seconds");
      const lost = yield* harness.awaitEventOf("background_work.lost", () => true);
      assert.deepEqual(
        lost.tasks.map((task) => task.taskId),
        [id],
      );
      assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
    }),
  );

  it.effect("reports no lost subagent when only the event stream dropped", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed(
        [
          ...launchedAndRunning,
          execOk(),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...activeSeq(),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...promptSeq(),
          execOk(),
        ],
        { processExit: Effect.never },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      yield* harness.awaitEventOf("subagent.updated", (e) => e.subagent.status === "interrupted");
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.deepEqual(harness.eventsOf("background_work.lost"), []);
    }),
  );

  it.effect.each([
    "external awaited",
    "external unmarked",
    "owned awaited",
    "owned unmarked",
  ] as const)(
    "reports a shell that vanished while the stream was down only when the agent waits on it (%s)",
    (mode) =>
      Effect.gen(function* () {
        const [server, mark] = mode.split(" ") as ["external" | "owned", "awaited" | "unmarked"];
        const info = shellInfo("sh_lost");
        const gate = makeProviderReplayGate(["drop"]);
        const { harness, session, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...toolOk(
              "call-lost",
              "shell",
              { command: info.command, background: true },
              [{ type: "text", text: "Launched" }],
              { shellID: info.id },
            ),
            ...shellOut("", 0),
            execOk(),
            ...promptSeq(),
            execOk(),
            ev("shell.exited", { id: "sh_unrelated", exit: 0, status: "exited" }, "drop"),
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            ...req("rpc.call", "<any>", { output: null }),
            ...reqData("job.list", { kind: "shell" }, []),
            ...req(
              "shell.get",
              { id: info.id },
              {
                status: 404,
                body: { _tag: "ShellNotFoundError", id: info.id, message: "Not found" },
              },
            ),
            ...(server === "owned" && mark === "unmarked" ? activeSeq() : []),
            ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
            ...promptSeq(),
            execOk(),
          ],
          // An external server shows no process exit, so only the missing shell tells of its loss.
          {
            version: "2.2.6",
            replayGate: gate,
            ...(server === "external" ? { external: true } : {}),
          },
        );
        const launched = yield* thread.turn("hi");
        assert.equal(launched.terminal.status, "completed");
        if (mark === "awaited") {
          assert.deepEqual(
            yield* session.awaitBackgroundTasks!({
              providerThread: thread.currentProviderThread(),
              taskIds: [info.id],
              awaited: true,
            }),
            { matched: [info.id] },
          );
        }
        // A later run that ends before the stream drops must not take the loss from its owner.
        const later = yield* thread.turn("hi");
        assert.equal(later.terminal.status, "completed");
        assert.notEqual(later.turn.runId, launched.turn.runId);
        gate.release("drop");
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "command_execution" && e.turnItem.status === "interrupted",
        );
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, []);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        const expectedLost = server === "owned" || mark === "awaited";
        if (expectedLost && mark === "awaited") {
          // A delegated task holds for the note only when the report precedes the emptied roster.
          const events = harness.events();
          const listed = events
            .slice(
              0,
              events.findIndex((e) => e.type === "background_work.lost"),
            )
            .flatMap((e) =>
              e.type === "provider_thread.updated"
                ? [e.providerThread.pendingBackgroundTasks ?? []]
                : [],
            );
          assert.lengthOf(listed.at(-1) ?? [], 1);
        }
        assert.deepEqual(
          harness.eventsOf("background_work.lost").map((e) => [e.threadId, e.tasks]),
          expectedLost
            ? [
                [
                  threadId,
                  [
                    {
                      taskId: info.id,
                      kind: "command",
                      description: info.command,
                      ...(mark === "awaited" ? { awaited: true } : {}),
                      runId: launched.turn.runId,
                    },
                  ],
                ],
              ]
            : [],
        );
      }),
  );

  it.effect.each([200, 503] as const)(
    "finishes a workspace command with no execution after HTTP %s status check",
    (status) =>
      Effect.gen(function* () {
        const before = [idleMsg("msg_idle_before", "succeeded", 1)];
        const { thread, session } = yield* openResumed([
          ...commandSeq("noop", "", before),
          ...(status === 200
            ? [...activeSeq(), ...msgList(before)]
            : req("session.active", undefined, { status, body: { message: "Unavailable" } })),
        ]);
        const turn = yield* thread.startTurn("/noop");
        assert.notEqual(session.providerSession.status, "running");
        assert.equal((yield* turn.awaitTerminal()).status, status === 200 ? "completed" : "failed");
      }),
  );

  it.effect(
    "handles post-reply command failures and rescans $skills once OpenCode finishes scanning",
    () =>
      Effect.gen(function* () {
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const prompts: Array<unknown> = [];
        const greet = {
          id: "greet",
          name: "greet",
          path: `${WORK}/.opencode/skills/greet/SKILL.md`,
          content: "Say hello.",
        };
        const { thread, session } = yield* openResumed(
          [
            ...commandSeq("quick"),
            ...activeSeq(),
            ...msgList([
              idleMsg("msg_idle_quick", "failed"),
              userMsg("msg_user_quick", "Answer quickly"),
            ]),
            execStart(),
            execFail({ type: "provider", message: "The model failed." }),
            ...req("skill.list", { "location[directory]": WORK }, dirResp([])),
            ...dirModels(WORK),
            ...req("skill.list", { "location[directory]": WORK }, dirResp([greet])),
            ...promptSeq(),
            execOk(),
          ],
          { onPrompt: (i) => prompts.push(i) },
        ).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
        assert.equal((yield* thread.turn("/quick")).terminal.status, "failed");
        assert.lengthOf(offers, 0);
        assert.isFalse(
          yield* session.hasPendingBackgroundWorkForThread!(thread.currentProviderThread()),
        );
        assert.equal((yield* thread.turn("$greet again")).terminal.status, "completed");
        assert.deepInclude(prompts[0], { skills: [{ id: "greet" }] });
      }),
  );

  it.effect.each(["listed", "unlisted", "unavailable"] as const)(
    "[#65641] holds pending context back only from a grouped command that runs: %s",
    (state) =>
      Effect.gen(function* () {
        const listed = state === "listed";
        const text = "Earlier history\n\nUser message:\n/git/hello WORLD";
        const { thread, harness } = yield* openResumed(
          listed
            ? [...commandSeq("git/hello", "WORLD"), ...activeSeq(), ...msgList([])]
            : [
                ...req(
                  "command.list",
                  "<any>",
                  state === "unlisted"
                    ? dirResp([])
                    : { status: 503, body: { message: "Unavailable" } },
                ),
                ...promptSeq(text),
                execOk(),
              ],
        );
        const steps: Array<string> = [];
        const { terminal } = yield* thread.turn(text, {
          onPromptOffer: Effect.sync(() => void steps.push("context")),
          bareCommand: {
            text: "/git/hello WORLD",
            onSend: Effect.sync(() => void steps.push("bare")),
          },
        });
        assert.equal(terminal.status, "completed");
        assert.deepEqual(steps, [listed ? "bare" : "context"]);
        assert.equal(
          harness.eventsOf("provider_turn.updated").at(-1)?.providerTurn.contextDeferred,
          listed ? true : undefined,
        );
      }),
  );

  it.effect("loads only the $skills the user's own message mentions", () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = [];
      const skill = (id: string) => ({
        id,
        name: id,
        path: `${WORK}/.opencode/skills/${id}/SKILL.md`,
        content: "Say hello.",
      });
      const { thread } = yield* openResumed(
        [
          ...req(
            "skill.list",
            { "location[directory]": WORK },
            dirResp([skill("greet"), skill("review")]),
          ),
          ...promptSeq(),
          execOk(),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      const userText = "$review this";
      const text = `Earlier conversation:\nUser: $greet everyone\n\nUser message:\n${userText}`;
      const { terminal } = yield* thread.turn(text, {
        inlineContextLength: text.length - userText.length,
      });
      assert.equal(terminal.status, "completed");
      assert.deepInclude(prompts[0], { text, skills: [{ id: "review" }] });
    }),
  );

  it.effect("[#67446] loads the $skill a citation's comment names, not one in the cited text", () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = [];
      const skill = (id: string) => ({
        id,
        name: id,
        path: `${WORK}/.opencode/skills/${id}/SKILL.md`,
        content: "Say hello.",
      });
      const { thread } = yield* openResumed(
        [
          ...req(
            "skill.list",
            { "location[directory]": WORK },
            dirResp([skill("greet"), skill("review")]),
          ),
          ...promptSeq(),
          execOk(),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      const cited = "My attempt to invoke $greet was blocked.";
      const text = expandAssistantCitationsForProvider(
        serializeAssistantCitation({
          version: 1,
          environmentId: EnvironmentId.make("environment:cited"),
          threadId,
          messageId: MessageId.make("message:cited"),
          text: cited,
          start: 0,
          end: cited.length,
          prefix: "",
          suffix: "",
          comment: "$review why",
        }),
      );
      const { terminal } = yield* thread.turn(text);
      assert.equal(terminal.status, "completed");
      assert.deepInclude(prompts[0], { text, skills: [{ id: "review" }] });
    }),
  );

  it.effect("recovers an owned server after more than five HTTP 503 reconciliation replies", () =>
    Effect.gen(function* () {
      const allow = yield* Deferred.make<void>();
      const attempts = yield* Queue.unbounded<void>();
      let attempt = 0;
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...Array.from({ length: 6 }, () =>
            req("session.active", undefined, { status: 503, body: { message: "Recovering" } }),
          ).flat(),
          ...reconnected({ [SESSION]: { type: "running" } }).slice(2),
          ...openRequests(),
          execOk(),
        ],
        {
          beforeResponse: (p) =>
            p === "/api/session/active"
              ? Queue.offer(attempts, undefined).pipe(
                  Effect.andThen(++attempt === 8 ? Deferred.await(allow) : Effect.void),
                )
              : Effect.void,
        },
      );
      yield* Queue.take(attempts);
      const turn = yield* thread.startTurn("hi");
      for (let i = 0; i < 6; i += 1) {
        yield* Queue.take(attempts);
        yield* TestClock.adjust("30 seconds");
      }
      yield* Queue.take(attempts);
      yield* Deferred.succeed(allow, undefined);
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  it.effect.each([
    {
      name: "external refusals",
      external: true,
      response: "<refused>",
      waits: [2, 2, 2, 2],
    },
    {
      name: "an external server busy past five minutes",
      external: true,
      response: { status: 503, body: { message: "Busy" } },
      waits: [2, 4, 8, 16, ...Array.from({ length: 11 }, () => 25)],
    },
    {
      name: "owned 401",
      external: false,
      response: { status: 401, body: { message: "Unavailable" } },
      waits: [],
    },
  ])("bounds recovery on $name", ({ external, response, waits }) =>
    Effect.gen(function* () {
      const q = yield* Queue.unbounded<void>();
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          { type: "runtime_exit", status: "success" },
          ...Array.from({ length: waits.length + 1 }, () => [
            out("event.subscribe"),
            ...req("session.active", undefined, response),
          ]).flat(),
        ],
        {
          external,
          beforeResponse: (p) =>
            p === "/api/session/active"
              ? Queue.offer(q, undefined).pipe(Effect.asVoid)
              : Effect.void,
        },
      );
      if (!external) yield* Queue.take(q);
      const turn = yield* thread.startTurn("hi");
      for (const wait of waits) {
        yield* Queue.take(q);
        yield* TestClock.adjust(Duration.seconds(wait));
      }
      yield* Queue.take(q);
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "failed");
      assert.equal(
        terminal.failure?.message,
        "The OpenCode event stream was lost and could not reconnect.",
      );
      // The midpoint of the jitter leaves each delay as scheduled.
    }).pipe(
      Effect.provideService(Random.Random, {
        nextIntUnsafe: () => 0,
        nextDoubleUnsafe: () => 0.5,
      }),
    ),
  );

  // Each drop lists its failed reconnect attempts and the longest wait before the next one.
  it.effect.each([
    {
      name: "stays busy past five attempts",
      drops: [
        [
          ["busy", "3 seconds"],
          ["<reset>", "5 seconds"],
          ["hang", "70 seconds"],
          ["busy", "20 seconds"],
          ["<reset>", "30 seconds"],
          ["unanswered", "40 seconds"],
        ],
      ],
    },
    {
      name: "keeps cutting its 200 replies off mid-body",
      drops: [
        (["3 seconds", "5 seconds", "10 seconds", "20 seconds", "30 seconds"] as const).map(
          (wait) => ["<cut>", wait] as const,
        ),
      ],
    },
    {
      name: "restarts after each of two stream drops",
      drops: Array.from({ length: 2 }, () =>
        Array.from({ length: 4 }, () => ["<refused>", "2 seconds"] as const),
      ),
    },
  ] as const)("keeps a turn running while a configured server $name", ({ drops }) =>
    Effect.gen(function* () {
      const attempts = yield* Queue.unbounded<void>();
      const kinds = [
        "opens",
        ...drops.flatMap((failures) => [...failures.map(([kind]) => kind), "recovers"]),
      ];
      const running = { [SESSION]: { type: "running" } };
      let attempt = -1;
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          ...drops.flatMap((failures): ReadonlyArray<ProviderReplayEntry> => [
            { type: "runtime_exit", status: "success" },
            ...failures.flatMap(([kind]) => [
              out("event.subscribe"),
              ...(kind === "unanswered"
                ? []
                : req(
                    "session.active",
                    undefined,
                    kind === "busy"
                      ? { status: 503, body: { message: "Busy" } }
                      : kind === "hang"
                        ? { data: running }
                        : kind,
                  )),
            ]),
            ...reconnected(running).slice(1),
            ...openRequests(),
          ]),
          execOk(),
        ],
        {
          external: true,
          beforeResponse: (p) => {
            if (p === "/api/event") attempt += 1;
            const stalls = kinds[attempt] === (p === "/api/event" ? "unanswered" : "hang");
            return p === "/api/session/active" || stalls
              ? Queue.offer(attempts, undefined).pipe(
                  Effect.andThen(stalls ? Effect.never : Effect.void),
                )
              : Effect.void;
          },
        },
      );
      const turn = yield* thread.startTurn("hi");
      for (const failures of drops) {
        for (const [, wait] of failures) {
          yield* Queue.take(attempts);
          yield* TestClock.adjust(wait);
        }
        yield* Queue.take(attempts);
      }
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  it.effect("fails promptly once an owned server's process has exited for good", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed(
        [...promptSeq(), { type: "runtime_exit", status: "success" }],
        { processExit: Effect.void },
      );
      const turn = yield* thread.startTurn("hi");
      const terminal = yield* turn.awaitTerminal().pipe(Effect.forkScoped);
      yield* TestClock.adjust("8 seconds");
      assert.equal(
        (yield* Fiber.join(terminal)).failure?.message,
        "The OpenCode event stream was lost and could not reconnect.",
      );
    }),
  );

  it.effect.each(["lists", "stream"] as const)(
    "restores approvals and questions from %s after slow recovery",
    (source) =>
      Effect.gen(function* () {
        const form = {
          ...colorForm,
          fields: [
            ...colorForm.fields,
            {
              key: "pair",
              type: "multiselect",
              required: true,
              minItems: 2,
              options: ["red", "blue", "green"].map((value) => ({ value, label: value })),
            },
            {
              key: "tone",
              type: "string",
              required: true,
              custom: true,
              options: [{ value: "", label: "Default" }],
            },
          ],
        };
        const answers = { q0: "Red", pair: ["red", "blue"], tone: "" };
        const gate = makeProviderReplayGate(["late-permission"]);
        let holdReads = false;
        const [reading, resume] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq("<any>", PROMPT_ID),
            ...reconnected({ [SESSION]: { type: "running" } }),
            ...openRequests(source === "lists" ? [shellAsk] : [], source === "lists" ? [form] : []),
            ...(source === "stream"
              ? [ev("permission.asked", shellAsk, "late-permission"), ev("form.created", { form })]
              : []),
            ...permReply(shellAsk.id),
            ...formReply(form.id, answers),
            execOk(),
          ],
          {
            supervised: true,
            replayGate: gate,
            beforeResponse: (p) =>
              holdReads && p.endsWith(source === "stream" ? "/form" : "/message")
                ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                : Effect.void,
          },
        );
        holdReads = true;
        const turn = yield* thread.startTurn("hi", { runtimePolicy: policy("approval-required") });
        yield* Deferred.await(reading);
        if (source === "stream") {
          yield* Effect.promise(() => gate.waitForReached("late-permission"));
          gate.release("late-permission");
        }
        yield* TestClock.adjust("2 minutes");
        assert.equal(harness.requests().length, 0);
        yield* Deferred.succeed(resume, undefined);
        yield* turn.respond({
          requestId: (yield* turn.awaitRequest((r) => r.kind !== "user_input")).id,
          decision: "accept",
        });
        yield* turn.respond({
          requestId: (yield* turn.awaitRequest((r) => r.kind === "user_input")).id,
          answers,
        });
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        const item = harness.turnItems(turn).find((entry) => entry.type === "user_input_request");
        assert.deepInclude(item?.questions[1], { id: "pair", required: true, minSelections: 2 });
      }),
  );

  it.effect("honors confirmed Stop during recovery and ignores its late backfill", () =>
    Effect.gen(function* () {
      const [reading, resume] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const { harness, thread, session } = yield* openResumed(
        [
          ...promptSeq(),
          ...reconnected({ [SESSION]: { type: "running" } }),
          ...interruptSeq(),
          ...openRequests(),
          execInt(),
          modelSel(SESSION, "recovered"),
        ],
        {
          beforeResponse: (p) =>
            p.endsWith("/message")
              ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
              : Effect.void,
        },
      );
      const turn = yield* thread.startTurn("hi");
      yield* Deferred.await(reading);
      yield* turn.interrupt();
      assert.equal(session.providerSession.status, "ready");
      yield* turn.awaitTerminal();
      yield* Deferred.succeed(resume, undefined);
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/recovered",
      );
      assert.deepEqual(
        harness.terminals().map((t) => t.status),
        ["interrupted"],
      );
      assert.deepEqual(asstTexts(harness), []);
    }),
  );

  it.effect.each(["completed", "failed"] as const)(
    "retains a background child's question past a %s parent turn and lets cancel carry on",
    (status) =>
      Effect.gen(function* () {
        const form = { ...colorForm, sessionID: CHILD };
        const { harness, thread } = yield* openResumed([
          ...launchedAndRunning,
          ev("form.created", { form }),
          status === "failed" ? execFail({ type: "provider", message: "failed" }) : execOk(),
          ...req("session.form.cancel", { sessionID: CHILD, formID: form.id, message: "<string>" }),
        ]);
        const turn = yield* thread.startTurn("hi");
        const r = yield* harness.awaitRequest();
        assert.equal(r.nativeRequestRef?.nativeId, form.id);
        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, status);
        assert.deepEqual(terminal.retainedRuntimeRequestIds, [r.id]);
        if (terminal.status === "failed") assert.isTrue(terminal.childTurnsContinue);
        assert.equal(harness.subagents()[0]?.status, "running");
        assert.deepEqual(
          (yield* harness.awaitEventOf(
            "provider_turn.updated",
            (e) => e.providerTurn.status === status,
          )).retainedRuntimeRequestIds,
          [r.id],
        );
        yield* turn.respond({ requestId: r.id, decision: "cancel" });
      }),
  );

  it.effect.each(["background", "foreground"] as const)(
    "shows a nested background child's question after its %s launcher failed",
    (launcher) =>
      Effect.gen(function* () {
        const form = { ...colorForm, sessionID: DEEP };
        const { harness, thread } = yield* openResumed([
          ...(launcher === "background"
            ? launchedAndRunning
            : [
                ...promptSeq(),
                execStart(),
                ...subagentStart(SESSION, "call-background", CHILD, "Sleep", false),
                execStart(CHILD),
              ]),
          ...subagentStart(CHILD, "call-deep", DEEP, "Deep"),
          returnedRunning("call-deep", DEEP, CHILD),
          execStart(DEEP),
          execFail({ type: "provider", message: "failed" }, CHILD),
          ...(launcher === "background"
            ? []
            : [
                ev(
                  "session.tool.failed",
                  {
                    ...toolOf(SESSION, "call-background"),
                    error: { type: "unknown", message: "failed" },
                    executed: false,
                  },
                  undefined,
                  2,
                ),
              ]),
          execOk(),
          ev("form.created", { form }),
        ]);
        yield* thread.startTurn("hi");
        const asked = yield* harness.awaitEventOf("runtime_request.updated");
        assert.equal(asked.runtimeRequest.nativeRequestRef?.nativeId, form.id);
        assert.equal(asked.threadId, threadId);
        assert.deepEqual(
          harness.subagents().map((s) => [s.title, s.status]),
          [
            ["Sleep", "failed"],
            ["Deep", "running"],
          ],
        );
      }),
  );

  it.effect("lets a child left from an expired session carry on without its requests", () =>
    Effect.gen(function* () {
      const form = { ...colorForm, sessionID: CHILD };
      const lookup = reqData(
        "session.get",
        { sessionID: CHILD },
        sessionInfo({ id: CHILD, parentID: SESSION, time: { created: -1, updated: -1 } }),
      );
      const decline = (id: string) => [
        ...lookup,
        ...req("session.synthetic", {
          sessionID: CHILD,
          text: "<string>",
          delivery: "steer",
          resume: false,
        }),
        ...req("permission.reply", {
          sessionID: CHILD,
          requestID: id,
          decision: "reject",
          message: "<string>",
        }),
      ];
      const entries: ReadonlyArray<ProviderReplayEntry> = [
        ...opening,
        ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
        ...openRequests(),
        ...activeSeq({ [CHILD]: { type: "running" } }),
        ...openRequests([{ ...shellAsk, sessionID: CHILD }], [form], CHILD),
        ...decline(shellAsk.id),
        ...lookup,
        ...req("session.form.cancel", { sessionID: CHILD, formID: form.id, message: "<string>" }),
        ...withInstructions([
          ...promptSeq(),
          ev("permission.asked", { ...shellAsk, id: "per_later", sessionID: CHILD }),
          ...decline("per_later"),
          execOk(),
        ]),
        ...activeSeq(),
        ...req(
          "message.list",
          { sessionID: CHILD, order: "desc", limit: "100" },
          { data: [idleMsg("msg_idle_later", "failed", 9)], cursor: { next: "older" } },
        ),
        ...req(
          "message.list",
          { sessionID: CHILD, limit: "100", cursor: "older" },
          {
            data: [
              idleMsg("msg_idle_first", "succeeded", 3),
              {
                id: "msg_answer",
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: defaultModel,
                content: [{ type: "text", text: "CHILD_OK" }],
              },
            ],
            cursor: {},
          },
        ),
      ];
      const [reading, resume] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const harness = yield* openHarness(entries, {
        beforeResponse: (path) =>
          path === `/api/session/${CHILD}/message`
            ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
            : Effect.void,
      });
      const thread = yield* harness.ensureThread({
        existingProviderThread: baseProviderThread(yield* DateTime.now),
      });
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      const providerThread = thread.currentProviderThread();
      const ids = yield* IdAllocator.IdAllocatorV2;
      const subagentId = ids.derive.nodeFromProviderItem({
        driver: providerThread.driver,
        nativeItemId: "leftover",
      });
      const checking = yield* harness.session.subagentOutcome!({
        providerThread,
        subagentId,
        nativeThreadId: CHILD,
        startedAt: DateTime.makeUnsafe(1),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      const isTaskRunning = yield* harness.session.backgroundTaskProbeAfterStop!(providerThread);
      assert.isTrue(isTaskRunning("leftover"));
      assert.isFalse(isTaskRunning("another"));
      yield* Deferred.succeed(resume, undefined);
      const outcome = yield* Fiber.join(checking);
      assert.deepInclude(outcome, { status: "completed", result: "CHILD_OK" });
      assert.isFalse(
        (yield* harness.session.backgroundTaskProbeAfterStop!(providerThread))("leftover"),
      );
    }),
  );

  it.effect.each(["completed-gap", "streaming-delta"] as const)(
    "resumes %s text across reconnect",
    (mode) =>
      Effect.gen(function* () {
        const delta = (d: string) =>
          ev("session.text.delta", {
            sessionID: SESSION,
            assistantMessageID: "msg_assistant_gap",
            ordinal: 0,
            delta: d,
          });
        const { harness, thread } = yield* openResumed(
          mode === "completed-gap"
            ? [
                ...promptSeq("<any>", PROMPT_ID),
                ...reconnected({ [SESSION]: { type: "running" } }),
                ...openRequests(),
                textEnded("msg_assistant_after", "Arrived after."),
                execOk(),
              ]
            : [
                ...promptSeq("<any>", PROMPT_ID),
                delta("Before"),
                ...reconnected({ [SESSION]: { type: "running" } }, undefined, {
                  content: [{ type: "text", text: "" }],
                  finish: undefined,
                }),
                ...openRequests(),
                delta(" and after."),
                execOk(),
              ],
        );
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        if (mode === "completed-gap") {
          assert.includeMembers(asstTexts(harness), ["Sent while down.", "Arrived after."]);
          assert.deepEqual(
            harness
              .eventsOf("provider_session.updated")
              .map((e) => e.providerSession.startupPhase ?? null),
            [null, "connecting", null, null],
          );
        } else {
          assert.deepEqual(
            harness
              .eventsOf("turn_item.updated")
              .flatMap((e) => (e.turnItem.type === "assistant_message" ? [e.turnItem.text] : [])),
            ["Before", "Before", "Before and after.", "Before and after."],
          );
        }
      }),
  );

  it.effect("closes every streamed block when the server died mid-response", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        reasoningEv("delta", 0, { delta: "Thinking" }),
        ev("session.text.delta", {
          sessionID: SESSION,
          assistantMessageID: "msg_assistant_gap",
          ordinal: 0,
          delta: "Answer",
        }),
        ...reconnected({}, undefined, {
          content: [
            { type: "reasoning", text: "" },
            { type: "text", text: "" },
          ],
          finish: undefined,
        }),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "interrupted");
      const last = (type: "assistant_message" | "reasoning") =>
        harness
          .eventsOf("turn_item.updated")
          .flatMap((e) => (e.turnItem.type === type ? [e.turnItem] : []))
          .at(-1);
      assert.deepInclude(last("assistant_message"), { text: "Answer", status: "completed" });
      assert.deepInclude(last("reasoning"), { text: "Thinking", status: "completed" });
    }),
  );

  it.effect("publishes one running node per reasoning block and every text update", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        ...["Is ", "391 ", "prime?"].map((delta) => reasoningEv("delta", 0, { delta })),
        reasoningEv("ended", 0, { text: "Is 391 prime?" }),
        ...["No: ", "17 × 23."].map((delta) => reasoningEv("delta", 1, { delta })),
        reasoningEv("ended", 1, { text: "No: 17 × 23." }),
        execOk(),
      ]);
      yield* thread.turn("hi");
      assert.deepEqual(
        harness
          .eventsOf("node.updated")
          .flatMap((e) => (e.node.kind === "reasoning" ? [e.node.status] : [])),
        ["running", "completed", "running", "completed"],
      );
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .flatMap((e) => (e.turnItem.type === "reasoning" ? [e.turnItem.text] : [])),
        [
          "Is ",
          "Is 391 ",
          "Is 391 prime?",
          "Is 391 prime?",
          "No: ",
          "No: 17 × 23.",
          "No: 17 × 23.",
        ],
      );
    }),
  );

  it.effect("reports the child's model on a call that resumes it without naming one", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...launchedAndRunning,
        ...callAgain(),
        execOk(CHILD),
        execOk(),
      ]);
      yield* thread.turn("hi");
      const models = (title: string) =>
        harness
          .eventsOf("subagent.updated")
          .flatMap((e) => (e.subagent.title === title ? [e.subagent.model] : []));
      assert.isString(models("Sleep").at(-1));
      assert.equal(models("Again").at(-1), models("Sleep").at(-1));
    }),
  );

  it.effect("reports the model a child resumed after a restart runs on", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        // It was never announced here, so the call that names it instructs it.
        ...callAgain(
          "call-again",
          instructionsPut(CHILD, buildRuntimeInstructions({ harness: "OpenCode" })),
        ),
        execStart(CHILD),
        ev("session.step.started", {
          sessionID: CHILD,
          assistantMessageID: "msg_child",
          agent: "general",
          model: defaultModel,
          started: 1,
        }),
        execOk(CHILD),
        execOk(),
      ]);
      yield* thread.turn("hi");
      assert.equal(
        harness.eventsOf("subagent.updated").at(-1)?.subagent.model,
        `${defaultModel.providerID}/${defaultModel.id}`,
      );
    }),
  );

  it.effect("republishes a running child's reasoning node for the call that takes it over", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...launchedAndRunning,
        reasoningEv("delta", 0, { delta: "One" }, CHILD),
        ...callAgain(),
        reasoningEv("delta", 0, { delta: " two" }, CHILD),
        reasoningEv("ended", 0, { text: "One two" }, CHILD),
        execOk(CHILD),
        execOk(),
      ]);
      yield* thread.turn("hi");
      const events = harness.events();
      const takenOver = events.findIndex(
        (e) => e.type === "subagent.updated" && e.subagent.title === "Again",
      );
      assert.isAtLeast(takenOver, 0);
      assert.isTrue(
        events
          .slice(takenOver)
          .some(
            (e) =>
              e.type === "node.updated" &&
              e.node.kind === "reasoning" &&
              e.node.status === "running",
          ),
      );
    }),
  );

  it.effect.each(["html_preview", "mcp__acme__edit_document", "t3u-1a2b3c4d-github_search_issues"])(
    "keeps MCP %s as a dynamic tool through its lifecycle",
    (toolName) =>
      Effect.gen(function* () {
        const name = toolName === "html_preview" ? `t3-code-web_${toolName}` : toolName;
        const input = { html: "<p>Preview</p>" };
        const { harness, thread } = yield* openResumed([
          ...promptSeq(),
          ...toolOk(
            "call-wait",
            name,
            input,
            [
              { type: "text", text: "Reviewed" },
              { type: "file", uri: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png" },
            ],
            {},
            true,
          ),
          execOk(),
        ]);
        yield* thread.turn("hi");
        const items = harness
          .eventsOf("turn_item.updated")
          .flatMap((e) =>
            e.turnItem.nativeItemRef?.nativeId?.endsWith("call-wait") ? [e.turnItem] : [],
          );
        assert.deepEqual(
          items.map((i) => [i.type, i.status]),
          [
            ["dynamic_tool", "running"],
            ["dynamic_tool", "running"],
            ["dynamic_tool", "completed"],
          ],
        );
        const last = items.at(-1);
        assert.equal(last?.type === "dynamic_tool" ? last.toolName : null, name);
        assert.deepEqual(last?.type === "dynamic_tool" ? last.input : null, input);
        assert.deepEqual(toolOutputImages(last?.type === "dynamic_tool" ? last.output : null), [
          { mimeType: "image/png", data: "iVBORw0KGgo=" },
        ]);
      }),
  );

  it.effect.each(["completed", "error", "cancelled"] as const)(
    "retains native image job %s after its launch returns",
    (outcome) =>
      Effect.gen(function* () {
        const notice = (sid: string) =>
          ev("session.inbox.enqueued", {
            sessionID: sid,
            inboxID: `msg_image_${sid}`,
            item: {
              type: "synthetic",
              delivery: "steer",
              payload: {
                description: "Image generation",
                text:
                  outcome === "completed"
                    ? "Image outcome retained. Saved image: /work/opencode2/image.png (test/image)."
                    : "Image outcome retained",
                metadata: {
                  source: "experimental_image_generate",
                  jobID: "image_test",
                  state: outcome,
                  path: "/work/opencode2/image",
                },
              },
            },
          });
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            ...toolOk(
              "call-image",
              "experimental_image_generate",
              { prompt: "A tree" },
              [{ type: "text", text: "Job launched" }],
              { jobID: "image_test", path: "/work/opencode2/image", model: "test/image" },
            ),
            execOk(),
            notice("ses_other"),
            notice(SESSION),
            ...(outcome === "completed"
              ? req(
                  "image.read",
                  { path: "/api/fs/read/image.png", "location[directory]": WORK },
                  { imageBase64: "iVBORw0KGgo=" },
                )
              : []),
          ],
          { external: true },
        );
        yield* thread.startTurn("hi");
        const pendingEvent = yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.pendingBackgroundTasks?.some((t) => t.taskId === "image_test") ===
            true,
        );
        const pendingIndex = harness.events().indexOf(pendingEvent);
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => harness.events().indexOf(e) > pendingIndex && e.pendingBackgroundWork === false,
        );
        const items = harness
          .eventsOf("turn_item.updated")
          .flatMap((e) =>
            e.turnItem.nativeItemRef?.nativeId === "call-image" ? [e.turnItem] : [],
          );
        assert.deepEqual(
          items.map((i) => i.status),
          [
            "running",
            "running",
            "running",
            outcome === "error" ? "failed" : outcome === "cancelled" ? "interrupted" : "completed",
          ],
        );
        assert.include(JSON.stringify(items.at(-1)), "Image outcome retained");
        if (outcome === "completed") {
          const last = items.at(-1);
          assert.deepEqual(last?.type === "dynamic_tool" ? toolOutputImages(last.output) : [], [
            { mimeType: "image/png", data: "iVBORw0KGgo=" },
          ]);
        }
        assert.deepEqual(
          harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks ?? [],
          [],
        );
      }),
  );

  it.effect(
    "projects native todos, surfaces Code Mode outputs, and marks non-zero shell exit failed",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcp.clear(threadId));
        const server = "t3-code-c26f2f1fb6fbbcc2";
        const pages = [
          { html: "<p>orbits</p>", title: "Orbits", height: 480 },
          { html: "<p>scale</p>", title: "Scale", height: 1490 },
        ];
        const refs = pages.map((p, i) => ({
          attachmentId: `thread_opencode2-adapter-0000000${i}-0000-4000-8000-000000000000-html`,
          title: p.title,
          height: p.height,
        }));
        yield* Effect.forEach(pages, (p, i) => mcp.recordHtmlRender(threadId, p, refs[i]!));
        const msgs = ["First mid-turn note", "Second mid-turn note"];
        yield* Effect.forEach(msgs, (m) =>
          mcp.recordToolResult(threadId, "send_to_user", { message: m }, { sentMessage: m }),
        );
        const td = (content: string, status: string) => ({ content, status });
        const tc = (tool: string, input: Record<string, unknown>) => ({
          tool,
          status: "completed",
          input,
        });
        const updates = [
          [
            td(" Inspect code ", "completed"),
            td("Implement", "in_progress"),
            td("Verify", "pending"),
            td("Abandoned", "cancelled"),
          ],
          [td("Inspect code", "completed")],
          [td("Abandoned", "cancelled")],
          [],
          [td("Follow up", "pending")],
        ];
        const { harness, thread } = yield* openResumed([
          ...promptSeq(),
          execStart(),
          ev("session.tool.input.started", {
            ...toolOf(SESSION, "call-denied"),
            name: "todowrite",
          }),
          ev("session.tool.called", {
            ...toolOf(SESSION, "call-denied"),
            input: { todos: [td("Not saved", "pending")] },
            executed: false,
          }),
          ev(
            "session.tool.failed",
            {
              ...toolOf(SESSION, "call-denied"),
              error: { type: "unknown", message: "Unable" },
              executed: false,
            },
            undefined,
            2,
          ),
          ...toolOk(
            "call-malformed",
            "todowrite",
            { todos: [td("Not saved", "pending")] },
            [{ type: "text", text: "Unrecognized" }],
            { todos: [td("Unknown", "new-status")] },
          ),
          ...updates.flatMap((todos, i) =>
            toolOk(`call-todo-${i}`, "todowrite", { todos }, [{ type: "text", text: "Updated" }], {
              todos,
            }),
          ),
          ...toolOk(
            "call-execute",
            "execute",
            { code: "<script>" },
            [{ type: "text", text: JSON.stringify({ htmlRender: refs[0] }) }],
            {
              toolCalls: [
                tc("search", { query: "html" }),
                tc(`${server}.html_preview`, { html: pages[0]!.html, width: 728 }),
                tc(`${server}.html_render`, pages[0]!),
                tc("t3-code-thread_other.html_render", pages[1]!),
                tc(`${server}.html_render`, pages[1]!),
              ],
              truncated: false,
            },
            true,
          ),
          ...toolOk(
            "call-execute-send",
            "execute",
            { code: "<script>" },
            [
              {
                type: "text",
                text: JSON.stringify({
                  content: [
                    { type: "text", text: JSON.stringify({ sentMessage: msgs[1], note: "keep" }) },
                  ],
                  structuredContent: { sentMessage: msgs[1] },
                }),
              },
              { type: "file", uri: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png" },
            ],
            {
              toolCalls: msgs.map((m) => tc(`${server}.send_to_user`, { message: m })),
              truncated: false,
            },
            true,
          ),
          ...toolOk(
            "call-exit",
            "shell",
            { command: "vp test" },
            [{ type: "text", text: "1 failed\n" }],
            { status: "completed", truncated: false, exit: 1 },
          ),
          textEnded("msg_answer", "The screenshot is at shots/home.png"),
          ev("session.inbox.enqueued", {
            inboxID: "msg_shell_report",
            sessionID: SESSION,
            item: {
              type: "synthetic",
              payload: {
                text: '<shell id="sh_dev" state="completed">stopped</shell>',
                description: "Dev server",
                metadata: { source: "shell", shellID: "sh_dev", state: "completed" },
              },
              delivery: "steer",
            },
          }),
          delivered("msg_shell_report"),
          textEnded("msg_note_reply", "The dev server stopped."),
          execOk(),
        ]);
        yield* thread.turn("hi");
        const plans = harness
          .eventsOf("plan.updated")
          .flatMap((e) => (e.plan.kind === "todo_list" ? [e.plan] : []));
        assert.deepEqual(
          plans.map((p) => p.steps.map((s) => [s.text, s.status])),
          [
            [
              ["Inspect code", "completed"],
              ["Implement", "running"],
              ["Verify", "pending"],
            ],
            [["Inspect code", "completed"]],
            [],
            [],
            [["Follow up", "pending"]],
          ],
        );
        assert.equal(new Set(plans.map((p) => p.id)).size, 1);
        assert.equal(plans[0]?.steps[0]?.id, plans[1]?.steps[0]?.id);
        assert.deepEqual(
          plans.map((p) => p.status),
          ["active", "completed", "completed", "completed", "active"],
        );
        const all = harness.eventsOf("turn_item.updated").map((e) => e.turnItem);
        const lists = all.filter((i) => i.type === "todo_list");
        assert.equal(new Set(lists.map((i) => i.id)).size, 1);
        assert.deepEqual(
          lists.map((i) => i.steps),
          plans.map((p) => p.steps),
        );
        assert.isFalse(
          all.some(
            (i) => i.type === "dynamic_tool" && i.nativeItemRef?.nativeId?.startsWith("call-todo-"),
          ),
        );
        assert.deepInclude(
          all.find((i) => i.nativeItemRef?.nativeId === "call-denied"),
          { type: "dynamic_tool", status: "failed" },
        );
        assert.deepInclude(
          all.find((i) => i.nativeItemRef?.nativeId === "call-malformed"),
          { type: "dynamic_tool", status: "completed" },
        );
        const dyn = all.filter((i) => i.type === "dynamic_tool");
        assert.deepEqual(
          dyn.flatMap((i) => {
            const r = htmlRenderFromToolItem(i);
            return r ? [r] : [];
          }),
          refs,
        );
        assert.deepEqual(
          dyn.flatMap((i) => {
            const m = sentMessageFromToolItem(i);
            return m ? [m] : [];
          }),
          msgs,
        );
        const execSend = dyn.findLast((i) => i.toolName === "execute");
        assert.deepEqual(toolOutputImages(execSend?.output), [
          { mimeType: "image/png", data: "iVBORw0KGgo=" },
        ]);
        assert.include(JSON.stringify(execSend?.output), "keep");
        const items = harness.turnItems();
        const cmd = items.find((i) => i.nativeItemRef?.nativeId?.endsWith("call-exit"));
        assert.deepInclude(cmd, { type: "command_execution", status: "failed", exitCode: 1 });
        assert.equal(
          harness.eventsOf("node.updated").findLast((e) => e.node.id === cmd?.nodeId)?.node.status,
          "failed",
        );
        assert.isTrue(items.some((i) => i.type === "notification"));
        const answer = items.find(
          (i) => i.type === "assistant_message" && i.text === "The screenshot is at shots/home.png",
        );
        assert.equal(answer?.type === "assistant_message" ? answer.phase : null, "final_answer");
      }),
  );

  it.effect(
    "re-registers T3 MCP each turn, drops instructions on failure, and names servers within limits",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcp.clear(threadId));
        yield* setMcpSession(mcp);
        const server = "t3-code-c26f2f1fb6fbbcc2";
        const addT3 = out("mcp.add", {
          server,
          "location[directory]": WORK,
          config: {
            type: "remote",
            url: "http://127.0.0.1:3773/mcp",
            headers: { Authorization: "Bearer thread-credential" },
            oauth: false,
          },
        });
        const prompts: Array<unknown> = [];
        const { thread } = yield* openResumed(
          [
            addT3,
            reply("mcp.add", null),
            ...listMcp(server, "connected"),
            ...promptSeq(),
            execOk(),
            addT3,
            reply("mcp.add", { status: 500, body: { message: "MCP unavailable" } }),
            ...req("session.instructions.entry.put", {
              sessionID: SESSION,
              key: "t3-code",
              value: buildRuntimeInstructions({ harness: "OpenCode", model: bigPickle.model }),
            }),
            ...promptSeq(),
            execOk(),
            ...req("mcp.remove", { server, "location[directory]": WORK }),
          ],
          { onPrompt: (i) => prompts.push(i) },
        );
        for (let i = 0; i < 2; i++) {
          const started = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
          if (i === 0) {
            yield* TestClock.adjust("249 millis");
            assert.lengthOf(prompts, 0);
            yield* TestClock.adjust("1 millis");
          }
          assert.equal((yield* (yield* Fiber.join(started)).awaitTerminal()).status, "completed");
        }
        const ids = [
          "thread:project:ce04e4e2-6c29-4ff0-a1d7-b089dd63e258:d3b2d715-c4a1-4b63-bb65-1634c3a3a8c4",
          "thread:project:ce04e4e2-6c29-4ff0-a1d7-b089dd63e258:d3b2d715-c4a1-4b63-bb65-1634c3a3a8c5",
          "d4ecfe87-382d-47a5-80cc-e86859fc985e",
        ];
        const names = yield* Effect.forEach(ids, t3McpServerName);
        for (const name of names) {
          assert.match(name, /^t3-code-[0-9a-f]{16}$/);
          for (const tool of T3_MCP_TOOL_NAMES) assert.isAtMost(`${name}_${tool}`.length, 64);
        }
        assert.equal(new Set(names).size, ids.length);
        assert.equal(names[0], "t3-code-63abb5df2b188bdd");
        assert.equal(yield* t3McpServerName(threadId), server);
      }),
  );

  const movedServer = "t3-code-c26f2f1fb6fbbcc2";
  const movedWorktree = "/work/opencode2-worktree";
  const addT3At = (directory: string, response: unknown = null) =>
    req(
      "mcp.add",
      {
        server: movedServer,
        "location[directory]": directory,
        config: {
          type: "remote",
          url: "http://127.0.0.1:3773/mcp",
          headers: { Authorization: "Bearer thread-credential" },
          oauth: false,
        },
      },
      response,
    );
  const movedTo = (directory: string) =>
    ev("session.moved", { sessionID: SESSION, location: { directory }, projectID: "global" });

  it.effect("keeps T3 MCP in the directory the session moved to", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      yield* setMcpSession(mcp);
      const { thread } = yield* openResumed([
        ...addT3At(WORK),
        ...listMcp(movedServer, "connected"),
        ...promptSeq(),
        movedTo(" "),
        movedTo(movedWorktree),
        ...addT3At(movedWorktree),
        execOk(),
        ...req("mcp.remove", { server: movedServer, "location[directory]": WORK }),
        ...addT3At(movedWorktree),
        ...listMcp(movedServer, "connected", movedWorktree),
        ...promptSeq(),
        execOk(),
        ...req("mcp.remove", { server: movedServer, "location[directory]": movedWorktree }),
      ]);
      for (let i = 0; i < 2; i++) {
        const started = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
        yield* TestClock.adjust("250 millis");
        assert.equal((yield* (yield* Fiber.join(started)).awaitTerminal()).status, "completed");
      }
    }),
  );

  it.effect("reconnects T3 MCP that OpenCode left failed before prompting", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      yield* setMcpSession(mcp);
      const target = { server: "t3-code-c26f2f1fb6fbbcc2", "location[directory]": WORK };
      const { thread } = yield* openResumed(
        [
          // OpenCode ignores an unchanged config, so the add succeeds and the server stays failed.
          ...req("mcp.add", { ...target, config: "<any>" }),
          ...listMcp(target.server, "failed"),
          ...req("mcp.connect", target),
          ...listMcp(target.server, "connected"),
          ...promptSeq(),
          ev("mcp.status.changed", { server: target.server }),
          execOk(),
          // Connecting succeeds even when the server fails again, so the agent is not told of its tools.
          ...req("mcp.add", { ...target, config: "<any>" }),
          ...listMcp(target.server, "failed"),
          ...req("mcp.connect", target),
          ...listMcp(target.server, "failed"),
          ...req("session.instructions.entry.put", {
            sessionID: SESSION,
            key: "t3-code",
            value: buildRuntimeInstructions({ harness: "OpenCode", model: bigPickle.model }),
          }),
          ...promptSeq(),
          execOk(),
          ...req("mcp.remove", target),
        ],
        { version: "2.2.6" },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect(
    "cancels a stale MCP add on reconnect and removes the restored server after its add",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcp.clear(threadId));
        yield* setMcpSession(mcp);
        const restoring = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const calls: string[] = [];
        let requests = 0;
        const { harness, thread } = yield* openResumed(
          [
            ...addT3At(WORK),
            ...promptSeq("<any>", PROMPT_ID),
            ...reconnected({}, "succeeded", {}, [], addT3At(WORK)),
            ...req("mcp.remove", { server: movedServer, "location[directory]": WORK }),
          ],
          {
            beforeResponse: (path) => {
              if (!path.endsWith(movedServer)) return Effect.void;
              requests += 1;
              if (requests === 1) {
                return Effect.never.pipe(
                  Effect.onInterrupt(() => Effect.sync(() => calls.push("interrupted"))),
                );
              }
              if (requests === 2) {
                calls.push("restoring");
                return Deferred.succeed(restoring, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.tap(Effect.sync(() => calls.push("restored"))),
                );
              }
              calls.push("removed");
              return Effect.void;
            },
          },
        );
        const turn = yield* thread.turn("hi").pipe(Effect.forkScoped);
        // Both the initial start and the restore outlive the turn's inventory deadline.
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(restoring);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(calls, ["interrupted", "restoring"]);
        assert.equal((yield* Fiber.join(turn)).terminal.status, "completed");
        const unload = yield* harness.session.unloadThread!({
          providerThread: thread.currentProviderThread(),
        }).pipe(Effect.forkScoped);
        yield* TestClock.adjust(0);
        assert.isUndefined(unload.pollUnsafe());
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(unload);
        assert.deepEqual(calls, ["interrupted", "restoring", "restored", "removed"]);
      }),
  );

  it.effect("removes the moved server once an add the unload outran lands", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      yield* setMcpSession(mcp);
      const adding = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const removedMoved = yield* Deferred.make<boolean>();
      let calls = 0;
      const { harness, thread } = yield* openResumed(
        [
          ...addT3At(WORK),
          ...listMcp(movedServer, "connected"),
          ...promptSeq(),
          movedTo(movedWorktree),
          ...addT3At(movedWorktree),
          execOk(),
          ...req("mcp.remove", { server: movedServer, "location[directory]": WORK }),
          ...req("mcp.remove", { server: movedServer, "location[directory]": movedWorktree }),
          ...req("mcp.remove", { server: movedServer, "location[directory]": movedWorktree }),
        ],
        {
          // Calls to the server's path: both adds, the unload's removal, then the moved one's,
          // held open so shutdown deterministically retries it.
          beforeResponse: (path) => {
            if (!path.endsWith(movedServer)) return Effect.void;
            calls += 1;
            if (calls === 2) {
              return Deferred.succeed(adding, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
              );
            }
            return calls === 4
              ? Deferred.isDone(release).pipe(
                  Effect.tap((afterAdd) => Deferred.succeed(removedMoved, afterAdd)),
                  Effect.flatMap((afterAdd) => (afterAdd ? Effect.never : Effect.void)),
                )
              : Effect.void;
          },
        },
      );
      const started = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
      yield* TestClock.adjust("250 millis");
      assert.equal((yield* (yield* Fiber.join(started)).awaitTerminal()).status, "completed");
      yield* Deferred.await(adding);
      yield* harness.session.unloadThread!({ providerThread: thread.currentProviderThread() });
      yield* Deferred.succeed(release, undefined);
      assert.isTrue(
        yield* Deferred.await(removedMoved),
        "removed the moved server before its add landed",
      );
    }),
  );

  it.effect("removes the moved server on unload even when its add timed out", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      yield* setMcpSession(mcp);
      const { harness, thread } = yield* openResumed([
        ...addT3At(WORK),
        ...listMcp(movedServer, "connected"),
        ...promptSeq(),
        movedTo(movedWorktree),
        ...addT3At(movedWorktree, "<hang>"),
        execOk(),
        ...req("mcp.remove", { server: movedServer, "location[directory]": WORK }),
        ...req("mcp.remove", { server: movedServer, "location[directory]": movedWorktree }),
      ]);
      const started = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
      yield* TestClock.adjust("250 millis");
      assert.equal((yield* (yield* Fiber.join(started)).awaitTerminal()).status, "completed");
      yield* TestClock.adjust("5 seconds");
      // Unload removes the original server first. Shutdown retries the one blocked on its add.
      const unload = yield* harness.session.unloadThread!({
        providerThread: thread.currentProviderThread(),
      }).pipe(Effect.forkScoped);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(unload);
    }),
  );

  it.effect("registers T3 MCP where the agent moved its session", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      yield* setMcpSession(mcp);
      const server = "t3-code-c26f2f1fb6fbbcc2";
      const moved = "/work/opencode2-moved";
      const addT3 = (directory: string) => [
        ...req("mcp.add", { server, "location[directory]": directory, config: "<any>" }),
        ...listMcp(server, "connected", directory),
      ];
      const { thread } = yield* openResumed(
        [
          ...addT3(WORK),
          ...promptSeq(),
          ev("session.moved", {
            sessionID: SESSION,
            location: { directory: moved },
            projectID: "global",
          }),
          ...addT3At(moved),
          execOk(),
          ...req("mcp.remove", { server, "location[directory]": WORK }),
          ...addT3(moved),
          ...promptSeq(),
          execOk(),
          ...req("mcp.remove", { server, "location[directory]": moved }),
        ],
        { version: "2.2.6" },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("registers T3 MCP where the session moved while the event stream was down", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      yield* setMcpSession(mcp);
      const server = "t3-code-c26f2f1fb6fbbcc2";
      const moved = "/work/opencode2-moved";
      const addT3 = (directory: string) => [
        ...req("mcp.add", { server, "location[directory]": directory, config: "<any>" }),
        ...listMcp(server, "connected", directory),
      ];
      const inventory = [
        ...req("rpc.call", "<any>", { output: null }),
        ...reqData("job.list", { kind: "shell" }, []),
      ];
      const reconnectedAgain = yield* Deferred.make<void>();
      let refreshing = false;
      const { thread } = yield* openResumed(
        [
          ...addT3(WORK),
          ...promptSeq("<any>", PROMPT_ID),
          ...reconnected({}, "succeeded", {}, [], [...addT3At(WORK), ...inventory]),
          // A second gap hides the move while the first directory read is in flight.
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...addT3At(WORK),
          ...inventory,
          ...reqData(
            "session.get",
            { sessionID: SESSION },
            sessionInfo({ location: { directory: moved } }),
          ),
          ...req("mcp.remove", { server, "location[directory]": WORK }),
          ...addT3(moved),
          ...promptSeq(),
          execOk(),
          ...req("mcp.remove", { server, "location[directory]": moved }),
        ],
        {
          version: "2.2.6",
          processExit: Effect.never,
          beforeResponse: (path) => {
            if (!refreshing) return Effect.void;
            if (path.endsWith("/job"))
              return Deferred.succeed(reconnectedAgain, undefined).pipe(Effect.asVoid);
            return path.endsWith(SESSION) ? Deferred.await(reconnectedAgain) : Effect.void;
          },
        },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      refreshing = true;
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("keeps a thread's own MCP servers and skill switches in step with settings", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      const uMcp = (s: string) => `t3u-c26f2f1f-${s}`;
      const setTools = (servers: ReadonlyArray<string>, disabledSkills: ReadonlyArray<string>) =>
        setMcpSession(mcp, {
          servers: servers.map((name) => ({
            name,
            transport: { type: "http" as const, url: `https://${name}.example/mcp`, headers: [] },
          })),
          disabledSkills,
          fingerprint: [...servers, ...disabledSkills].join(","),
        });
      const rulesOut = (
        servers: ReadonlyArray<string>,
        disabled: ReadonlyArray<string>,
        stale: ReadonlyArray<string> = [],
      ) =>
        req("session.update", {
          sessionID: SESSION,
          permissions: [
            rule("*", "*", "allow"),
            ...externalMcpRules,
            ...[
              ...servers.map((s) => rule(`${uMcp(s)}_*`, "*", "allow")),
              ...stale.map((s) => rule(`${uMcp(s)}_*`, "*", "deny")),
            ].toSorted((x, y) => x.action.length - y.action.length),
            ...opencodeApiRules,
            ...disabled.map((s) => rule("skill", s, "deny")),
          ],
        });
      const addMcp = (s: string, res?: unknown) =>
        req(
          "mcp.add",
          {
            server: uMcp(s),
            "location[directory]": WORK,
            config: { type: "remote", url: `https://${s}.example/mcp`, disabled: true },
          },
          res,
        );
      const rmMcp = (s: string, res: unknown = null) =>
        req("mcp.remove", { server: uMcp(s), "location[directory]": WORK }, res);
      yield* setTools(["docs", "docs_wiki"], ["grill-me"]);
      const harness = yield* openHarness(
        [
          ...opening,
          ...reqData(
            "session.get",
            { sessionID: SESSION },
            sessionInfo({ permissions: externalT3Rules }),
          ),
          ...openRequests(),
          ...rulesOut(["docs", "docs_wiki"], ["grill-me"]),
          ...addMcp("docs"),
          ...addMcp("docs_wiki"),
          ...listMcp(uMcp("docs"), "disabled"),
          // Still up from before T3 restarted. Connecting it would restart it.
          ...listMcp(uMcp("docs_wiki"), "connected"),
          ...req("mcp.connect", { server: uMcp("docs"), "location[directory]": WORK }),
          ...req("session.instructions.entry.put", {
            sessionID: SESSION,
            key: "t3-code",
            value: "<any>",
          }),
          ...promptSeq(),
          execOk(),
          ...rulesOut(["docs"], ["grill-me"], ["docs_wiki"]),
          ...rmMcp("docs_wiki", { status: 500, body: { message: "busy" } }),
          ...addMcp("docs"),
          ...listMcp(uMcp("docs"), "failed"),
          ...req("mcp.connect", { server: uMcp("docs"), "location[directory]": WORK }),
          ...promptSeq("<any>", PROMPT_ID),
          ...reconnected({}, "succeeded"),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...rmMcp("docs_wiki"),
          // One lost answer to an add and one to a list do not leave the server disabled.
          ...addMcp("docs", { status: 500, body: { message: "busy" } }),
          ...addMcp("docs"),
          ...req("mcp.list", "<any>", { status: 500, body: { message: "busy" } }),
          ...addMcp("docs"),
          ...listMcp(uMcp("docs"), "disabled"),
          ...req("mcp.connect", { server: uMcp("docs"), "location[directory]": WORK }),
          ...promptSeq(),
          execOk(),
          ...rmMcp("docs", { status: 500, body: { message: "busy" } }),
          ...rmMcp("docs"),
        ],
        { external: true },
      );
      const thread = yield* harness.ensureThread({
        existingProviderThread: baseProviderThread(yield* DateTime.now),
      });
      for (const servers of [["docs", "docs_wiki"], ["docs"], ["docs"]]) {
        yield* setTools(servers, ["grill-me"]);
        const started = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
        yield* TestClock.adjust("250 millis");
        assert.equal((yield* (yield* Fiber.join(started)).awaitTerminal()).status, "completed");
      }
      yield* harness.session.unloadThread!({ providerThread: thread.currentProviderThread() });
    }),
  );

  it.effect(
    "starts each user MCP server on its own, so one that hangs holds up no other and only one turn",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcp.clear(threadId));
        const uMcp = (s: string) => `t3u-c26f2f1f-${s}`;
        const servers = ["alpha", "beta", "gamma"];
        yield* setMcpSession(mcp, {
          servers: servers.map((name) => ({
            name,
            transport: { type: "http" as const, url: `https://${name}.example/mcp`, headers: [] },
          })),
          disabledSkills: [],
          fingerprint: servers.join(","),
        });
        const target = (s: string) => ({ server: uMcp(s), "location[directory]": WORK });
        const add = (s: string) =>
          req("mcp.add", {
            ...target(s),
            config: { type: "remote", url: `https://${s}.example/mcp`, disabled: true },
          });
        const addAlpha = yield* Deferred.make<void>();
        const othersRemoved = yield* Deferred.make<void>();
        let unloading = false;
        const harness = yield* openHarness(
          [
            ...opening,
            ...reqData(
              "session.get",
              { sessionID: SESSION },
              sessionInfo({ permissions: externalT3Rules }),
            ),
            ...openRequests(),
            ...req("session.update", {
              sessionID: SESSION,
              permissions: [
                rule("*", "*", "allow"),
                ...externalMcpRules,
                ...servers
                  .map((s) => rule(`${uMcp(s)}_*`, "*", "allow"))
                  .toSorted((x, y) => x.action.length - y.action.length),
                ...opencodeApiRules,
              ],
            }),
            // OpenCode is slow to add alpha, and beta hangs.
            ...servers.flatMap((s) => add(s)),
            ...listMcp(uMcp("beta"), "disabled"),
            ...listMcp(uMcp("gamma"), "disabled"),
            ...req("mcp.connect", target("beta"), "<hang>"),
            ...req("mcp.connect", target("gamma")),
            ...req("session.instructions.entry.put", {
              sessionID: SESSION,
              key: "t3-code",
              value: "<any>",
            }),
            ...promptSeq(),
            execOk(),
            // Alpha and beta are still starting.
            ...add("gamma"),
            ...listMcp(uMcp("gamma"), "connected"),
            ...promptSeq(),
            execOk(),
            // OpenCode answers 404 to a removal that overtakes the add and then registers alpha,
            // so alpha's removal waits for its add.
            ...["beta", "gamma", "alpha"].flatMap((s) => req("mcp.remove", target(s))),
          ],
          {
            external: true,
            beforeResponse: (path) =>
              path.endsWith("/t3u-c26f2f1f-alpha")
                ? Deferred.await(addAlpha)
                : unloading && path.endsWith("/t3u-c26f2f1f-gamma")
                  ? Deferred.succeed(othersRemoved, undefined)
                  : Effect.void,
          },
        );
        const thread = yield* harness.ensureThread({
          existingProviderThread: baseProviderThread(yield* DateTime.now),
        });
        for (const wait of ["6 seconds", "0 millis"] as const) {
          const started = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
          yield* TestClock.adjust(wait);
          assert.equal((yield* (yield* Fiber.join(started)).awaitTerminal()).status, "completed");
        }
        unloading = true;
        const unloaded = yield* harness.session.unloadThread!({
          providerThread: thread.currentProviderThread(),
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(othersRemoved);
        yield* Deferred.succeed(addAlpha, undefined);
        yield* Fiber.join(unloaded);
      }),
  );

  it.effect.each([false, true])(
    "formats turn and steer attachment paths and local file URLs (external=%s)",
    (external) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3 oc2 #images-" });
        const [screenshot, chart, missing, unsupported] = [
          imgAttach("12345678", "screen shot.png"),
          imgAttach("abcdefab", "chart.webp", "image/webp"),
          imgAttach("23456789", "missing.png"),
          imgAttach("34567890", "diagram.svg", "image/svg+xml"),
        ];
        const doc = ChatFileAttachment.make({
          type: "file",
          id: ChatAttachmentId.make(
            "thread-opencode2-adapter-45678901-1234-1234-1234-123456789abc",
          ),
          name: "requirements.pdf",
          mimeType: "application/pdf",
          sizeBytes: 4,
        });
        for (const a of [screenshot, chart, unsupported, doc])
          yield* fs.writeFileString(
            resolveAttachmentPath({ attachmentsDir, attachment: a })!,
            "data",
          );
        const prompts: Array<unknown> = [];
        const steerId = "msg_recorded_steer_image";
        const { thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...steerSeq(steerId, "And this one?", {
              sessionID: SESSION,
              id: steerId,
              delivery: "steer",
            }),
            delivered(steerId),
            execOk(),
          ],
          { attachmentsDir, external, onPrompt: (i) => prompts.push(i) },
        );
        const turn = yield* thread.startTurn("What is in this image?", {
          attachments: [screenshot, missing, unsupported, doc],
        });
        yield* session.steerTurn({
          threadId,
          runId: turn.runId,
          providerThread: thread.currentProviderThread(),
          providerTurnId: (yield* turn.awaitStarted()).id,
          message: AdapterHarness.turnMessage("And this one?", {
            messageId: STEER_MSG_ID,
            attachments: [chart, missing, unsupported, doc],
          }),
        });
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.equal(prompts.length, 2);
        for (const [i, attachment] of [screenshot, chart].entries()) {
          const path = resolveAttachmentPath({ attachmentsDir, attachment })!;
          assert.deepInclude(prompts[i], {
            text: [
              i === 0 ? "What is in this image?" : "And this one?",
              `[Attached image "${attachment.name}" is saved at: ${path}]`,
              `[Attached image "missing.png" is saved at: ${attachmentsDir}/${missing.id}.png]`,
              `[Attached image "diagram.svg" is saved at: ${attachmentsDir}/${unsupported.id}.svg]`,
              `[Attached file "requirements.pdf" is saved at: ${attachmentsDir}/${doc.id}.pdf]`,
            ].join("\n\n"),
          });
          if (external) assert.notProperty(prompts[i], "files");
          else
            assert.deepInclude(prompts[i], {
              files: [{ uri: NodeURL.pathToFileURL(path).href, name: attachment.name }],
            });
        }
      }),
  );

  it.effect("runs a turn without an attached image OpenCode cannot decode", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-oc2-damaged-image-" });
      const good = imgAttach("12345678", "good.png");
      const damaged = imgAttach("abcdefab", "damaged.png");
      const paste = imgAttach("23456789", "image.png");
      const damagedPaste = imgAttach("34567890", "image.png");
      for (const attachment of [good, damaged, paste, damagedPaste])
        yield* fs.writeFileString(resolveAttachmentPath({ attachmentsDir, attachment })!, "data");
      const prompts: Array<unknown> = [];
      const { thread, session } = yield* openResumed(
        [
          ...undecodable("damaged.png"),
          ...promptSeq(),
          execStart(),
          ...undecodable("image.png"),
          ...undecodable(resolveAttachmentPath({ attachmentsDir, attachment: damagedPaste })!),
          ...steerSeq(STEER_ID, "And these?"),
          delivered(STEER_ID),
          execOk(),
        ],
        { attachmentsDir, onPrompt: (input) => prompts.push(input) },
      );
      const turn = yield* thread.startTurn("What is in these images?", {
        attachments: [good, damaged],
      });
      yield* session.steerTurn({
        threadId,
        runId: turn.runId,
        providerThread: thread.currentProviderThread(),
        providerTurnId: (yield* turn.awaitStarted()).id,
        message: AdapterHarness.turnMessage("And these?", {
          messageId: STEER_MSG_ID,
          attachments: [paste, damagedPaste],
        }),
      });
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      const pathOf = (attachment: typeof good) =>
        resolveAttachmentPath({ attachmentsDir, attachment })!;
      const leftOut = (attachment: typeof good) =>
        `[The image saved at ${pathOf(attachment)} was left out of this message because it could not be decoded.]`;
      assert.equal(prompts.length, 5);
      assert.include((prompts[1] as { text: string }).text, leftOut(damaged));
      assert.include((prompts[4] as { text: string }).text, leftOut(damagedPaste));
      // The refusal does not say which image.png is damaged, so the good one must survive it.
      assert.deepInclude(prompts[4], {
        files: [{ uri: NodeURL.pathToFileURL(pathOf(paste)).href, name: pathOf(paste) }],
      });
      assert.deepInclude(prompts[1], {
        files: [
          {
            uri: NodeURL.pathToFileURL(resolveAttachmentPath({ attachmentsDir, attachment: good })!)
              .href,
            name: "good.png",
          },
        ],
      });
    }),
  );

  it.effect.each([false, true])(
    "does not send a refused prompt again once Stop is pressed (Stop answered first=%s)",
    (stopAnsweredFirst) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const attachmentsDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-oc2-refused-stop-",
        });
        const damaged = imgAttach("abcdefab", "damaged.png");
        yield* fs.writeFileString(
          resolveAttachmentPath({ attachmentsDir, attachment: damaged })!,
          "data",
        );
        const refused = yield* Deferred.make<void>();
        const stopping = yield* Deferred.make<void>();
        const ended = yield* Deferred.make<void>();
        const { harness, thread, session } = yield* openResumed(
          [...undecodable("damaged.png"), ...interruptSeq(SESSION, false)],
          {
            attachmentsDir,
            beforeResponse: (path) =>
              path.endsWith("/prompt")
                ? Deferred.succeed(refused, undefined).pipe(
                    Effect.andThen(Deferred.await(stopping)),
                  )
                : path.endsWith("/interrupt") && !stopAnsweredFirst
                  ? Deferred.succeed(stopping, undefined).pipe(
                      Effect.andThen(Deferred.await(ended)),
                    )
                  : Effect.void,
          },
        );
        const starting = yield* thread
          .startTurn("What is this?", { attachments: [damaged] })
          .pipe(Effect.forkScoped);
        const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
        yield* Deferred.await(refused);
        const stop = yield* session
          .interruptTurn({
            providerThread: thread.currentProviderThread(),
            providerTurnId: providerTurn.id,
          })
          .pipe(Effect.exit, Effect.forkScoped);
        if (stopAnsweredFirst) {
          assert.isTrue(Exit.isFailure(yield* Fiber.join(stop)));
          yield* Deferred.succeed(stopping, undefined);
        }
        const turn = yield* Fiber.join(starting);
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        yield* Deferred.succeed(ended, undefined);
        assert.equal(Exit.isFailure(yield* Fiber.join(stop)), stopAnsweredFirst);
      }),
  );

  it.effect.each([
    [false, "image", false],
    [true, "text", false],
    [true, "image", true],
  ] as const)(
    "rejects a steer stopped during attachment resolution (heldEnd=%s, lookup=%s, cancel=%s)",
    ([heldEnd, lookup, cancel]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const attachmentsDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-oc2-stopped-image-",
        });
        const image = imgAttach("12345678", "screen.png");
        const path = resolveAttachmentPath({ attachmentsDir, attachment: image })!;
        yield* fs.writeFileString(path, "data");
        const [resolving, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const gate = makeProviderReplayGate(["execution-end", "interrupt-reply"]);
        const prompts: Array<unknown> = [];
        const hold = Deferred.succeed(resolving, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const { harness, thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...(heldEnd
              ? [
                  ev("session.execution.succeeded", { sessionID: SESSION }, "execution-end"),
                  textEnded("msg_finished_before_stop", "Finished before Stop."),
                ]
              : []),
            ...(cancel
              ? []
              : [
                  out("session.interrupt", { sessionID: SESSION }),
                  ...(heldEnd
                    ? [ev("session.usage.updated", { sessionID: SESSION }, "interrupt-reply")]
                    : []),
                  reply("session.interrupt", { interrupted: !heldEnd }),
                  ...(heldEnd ? [] : [execInt()]),
                ]),
            ...promptSeq(),
            execStart(),
            execOk(),
          ],
          {
            attachmentsDir,
            replayGate: gate,
            onPrompt: (i) => prompts.push(i),
            ...(lookup === "text"
              ? { resolveExtractedTextPath: () => hold.pipe(Effect.as(undefined)) }
              : {}),
            fileSystem: {
              ...fs,
              exists: (f) =>
                lookup === "image" && f === path
                  ? hold.pipe(Effect.andThen(fs.exists(f)))
                  : fs.exists(f),
            },
          },
        );
        const turn = yield* thread.startTurn("hi");
        const started = yield* turn.awaitStarted();
        const steer = yield* session
          .steerTurn({
            threadId,
            runId: turn.runId,
            providerThread: thread.currentProviderThread(),
            providerTurnId: started.id,
            message: AdapterHarness.turnMessage("Do not send", {
              messageId: STEER_MSG_ID,
              attachments: [image],
            }),
          })
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(resolving);
        if (heldEnd) {
          gate.release("execution-end");
          yield* harness.awaitEventOf(
            "turn_item.updated",
            (e) =>
              e.turnItem.type === "assistant_message" &&
              e.turnItem.text === "Finished before Stop.",
          );
        }
        if (cancel) yield* Fiber.interrupt(steer);
        const interrupt = cancel
          ? undefined
          : yield* turn.interrupt({ providerTurnId: started.id }).pipe(Effect.forkScoped);
        if (!cancel && heldEnd)
          assert.isTrue(yield* Effect.promise(() => gate.waitForReached("interrupt-reply")));
        else if (!cancel) yield* turn.awaitTerminal();
        yield* Deferred.succeed(release, undefined);
        assert.lengthOf(prompts, 1);
        if (cancel) assert.isTrue(Exit.isFailure(yield* Fiber.await(steer)));
        else {
          const res = yield* Fiber.join(steer);
          assert.isTrue(Exit.isFailure(res));
          if (Exit.isFailure(res))
            assert.deepInclude(Cause.squash(res.cause), { _tag: "ProviderAdapterProtocolError" });
        }
        yield* turn.awaitTerminal();
        gate.release("interrupt-reply");
        if (interrupt) yield* Fiber.join(interrupt);
        yield* thread.turn("hi");
        assert.lengthOf(prompts, 2);
        assert.deepEqual(
          harness.terminals().map((t) => t.status),
          [cancel ? "completed" : "interrupted", "completed"],
        );
      }),
  );

  it.effect("does not prompt after Stop when a steer waits on the adapter lock", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-oc2-stop-lock-" });
      const image = imgAttach("12345678", "screen.png");
      const path = resolveAttachmentPath({ attachmentsDir, attachment: image })!;
      yield* fs.writeFileString(path, "data");
      const [resolving, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const gate = makeProviderReplayGate(["removing"]);
      const prompts: Array<unknown> = [];
      const shellID = "sh_background";
      const { harness, thread, session } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          ...toolOk(
            "call-shell",
            "shell",
            { command: "sleep 600", background: true },
            [{ type: "text", text: "Launched" }],
            { shellID },
          ),
          ...shellOut("", 0),
          // The shell stays where it started when its session moves.
          ev("session.moved", {
            sessionID: SESSION,
            location: { directory: "/work/opencode2-moved" },
            projectID: "global",
          }),
          ...shellOut("", 0),
          out("shell.remove", { id: shellID, "location[directory]": WORK }),
          ev("session.usage.updated", { sessionID: SESSION }, "removing"),
          out("session.interrupt", { sessionID: SESSION }),
          reply("shell.remove", null),
          reply("session.interrupt", { interrupted: true }),
          execInt(),
        ],
        {
          attachmentsDir,
          replayGate: gate,
          onPrompt: (i) => prompts.push(i),
          // The last wait before the steer takes the adapter lock.
          resolveExtractedTextPath: () =>
            Deferred.succeed(resolving, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(undefined),
            ),
        },
      );
      const turn = yield* thread.startTurn("hi");
      const started = yield* turn.awaitStarted();
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "command_execution",
      );
      const steer = yield* session
        .steerTurn({
          threadId,
          runId: turn.runId,
          providerThread: thread.currentProviderThread(),
          providerTurnId: started.id,
          message: AdapterHarness.turnMessage("Do not send", {
            messageId: STEER_MSG_ID,
            attachments: [image],
          }),
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(resolving);
      const stopping = yield* session.stopTask!({
        providerThread: thread.currentProviderThread(),
        taskId: shellID,
      }).pipe(Effect.forkScoped);
      // The shell stop holds the adapter lock; the steer finishes preparing and queues behind it.
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("removing")));
      yield* Deferred.succeed(release, undefined);
      for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
      gate.release("removing");
      // Stop interrupts without the lock, before the steer gets it. The shell is already being
      // stopped, so this Stop leaves background work to that stop.
      yield* turn.interrupt({ providerTurnId: started.id, preserveBackgroundWork: true });
      yield* Fiber.join(stopping);
      const res = yield* Fiber.join(steer);
      assert.isTrue(Exit.isFailure(res));
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.lengthOf(prompts, 1);
    }),
  );

  it.effect("reads snapshot history and reports cache writes as cache creation", () =>
    Effect.gen(function* () {
      const history = {
        data: [
          userMsg("msg_user_1", "Is 391 prime?"),
          {
            id: "msg_asst_1",
            time: { created: 2, streamed: 3, completed: 4 },
            type: "assistant",
            agent: "build",
            model: { id: "space-bunny-free", providerID: "opencode", variant: "high" },
            content: [
              { type: "reasoning", text: "Check." },
              { type: "text", text: "391 is 17 × 23." },
            ],
            finish: "stop",
            cost: 0,
            tokens: { input: 8701, output: 113, reasoning: 147, cache: { read: 489, write: 0 } },
          },
          idleMsg("msg_idle_1", "succeeded", 5),
        ],
        cursor: {},
      };
      const { harness, thread } = yield* openResumed([
        ...req("message.list", { sessionID: SESSION, order: "asc", limit: "100" }, history),
        ...promptSeq(),
        stepEnded({ input: 1200, output: 40, reasoning: 0, cache: { read: 300, write: 2500 } }),
        execOk(),
      ]);
      const snap = yield* thread.readSnapshot();
      assert.deepEqual(
        snap.messages.map((m) => [m.role, m.text]),
        [
          ["user", "Is 391 prime?"],
          ["assistant", "391 is 17 × 23."],
        ],
      );
      assert.equal(snap.providerThread.nativeConversationHeadRef?.nativeId, "msg_user_1");
      yield* thread.turn("hi");
      assert.deepInclude(
        harness.providerTurns().findLast((t) => t.completedAt !== null)?.turnTokenUsage,
        { inputTokens: 4000, cachedInputTokens: 300, cacheCreationTokens: 2500, outputTokens: 40 },
      );
    }),
  );

  it.effect.each([
    {
      name: "a 1h Anthropic route",
      ttl: "1h",
      model: "anthropic/claude-opus-5-5",
      cache: 300,
      expires: true,
    },
    {
      name: "Auto without a reported TTL",
      ttl: "auto",
      model: "anthropic/claude-opus-5-5",
      cache: 300,
    },
    {
      name: "a step that skipped the cache",
      ttl: "1h",
      model: "anthropic/claude-opus-5-5",
      cache: 0,
    },
    { name: "DeepSeek", ttl: "1h", model: "deepseek/deepseek-chat", cache: 300 },
    { name: "OpenAI", ttl: "1h", model: "openai/gpt-5", cache: 300 },
    { name: "Gemini", ttl: "1h", model: "google/gemini-2.5-pro", cache: 300 },
  ] as const)("reports a prompt cache expiry only for $name", (c) =>
    Effect.gen(function* () {
      const [providerID, id] = c.model.split("/");
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          cachedStepStarted({ providerID, id }),
          stepEnded({
            input: 1200,
            output: 40,
            reasoning: 0,
            cache: { read: c.cache, write: c.cache * 2 },
          }),
          execOk(),
        ],
        { anthropicPromptCacheTtl: c.ttl },
      );
      yield* thread.turn("hi");
      const usages = harness
        .eventsOf("provider_turn.updated")
        .flatMap((e) => (e.providerTurn.tokenUsage === undefined ? [] : [e.providerTurn]));
      // The step's own report, then the turn's end, which must keep the step's expiry.
      assert.deepEqual(
        usages.map((t) => [
          t.completedAt === null,
          t.tokenUsage?.promptCacheTtlMs,
          t.tokenUsage?.promptCacheExpiresAt,
        ]),
        [true, false].map((open) =>
          "expires" in c ? [open, 3_600_000, CACHED_STEP_EXPIRY] : [open, undefined, undefined],
        ),
      );
    }),
  );

  it.effect.each([
    {
      name: "a later step fails without usage",
      tail: [
        cachedStepStarted(),
        ev("session.step.failed", {
          sessionID: SESSION,
          assistantMessageID: ASSISTANT,
          error: { type: "provider.rate-limit", message: "Rate limit exceeded.", status: 429 },
        }),
        execOk(),
      ],
    },
    { name: "a reconnect missed events", tail: reconnected({}, "succeeded") },
  ])("ends the turn without the cached step's expiry when $name", ({ tail }) =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          cachedStepStarted(),
          stepEnded({ input: 1200, output: 40, reasoning: 0, cache: { read: 300, write: 0 } }),
          ...tail,
        ],
        { anthropicPromptCacheTtl: "1h" },
      );
      yield* thread.turn("hi");
      const usages = harness
        .eventsOf("provider_turn.updated")
        .flatMap((e) => (e.providerTurn.tokenUsage === undefined ? [] : [e.providerTurn]));
      assert.equal(usages[0]?.tokenUsage?.promptCacheExpiresAt, CACHED_STEP_EXPIRY);
      assert.isTrue(usages.at(-1)?.completedAt !== null);
      assert.isUndefined(usages.at(-1)?.tokenUsage?.promptCacheExpiresAt);
      assert.isUndefined(usages.at(-1)?.tokenUsage?.promptCacheTtlMs);
    }),
  );

  it.effect.each(["model.updated", "turn-settlement"] as const)(
    "refreshes unknown context window after cold start via %s",
    (trigger) =>
      Effect.gen(function* () {
        const partial = dirResp([
          { ...modelCatalog.data[0]!, id: "other-model", modelID: "other-model" },
        ]);
        const step = stepEnded({
          input: 1200,
          output: 40,
          reasoning: 0,
          cache: { read: 300, write: 0 },
        });
        const mu = (dir: string): ProviderReplayEntry => ({
          type: "emit_inbound",
          frame: {
            type: "sdk.event",
            event: {
              id: `evt_mu_${dir.replaceAll(/[^a-z0-9]/gi, "")}`,
              created: 1,
              type: "model.updated",
              location: { directory: dir },
              data: {},
            },
          },
        });
        const harness = yield* openHarness([
          out("event.subscribe"),
          ...req("model.list", "<any>", trigger === "model.updated" ? partial : dirResp([])),
          ...(trigger === "turn-settlement"
            ? req("model.list", { "location[directory]": WORK }, partial)
            : []),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...openRequests(),
          ...activeSeq(),
          ...withInstructions([
            ...promptSeq(),
            ...(trigger === "model.updated"
              ? [mu(WORK), ...dirModels(WORK), mu("/work/unrelated"), step]
              : [step, ...dirModels(WORK)]),
            execOk(),
          ]),
        ]);
        const thread = yield* harness.ensureThread({
          existingProviderThread: baseProviderThread(yield* DateTime.now),
        });
        yield* thread.turn("hi");
        assert.equal(
          harness.providerTurns().findLast((t) => t.completedAt !== null)?.tokenUsage?.maxTokens,
          160_000,
        );
        assert.equal(harness.session.getModelContextWindow?.(bigPickle, WORK), 160_000);
      }),
  );

  it.effect("publishes a text block only once it holds more than whitespace", () =>
    Effect.gen(function* () {
      const text = (type: string, msg: string, extra: Record<string, unknown> = {}) =>
        ev(`session.text.${type}`, {
          sessionID: SESSION,
          assistantMessageID: msg,
          ordinal: 0,
          ...extra,
        });
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        // Some models send a "\n\n" text block between reasoning and each tool call.
        text("started", "msg_assistant_blank"),
        text("delta", "msg_assistant_blank", { delta: "\n\n" }),
        textEnded("msg_assistant_blank", "\n\n"),
        // Left open, so turn settlement would publish it if unguarded.
        text("started", "msg_assistant_open"),
        text("delta", "msg_assistant_open", { delta: "\n" }),
        text("started", ASSISTANT),
        text("delta", ASSISTANT, { delta: "\n\n" }),
        text("delta", ASSISTANT, { delta: "Hello" }),
        textEnded(ASSISTANT, "\n\nHello"),
        // A block that is already published still completes if its final update turns blank.
        text("started", "msg_assistant_shown"),
        text("delta", "msg_assistant_shown", { delta: "Draft" }),
        textEnded("msg_assistant_shown", " "),
        // A whitespace block after a real answer must not clobber closingText before a report.
        textEnded("msg_assistant_closing", "Real answer"),
        textEnded("msg_assistant_trailing_blank", "\n\n"),
        ev("session.inbox.enqueued", {
          inboxID: "msg_shell_report",
          sessionID: SESSION,
          item: {
            type: "synthetic",
            payload: {
              text: '<shell id="sh_dev" state="completed">done</shell>',
              description: "Dev server",
              metadata: { source: "shell", shellID: "sh_dev", state: "completed" },
            },
            delivery: "steer",
          },
        }),
        delivered("msg_shell_report"),
        execOk(),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      const items = harness
        .eventsOf("turn_item.updated")
        .flatMap(({ turnItem: i }) =>
          i.type === "assistant_message" ? [[i.nativeItemRef?.nativeId, i.text, i.status]] : [],
        );
      assert.deepEqual(items, [
        [`${ASSISTANT}:text:0`, "\n\nHello", "running"],
        [`${ASSISTANT}:text:0`, "\n\nHello", "completed"],
        ["msg_assistant_shown:text:0", "Draft", "running"],
        ["msg_assistant_shown:text:0", " ", "completed"],
        ["msg_assistant_closing:text:0", "Real answer", "completed"],
        ["msg_assistant_closing:text:0", "Real answer", "completed"],
      ]);
      const closing = harness
        .turnItems()
        .find((i) => i.type === "assistant_message" && i.text === "Real answer");
      assert.equal(closing?.type === "assistant_message" ? closing.phase : null, "final_answer");
      const messages = harness
        .eventsOf("message.updated")
        .flatMap((e) => (e.message.role === "assistant" ? [e.message.text] : []));
      assert.notInclude(messages, "\n\n");
      assert.notInclude(messages, "\n");
    }),
  );

  it.effect("matches a whitespace-only subagent report after an earlier lost report", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...launchedAndRunning,
        textEnded("msg_child_1", "FIRST_OK", CHILD),
        execOk(CHILD),
        ...callAgain(),
        execStart(CHILD),
        textEnded("msg_child_draft", "Earlier text", CHILD),
        textEnded("msg_child_2", "\n\n", CHILD),
        subagentReport("msg_nested", "Done", { sid: CHILD, child: DEEP }),
        ev("session.inbox.delivered", { sessionID: CHILD, inboxID: "msg_nested" }),
        execOk(CHILD),
        execOk(),
        subagentReport("msg_report_2", "\n\n"),
      ]);
      yield* thread.startTurn("hi");
      const first = yield* harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.title === "Sleep" && e.subagent.status === "completed",
      );
      assert.equal(first.subagent.result, "FIRST_OK");
      const second = yield* harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.title === "Again" && e.subagent.status === "completed",
      );
      assert.equal(second.subagent.result, "\n\n");
    }),
  );

  it.effect.each(["recovers", "fails"] as const)(
    "tracks provider retries when the turn %s",
    (outcome) =>
      Effect.gen(function* () {
        const rl = { type: "provider.rate-limit", message: "Rate limit exceeded.", status: 429 };
        const retrying: OrchestrationV2ProviderFailure = {
          class: "usage_limit",
          message: rl.message,
          code: rl.type,
          retryable: true,
        };
        const gate = makeProviderReplayGate(["second retry"]);
        const { harness, thread } = yield* openResumed(
          outcome === "recovers"
            ? [
                ...promptSeq(),
                execStart(),
                retryEv(2, 2_000, rl),
                ev("session.text.started", {
                  sessionID: SESSION,
                  assistantMessageID: ASSISTANT,
                  ordinal: 0,
                }),
                textEnded(ASSISTANT, "DONE"),
                execOk(),
              ]
            : [
                ...promptSeq(),
                execStart(),
                stepStarted(),
                retryEv(2, 2_000, rl),
                stepStarted(ASSISTANT, "second retry"),
                retryEv(3, 4_000, rl),
                stepStarted(),
                ev("session.step.failed", {
                  sessionID: SESSION,
                  assistantMessageID: ASSISTANT,
                  error: rl,
                }),
                execFail(rl),
              ],
          { replayGate: gate },
        );
        const turn = yield* thread.startTurn("hi");
        if (outcome === "fails") {
          yield* harness.awaitEventOf("turn_item.updated", (e) => e.turnItem.type === "error");
          yield* TestClock.adjust("5 seconds");
          gate.releaseAll();
        }
        const term = yield* turn.awaitTerminal();
        const rows = errorItems(harness);
        const summary = rows.map((r) => [
          r.id,
          r.status,
          r.title,
          r.failure?.retryable,
          r.retry?.attempt,
          r.retry?.retryDelayMs,
        ]);
        if (outcome === "recovers") {
          assert.deepEqual(turnItemTags(harness), [
            "error:running",
            "error:completed",
            "assistant_message:completed",
          ]);
          assert.deepEqual(summary, [
            [rows[0]!.id, "running", "Provider retry", true, 1, 2_000],
            [rows[0]!.id, "completed", "Provider recovered", true, 1, 2_000],
          ]);
          assert.deepInclude(term, { status: "completed", failure: null });
          return;
        }
        const lastRetry = { attempt: 2, maxAttempts: null, retryDelayMs: 4_000 };
        assert.deepEqual(summary, [
          [rows[0]!.id, "running", "Provider retry", true, 1, 2_000],
          [rows[0]!.id, "running", "Provider retry", true, 2, 4_000],
          [rows[0]!.id, "failed", "Usage limit reached", null, 2, 4_000],
        ]);
        const { startedAt, ordinal } = rows[0]!;
        assert.ok(startedAt);
        assert.isTrue(rows.every((r) => r.startedAt === startedAt && r.ordinal === ordinal));
        assert.isAtLeast(
          DateTime.toEpochMillis(rows[2]!.updatedAt) - DateTime.toEpochMillis(startedAt),
          5_000,
        );
        assert.deepInclude(term, {
          status: "failed",
          failure: { ...retrying, retryable: null },
          failureItemOrdinal: ordinal,
          retry: lastRetry,
          retryStartedAt: startedAt,
        });
      }),
  );

  // regression: #65650
  it.effect("fails a turn whose provider retries outlast the retry budget", () =>
    Effect.gen(function* () {
      const error = {
        type: "provider.transport",
        message: "Can't reach llm-proxy.invalid. Check the network connection.",
      };
      const retryDelayMs = 30_000;
      const attempts = Array.from(
        { length: PROVIDER_RETRY_BUDGET_MS / retryDelayMs },
        (_, index) => index + 1,
      );
      const gate = makeProviderReplayGate(attempts.map((attempt) => `retry ${attempt}`));
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          ...attempts.flatMap((attempt) => [
            stepStarted(ASSISTANT, `retry ${attempt}`),
            retryEv(attempt + 1, retryDelayMs, error),
          ]),
          ...interruptSeq(),
          execInt(),
        ],
        { replayGate: gate },
      );
      const turn = yield* thread.startTurn("hi");
      for (const attempt of attempts) {
        gate.release(`retry ${attempt}`);
        yield* harness.awaitEventOf(
          "turn_item.updated",
          ({ turnItem }) => turnItem.type === "error" && turnItem.retry?.attempt === attempt,
        );
        assert.lengthOf(harness.terminals(), 0);
        yield* TestClock.adjust(retryDelayMs);
      }
      const terminal = yield* turn
        .awaitTerminal()
        .pipe(Effect.timeoutOption("5 seconds"), TestClock.withLive);
      assert.isTrue(Option.isSome(terminal), "the turn is still retrying after the retry budget");
      assert.deepInclude(Option.getOrThrow(terminal), { status: "failed" });
    }),
  );

  // regression: #67454
  it.effect("does not count host sleep toward the retry budget", () =>
    Effect.gen(function* () {
      const testClock = yield* TestClock.testClockWith(Effect.succeed);
      const awake = yield* Latch.make(true);
      const hostClock: TestClock.TestClock = {
        ...testClock,
        sleep: (d) => testClock.sleep(d).pipe(Effect.andThen(awake.await)),
      };
      yield* Effect.gen(function* () {
        const tickMs = 30_000;
        const asleep = Array.from(
          { length: PROVIDER_RETRY_BUDGET_MS / tickMs + 4 },
          (_, index) => `asleep ${index}`,
        );
        const gate = makeProviderReplayGate([...asleep, "next attempt"]);
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            retryEv(2, 5_000, { type: "provider.transport", message: "Can't reach the provider." }),
            ...asleep.map((label) => ev("server.heartbeat", {}, label)),
            ev(
              "session.text.ended",
              { sessionID: SESSION, assistantMessageID: ASSISTANT, ordinal: 0, text: "DONE" },
              "next attempt",
            ),
            execOk(),
          ],
          { replayGate: gate },
        );
        const turn = yield* thread.startTurn("hi");
        yield* harness.awaitEventOf("turn_item.updated", (e) => e.turnItem.type === "error");
        yield* awake.close;
        // Heartbeats only keep the replayed event stream from reconnecting.
        for (const [index, label] of asleep.entries()) {
          yield* TestClock.adjust(tickMs);
          gate.release(label);
          yield* Effect.promise(() => gate.waitForReached(asleep[index + 1] ?? "next attempt"));
        }
        yield* awake.open;
        yield* TestClock.adjust("1 second");
        assert.lengthOf(harness.terminals(), 0, "the turn ended on wake");
        gate.release("next attempt");
        assert.deepInclude(yield* turn.awaitTerminal(), { status: "completed", failure: null });
      }).pipe(Effect.provideService(Clock.Clock, hostClock));
    }),
  );

  it.effect("keeps a turn through an announced wait past the retry budget and a recovery", () =>
    Effect.gen(function* () {
      const error = { type: "provider.rate-limit", message: "Rate limit exceeded.", status: 429 };
      const tickMs = 30_000;
      const budgetTicks = PROVIDER_RETRY_BUDGET_MS / tickMs;
      // The announced wait, then all but the last tick of the budget its attempt gets.
      const waiting = Array.from({ length: 2 * budgetTicks - 1 }, (_, index) => `wait ${index}`);
      const quiet = Array.from({ length: budgetTicks + 1 }, (_, index) => `quiet ${index}`);
      const gate = makeProviderReplayGate([...waiting, "recovered", ...quiet, "done"]);
      const heartbeats = (labels: ReadonlyArray<string>) =>
        labels.map((label) => ev("server.heartbeat", {}, label));
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          retryEv(2, PROVIDER_RETRY_BUDGET_MS, error),
          ...heartbeats(waiting),
          ev(
            "session.text.started",
            { sessionID: SESSION, assistantMessageID: ASSISTANT, ordinal: 0 },
            "recovered",
          ),
          ...heartbeats(quiet),
          ev(
            "session.text.ended",
            { sessionID: SESSION, assistantMessageID: ASSISTANT, ordinal: 0, text: "DONE" },
            "done",
          ),
          execOk(),
        ],
        { replayGate: gate },
      );
      // Heartbeats keep the event stream from reconnecting; the replay has no interrupt to answer.
      const pass = Effect.fnUntraced(function* (labels: ReadonlyArray<string>, next: string) {
        for (const [index, label] of labels.entries()) {
          yield* TestClock.adjust(tickMs);
          gate.release(label);
          yield* Effect.promise(() => gate.waitForReached(labels[index + 1] ?? next));
        }
        assert.lengthOf(harness.terminals(), 0);
      });
      const turn = yield* thread.startTurn("hi");
      yield* harness.awaitEventOf("turn_item.updated", (e) => e.turnItem.type === "error");
      yield* pass(waiting, "recovered");
      gate.release("recovered");
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "error" && e.turnItem.status === "completed",
      );
      yield* pass(quiet, "done");
      gate.release("done");
      assert.deepInclude(yield* turn.awaitTerminal(), { status: "completed", failure: null });
    }),
  );

  it.effect(
    "rolls back live turns, skips missing prompts, serializes turns, and clears failed commits",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const dropped = "msg_t3_turn_run-attempt:dropped:1";
        const rollbackHeld = yield* Deferred.make<void>();
        const releaseRollback = yield* Deferred.make<void>();
        let listCount = 0;
        let promptRequests = 0;
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            execOk(),
            ...promptSeq(),
            execStart(),
            execOk(),
            ...messageGet(turnNativeId(2, now)),
            ...revertSeq(turnNativeId(2, now), turnNativeId(1, now)),
            ...messageGet("msg_lost", "missing"),
            ...messageGet("msg_next"),
            ...revertSeq("msg_next", "msg_kept"),
            ...messageGet("msg_earlier"),
            ...revertSeq("msg_earlier", null),
            ...promptSeq("<any>", "<any>"),
            execStart(),
            execOk(),
            ...messageGet(dropped),
            ...reqData(
              "session.revert.stage",
              { sessionID: SESSION, messageID: dropped, files: false },
              { messageID: dropped, files: [] },
            ),
            ...req(
              "session.revert.commit",
              { sessionID: SESSION },
              { status: 500, body: { _tag: "UnknownError", message: "disk I/O error" } },
            ),
            ...req(
              "session.revert.clear",
              { sessionID: SESSION },
              { status: 500, body: { _tag: "UnknownError", message: "busy" } },
            ),
            ...req("session.revert.clear", { sessionID: SESSION }),
            execStart(),
            execOk(),
            ...promptSeq("<any>", "<any>"),
            execStart(),
            execOk(),
          ],
          {
            beforeResponse: (p) => {
              if (p.includes("/prompt")) promptRequests++;
              return p.endsWith("/message") && ++listCount === 3
                ? Deferred.succeed(rollbackHeld, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseRollback)),
                  )
                : Effect.void;
            },
          },
        );
        yield* thread.turn("hi");
        yield* thread.turn("hi");
        const [first, second] = harness.providerTurns();
        const snap = yield* thread.rollback(turnTarget("cp:first", first!), [first!, second!]);
        assert.equal(snap.providerThread.nativeConversationHeadRef?.nativeId, turnNativeId(1, now));
        assert.deepEqual(snap.messages, []);
        const ptId = thread.currentProviderThread().id;
        const skipTurns = ["msg_kept", "msg_lost", "msg_next"].map((id, i) =>
          recordedTurn(ptId, `skip-${i}`, i + 1, id, now),
        );
        yield* thread.rollback(turnTarget("cp:skip", skipTurns[0]!), skipTurns);
        const rb = yield* thread
          .rollback(
            { type: "thread_start", checkpointId: CheckpointId.make("cp:start"), appRunOrdinal: 0 },
            [recordedTurn(ptId, "earlier", 1, "msg_earlier", now)],
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(rollbackHeld);
        const turnsBefore = harness.providerTurns().length;
        const promptsBefore = promptRequests;
        const competingTurn = yield* thread
          .startTurn("hi", { providerTurnOrdinal: 1 })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        assert.isUndefined(competingTurn.pollUnsafe());
        assert.equal(harness.providerTurns().length, turnsBefore);
        assert.equal(promptRequests, promptsBefore);
        yield* Deferred.succeed(releaseRollback, undefined);
        yield* Fiber.join(rb);
        const turn = yield* Fiber.join(competingTurn);
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        const failTurns = [
          recordedTurn(ptId, "kept", 1, "msg_kept_c", now),
          recordedTurn(ptId, "dropped", 2, dropped, now),
        ];
        assert.isTrue(
          Exit.isFailure(
            yield* thread
              .rollback(turnTarget("cp:kept", failTurns[0]!), failTurns)
              .pipe(Effect.exit),
          ),
        );
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      }),
  );

  it.effect("reverts an unloaded session without ensuring the thread first", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const [tFirst, tSecond] = [
        `msg_t3_turn_${SESSION}:attempt:first`,
        `msg_t3_turn_${SESSION}:attempt:second`,
      ];
      const harness = yield* openHarness([
        ...opening,
        ...activeSeq(),
        ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
        ...openRequests(),
        ...activeSeq(),
        ...messageGet(tSecond),
        ...revertSeq(tSecond, tFirst),
      ]);
      const pt = baseProviderThread(now);
      const kept = recordedTurn(pt.id, "first", 1, tFirst, now);
      yield* harness.session.rollbackThread({
        providerThread: pt,
        target: turnTarget("cp:unloaded", kept),
        providerThreadTurns: [kept, recordedTurn(pt.id, "second", 2, tSecond, now)],
      });
    }),
  );

  it.effect.each(["head", "lookup", "cursor"] as const)(
    "handles stalled rollback (%s) then starts the next turn",
    (stalled) =>
      Effect.gen(function* () {
        const { thread } = yield* openResumed([
          ...(stalled === "lookup"
            ? req("session.message.get", { sessionID: SESSION, messageID: "msg_dropped" }, "<hang>")
            : stalled === "cursor"
              ? req("message.list", { sessionID: SESSION, order: "asc", limit: "1" }, "<hang>")
              : [
                  ...messageGet("msg_dropped"),
                  ...reqData(
                    "session.revert.stage",
                    { sessionID: SESSION, messageID: "msg_dropped", files: false },
                    { messageID: "msg_dropped", files: [] },
                  ),
                  ...req("session.revert.commit", { sessionID: SESSION }),
                  ...req(
                    "message.list",
                    { sessionID: SESSION, type: "user", order: "desc", limit: "1" },
                    "<hang>",
                  ),
                ]),
          ...promptSeq(),
          execStart(),
          execOk(),
        ]);
        const now = yield* DateTime.now;
        const turns = ["msg_kept", stalled === "cursor" ? "command-cursor:" : "msg_dropped"].map(
          (id, i) => recordedTurn(thread.currentProviderThread().id, `stall-${i}`, i + 1, id, now),
        );
        const rb = yield* thread
          .rollback(turnTarget("cp:stall", turns[0]!), turns)
          .pipe(Effect.exit, Effect.forkScoped);
        yield* TestClock.adjust("11 seconds");
        const exit = yield* Fiber.join(rb);
        if (stalled === "head") {
          assert.isTrue(Exit.isSuccess(exit));
          assert.isNull(
            Exit.isSuccess(exit) ? exit.value.providerThread.nativeConversationHeadRef : 0,
          );
        } else
          assert.equal(
            (Exit.isFailure(exit) ? (Cause.squash(exit.cause) as { _tag?: string }) : undefined)
              ?._tag,
            "ProviderAdapterRollbackThreadError",
          );
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      }),
  );

  it.effect("clears work lost with the server before the turn ends, then reports it once", () =>
    Effect.gen(function* () {
      const launchShell = (id: string, sid: string) => [
        ...toolOk(
          `call-${id}`,
          "shell",
          { command: "sleep 600", background: true },
          [{ type: "text", text: "Launched" }],
          { shellID: id },
          false,
          undefined,
          sid,
        ),
        ...shellOut("", 0),
      ];
      const shellGone = (id: string) =>
        req(
          "shell.get",
          { id },
          { status: 404, body: { _tag: "ShellNotFoundError", id, message: "Not found" } },
        );
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq("<any>", PROMPT_ID),
          ...launchedAndRunning.slice(promptSeq().length),
          ...launchShell("sh_root", SESSION),
          ...launchShell("sh_child", CHILD),
          ...reconnected(
            {},
            undefined,
            { content: [], finish: undefined },
            [],
            // One inventory for the thread, then one for its subagent.
            [...emptyShells, ...shellGone("sh_root"), ...shellGone("sh_child"), ...emptyShells],
          ),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...promptSeq(),
          execOk(),
        ],
        { version: "2.2.1" },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "interrupted");
      // A run stops reading provider events at an interrupted terminal, so later updates are lost.
      const events = harness.events();
      const end = events.findIndex((e) => e.type === "turn.terminal");
      const listed = events
        .slice(0, end)
        .flatMap((e) =>
          e.type === "provider_thread.updated" && e.providerThread.appThreadId === threadId
            ? [e.providerThread.pendingBackgroundTasks ?? []]
            : [],
        );
      assert.isTrue(listed.some((tasks) => tasks.length === 1));
      assert.lengthOf(listed.at(-1) ?? [], 0);
      const lost = events
        .slice(0, end)
        .flatMap((e) => (e.type === "subagent.updated" ? [e.subagent] : []))
        .at(-1);
      assert.equal(lost?.status, "interrupted");
      assert.include(lost?.result ?? "", "lost its connection to OpenCode");
      // The next turn reads events only after recovery ends, so a second report would show.
      yield* harness.awaitEventOf("background_work.lost", () => true);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.deepEqual(
        harness
          .events()
          .flatMap((e, index) =>
            e.type === "background_work.lost"
              ? [[index > end, e.threadId, e.tasks.map((task) => [task.taskId, task.parentTaskId])]]
              : [],
          ),
        [
          [
            true,
            threadId,
            [
              ["call-background", undefined],
              ["sh_root", undefined],
              ["sh_child", "call-background"],
            ],
          ],
        ],
      );
    }),
  );

  it.effect("reports shared session status only when it changes", () =>
    Effect.gen(function* () {
      const OTHER = "ses_f148ca2deffeOtherSession000";
      const { harness, thread } = yield* openResumed([
        ...reqData("session.get", { sessionID: OTHER }, sessionInfo({ id: OTHER })),
        ...openRequests([], [], OTHER),
        ...activeSeq(),
        ...promptSeq("<any>", "msg_recorded_turn_a", SESSION),
        ...req("session.instructions.entry.put", {
          sessionID: OTHER,
          key: "t3-code",
          value: "<any>",
        }),
        ...promptSeq("<any>", "msg_recorded_turn_b", OTHER),
        execOk(SESSION),
        execOk(OTHER),
      ]);
      const other = yield* harness.ensureThread({
        threadId,
        existingProviderThread: {
          ...thread.currentProviderThread(),
          id: ProviderThreadId.make("provider-thread:opencode2-adapter:other"),
          nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: OTHER, strength: "strong" },
        },
      });
      const [t1, t2] = [yield* thread.startTurn("hi"), yield* other.startTurn("hi")];
      yield* t1.awaitTerminal();
      yield* t2.awaitTerminal();
      assert.deepEqual(
        harness.eventsOf("provider_session.updated").map((e) => e.providerSession.status),
        ["running", "ready"],
      );
    }),
  );

  it.effect(
    "forks stopped sessions missing interrupted event and moves forks into target worktree",
    () =>
      Effect.gen(function* () {
        const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
        const target = "/work/opencode2-fork-target";
        const { thread } = yield* openResumed([
          ...promptSeq(),
          execStart(),
          ...interruptSeq(),
          ...activeSeq(),
          ...reqData("session.fork", { sessionID: SESSION }, sessionInfo({ id: FORK })),
          ...req("session.update", {
            sessionID: FORK,
            permissions: [
              rule("*", "*", "allow"),
              rule("t3-code-*", "*", "deny"),
              rule("t3-code-7c81f4ba96860743_*", "*", "allow"),
              rule("t3u-*", "*", "deny"),
              browserRule,
              ...automationRules,
              ...opencodeApiRules,
            ],
          }),
          ...req("session.move", { sessionID: FORK, directory: target }),
          ...activeSeq(),
          ...promptSeq(),
          execInt(),
          execStart(),
          execFail({ type: "provider", message: "second turn failed" }),
        ]);
        const ft1 = yield* thread.startTurn("hi");
        yield* ft1.interrupt();
        assert.equal(
          (yield* thread.fork({
            targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
            runtimePolicy: policy("full-access", target),
          })).nativeThreadRef?.nativeId,
          FORK,
        );
        const ft2 = (yield* thread.turn("hi")).terminal;
        assert.equal((yield* ft1.awaitTerminal()).status, "interrupted");
        assert.equal(ft2.failure?.message, "second turn failed");
      }),
  );

  it.effect("replays only its own background reply into a continuation turn", () =>
    Effect.gen(function* () {
      const CHILD_B = "ses_f1485c529ffeBBBBBBBBBBBBBB";
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const both = yield* Deferred.make<void>();
      const { harness, thread, session } = yield* openResumed([
        ...bgLaunch(CHILD),
        ...subagentStart(SESSION, "call-b", CHILD_B, "Sleep"),
        execOk(),
        ...bgWake("msg_report_a", "A_OK", CHILD),
        textEnded("msg_reply_a", "REPLY_A"),
        execOk(),
        ...bgWake("msg_report_b", "B_OK", CHILD_B),
        textEnded("msg_reply_b", "REPLY_B"),
        execOk(),
      ]).pipe(
        offerLayer((r) =>
          Effect.suspend(() =>
            offers.push(r) === 2
              ? Deferred.succeed(both, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
        ),
      );
      yield* thread.startTurn("hi");
      yield* Deferred.await(both);
      const contTerm = yield* (yield* startContinuation(
        thread,
        offers[1]!,
        "wake-b",
      )).awaitTerminal();
      assert.deepEqual(asstTexts(harness, contTerm.providerTurnId), ["REPLY_B"]);
      assert.isFalse(yield* session.hasPendingBackgroundWork!);
    }),
  );

  it.effect("shows external prompts sent while a continuation was pending", () =>
    Effect.gen(function* () {
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const inboxPrompt = (inboxID: string, text: string) =>
        ev("session.inbox.enqueued", {
          inboxID,
          sessionID: SESSION,
          item: { type: "user", payload: { text, files: [] }, delivery: "steer" },
        });
      const late = `msg_t3_turn_${SESSION}:attempt:late`;
      const { harness, thread } = yield* openResumed([
        inboxPrompt(late, "mine"),
        inboxPrompt("msg_external_a", "first?"),
        execStart(),
        delivered(late),
        delivered("msg_external_a"),
        inboxPrompt("msg_external_b", "second?"),
        delivered("msg_external_b"),
        textEnded("msg_external_reply", "Both!"),
        execOk(),
        modelSel(SESSION, "buffered"),
      ]).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/buffered",
      );
      yield* (yield* startContinuation(thread, offers[0]!)).awaitTerminal();
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .flatMap((e) =>
            e.turnItem.type === "user_message" || e.turnItem.type === "assistant_message"
              ? [`${e.turnItem.type}: ${e.turnItem.text}`]
              : [],
          ),
        ["user_message: first?", "user_message: second?", "assistant_message: Both!"],
      );
      assert.deepEqual(
        [
          ...new Set(
            harness.eventsOf("message.updated").map((e) => `${e.message.role}: ${e.message.text}`),
          ),
        ],
        ["user: first?", "user: second?", "assistant: Both!"],
      );
    }),
  );

  it.effect("shows wake questions and settles a steered follow-up turn exactly once", () =>
    Effect.gen(function* () {
      const OTHER = "ses_other00000000000000000000";
      const gate = makeProviderReplayGate(["continued"]);
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const offered =
        yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { harness, thread } = yield* openResumed(
        [
          ...reqData("session.get", { sessionID: OTHER }, sessionInfo({ id: OTHER })),
          ...openRequests([], [], OTHER),
          ...activeSeq(),
          ...bgLaunch(CHILD),
          execOk(),
          ...bgWake("msg_report", "CHILD_OK"),
          ev("form.created", { form: colorForm }),
          modelSel(OTHER, "big-pickle", "none"),
          modelSel(OTHER, "big-pickle", "thinking", "continued"),
          ...formReply(colorForm.id, { q0: "Red" }),
          ...steerSeq(STEER_ID, "Also say STEERED.", {
            sessionID: SESSION,
            id: STEER_ID,
            text: "<any>",
            delivery: "steer",
          }),
          delivered(STEER_ID),
          textEnded("msg_followup", "CHILD_OK STEERED"),
          execOk(),
        ],
        { replayGate: gate },
      ).pipe(
        offerLayer((r) =>
          Effect.sync(() => void offers.push(r)).pipe(
            Effect.andThen(Deferred.succeed(offered, r)),
            Effect.asVoid,
          ),
        ),
      );
      yield* harness.ensureThread({
        threadId,
        existingProviderThread: {
          ...thread.currentProviderThread(),
          id: ProviderThreadId.make("provider-thread:opencode2-adapter:other"),
          nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: OTHER, strength: "strong" },
        },
      });
      yield* thread.startTurn("hi");
      const offer = yield* Deferred.await(offered);
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) =>
          e.providerThread.nativeThreadRef?.nativeId === OTHER &&
          e.providerThread.nativeMetadata?.modelSelection?.options?.[0]?.value === "none",
      );
      const contTurn = yield* startContinuation(thread, offer);
      gate.release("continued");
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) =>
          e.providerThread.nativeThreadRef?.nativeId === OTHER &&
          e.providerThread.nativeMetadata?.modelSelection?.options?.[0]?.value === "thinking",
      );
      const pending = harness.requests().filter((r) => r.status === "pending");
      assert.deepEqual(
        pending.map((r) => r.nativeRequestRef?.nativeId),
        [colorForm.id],
      );
      yield* contTurn.respond({ requestId: pending[0]!.id, answers: { q0: "Red" } });
      yield* contTurn.steer("Also say STEERED.");
      yield* contTurn.awaitTerminal();
      yield* Effect.yieldNow;
      assert.deepEqual(
        harness.terminals().map((t) => t.status),
        ["completed", "completed"],
      );
      assert.lengthOf(offers, 1);
    }),
  );

  it.effect("preserves legacy /goal command", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed(
        [
          ...commandSeq("goal", "Write proof.txt"),
          ...activeSeq({ [SESSION]: { type: "running" } }),
          textEnded("msg_legacy_goal", "Legacy finished"),
          execOk(),
        ],
        { goal: { objective: "Saved before downgrade", status: "active" } },
      );
      assert.isFalse(harness.capabilities.turns.supportsNativeGoals);
      assert.equal((yield* thread.turn("/goal Write proof.txt")).terminal.status, "completed");
      assert.include(asstTexts(harness), "Legacy finished");
    }),
  );

  it.effect("reads OpenCode 2.2.5 goal on resume and settles /goal show and clear", () =>
    Effect.gen(function* () {
      const harness = yield* openHarness(
        [
          ...opening,
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...openRequests(),
          ...activeSeq(),
          ...req(
            "rpc.call",
            {
              rpcID: "opencode.goal",
              method: "get",
              "location[directory]": WORK,
              input: { sessionID: SESSION },
            },
            { output: nativeGoal("paused") },
          ),
          ...emptyShells,
          ...withInstructions([
            ...req("rpc.call", "<any>", { output: nativeGoal("paused") }),
            ...req("command.list", "<any>", dirResp([{ name: "goal" }])),
            ...msgList([]),
            out("session.command", { sessionID: SESSION, name: "goal", text: "clear" }),
            goalEv(null),
            reply("session.command", null),
          ]),
        ],
        { version: "2.2.5" },
      );
      assert.isTrue(harness.capabilities.turns.supportsNativeGoals);
      const thread = yield* harness.ensureThread({
        existingProviderThread: baseProviderThread(yield* DateTime.now),
      });
      assert.deepEqual(thread.currentProviderThread().goal, {
        objective: "Write proof.txt",
        status: "paused",
        checks: 2,
        lastCheck: "Checked proof.txt",
      });
      assert.equal((yield* thread.turn("/goal")).terminal.status, "completed");
      assert.equal(
        harness.eventsOf("provider_thread.updated").at(-1)?.providerThread.goal?.status,
        "paused",
      );
      assert.equal((yield* thread.turn("/goal clear")).terminal.status, "completed");
      assert.isNull(
        harness.eventsOf("provider_thread.updated").at(-1)?.providerThread.goal ?? null,
      );
    }),
  );

  it.effect("forks natively from the turn before a bare /goal", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          execOk(),
          ...req("rpc.call", "<any>", { output: null }),
          ...reqData("session.fork", { sessionID: SESSION }, sessionInfo({ id: FORK })),
          ...req("session.update", "<any>"),
        ],
        { version: "2.2.5" },
      );
      const first = yield* thread.turn("hi");
      assert.equal((yield* thread.turn("/goal")).terminal.status, "completed");
      const forked = yield* thread.fork({ providerTurnId: first.terminal.providerTurnId });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }),
  );

  it.effect("forks before the wake that the next turn joined", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const offered = yield* Deferred.make<void>();
      const { thread } = yield* openResumed([
        ...bgLaunch(CHILD),
        execOk(),
        ...bgWake("msg_report", "CHILD_OK"),
        ...promptSeq(),
        textEnded("msg_reply", "CHILD_OK"),
        execOk(),
        ...messageGet("msg_report", { text: "CHILD_OK", type: "synthetic" }),
        ...reqData(
          "session.fork",
          { sessionID: SESSION, before: "msg_report" },
          sessionInfo({ id: FORK }),
        ),
        ...req("session.update", "<any>"),
      ]).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
      const first = yield* thread.turn("hi");
      yield* Deferred.await(offered);
      assert.equal((yield* thread.turn("next")).terminal.status, "completed");
      const forked = yield* thread.fork({ providerTurnId: first.terminal.providerTurnId });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }),
  );

  it.effect("forks before a steer that reached OpenCode ahead of the next turn's prompt", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const looking = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          execOk(),
          ...req(
            "skill.list",
            "<any>",
            dirResp([{ id: "greet", name: "greet", path: "/greet/SKILL.md", content: "Hi." }]),
          ),
          ...steerSeq(STEER_ID, "early"),
          execStart(),
          delivered(STEER_ID),
          ...promptSeq(),
          textEnded("msg_reply", "Done"),
          execOk(),
          ...messageGet(STEER_ID, { text: "early", type: "user" }),
          ...reqData(
            "session.fork",
            { sessionID: SESSION, before: STEER_ID },
            sessionInfo({ id: FORK }),
          ),
          ...req("session.update", "<any>"),
        ],
        {
          beforeResponse: (path) =>
            path === "/api/skill"
              ? Deferred.succeed(looking, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
        },
      );
      const first = yield* thread.turn("hi");
      const next = yield* thread.turn("$greet next").pipe(Effect.forkChild);
      const { providerTurn } = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.ordinal === 2,
      );
      yield* Deferred.await(looking);
      yield* harness.session.steerTurn({
        threadId,
        runId: RunId.make("run:early"),
        providerThread: thread.currentProviderThread(),
        providerTurnId: providerTurn.id,
        message: AdapterHarness.turnMessage("early", { messageId: STEER_MSG_ID }),
      });
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(next)).terminal.status, "completed");
      const forked = yield* thread.fork({ providerTurnId: first.terminal.providerTurnId });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }),
  );

  it.effect("forks before the wake that a slash command joined", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const offered = yield* Deferred.make<void>();
      const { thread } = yield* openResumed([
        ...bgLaunch(CHILD),
        execOk(),
        ...bgWake("msg_report", "CHILD_OK"),
        ...commandSeq("quick"),
        textEnded("msg_reply", "Done"),
        execOk(),
        ...messageGet("msg_report", { text: "CHILD_OK", type: "synthetic" }),
        ...reqData(
          "session.fork",
          { sessionID: SESSION, before: "msg_report" },
          sessionInfo({ id: FORK }),
        ),
        ...req("session.update", "<any>"),
      ]).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
      const first = yield* thread.turn("hi");
      yield* Deferred.await(offered);
      assert.equal((yield* thread.turn("/quick")).terminal.status, "completed");
      const forked = yield* thread.fork({ providerTurnId: first.terminal.providerTurnId });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }),
  );

  it.effect("forks before a report delivered to a turn stopped ahead of its prompt", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const looking = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          execOk(),
          ...req(
            "skill.list",
            "<any>",
            dirResp([{ id: "greet", name: "greet", path: "/greet/SKILL.md", content: "Hi." }]),
          ),
          ...interruptSeq(),
          subagentReport("msg_report", "CHILD_OK"),
          execStart(),
          delivered("msg_report"),
          execInt(),
          ...messageGet("msg_report", { text: "CHILD_OK", type: "synthetic" }),
          ...reqData(
            "session.fork",
            { sessionID: SESSION, before: "msg_report" },
            sessionInfo({ id: FORK }),
          ),
          ...req("session.update", "<any>"),
        ],
        {
          beforeResponse: (path) =>
            path === "/api/skill"
              ? Deferred.succeed(looking, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
        },
      );
      const first = yield* thread.turn("hi");
      const next = yield* thread.turn("$greet next").pipe(Effect.forkChild);
      const { providerTurn } = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.ordinal === 2,
      );
      yield* Deferred.await(looking);
      yield* harness.session.interruptTurn({
        providerThread: thread.currentProviderThread(),
        providerTurnId: providerTurn.id,
      });
      const stopped = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.id === providerTurn.id && e.providerTurn.status === "interrupted",
      );
      assert.isTrue(stopped.providerTurn.promptDropped);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(next);
      const forked = yield* thread.fork({ providerTurnId: first.terminal.providerTurnId });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }),
  );

  it.effect.each(["complete", "paused"] as const)(
    "keeps an OpenCode 2.2.5 goal turn open until %s",
    (status) =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openResumed(
          [
            ...commandSeq("goal", "Write proof.txt"),
            ...activeSeq({ [SESSION]: { type: "running" } }),
            goalEv(nativeGoal("active")),
            execOk(),
            ...req("rpc.call", "<any>", { output: nativeGoal("active") }),
            ...(status === "complete" ? [execStart()] : []),
            goalEv(nativeGoal(status)),
            ...(status === "complete"
              ? [textEnded("msg_goal_final", "Final goal output"), execOk()]
              : []),
          ],
          { version: "2.2.5" },
        );
        const { terminal } = yield* thread.turn("/goal Write proof.txt");
        assert.equal(terminal.status, "completed");
        const allEvents = harness.events();
        const terminalIndex = allEvents.indexOf(terminal);
        assert.isAtLeast(terminalIndex, 0);
        const preTerminal = allEvents.slice(0, terminalIndex);
        assert.includeDeepMembers(
          preTerminal.flatMap((e) =>
            e.type === "provider_thread.updated" && e.providerThread.goal
              ? [e.providerThread.goal]
              : [],
          ),
          [
            {
              objective: "Write proof.txt",
              status: "active",
              checks: 2,
              lastCheck: "Checked proof.txt",
            },
            { objective: "Write proof.txt", status, checks: 2, lastCheck: "Checked proof.txt" },
          ],
        );
        if (status === "complete") {
          assert.include(
            preTerminal.flatMap((e) =>
              e.type === "turn_item.updated" && e.turnItem.type === "assistant_message"
                ? [e.turnItem.text]
                : [],
            ),
            "Final goal output",
          );
        }
      }),
  );

  it.effect.each([
    { runtimeMode: "full-access", interactionMode: "default", external: false },
    { runtimeMode: "full-access", interactionMode: "default", external: true },
    { runtimeMode: "full-access", interactionMode: "plan", external: false },
    { runtimeMode: "full-access", interactionMode: "plan", external: true },
    { runtimeMode: "auto", interactionMode: "default", external: false },
    { runtimeMode: "auto", interactionMode: "default", external: true },
    { runtimeMode: "auto-accept-edits", interactionMode: "default", external: false },
    { runtimeMode: "auto-accept-edits", interactionMode: "default", external: true },
    { runtimeMode: "approval-required", interactionMode: "default", external: false },
    { runtimeMode: "approval-required", interactionMode: "default", external: true },
  ] as const)(
    "denies opencode_api automation and session escape routes across modes, plan, and servers (mode=$runtimeMode, interaction=$interactionMode, external=$external)",
    ({ runtimeMode, interactionMode, external }) =>
      Effect.gen(function* () {
        const planPaths = [
          ...buildPaths,
          rule("edit", "/home/.opencode/plan/*", "allow"),
          rule("external_directory", "/home/.opencode/plan/*", "allow"),
        ];
        const planAgents = {
          ...agentList,
          data: [
            ...agentList.data,
            {
              id: "plan",
              name: "Plan",
              request: { settings: {}, headers: {}, body: {} },
              description: "Plan.",
              mode: "primary",
              hidden: false,
              permissions: [
                rule("*", "*", "allow"),
                rule("external_directory", "*", "ask"),
                ...buildPaths,
                rule("edit", "*", "deny"),
                ...planPaths.slice(buildPaths.length),
              ],
            },
          ],
        };
        const expectedPermissions =
          interactionMode === "plan"
            ? [
                rule("*", "*", "allow"),
                rule("edit", "*", "deny"),
                ...planPaths,
                ...externalMcpRules,
                ...(external ? [] : [browserRule, ...automationRules]),
                ...opencodeApiRules,
              ]
            : runtimeMode === "full-access"
              ? external
                ? externalT3Rules
                : t3Rules
              : [
                  rule("shell", "*", "ask"),
                  rule("edit", "*", runtimeMode === "auto-accept-edits" ? "allow" : "ask"),
                  rule("external_directory", "*", "ask"),
                  ...buildPaths,
                  ...externalMcpRules,
                  ...(external ? [] : [browserRule, ...automationRules]),
                  ...opencodeApiRules,
                ];
        const allowAllIndex = expectedPermissions.findIndex(
          (entry) => entry.action === "*" && entry.resource === "*" && entry.effect === "allow",
        );
        for (const denyRule of opencodeApiRules) {
          const denyIndex = expectedPermissions.findIndex(
            (entry) =>
              entry.action === denyRule.action &&
              entry.resource === denyRule.resource &&
              entry.effect === "deny",
          );
          assert.isAtLeast(denyIndex, 0);
          if (runtimeMode === "full-access") {
            assert.isAtLeast(allowAllIndex, 0);
            assert.isAbove(denyIndex, allowAllIndex);
          }
        }
        const harness = yield* openHarness(
          [
            ...opening,
            ...(interactionMode === "plan"
              ? req("agent.list", "<any>", planAgents)
              : runtimeMode === "full-access"
                ? []
                : req("agent.list", "<any>", agentList)),
            ...reqData(
              "session.create",
              {
                location: { directory: WORK },
                model: { providerID: "opencode", id: "big-pickle" },
                permissions: expectedPermissions,
              },
              sessionInfo({ permissions: expectedPermissions }),
            ),
          ],
          ...(external ? [{ external: true }] : []),
        );
        const created = yield* harness.ensureThread({
          runtimePolicy: { ...policy(runtimeMode), interactionMode },
        });
        assert.equal(created.currentProviderThread().nativeThreadRef?.nativeId, SESSION);
      }),
  );

  it.effect.each([false, true] as const)(
    "keeps opencode_api automation and session routes denied after matching session grants (external=%s)",
    (external) =>
      Effect.gen(function* () {
        const automationGrant = rule("opencode_api", "* /api/experimental/automation*", "allow");
        const sessionGrant = rule("opencode_api", "POST /api/session", "allow");
        const promptGrant = rule("opencode_api", "POST /api/session/*/prompt", "allow");
        const formReplyGrant = rule("opencode_api", "POST /api/session/*/form/*/reply", "allow");
        const inboxGrant = rule("opencode_api", "PATCH /api/session/*/inbox*", "allow");
        const compactGrant = rule("opencode_api", "POST /api/session/*/compact", "allow");
        const experimentalSessionGrant = rule(
          "opencode_api",
          "POST /api/experimental/session/*/wait",
          "allow",
        );
        const sessionGrants = [
          sessionGrant,
          promptGrant,
          formReplyGrant,
          inboxGrant,
          compactGrant,
          experimentalSessionGrant,
        ];
        const baseSupervised = [
          rule("shell", "*", "ask"),
          rule("edit", "*", "ask"),
          rule("external_directory", "*", "ask"),
          ...buildPaths,
          ...externalMcpRules,
          ...(external ? [] : [browserRule, ...automationRules]),
          ...opencodeApiRules,
        ];
        const afterFirstGrant = [
          rule("shell", "*", "ask"),
          rule("edit", "*", "ask"),
          rule("external_directory", "*", "ask"),
          automationGrant,
          ...buildPaths,
          ...externalMcpRules,
          ...(external ? [] : [browserRule, ...automationRules]),
          ...opencodeApiRules,
        ];
        const afterAllGrants = [
          rule("shell", "*", "ask"),
          rule("edit", "*", "ask"),
          rule("external_directory", "*", "ask"),
          automationGrant,
          ...sessionGrants,
          ...buildPaths,
          ...externalMcpRules,
          ...(external ? [] : [browserRule, ...automationRules]),
          ...opencodeApiRules,
        ];
        assert.equal(opencodeApiRules.length, 9);
        const maxGrantIndex = Math.max(
          afterAllGrants.indexOf(automationGrant),
          ...sessionGrants.map((grant) => afterAllGrants.indexOf(grant)),
        );
        for (const denyRule of opencodeApiRules) {
          assert.isAbove(afterAllGrants.indexOf(denyRule), maxGrantIndex);
        }
        const apiAsk = {
          id: "per_opencode_api_auto",
          sessionID: SESSION,
          action: "opencode_api",
          resources: ["POST /api/experimental/automation"],
          save: ["* /api/experimental/automation*"],
          source: { type: "tool", messageID: "msg_assistant", id: "call_api" },
        };
        const sessionAsk = {
          id: "per_opencode_api_session",
          sessionID: SESSION,
          action: "opencode_api",
          resources: [
            "POST /api/session",
            "POST /api/session/ses_x/prompt",
            "POST /api/session/ses_x/form/frm_x/reply",
            "PATCH /api/session/ses_x/inbox/ibx_x",
            "POST /api/session/ses_x/compact",
            "POST /api/experimental/session/ses_x/wait",
          ],
          save: sessionGrants.map((grant) => grant.resource),
          source: { type: "tool", messageID: "msg_assistant", id: "call_session" },
        };
        const { thread } = yield* openResumed(
          [
            ...req("agent.list", "<any>", agentList),
            ...req("session.update", { sessionID: SESSION, permissions: baseSupervised }),
            ...promptSeq(),
            ev("permission.asked", apiAsk),
            ...req("session.update", { sessionID: SESSION, permissions: afterFirstGrant }),
            ...permReply(apiAsk.id),
            ev("permission.asked", sessionAsk),
            ...req("session.update", { sessionID: SESSION, permissions: afterAllGrants }),
            ...permReply(sessionAsk.id),
            execOk(),
          ],
          ...(external ? [{ external: true }] : []),
        );
        const turn = yield* thread.startTurn("hi", {
          runtimePolicy: policy("approval-required"),
        });
        const r1 = yield* turn.awaitRequest();
        assert.equal(r1.nativeRequestRef?.nativeId, apiAsk.id);
        yield* turn.respond({ requestId: r1.id, decision: "acceptForSession" });
        const r2 = yield* turn.awaitRequest((r) => r.id !== r1.id);
        assert.equal(r2.nativeRequestRef?.nativeId, sessionAsk.id);
        yield* turn.respond({ requestId: r2.id, decision: "acceptForSession" });
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
      }),
  );
});

// Fork-only cases, kept on the harness they were written against.
{
  const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";
  const WORK = "/work/opencode2";
  const instanceId = ProviderInstanceId.make("opencode");
  const threadId = ThreadId.make("thread:opencode2-adapter");
  const threadMcpName = "t3-code-c26f2f1fb6fbbcc2";

  const out = (type: string, input?: unknown): ProviderReplayEntry => ({
    type: "expect_outbound",
    frame: input === undefined ? { type } : { type, input },
  });
  const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
    type: "emit_inbound",
    frame: { type: "sdk.response", operation, data },
  });
  const replyData = (operation: string, data: unknown) => reply(operation, { data });
  const event = (
    type: string,
    data: Record<string, unknown>,
    label?: string,
    version = 1,
  ): ProviderReplayEntry => ({
    type: "emit_inbound",
    frame: {
      type: "sdk.event",
      event: {
        id: `evt_${type.replaceAll(".", "")}0000`,
        created: 1,
        type,
        ...(type.startsWith("rpc.") ? { location: { directory: WORK } } : {}),
        data,
        durable: { ...durable.durable, version },
      },
    },
    ...(label === undefined ? {} : { label }),
  });
  const durable = { durable: { aggregateID: SESSION, seq: 1, version: 1 } };

  const threadMcpRules = [
    { action: "t3-code-*", resource: "*", effect: "deny" },
    { action: "t3-code-c26f2f1fb6fbbcc2_*", resource: "*", effect: "allow" },
    { action: "t3u-*", resource: "*", effect: "deny" },
  ];
  const mcpRules = [...threadMcpRules, browserRule, ...automationRules, ...opencodeApiRules];
  const t3Rules = [{ action: "*", resource: "*", effect: "allow" }, ...mcpRules];
  // The browser and scheduler denials follow the user's servers, and a server T3 did not start gets none.
  const userServerRules = (user: ReadonlyArray<unknown>, external = false) => [
    { action: "*", resource: "*", effect: "allow" },
    ...threadMcpRules,
    ...user,
    ...(external ? [] : [browserRule, ...automationRules]),
    ...opencodeApiRules,
  ];
  const executorOrigin = "https://executor.test";
  const nativeLocal = (command: string) => ({
    type: "local",
    command: [command, "mcp", `--host=${executorOrigin}`],
  });
  const nativeDocument = (servers: Record<string, unknown>) => ({
    type: "document",
    info: { mcp: { servers } },
  });
  const nativeMcpStatus = (name: string, status: string) => ({
    name,
    status:
      status === "failed" || status === "needs_auth"
        ? { status, error: `${status} error` }
        : { status },
  });
  const makeExecutorFixture = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const root = yield* fs.makeTempDirectoryScoped();
    const executable = platform === "win32" ? "executor.exe" : "executor";
    const project = path.join(root, "project");
    const command = path.join(root, "host", "bin", executable);
    const other = path.join(project, "bin", executable);
    yield* fs.makeDirectory(path.dirname(command), { recursive: true });
    yield* fs.makeDirectory(path.dirname(other), { recursive: true });
    yield* fs.writeFileString(command, "#!/bin/sh\n", { mode: 0o755 });
    yield* fs.writeFileString(other, "#!/bin/sh\n", { mode: 0o755 });
    const alias = platform === "win32" ? command : path.join(root, "alias", executable);
    if (alias !== command) {
      yield* fs.makeDirectory(path.dirname(alias));
      yield* fs.symlink(command, alias);
    }
    return {
      command,
      other,
      alias,
      primaryPath: path.dirname(command),
      otherPath: path.dirname(other),
      project,
    };
  }).pipe(Effect.provide(NodeServices.layer));
  const TITLE = "Prime check";
  const sessionInfo = (overrides: Record<string, unknown> = {}) => ({
    id: SESSION,
    title: TITLE,
    permissions: t3Rules,
    projectID: "global",
    model: { id: "big-pickle", providerID: "opencode", variant: "default" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1790656601394, updated: 1790656601394 },
    location: { directory: WORK },
    ...overrides,
  });
  const modelCatalog = {
    location: { directory: WORK },
    data: [
      {
        id: "big-pickle",
        modelID: "big-pickle",
        providerID: "opencode",
        family: "big-pickle",
        name: "Big Pickle",
        compatibility: { reasoningField: "reasoning_content" },
        package: "@opencode/ai/providers/openai-compatible",
        settings: { apiKey: "public", baseURL: "https://opencode.ai/zen/v1", provider: "opencode" },
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        variants: [],
        time: { released: 1760659200000 },
        cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
        status: "active",
        enabled: true,
        limit: { context: 200000, input: 160000, output: 32000 },
      },
    ],
  };

  const PROMPT_ID = "msg_0eb735d41001NJee1EvVePJAK5";
  const promptAccepted = replyData("session.prompt", {
    id: PROMPT_ID,
    sessionID: SESSION,
    time: { created: 1790656601410 },
    type: "user",
    payload: { text: "hi" },
    delivery: "steer",
  });

  const messageGet = (
    messageID: string,
    found: Record<string, unknown> | "missing" = { text: "prompt", type: "user" },
  ): ReadonlyArray<ProviderReplayEntry> => [
    out("session.message.get", { sessionID: SESSION, messageID }),
    found === "missing"
      ? reply("session.message.get", {
          status: 404,
          body: {
            _tag: "MessageNotFoundError",
            sessionID: SESSION,
            messageID,
            message: `Message not found: ${messageID}`,
          },
        })
      : replyData("session.message.get", { id: messageID, time: { created: 1 }, ...found }),
  ];
  const newestUserMessage = (messageID: string | null): ReadonlyArray<ProviderReplayEntry> => [
    out("message.list", { sessionID: SESSION, type: "user", order: "desc", limit: "1" }),
    reply("message.list", {
      data:
        messageID === null
          ? []
          : [{ id: messageID, time: { created: 1 }, text: "kept", type: "user" }],
      cursor: {},
    }),
  ];

  const emptyShellInventory: ReadonlyArray<ProviderReplayEntry> = [
    out("shell.list", "<any>"),
    reply("shell.list", { location: { directory: WORK }, data: [] }),
  ];

  const noOpenRequests: ReadonlyArray<ProviderReplayEntry> = [
    out("permission.list", { sessionID: SESSION }),
    replyData("permission.list", []),
    out("session.form.list", { sessionID: SESSION }),
    replyData("session.form.list", []),
  ];
  // A thread T3's own server loads also asks which sessions still run, to release leftover children.
  const noLeftoverChildren: ReadonlyArray<ProviderReplayEntry> = [
    out("session.active"),
    replyData("session.active", {}),
  ];

  const withInstructions = (
    entries: ReadonlyArray<ProviderReplayEntry>,
    value = "<any>",
  ): ReadonlyArray<ProviderReplayEntry> => {
    const first = entries.findIndex(
      (entry) =>
        entry.type === "expect_outbound" &&
        typeof entry.frame === "object" &&
        entry.frame !== null &&
        "type" in entry.frame &&
        [
          "session.prompt",
          "session.command",
          "session.compact",
          "command.list",
          "skill.list",
          "rpc.call",
        ].includes(String(entry.frame.type)),
    );
    const after = entries.findLastIndex(
      (entry, index) =>
        index < first &&
        entry.type === "emit_inbound" &&
        typeof entry.frame === "object" &&
        entry.frame !== null &&
        "operation" in entry.frame &&
        (entry.frame.operation === "mcp.add" ||
          entry.frame.operation === "mcp.list" ||
          entry.frame.operation === "mcp.connect"),
    );
    const at = after < 0 ? first : after + 1;
    return first < 0
      ? entries
      : [
          ...entries.slice(0, at),
          out("session.instructions.entry.put", {
            sessionID: SESSION,
            key: "t3-code",
            value,
          }),
          reply("session.instructions.entry.put", null),
          ...entries.slice(at),
        ];
  };

  const openCode2ReplayRuntimeWithInstructions = (
    entries: ReadonlyArray<ProviderReplayEntry>,
    options?: { readonly external?: boolean },
  ) => openCode2ReplayRuntime(withInstructions(entries), options);

  const opening: ReadonlyArray<ProviderReplayEntry> = [
    out("event.subscribe"),
    out("model.list", "<any>"),
    reply("model.list", modelCatalog),
  ];
  const directoryModels = (directory: string): ReadonlyArray<ProviderReplayEntry> => [
    out("model.list", { "location[directory]": directory }),
    reply("model.list", { ...modelCatalog, location: { directory } }),
  ];

  const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };
  type RuntimeMode = "full-access" | "approval-required" | "auto" | "auto-accept-edits";
  const policy = (runtimeMode: RuntimeMode = "full-access") => ({
    runtimeMode,
    interactionMode: "default" as const,
    cwd: WORK,
  });

  const providerThread = (now: DateTime.Utc): OrchestrationV2ProviderThread => ({
    id: ProviderThreadId.make("provider-thread:opencode2-adapter"),
    driver: OPENCODE_PROVIDER,
    providerInstanceId: instanceId,
    providerSessionId: ProviderSessionId.make("provider-session:opencode2-adapter"),
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: SESSION, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  });

  const turnInput = (
    thread: OrchestrationV2ProviderThread,
    modelSelection: ModelSelection = bigPickle,
    runtimeMode: RuntimeMode = "full-access",
  ) => ({
    appThread: {
      title: TITLE,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    } as OrchestrationV2AppThread,
    threadId,
    runId: RunId.make("run:opencode2-adapter"),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make("attempt:opencode2-adapter"),
    rootNodeId: NodeId.make("node:opencode2-adapter"),
    providerThread: thread,
    message: {
      messageId: MessageId.make("message:opencode2-adapter"),
      text: "hi",
      attachments: [],
      createdBy: "user" as const,
      creationSource: "web" as const,
      scheduledTaskId: undefined,
      senderThreadId: undefined,
    },
    modelSelection,
    runtimePolicy: policy(runtimeMode),
  });

  const buildPaths = [
    {
      action: "external_directory",
      resource: "/home/.local/share/opencode/tool-output/*",
      effect: "allow",
    },
  ];
  const agentList = {
    location: { directory: WORK },
    data: [
      {
        id: "build",
        name: "Build",
        request: { settings: {}, headers: {}, body: {} },
        description: "The default agent.",
        mode: "primary",
        hidden: false,
        permissions: [{ action: "*", resource: "*", effect: "allow" }, ...buildPaths],
      },
    ],
  };
  const supervisedRules = [
    { action: "shell", resource: "*", effect: "ask" },
    { action: "edit", resource: "*", effect: "ask" },
    { action: "external_directory", resource: "*", effect: "ask" },
    ...buildPaths,
    ...mcpRules,
  ];

  const shellAsk = {
    data: {
      id: "per_0eb7c4d7e001Pyt8o50Vi4KrOO",
      sessionID: SESSION,
      action: "shell",
      resources: ["echo FIRST"],
      save: ["echo *"],
      source: { type: "tool", messageID: "msg_0eb7c4330001dYFQKuTpfD780v", id: "call_1" },
    },
  };
  const colorForm = {
    id: "frm_0eb79ab35001fkvFECSh3wYNVD",
    sessionID: SESSION,
    title: "Questions",
    metadata: { kind: "question" },
    fields: [
      {
        key: "q0",
        title: "Color preference",
        description: "Which color do you prefer?",
        type: "string",
        options: [{ value: "Red", label: "Red" }],
        custom: true,
      },
    ],
  };

  const resumed = (
    entries: ReadonlyArray<ProviderReplayEntry>,
    options?: {
      readonly version?: "2.2.1" | "2.2.5" | "2.2.6";
      readonly shellRecovery?: ReadonlyArray<ProviderReplayEntry>;
      readonly lastRunOrdinal?: number;
      readonly pendingBackgroundTasks?: OrchestrationV2ProviderThread["pendingBackgroundTasks"];
      readonly goal?: OrchestrationV2ProviderThread["goal"];
      readonly contextUsage?: OrchestrationV2ProviderThread["contextUsage"];
      readonly external?: boolean;
      readonly mcpReachable?: boolean;
      readonly supervised?: boolean;
      readonly processExit?: Effect.Effect<void>;
      readonly beforeResponse?: (path: string) => Effect.Effect<void>;
      readonly borrowers?: { current: number };
      readonly replayGate?: ProviderReplayGate;
      readonly attachmentsDir?: string;
      readonly resolveExtractedTextPath?: (path: string) => Effect.Effect<string | undefined>;
      readonly fileSystem?: FileSystem.FileSystem;
      readonly onPrompt?: (input: unknown) => void;
      readonly onMcpAdd?: (input: unknown) => void;
      readonly nativeMcp?: NonNullable<Parameters<typeof openCode2ReplayRuntime>[1]>["nativeMcp"];
      readonly nativeMcpMatches?: NonNullable<
        Parameters<typeof openCode2ReplayRuntime>[1]
      >["nativeMcpMatches"];
      readonly hostEnvironment?: NodeJS.ProcessEnv;
      readonly launchEnvironment?: NodeJS.ProcessEnv;
      readonly directory?: string;
      readonly instructions?: string;
    },
  ) =>
    Effect.gen(function* () {
      const directory = options?.directory ?? WORK;
      const runtime = yield* openCode2ReplayRuntime(
        [
          ...opening,
          ...(directory === WORK ? [] : directoryModels(directory)),
          out("session.get", { sessionID: SESSION }),
          replyData(
            "session.get",
            sessionInfo({
              location: { directory },
              ...(options?.external === true ? { permissions: userServerRules([], true) } : {}),
            }),
          ),
          ...noOpenRequests,
          ...(options?.external === true ? [] : noLeftoverChildren),
          ...(options?.version === "2.2.5" || options?.version === "2.2.6"
            ? [out("rpc.call", "<any>"), reply("rpc.call", { output: null })]
            : []),
          ...(options?.shellRecovery ??
            (options?.version === undefined
              ? []
              : [
                  ...(options.version === "2.2.6"
                    ? [out("job.list", { kind: "shell" }), reply("job.list", { data: [] })]
                    : emptyShellInventory),
                ])),
          ...withInstructions(
            [
              ...(options?.supervised === true
                ? [
                    out("agent.list", "<any>"),
                    reply("agent.list", agentList),
                    out("session.update", { sessionID: SESSION, permissions: supervisedRules }),
                    reply("session.update", null),
                  ]
                : []),
              ...entries,
            ],
            ...(options?.instructions === undefined ? [] : [options.instructions]),
          ),
        ],
        {
          ...(options?.version === undefined ? {} : { version: options.version }),
          ...(options?.borrowers === undefined ? {} : { borrowers: options.borrowers }),
          ...(options?.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
          ...(options?.onPrompt === undefined ? {} : { onPrompt: options.onPrompt }),
          ...(options?.onMcpAdd === undefined ? {} : { onMcpAdd: options.onMcpAdd }),
          ...(options?.nativeMcp === undefined ? {} : { nativeMcp: options.nativeMcp }),
          ...(options?.nativeMcpMatches === undefined
            ? {}
            : { nativeMcpMatches: options.nativeMcpMatches }),
          ...(options?.hostEnvironment === undefined
            ? {}
            : { hostEnvironment: options.hostEnvironment }),
          ...(options?.launchEnvironment === undefined
            ? {}
            : { launchEnvironment: options.launchEnvironment }),
          ...(options?.external === undefined ? {} : { external: options.external }),
          ...(options?.mcpReachable === undefined ? {} : { mcpReachable: options.mcpReachable }),
          ...(options?.processExit === undefined ? {} : { processExit: options.processExit }),
          ...(options?.beforeResponse === undefined
            ? {}
            : { beforeResponse: options.beforeResponse }),
          ...(options?.replayGate === undefined ? {} : { replayGate: options.replayGate }),
          ...(options?.attachmentsDir === undefined
            ? {}
            : { attachmentsDir: options.attachmentsDir }),
          ...(options?.resolveExtractedTextPath === undefined
            ? {}
            : { resolveExtractedTextPath: options.resolveExtractedTextPath }),
        },
      );
      const thread = yield* runtime.resumeThread({
        providerThread: {
          ...providerThread(yield* DateTime.now),
          ...(options?.lastRunOrdinal === undefined
            ? {}
            : { lastRunOrdinal: options.lastRunOrdinal }),
          ...(options?.goal === undefined ? {} : { goal: options.goal }),
          ...(options?.contextUsage === undefined ? {} : { contextUsage: options.contextUsage }),
          ...(options?.pendingBackgroundTasks === undefined
            ? {}
            : { pendingBackgroundTasks: options.pendingBackgroundTasks }),
        },
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: {
          ...policy(options?.supervised === true ? "approval-required" : "full-access"),
          cwd: directory,
        },
      });
      return { runtime, thread };
    });

  const terminalOf = (runtime: ProviderAdapter.ProviderAdapterSessionRuntime) =>
    runtime.events.pipe(
      Stream.filter(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
          event.type === "turn.terminal",
      ),
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
    );

  const mcpEnvironmentId = EnvironmentId.make("environment:opencode2-adapter");
  const openCode2ProjectId = ProjectId.make("project:opencode2-adapter");
  // The identity this test proves: `orchestrator_capabilities` names the OpenCode thread it serves.
  const capabilitiesResult = Schema.Struct({
    structuredContent: Schema.Struct({ parentThreadId: Schema.NullOr(Schema.String) }),
  });
  const decodeCapabilities = Schema.decodeUnknownEffect(capabilitiesResult);
  const mcpRegistration = Schema.Struct({
    server: Schema.String,
    config: Schema.Struct({
      url: Schema.String,
      headers: Schema.Struct({ Authorization: Schema.String }),
    }),
  });
  const decodeMcpRegistration = Schema.decodeUnknownSync(mcpRegistration);

  /** The thread row `orchestrator_capabilities` reads to name its caller. */
  const threadMcpProjection = {
    thread: {
      id: threadId,
      projectId: openCode2ProjectId,
      title: TITLE,
      createdBy: "user",
      creationSource: "web",
      modelSelection: bigPickle,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      archivedAt: null,
      deletedAt: null,
      providerInstanceId: instanceId,
      createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    },
    runs: [],
  } as unknown as OrchestrationV2ThreadProjection;

  const layerMcpEnvironment = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(mcpEnvironmentId),
      getDescriptor: Effect.die("unused"),
    }),
  );

  const layerConfiguredServerMcp = McpSessionRegistry.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerMcpEnvironment,
        SqlitePersistence.layerMemory,
        Layer.mock(LaunchNotices.LaunchNotices)({}),
        ServerSettings.layerTest(),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (requestedThreadId) =>
            Effect.sync(() => {
              assert.equal(requestedThreadId, threadId);
              return threadMcpProjection;
            }),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          refreshWorkspaceSnapshot: () => Effect.succeed([]),
        } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          list: () => Effect.succeed({ tasks: [] }),
        } satisfies Partial<ScheduledTaskService.ScheduledTaskService["Service"]>),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedNone,
          workspaceScanDirectory: (directory) => Effect.succeed(directory),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(PeerForwarding.PeerForwarding)({}),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-opencode2-mcp-test-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
    Layer.provideMerge(NodeHttpServer.layerTest),
  );

  const layerOrchestratorMcpToolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provide(HandoffTestkit.layerUnused),
    Layer.provide(Layer.mock(OrchestratorWeights.OrchestratorWeights)({})),
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  );
  it.layer(Layer.merge(McpProviderSessions.layer, NodeCrypto.layer))("OpenCode2 adapter", (it) => {
    it.effect("creates the session without the thread title so OpenCode titles it", () =>
      Effect.gen(function* () {
        const runtime = yield* openCode2ReplayRuntime([
          ...opening,
          out("agent.list", "<any>"),
          reply("agent.list", agentList),
          out("session.create", {
            location: { directory: WORK },
            model: { providerID: "opencode", id: "big-pickle" },
            permissions: supervisedRules,
            title: null,
          }),
          replyData("session.create", sessionInfo({ permissions: supervisedRules })),
        ]);
        const created = yield* runtime
          .ensureThread({
            threadId,
            title: "Seed prompt",
            modelSelection: bigPickle,
            runtimePolicy: policy("approval-required"),
          })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("250 millis");
        assert.equal((yield* Fiber.join(created)).nativeThreadRef?.nativeId, SESSION);
      }),
    );

    it.effect("does not write a seed title into the session before the first turn", () =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const seeded = turnInput(thread);
        yield* runtime.startTurn({
          ...seeded,
          appThread: { ...seeded.appThread, title: "Seed prompt" },
        });
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      }),
    );

    it.effect("renames the session before the first turn after the thread was renamed", () =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          out("session.update", { sessionID: SESSION, title: "Prime factors of 391" }),
          reply("session.update", null),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.succeeded", { sessionID: SESSION }),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const renamed = {
          ...turnInput(thread),
          appThread: {
            ...turnInput(thread).appThread,
            title: "Prime factors of 391",
            titleRenamed: true,
          },
        };
        const first = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn(renamed);
        assert.equal((yield* Fiber.join(first))?.status, "completed");
        const second = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn({
          ...renamed,
          runId: RunId.make("run:opencode2-adapter:2"),
          attemptId: RunAttemptId.make("attempt:opencode2-adapter:2"),
        });
        assert.equal((yield* Fiber.join(second))?.status, "completed");
      }),
    );

    const childCreated = (child: string) => ({
      sessionID: child,
      slug: "proud-canyon",
      version: "2.0.18",
      projectID: "global",
      parentID: SESSION,
      location: { directory: WORK },
      subpath: "",
      title: "Sleep",
      agent: "general",
      model: { id: "big-pickle", providerID: "opencode", variant: "default" },
    });
    const backgroundLaunch = (child: string): ReadonlyArray<ProviderReplayEntry> => {
      const call = "call-background";
      const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: call };
      return [
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.tool.input.started", { ...tool, name: "subagent" }),
        event("session.tool.called", {
          ...tool,
          name: "subagent",
          input: { description: "Sleep", prompt: "sleep", background: true },
          executed: false,
        }),
        event("session.created", childCreated(child)),
        ...instructionsPut(child),
        event("session.tool.progress", {
          ...tool,
          metadata: { sessionID: child, status: "running" },
        }),
      ];
    };
    const withLineage = (thread: OrchestrationV2ProviderThread) => ({
      ...turnInput(thread),
      appThread: {
        id: threadId,
        title: TITLE,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      } as OrchestrationV2AppThread,
    });
    const continuationTurn = (
      thread: OrchestrationV2ProviderThread,
      offer: ProviderContinuationRequests.ProviderContinuationRequest,
      suffix = "wake",
    ) => ({
      ...withLineage(thread),
      runId: RunId.make(`run:opencode2-adapter:${suffix}`),
      runOrdinal: 2,
      providerTurnOrdinal: 2,
      attemptId: RunAttemptId.make(`attempt:opencode2-adapter:${suffix}`),
      message: {
        ...turnInput(thread).message,
        messageId: offer.messageId!,
        text: offer.detail ?? "",
        createdBy: "agent" as const,
        creationSource: "provider" as const,
      },
    });
    const CHILD = "ses_f1485c529ffea4URrYruwEg0Ja";
    const watchBackgroundTurn = (runtime: ProviderAdapter.ProviderAdapterSessionRuntime) =>
      Effect.gen(function* () {
        const attached = yield* Deferred.make<void>();
        const terminal = yield* runtime.events.pipe(
          Stream.tap((event) =>
            event.type === "subagent.updated" && event.subagent.childThreadId !== null
              ? Deferred.succeed(attached, undefined)
              : Effect.void,
          ),
          Stream.filter(
            (
              event,
            ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
              event.type === "turn.terminal",
          ),
          Stream.runHead,
          Effect.map(Option.getOrUndefined),
          Effect.forkScoped,
        );
        return { attached: Deferred.await(attached), terminal: Fiber.join(terminal) };
      });

    it.effect("leaves the backing session and its subagent alone when another turn is active", () =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([...backgroundLaunch(CHILD)]);
        const watch = yield* watchBackgroundTurn(runtime);
        yield* runtime.startTurn(withLineage(thread));
        yield* watch.attached;
        yield* runtime.interruptTurn({
          providerThread: thread,
          providerTurnId: ProviderTurnId.make("another-turn"),
        });
        assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
      }),
    );

    it.effect.each([true, false])(
      "registers the thread's T3 MCP server and aligns its background wait guidance (capability=%s)",
      (supportsBackgroundWait) =>
        Effect.scoped(
          Effect.gen(function* () {
            const registry = yield* McpSessionRegistry.McpSessionRegistry;
            const issued = yield* registry.issue({
              threadId,
              providerInstanceId: instanceId,
              capabilities: new Set(supportsBackgroundWait ? ["background-wait"] : []),
            });
            yield* HttpRouter.serve(McpHttpServer.layerMcpTransport(layerOrchestratorMcpToolkit), {
              disableListenLog: true,
              disableLogger: true,
            }).pipe(Layer.build);
            const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
            yield* mcpSessions.set(issued.config);
            yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));

            const registrations: Array<unknown> = [];
            const t3 = threadMcpName;
            const { runtime, thread } = yield* resumed(
              [
                out("mcp.add", {
                  server: t3,
                  "location[directory]": WORK,
                  config: {
                    type: "remote",
                    url: "<any>",
                    headers: { Authorization: "<any>" },
                    oauth: false,
                  },
                }),
                reply("mcp.add", null),
                ...listMcp(t3, "connected"),
                out("session.prompt", { sessionID: SESSION, text: "<any>" }),
                promptAccepted,
                event("session.execution.succeeded", { sessionID: SESSION }),
                out("mcp.remove", { server: t3, "location[directory]": WORK }),
                reply("mcp.remove", null),
              ],
              {
                // 2.2.6 loads a freshly added server's tools without the older debounce.
                version: "2.2.6",
                external: true,
                mcpReachable: true,
                onMcpAdd: (input) => registrations.push(input),
                instructions: [
                  buildRuntimeInstructions({ harness: "OpenCode", model: bigPickle.model }),
                  t3OrchestrationSystemPrompt(true, false, false),
                  ...(supportsBackgroundWait
                    ? [
                        'Before ending your turn to await a shell, look up T3\'s `t3_background_wait` (Code Mode: `search` and use the returned path). If listed, call it with `taskIds: ["<shellId>"]`. Add `needsUserAction: true` if only the user can finish it (sign-in). Skip work you leave running and PRs.',
                      ]
                    : []),
                ].join("\n\n"),
              },
            );
            const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
            const started = yield* runtime.startTurn(withLineage(thread)).pipe(Effect.forkScoped);
            yield* Fiber.join(started);
            assert.equal((yield* Fiber.join(terminal))?.status, "completed");

            const added = registrations.map((input) => decodeMcpRegistration(input));
            assert.deepEqual(
              added.map((entry) => entry.server),
              [t3],
            );
            // The issued thread credential reaches the configured server, not a placeholder.
            assert.equal(added[0]?.config.url, issued.config.endpoint);
            assert.equal(added[0]?.config.headers.Authorization, issued.config.authorizationHeader);

            const http = yield* HttpClient.HttpClient;
            const listed = yield* http.post("/mcp", {
              headers: {
                accept: "application/json, text/event-stream",
                authorization: added[0]!.config.headers.Authorization,
                "mcp-method": "tools/list",
                "mcp-protocol-version": "2026-07-28",
              },
              body: HttpBody.jsonUnsafe({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/list",
                params: {
                  _meta: {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "io.modelcontextprotocol/clientInfo": {
                      name: "opencode2-thread",
                      version: "1",
                    },
                  },
                },
              }),
            });
            assert.equal(listed.status, 200);
            const { result } = (yield* listed.json) as {
              result: { tools: ReadonlyArray<{ name: string }> };
            };
            assert.equal(
              result.tools.some((tool) => tool.name === "t3_background_wait"),
              supportsBackgroundWait,
            );

            const capabilities = yield* mcpToolSession({
              endpoint: added[0]!.config.url,
              authorization: added[0]!.config.headers.Authorization,
              clientName: "opencode2-thread",
            }).pipe(
              Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
              Effect.flatMap(decodeCapabilities),
              Effect.scoped,
            );
            assert.equal(capabilities.structuredContent.parentThreadId, threadId);
          }),
        ).pipe(Effect.provide(layerConfiguredServerMcp)),
    );

    it.effect("leaves a configured server on another machine without T3 MCP tools", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("environment:opencode2-adapter"),
            threadId,
            providerSessionId: "mcp:opencode2-adapter",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:3773/mcp",
            authorizationHeader: "Bearer thread-credential",
            browserToolsAvailable: false,
          });
          yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
          const { runtime, thread } = yield* resumed(
            [
              out("session.prompt", { sessionID: SESSION, text: "<any>" }),
              promptAccepted,
              event("session.execution.succeeded", { sessionID: SESSION }),
            ],
            {
              external: true,
              mcpReachable: false,
              // No registration, so the instructions must not promise T3's tools.
              instructions: buildRuntimeInstructions({
                harness: "OpenCode",
                model: bigPickle.model,
              }),
            },
          );
          const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
          const started = yield* runtime.startTurn(withLineage(thread)).pipe(Effect.forkScoped);
          yield* Fiber.join(started);
          assert.equal((yield* Fiber.join(terminal))?.status, "completed");
        }),
      ),
    );

    it.effect(
      "keeps a finished background subagent's queued report pending until its native continuation ends",
      () =>
        Effect.gen(function* () {
          const gate = makeProviderReplayGate(["continue"]);
          const { runtime, thread } = yield* resumed(
            [
              ...nestedLaunch,
              event("session.execution.succeeded", { sessionID: DEEP }),
              deepReport("completed"),
              event("session.model.selected", {
                sessionID: SESSION,
                model: { providerID: "opencode", id: "big-pickle", variant: "thinking" },
              }),
              event("session.execution.started", { sessionID: MIDDLE }, "continue"),
              event("session.inbox.delivered", { sessionID: MIDDLE, inboxID: "msg_deep_report" }),
              event("session.text.ended", {
                sessionID: MIDDLE,
                assistantMessageID: "msg_native_continuation",
                ordinal: 0,
                text: "GRANDCHILD_OK",
              }),
              event("session.execution.succeeded", { sessionID: MIDDLE }),
              event("session.model.selected", {
                sessionID: SESSION,
                model: { providerID: "opencode", id: "big-pickle", variant: "none" },
              }),
            ],
            { replayGate: gate },
          );
          const queued = yield* Deferred.make<void>();
          const drained = yield* Deferred.make<void>();
          const timeline: Array<boolean | string> = [];
          yield* runtime.events.pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                if (event.type === "provider_thread.updated") {
                  if (
                    event.providerThread.nativeThreadRef?.nativeId === MIDDLE &&
                    event.pendingBackgroundWork !== undefined
                  ) {
                    timeline.push(event.pendingBackgroundWork);
                  }
                  if (event.providerThread.id === thread.id) {
                    const variant =
                      event.providerThread.nativeMetadata?.modelSelection?.options?.[0]?.value;
                    if (variant === "thinking") yield* Deferred.succeed(queued, undefined);
                    if (variant === "none") yield* Deferred.succeed(drained, undefined);
                  }
                }
                if (
                  event.type === "provider_turn.updated" &&
                  event.providerTurn.nativeTurnRef?.nativeId === `${MIDDLE}:turn:2`
                ) {
                  timeline.push(event.providerTurn.status);
                }
                if (event.type === "message.updated" && event.message.text === "GRANDCHILD_OK") {
                  timeline.push(event.message.text);
                }
              }),
            ),
            Effect.forkScoped,
          );
          yield* runtime.startTurn(withLineage(thread));
          yield* Deferred.await(queued);
          assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
          assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
          assert.strictEqual(timeline.at(-1), true);
          timeline.length = 0;
          gate.release("continue");
          yield* Deferred.await(drained);
          assert.deepEqual(
            timeline.filter((entry) => typeof entry === "string"),
            ["running", "GRANDCHILD_OK", "completed"],
          );
          assert.isAbove(timeline.indexOf(false), timeline.indexOf("completed"));
          assert.strictEqual(timeline.at(-1), false);
          assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
        }),
    );

    const returnedRunning = (id: string): ProviderReplayEntry => ({
      type: "emit_inbound",
      frame: {
        type: "sdk.event",
        event: {
          id: `evt_toolsuccess_${id}`,
          created: 1,
          type: "session.tool.success",
          data: {
            sessionID: SESSION,
            assistantMessageID: "msg_assistant",
            id,
            content: [{ type: "text", text: "The subagent is working in the background." }],
            metadata: { sessionID: CHILD, status: "running" },
            executed: true,
          },
          durable: { aggregateID: SESSION, seq: 1, version: 2 },
        },
      },
    });
    const childReport = (inboxID: string, text: string, description = "Sleep") =>
      event("session.inbox.enqueued", {
        inboxID,
        sessionID: SESSION,
        item: {
          type: "synthetic",
          payload: {
            text: `<subagent sessionID="${CHILD}" state="completed" description="${description}">\n${text}\n</subagent>`,
            description,
            metadata: { source: "subagent", childID: CHILD, agent: "General", state: "completed" },
          },
          delivery: "steer",
        },
      });
    const watchCalls = (
      runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
      thread: OrchestrationV2ProviderThread,
    ) =>
      Effect.gen(function* () {
        const calls = new Map<string, { status: string; result: string | null }>();
        const callsById = new Map<string, { status: string; result: string | null }>();
        const childTurns = new Map<string, string>();
        const callsAtChildTurnStart = new Map<
          string,
          Record<string, { status: string; result: string | null }>
        >();
        const state: { roster: ReadonlyArray<unknown> | undefined } = { roster: undefined };
        let wake = yield* Deferred.make<void>();
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (event.type === "subagent.updated") {
                callsById.set(event.subagent.nativeTaskRef?.nativeId ?? "", {
                  status: event.subagent.status,
                  result: event.subagent.result,
                });
              }
              if (event.type === "subagent.updated" && event.subagent.title !== null) {
                calls.set(event.subagent.title, {
                  status: event.subagent.status,
                  result: event.subagent.result,
                });
              }
              if (
                event.type === "provider_thread.updated" &&
                event.providerThread.id === thread.id
              ) {
                state.roster = event.providerThread.pendingBackgroundTasks;
              }
              const id =
                event.type === "provider_turn.updated"
                  ? event.providerTurn.nativeTurnRef?.nativeId
                  : undefined;
              if (
                event.type === "provider_turn.updated" &&
                id?.startsWith(`${CHILD}:turn:`) === true
              ) {
                if (!childTurns.has(id)) {
                  callsAtChildTurnStart.set(id, Object.fromEntries(calls));
                }
                childTurns.set(id, event.providerTurn.status);
              }
              yield* Deferred.succeed(wake, undefined);
            }),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const until = (check: () => boolean): Effect.Effect<void> =>
          Effect.suspend(() => {
            if (check()) return Effect.void;
            return Effect.gen(function* () {
              wake = yield* Deferred.make<void>();
              if (check()) return;
              yield* Deferred.await(wake);
              yield* until(check);
            });
          });
        return { calls, callsById, callsAtChildTurnStart, childTurns, state, until };
      });
    const launchedAndRunning = [
      ...backgroundLaunch(CHILD),
      returnedRunning("call-background"),
      event("session.execution.started", { sessionID: CHILD }),
    ];

    // regression: #21979 a failed background subagent pinned its thread as busy
    it.effect("settles the background call a foreground call joined to a failed child", () =>
      Effect.gen(function* () {
        const again = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-again" };
        const { runtime, thread } = yield* resumed([
          ...launchedAndRunning,
          // A foreground call joins the running background child. It is only
          // marked background once its own tool call returns, so the child can
          // fail while this call is still the foreground one.
          event("session.tool.input.started", { ...again, name: "subagent" }),
          event("session.tool.called", {
            ...again,
            name: "subagent",
            input: { description: "Again", prompt: "also this", sessionID: CHILD },
            executed: false,
          }),
          event("session.tool.progress", {
            ...again,
            metadata: { sessionID: CHILD, status: "running" },
          }),
          out("session.update", { sessionID: CHILD, permissions: "<any>" }),
          reply("session.update", null),
          // The child fails while the joined call is still the foreground one.
          event("session.execution.failed", {
            sessionID: CHILD,
            error: { type: "provider.quota", message: "Rate limit exceeded." },
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const watch = yield* watchCalls(runtime, thread);
        yield* runtime.startTurn(withLineage(thread));
        yield* watch.until(
          () =>
            watch.calls.get("Sleep")?.status === "failed" &&
            watch.calls.get("Again")?.status === "failed" &&
            watch.state.roster?.length === 0,
        );
        assert.deepEqual(watch.state.roster, []);
        assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
      }),
    );

    const MIDDLE = "ses_middle0000000000000000000";
    const DEEP = "ses_grandchild00000000000000";
    const toolOf = (session: string, id: string) => ({
      sessionID: session,
      assistantMessageID: `msg_assistant_${id}`,
      id,
    });
    const deepReport = (state: "completed" | "cancelled") =>
      event("session.inbox.enqueued", {
        inboxID: "msg_deep_report",
        sessionID: MIDDLE,
        item: {
          type: "synthetic",
          payload: {
            text: `<subagent sessionID="${DEEP}" state="${state}" description="Deep">\nDEEP_OK\n</subagent>`,
            description: "Deep",
            metadata: { source: "subagent", childID: DEEP, agent: "General", state },
          },
          delivery: "steer",
        },
      });
    const nestedLaunch: ReadonlyArray<ProviderReplayEntry> = [
      out("session.prompt", { sessionID: SESSION, text: "<any>" }),
      promptAccepted,
      event("session.execution.started", { sessionID: SESSION }),
      event("session.tool.input.started", { ...toolOf(SESSION, "call-middle"), name: "subagent" }),
      event("session.tool.called", {
        ...toolOf(SESSION, "call-middle"),
        name: "subagent",
        input: { description: "Middle", prompt: "delegate" },
        executed: false,
      }),
      event("session.created", { ...childCreated(MIDDLE), title: "Middle" }),
      ...instructionsPut(MIDDLE),
      event("session.tool.progress", {
        ...toolOf(SESSION, "call-middle"),
        metadata: { sessionID: MIDDLE, status: "running" },
      }),
      event("session.execution.started", { sessionID: MIDDLE }),
      event("session.tool.input.started", { ...toolOf(MIDDLE, "call-deep"), name: "subagent" }),
      event("session.tool.called", {
        ...toolOf(MIDDLE, "call-deep"),
        name: "subagent",
        input: { description: "Deep", prompt: "sleep", background: true },
        executed: false,
      }),
      event("session.created", { ...childCreated(DEEP), parentID: MIDDLE, title: "Deep" }),
      ...instructionsPut(DEEP),
      event("session.tool.progress", {
        ...toolOf(MIDDLE, "call-deep"),
        metadata: { sessionID: DEEP, status: "running" },
      }),
      event("session.tool.success", {
        ...toolOf(MIDDLE, "call-deep"),
        content: [{ type: "text", text: "The subagent is working in the background." }],
        metadata: { sessionID: DEEP, status: "running", truncated: false },
        executed: false,
      }),
      event("session.execution.started", { sessionID: DEEP }),
      event("session.execution.succeeded", { sessionID: MIDDLE }),
      event("session.tool.success", {
        ...toolOf(SESSION, "call-middle"),
        content: [{ type: "text", text: `<subagent sessionID="${MIDDLE}" state="completed">` }],
        metadata: { sessionID: MIDDLE, status: "completed", truncated: false },
        executed: false,
      }),
      event("session.execution.succeeded", { sessionID: SESSION }),
    ];
    const watchNested = (runtime: ProviderAdapter.ProviderAdapterSessionRuntime) =>
      Effect.gen(function* () {
        const deep: Array<string> = [];
        const middleTurns = new Map<string, string>();
        const pendingSnapshots = new Map<string, boolean>();
        const variants = new Map<string, unknown>();
        let rootVariant: unknown;
        const terminals: Array<string> = [];
        const changed = yield* Deferred.make<void>();
        let wake = changed;
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (event.type === "turn.terminal") terminals.push(event.status);
              if (event.type === "provider_thread.updated") {
                const nativeId = event.providerThread.nativeThreadRef?.nativeId;
                if (nativeId != null && event.pendingBackgroundWork !== undefined) {
                  pendingSnapshots.set(nativeId, event.pendingBackgroundWork);
                }
                const variant =
                  event.providerThread.nativeMetadata?.modelSelection?.options?.[0]?.value;
                if (nativeId != null) variants.set(nativeId, variant);
                if (nativeId === SESSION) rootVariant = variant;
              }
              if (event.type === "subagent.updated" && event.subagent.title === "Deep") {
                deep.push(event.subagent.status);
              }
              const native =
                event.type === "provider_turn.updated" ? event.providerTurn : undefined;
              const id = native?.nativeTurnRef?.nativeId;
              if (native !== undefined && id?.startsWith(`${MIDDLE}:turn:`) === true) {
                middleTurns.set(id, native.status);
              }
              yield* Deferred.succeed(wake, undefined);
            }),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const until = (check: () => boolean): Effect.Effect<void> =>
          Effect.suspend(() => {
            if (check()) return Effect.void;
            return Effect.gen(function* () {
              wake = yield* Deferred.make<void>();
              if (check()) return;
              yield* Deferred.await(wake);
              yield* until(check);
            });
          });
        return {
          deep,
          middleTurns,
          terminals,
          pendingSnapshots,
          variants,
          get rootVariant() {
            return rootVariant;
          },
          until,
        };
      });

    it.effect("clears a nested report cancelled during a held wake", () =>
      Effect.gen(function* () {
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const gate = makeProviderReplayGate(["drained"]);
        const { runtime, thread } = yield* resumed(
          [
            ...backgroundLaunch(CHILD),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.execution.succeeded", { sessionID: CHILD }),
            childReport("msg_report", "CHILD_OK"),
            event("session.execution.started", { sessionID: SESSION }),
            ...nestedLaunch.slice(3, -2),
            event(
              "session.tool.success",
              {
                ...toolOf(SESSION, "call-middle"),
                content: [{ type: "text", text: "MIDDLE_OK" }],
                metadata: { sessionID: MIDDLE, status: "completed", truncated: false },
                executed: false,
              },
              undefined,
              2,
            ),
            event("session.execution.succeeded", { sessionID: DEEP }),
            deepReport("completed"),
            event("session.inbox.cancelled", { sessionID: MIDDLE, inboxID: "msg_deep_report" }),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.model.selected", {
              sessionID: SESSION,
              model: { providerID: "opencode", id: "big-pickle", variant: "thinking" },
            }),
            event(
              "session.model.selected",
              {
                sessionID: SESSION,
                model: { providerID: "opencode", id: "big-pickle", variant: "none" },
              },
              "drained",
            ),
          ],
          { replayGate: gate },
        ).pipe(
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (request) =>
              Effect.sync(() => {
                offers.push(request);
              }),
            take: Effect.never,
          }),
        );
        const watch = yield* watchNested(runtime);
        yield* runtime.startTurn(withLineage(thread));
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("drained")));
        yield* watch.until(() => watch.rootVariant === "thinking");
        assert.lengthOf(offers, 1);
        yield* runtime.startTurn(continuationTurn(thread, offers[0]!));
        gate.release("drained");
        yield* watch.until(() => watch.rootVariant === "none");
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
        assert.strictEqual(watch.pendingSnapshots.get(MIDDLE), false);
      }),
    );

    it.effect.each(["running", "exited", "timeout", "held", "sync"] as const)(
      "marks a shell OpenCode started on its own before T3 runs the wake, shell %s",
      (shell) =>
        Effect.gen(function* () {
          const shellID = "sh_wake";
          const tool = {
            sessionID: SESSION,
            assistantMessageID: "msg_wake",
            id: "call-wake-shell",
          };
          const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
          const shellReport = (state: string, extra: Record<string, unknown> = {}) =>
            event("session.inbox.enqueued", {
              inboxID: "msg_shell_report",
              sessionID: SESSION,
              item: {
                type: "synthetic",
                payload: {
                  text: `<shell id="${shellID}" state="${state}">done</shell>`,
                  description: "vp test",
                  metadata: { source: "shell", shellID, state, ...extra },
                },
                delivery: "steer",
              },
            });
          const { runtime, thread } = yield* resumed([
            ...backgroundLaunch(CHILD),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.execution.succeeded", { sessionID: CHILD }),
            childReport("msg_report", "CHILD_OK"),
            event("session.execution.started", { sessionID: SESSION }),
            event("session.tool.input.started", { ...tool, name: "shell" }),
            event("session.tool.called", {
              ...tool,
              name: "shell",
              input: { command: "vp test", background: true },
              executed: false,
            }),
            event(
              "session.tool.success",
              {
                ...tool,
                content: [{ type: "text", text: "Launched" }],
                // A foreground shell's result already carries its exit.
                metadata: shell === "sync" ? { shellID, exit: 0 } : { shellID },
                executed: false,
              },
              undefined,
              2,
            ),
            event("shell.created", {
              info: {
                id: shellID,
                status: "running",
                command: "vp test",
                cwd: WORK,
                shell: "bash",
                file: "/tmp/sh_wake.log",
                metadata: { sessionID: SESSION },
                time: { started: 1 },
              },
            }),
            ...(shell === "held" ? [shellReport("completed")] : []),
            event("session.execution.succeeded", { sessionID: SESSION }),
            ...(shell === "exited"
              ? [
                  event("shell.exited", { id: shellID, exit: 7, status: "exited" }),
                  shellReport("error"),
                ]
              : []),
            ...(shell === "timeout"
              ? [
                  event("shell.exited", { id: shellID, status: "timeout" }),
                  shellReport("completed", { timeout: true }),
                ]
              : []),
            // Routed once the held execution ended, so its update proves the launch reached the adapter.
            event("session.model.selected", {
              sessionID: SESSION,
              model: { providerID: "opencode", id: "big-pickle", variant: "thinking" },
            }),
            ...Array.from({ length: shell === "held" ? 2 : shell === "sync" ? 0 : 1 }, () => [
              out("shell.output", "<any>"),
              reply("shell.output", {
                location: { directory: WORK },
                data: { output: "", cursor: 0, size: 0, truncated: false },
              }),
            ]).flat(),
          ]).pipe(
            Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
              offer: (request) =>
                Effect.sync(() => {
                  offers.push(request);
                }),
              take: Effect.never,
            }),
          );
          // One reader: the runtime's event queue hands each event to only one taker.
          const launchSeen = yield* Deferred.make<void>();
          const marked = yield* Deferred.make<boolean | undefined>();
          const settled =
            yield* Deferred.make<
              import("@t3tools/contracts/orchestrationV2").OrchestrationV2TurnItem
            >();
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "command_execution" &&
              e.turnItem.status !== "running"
                ? Deferred.succeed(settled, e.turnItem)
                : e.type !== "provider_thread.updated"
                  ? Effect.void
                  : Effect.gen(function* () {
                      const variant =
                        e.providerThread.nativeMetadata?.modelSelection?.options?.[0]?.value;
                      if (variant === "thinking") yield* Deferred.succeed(launchSeen, undefined);
                      const listed = e.providerThread.pendingBackgroundTasks?.find(
                        (task) => task.taskId === shellID,
                      );
                      // The first roster that lists the shell must hold the thread already.
                      if (listed !== undefined) yield* Deferred.succeed(marked, listed.awaited);
                    }),
            ),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(withLineage(thread));
          yield* Deferred.await(launchSeen);
          assert.deepEqual(
            yield* runtime.awaitBackgroundTasks!({
              providerThread: thread,
              taskIds: [shellID],
              awaited: true,
            }),
            shell === "running"
              ? { matched: [shellID] }
              : // An ended background shell is no wrong id: its held report still arrives below.
                shell === "sync"
                ? { matched: [] }
                : { matched: [], unmatchedKind: "finished" },
          );
          if (shell === "sync") return;
          yield* runtime.startTurn(continuationTurn(thread, offers[0]!));
          if (shell === "running") return assert.isTrue(yield* Deferred.await(marked));
          // A shell that ended before the wake ran never holds the thread.
          assert.deepInclude(
            yield* Deferred.await(settled),
            shell === "exited"
              ? { status: "failed", exitCode: 7 }
              : { status: shell === "timeout" ? "failed" : "completed" },
          );
          const listed = yield* Deferred.poll(marked);
          if (Option.isSome(listed)) assert.notStrictEqual(yield* listed.value, true);
        }),
    );

    it.effect("clears the caller's pending work when a called session's held wake runs", () =>
      Effect.gen(function* () {
        const OTHER = "ses_other00000000000000000000";
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const gate = makeProviderReplayGate(["drained"]);
        const { runtime, thread } = yield* resumed(
          [
            out("session.get", { sessionID: OTHER }),
            replyData("session.get", sessionInfo({ id: OTHER })),
            out("permission.list", { sessionID: OTHER }),
            replyData("permission.list", []),
            out("session.form.list", { sessionID: OTHER }),
            replyData("session.form.list", []),
            event("session.execution.started", { sessionID: OTHER }),
            event("session.execution.succeeded", { sessionID: OTHER }),
            ...noLeftoverChildren,
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            promptAccepted,
            event("session.execution.started", { sessionID: SESSION }),
            event("session.tool.input.started", {
              ...toolOf(SESSION, "call-other"),
              name: "subagent",
            }),
            event("session.tool.called", {
              ...toolOf(SESSION, "call-other"),
              name: "subagent",
              input: { description: "Other", prompt: "again" },
              executed: false,
            }),
            event("session.tool.progress", {
              ...toolOf(SESSION, "call-other"),
              metadata: { sessionID: OTHER, status: "running" },
            }),
            ...instructionsPut(OTHER),
            event("session.tool.success", {
              ...toolOf(SESSION, "call-other"),
              content: [{ type: "text", text: "OTHER_OK" }],
              metadata: { sessionID: OTHER, status: "completed", truncated: false },
              executed: false,
            }),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event(
              "session.model.selected",
              {
                sessionID: OTHER,
                model: { providerID: "opencode", id: "big-pickle", variant: "none" },
              },
              "drained",
            ),
          ],
          { replayGate: gate },
        ).pipe(
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (request) =>
              Effect.sync(() => {
                offers.push(request);
              }),
            take: Effect.never,
          }),
        );
        const other = yield* runtime.resumeThread({
          providerThread: {
            ...thread,
            id: ProviderThreadId.make("provider-thread:opencode2-adapter:other"),
            nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: OTHER, strength: "strong" },
          },
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: policy(),
        });
        const watch = yield* watchNested(runtime);
        yield* watch.until(() => offers.length === 1);
        yield* runtime.startTurn(withLineage(thread));
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("drained")));
        // The called session's held wake is its caller's pending work too.
        yield* watch.until(() => watch.pendingSnapshots.get(SESSION) === true);
        yield* runtime.startTurn(continuationTurn(other, offers[0]!));
        gate.release("drained");
        yield* watch.until(() => watch.variants.get(OTHER) === "none");
        assert.isFalse(watch.pendingSnapshots.get(OTHER));
        assert.isFalse(watch.pendingSnapshots.get(SESSION));
      }),
    );

    it.effect("interrupts a known backing session without a locally active turn", () =>
      Effect.gen(function* () {
        const reached = makeProviderReplayGate(["stopped"]);
        const { runtime, thread } = yield* resumed(
          [
            out("session.interrupt", { sessionID: SESSION }),
            reply("session.interrupt", { interrupted: true }),
            event("session.execution.interrupted", { sessionID: SESSION }, "stopped"),
          ],
          { replayGate: reached },
        );
        yield* runtime.interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
        });
        assert.isTrue(yield* Effect.promise(() => reached.waitForReached("stopped")));
        reached.release("stopped");
      }),
    );

    it.effect("accepts an already-deleted session when interrupting an ended turn", () =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", {
            status: 404,
            body: {
              _tag: "SessionNotFoundError",
              sessionID: SESSION,
              message: "Session not found",
            },
          }),
        ]);
        yield* runtime.interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
        });
      }),
    );

    it.effect("stops the turn a foreground subagent runs to answer its background subagent", () =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          ...nestedLaunch,
          event("session.execution.succeeded", { sessionID: DEEP }),
          deepReport("completed"),
          event("session.execution.started", { sessionID: MIDDLE }),
          event("session.text.ended", {
            sessionID: MIDDLE,
            assistantMessageID: "msg_assistant_answer",
            ordinal: 0,
            text: "Noted.",
          }),
          out("session.interrupt", { sessionID: MIDDLE }),
          reply("session.interrupt", { interrupted: true }),
          event("session.execution.interrupted", { sessionID: MIDDLE }),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: false }),
        ]);
        const watch = yield* watchNested(runtime);
        yield* runtime.startTurn(withLineage(thread));
        yield* watch.until(() => watch.middleTurns.get(`${MIDDLE}:turn:2`) === "running");
        assert.equal(watch.deep.at(-1), "completed");
        assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
        yield* runtime.interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
          requestRuntimeRestart: true,
        });
        yield* watch.until(() => watch.middleTurns.get(`${MIDDLE}:turn:2`) === "interrupted");
        assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
      }),
    );

    const stopTimedOut: ReadonlyArray<ProviderReplayEntry> = [
      out("session.prompt", { sessionID: SESSION, text: "<any>" }),
      promptAccepted,
      out("session.interrupt", { sessionID: SESSION }),
      reply("session.interrupt", "<hang>"),
    ];
    const secondTurn = (thread: OrchestrationV2ProviderThread) => ({
      ...turnInput(thread),
      runId: RunId.make("run:opencode2-adapter:2"),
      runOrdinal: 2,
      providerTurnOrdinal: 2,
      attemptId: RunAttemptId.make("attempt:opencode2-adapter:2"),
    });
    const terminals = (runtime: ProviderAdapter.ProviderAdapterSessionRuntime, count: number) =>
      runtime.events.pipe(
        Stream.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        ),
        Stream.take(count),
        Stream.runCollect,
        Effect.forkScoped,
      );

    // regression: #30193 an unanswered Stop showed the turn interrupted while its tool kept running
    it.effect.each([false, true])("times out OpenCode Stop (inactive restart: %s)", (restart) =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed(restart ? stopTimedOut.slice(2) : stopTimedOut);
        if (!restart) yield* runtime.startTurn(turnInput(thread));
        const input = { providerThread: thread, providerTurnId: yield* providerTurnId };
        const interrupt = yield* runtime
          .interruptTurn({ ...input, requestRuntimeRestart: restart })
          .pipe(Effect.exit, Effect.forkScoped);
        yield* TestClock.adjust("11 seconds");
        const exit = yield* Fiber.join(interrupt);
        assert.propertyVal(
          Exit.isFailure(exit) ? Cause.squash(exit.cause) : { _tag: "interrupt succeeded" },
          "_tag",
          "ProviderAdapterInterruptTimeoutError",
        );
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

    // regression: #14744 continuations hung after a reconnect took a Stop's end
    it.effect("still checks the server when a failed prompt's execution starts late", () =>
      Effect.gen(function* () {
        const offered = yield* Deferred.make<void>();
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          reply("session.prompt", {
            status: 502,
            body: { _tag: "UnknownError", message: "bad gateway" },
          }),
          event("session.execution.started", { sessionID: SESSION }),
          out("session.active"),
          reply("session.active", { data: { [SESSION]: { type: "running" } } }),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
        ]).pipe(
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: () => Deferred.succeed(offered, undefined).pipe(Effect.asVoid),
            take: Effect.never,
          }),
        );
        const ended = yield* terminals(runtime, 2);
        yield* runtime.startTurn(turnInput(thread)).pipe(Effect.ignore);
        yield* Deferred.await(offered);
        yield* runtime.startTurn(secondTurn(thread));
        const [first, second] = yield* Fiber.join(ended);
        assert.equal(first?.status, "failed");
        assert.equal(second?.failure?.message, OPENCODE_2_STILL_STOPPING);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

    it.effect("ends a background reply's continuation after a lost stream took a Stop's end", () =>
      Effect.gen(function* () {
        const offered =
          yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
        const gate = makeProviderReplayGate(["drop", "reply"]);
        const { runtime, thread } = yield* resumed(
          [
            ...backgroundLaunch(CHILD),
            out("session.interrupt", { sessionID: SESSION }),
            reply("session.interrupt", "<hang>"),
            out("session.interrupt", { sessionID: SESSION }),
            reply("session.interrupt", { interrupted: true }),
            event("session.usage.updated", { sessionID: SESSION }, "drop"),
            { type: "runtime_exit", status: "success" } as const,
            out("event.subscribe"),
            out("session.active"),
            replyData("session.active", { [CHILD]: { type: "running" } }),
            out("message.list", "<any>"),
            reply("message.list", { data: [], cursor: {} }),
            out("permission.list", { sessionID: CHILD }),
            replyData("permission.list", []),
            out("session.form.list", { sessionID: CHILD }),
            replyData("session.form.list", []),
            event("session.execution.succeeded", { sessionID: CHILD }),
            event("session.inbox.enqueued", {
              inboxID: "msg_report",
              sessionID: SESSION,
              item: {
                type: "synthetic",
                payload: {
                  text: `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`,
                  description: "Sleep",
                  metadata: {
                    source: "subagent",
                    childID: CHILD,
                    agent: "General",
                    state: "completed",
                  },
                },
                delivery: "steer",
              },
            }),
            event("session.execution.started", { sessionID: SESSION }),
            event(
              "session.text.ended",
              {
                sessionID: SESSION,
                assistantMessageID: "msg_followup",
                ordinal: 0,
                text: "CHILD_OK",
              },
              "reply",
            ),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.execution.started", { sessionID: CHILD }),
          ],
          { replayGate: gate },
        ).pipe(
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (request) => Deferred.succeed(offered, request).pipe(Effect.asVoid),
            take: Effect.never,
          }),
        );
        const attached = yield* Deferred.make<void>();
        const collected = yield* runtime.events.pipe(
          Stream.tap((event) =>
            event.type === "subagent.updated" && event.subagent.childThreadId !== null
              ? Deferred.succeed(attached, undefined)
              : Effect.void,
          ),
          Stream.takeUntil(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId?.startsWith(`${CHILD}:turn:`) === true,
          ),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(withLineage(thread));
        yield* Deferred.await(attached);
        const stop = {
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
          preserveBackgroundWork: true,
        };
        const interrupt = yield* runtime.interruptTurn(stop).pipe(Effect.flip, Effect.forkScoped);
        yield* TestClock.adjust("11 seconds");
        yield* Fiber.join(interrupt);
        yield* runtime.interruptTurn(stop);
        gate.release("drop");
        yield* runtime.startTurn({
          ...continuationTurn(thread, yield* Deferred.await(offered)),
          runOrdinal: 2,
          providerTurnOrdinal: 2,
        });
        gate.release("reply");
        const events = [...(yield* Fiber.join(collected))];
        assert.deepEqual(
          events.flatMap((event) => (event.type === "turn.terminal" ? [event.status] : [])),
          ["interrupted", "completed"],
        );
        assert.include(
          events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
              ? [event.turnItem.text]
              : [],
          ),
          "CHILD_OK",
        );
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

    const replyAfterUnclearFailure = (endedFirst: boolean) =>
      Effect.gen(function* () {
        const offered =
          yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
        const gate = makeProviderReplayGate(endedFirst ? ["wake"] : ["wake", "reply"]);
        const { runtime, thread } = yield* resumed(
          [
            ...backgroundLaunch(CHILD),
            event("session.execution.succeeded", { sessionID: SESSION }),
            out("session.update", { sessionID: CHILD, permissions: t3Rules }),
            reply("session.update", null),
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            reply("session.prompt", {
              status: 502,
              body: { _tag: "UnknownError", message: "bad gateway" },
            }),
            event("session.execution.succeeded", { sessionID: CHILD }, "wake"),
            event("session.inbox.enqueued", {
              inboxID: "msg_report",
              sessionID: SESSION,
              item: {
                type: "synthetic",
                payload: {
                  text: `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`,
                  description: "Sleep",
                  metadata: {
                    source: "subagent",
                    childID: CHILD,
                    agent: "General",
                    state: "completed",
                  },
                },
                delivery: "steer",
              },
            }),
            event("session.execution.started", { sessionID: SESSION }),
            event(
              "session.text.ended",
              {
                sessionID: SESSION,
                assistantMessageID: "msg_followup",
                ordinal: 0,
                text: "CHILD_OK",
              },
              endedFirst ? undefined : "reply",
            ),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.execution.started", { sessionID: CHILD }),
          ],
          { replayGate: gate },
        ).pipe(
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (request) => Deferred.succeed(offered, request).pipe(Effect.asVoid),
            take: Effect.never,
          }),
        );
        const launched = yield* Deferred.make<void>();
        const childRan = yield* Deferred.make<void>();
        const ended: Array<ProviderAdapter.ProviderAdapterEvent> = [];
        const allEnded = yield* Deferred.make<void>();
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (
                event.type === "provider_turn.updated" &&
                event.providerTurn.nativeTurnRef?.nativeId?.startsWith(`${CHILD}:turn:`) === true
              ) {
                yield* Deferred.succeed(childRan, undefined);
              }
              if (event.type !== "turn_item.updated" && event.type !== "turn.terminal") return;
              ended.push(event);
              if (event.type === "turn.terminal") yield* Deferred.succeed(launched, undefined);
              if (ended.filter((entry) => entry.type === "turn.terminal").length === 3) {
                yield* Deferred.succeed(allEnded, undefined);
              }
            }),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(withLineage(thread));
        yield* Deferred.await(launched);
        yield* runtime
          .startTurn({ ...secondTurn(thread), appThread: withLineage(thread).appThread })
          .pipe(Effect.ignore);
        gate.release("wake");
        if (endedFirst) yield* Deferred.await(childRan);
        yield* runtime.startTurn({
          ...continuationTurn(thread, yield* Deferred.await(offered)),
          runOrdinal: 3,
          providerTurnOrdinal: 3,
        });
        if (!endedFirst) gate.release("reply");
        yield* Deferred.await(allEnded);
        assert.deepEqual(
          ended.flatMap((event) => (event.type === "turn.terminal" ? [event.status] : [])),
          ["completed", "failed", "completed"],
        );
        assert.include(
          ended.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
              ? [event.turnItem.text]
              : [],
          ),
          "CHILD_OK",
        );
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()));

    // regression: #14744 continuations hung after a reconnect took a Stop's end
    it.effect("ends a background reply's continuation after a prompt failed unclearly", () =>
      replyAfterUnclearFailure(false),
    );

    it.effect("reports a turn as completed when its Stop request failed", () =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", {
            status: 500,
            body: { _tag: "UnknownError", message: "interrupt failed" },
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn(turnInput(thread));
        const failed = yield* runtime
          .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
          .pipe(Effect.flip);
        assert.equal(failed._tag, "ProviderAdapterInterruptError");
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      }),
    );

    it.effect("gives a resumed session T3's rules when it was made with others", () =>
      Effect.gen(function* () {
        const runtime = yield* openCode2ReplayRuntimeWithInstructions([
          ...opening,
          out("session.get", { sessionID: SESSION }),
          replyData(
            "session.get",
            sessionInfo({
              permissions: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "subagent", resource: "*", effect: "deny" },
              ],
            }),
          ),
          ...noOpenRequests,
          ...noLeftoverChildren,
          out("session.update", { sessionID: SESSION, permissions: t3Rules }),
          reply("session.update", null),
        ]);
        yield* runtime.resumeThread({
          providerThread: providerThread(yield* DateTime.now),
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: policy(),
        });
      }),
    );
    const reconnected = (
      active: Record<string, unknown>,
      ended?: "succeeded",
      assistant: Record<string, unknown> = {},
      deliveredSteer?: string,
    ) => [
      { type: "runtime_exit", status: "success" } as const,
      out("event.subscribe"),
      out("session.active"),
      replyData("session.active", active),
      out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
      reply("message.list", {
        data: [
          ...(ended === undefined
            ? []
            : [{ id: "msg_idle_gap", time: { created: 3 }, type: "idle", outcome: ended }]),
          {
            id: "msg_assistant_gap",
            time: { created: 2 },
            type: "assistant",
            agent: "build",
            model: { id: "big-pickle", providerID: "opencode", variant: "default" },
            content: [
              { type: "text", text: "Sent while the stream was down." },
              {
                type: "tool",
                id: "call_gap",
                name: "shell",
                executed: true,
                state: {
                  status: "completed",
                  input: { command: "echo GAP" },
                  content: [{ type: "text", text: "GAP" }],
                  metadata: {},
                },
                time: { created: 2, ran: 2, completed: 2 },
              },
            ],
            finish: "stop",
            ...assistant,
          },
          ...(deliveredSteer === undefined
            ? []
            : [{ id: deliveredSteer, time: { created: 2 }, text: "steered", type: "user" }]),
          {
            id: "msg_0eb735d41001NJee1EvVePJAK5",
            time: { created: 1 },
            text: "hi",
            type: "user",
          },
        ],
        cursor: {},
      }),
    ];
    const openRequests = (
      permissions: ReadonlyArray<unknown>,
      forms: ReadonlyArray<unknown> = [],
    ): ReadonlyArray<ProviderReplayEntry> => [
      out("permission.list", { sessionID: SESSION }),
      replyData("permission.list", permissions),
      out("session.form.list", { sessionID: SESSION }),
      replyData("session.form.list", forms),
    ];

    const droppedTo = (
      history: ReadonlyArray<unknown>,
      active: Record<string, unknown> = {},
    ): ReadonlyArray<ProviderReplayEntry> => [
      ...reconnected(active).slice(0, 5),
      reply("message.list", { data: history, cursor: {} }),
    ];
    const promptOut = out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" });
    const promptDropped = reply("session.prompt", "<drop>");
    const sentPrompt = { id: PROMPT_ID, time: { created: 1 }, text: "hi", type: "user" };
    const succeeds = event("session.execution.succeeded", { sessionID: SESSION }, "end");
    const nothingToStop: ReadonlyArray<ProviderReplayEntry> = [
      out("session.interrupt", { sessionID: SESSION }),
      reply("session.interrupt", { interrupted: false }),
    ];
    // Handled after every event before it, so seeing its effect orders the test behind them.
    const marker = event("session.model.selected", {
      sessionID: SESSION,
      model: { providerID: "opencode", id: "marker" },
    });
    const isMarker = (event: ProviderAdapter.ProviderAdapterEvent) =>
      event.type === "provider_thread.updated" &&
      event.providerThread.nativeMetadata?.modelSelection?.model === "opencode/marker";

    // regression: #595 a service restart failed turns whose prompt OpenCode had not even taken
    it.effect.each([
      {
        when: "the reconnect finds OpenCode never took it",
        after: [...droppedTo([]), promptOut, promptAccepted, succeeds],
        sent: 2,
        ends: "completed",
      },
      {
        when: "the prompt sent again is dropped too",
        after: [...droppedTo([]), promptOut, promptDropped],
        sent: 2,
        ends: "failed",
      },
      {
        when: "OpenCode cancelled it before the reconnect",
        after: [
          event("session.inbox.cancelled", { sessionID: SESSION, inboxID: PROMPT_ID }),
          ...droppedTo([]),
        ],
        sent: 1,
        ends: "failed",
      },
      {
        when: "the reconnect finds it delivered and its execution gone",
        after: droppedTo([sentPrompt]),
        sent: 1,
        ends: "interrupted",
      },
      {
        when: "the reconnect finds it running",
        after: [
          ...droppedTo([sentPrompt], { [SESSION]: { type: "running" } }),
          ...openRequests([]),
          succeeds,
        ],
        sent: 1,
        ends: "completed",
      },
      {
        when: "a tool with no item runs for it on the live stream",
        after: [
          event("session.tool.input.started", {
            sessionID: SESSION,
            assistantMessageID: "msg_assistant_after",
            id: "call_todo",
            name: "todowrite",
          }),
          succeeds,
        ],
        sent: 1,
        ends: "completed",
      },
      {
        when: "an execution start this build cannot decode arrives",
        after: [
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: { type: "session.execution.started", data: { sessionID: SESSION } },
            },
          },
          marker,
          succeeds,
        ],
        until: "marker",
        sent: 1,
        ends: "completed",
      },
      {
        when: "Stop finds nothing running",
        after: nothingToStop,
        stop: true,
        sent: 1,
        ends: "interrupted",
      },
      {
        when: "Stop cannot reach OpenCode either",
        after: [
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", "<drop>"),
        ],
        stop: true,
        sent: 1,
        ends: "interrupted",
      },
      {
        when: "no reconnect finishes within the wait",
        after: reconnected({}).slice(0, 4),
        hang: true,
        elapse: true,
        sent: 1,
        ends: "failed",
      },
    ] as ReadonlyArray<{
      readonly when: string;
      readonly after: ReadonlyArray<ProviderReplayEntry>;
      readonly stop?: boolean;
      readonly hang?: boolean;
      readonly until?: "marker";
      readonly elapse?: boolean;
      readonly sent: number;
      readonly ends: "completed" | "failed" | "interrupted";
    }>)(
      "after the server drops a prompt request and $when, $sent sent and the turn $ends",
      ({ after, stop, hang, until, elapse, sent, ends }) =>
        Effect.gen(function* () {
          const gate = makeProviderReplayGate(["end"]);
          const waiting = yield* Deferred.make<void>();
          const terminal =
            yield* Deferred.make<
              Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
            >();
          let prompts = 0;
          let activeReads = 0;
          const { runtime, thread } = yield* resumed([promptOut, promptDropped, ...after], {
            replayGate: gate,
            onPrompt: () => void (prompts += 1),
            // The reconnect is in flight once its first read is answered; hanging it there keeps it so.
            // The load reads the running sessions once before that.
            beforeResponse: (path) =>
              hang === true && path === "/api/session/active" && ++activeReads > 1
                ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
          });
          // One consumer: the events stream is a queue, so two readers would split it.
          yield* runtime.events.pipe(
            Stream.runForEach((event) =>
              event.type === "turn.terminal"
                ? Deferred.succeed(terminal, event)
                : until === "marker"
                  ? isMarker(event)
                    ? Deferred.succeed(waiting, undefined)
                    : Effect.void
                  : hang !== true &&
                      event.type === "provider_session.updated" &&
                      event.providerSession.startupPhase === "connecting"
                    ? Deferred.succeed(waiting, undefined)
                    : Effect.void,
            ),
            Effect.forkScoped,
          );
          const started = yield* runtime
            .startTurn(turnInput(thread))
            .pipe(Effect.exit, Effect.forkScoped);
          if (until === "marker") {
            yield* Effect.raceFirst(
              Deferred.await(waiting),
              Deferred.await(terminal).pipe(
                Effect.andThen(Effect.die(new Error("the turn ended"))),
              ),
            );
            assert.isDefined(started.pollUnsafe(), "the send still waits though OpenCode runs it");
          } else if (stop === true || elapse === true) {
            // The send must still be waiting; one that already ended is a regression, not a hang.
            yield* Effect.raceFirst(
              Deferred.await(waiting),
              Fiber.join(started).pipe(Effect.andThen(Effect.die(new Error("the send ended")))),
            );
          }
          if (stop === true) {
            yield* runtime.interruptTurn({
              providerThread: thread,
              providerTurnId: yield* providerTurnId,
            });
          }
          if (elapse === true) yield* TestClock.adjust("30 seconds");
          // The original failure may not surface once the turn is kept, resent or stopped.
          assert.equal(Exit.isFailure(yield* Fiber.join(started)), ends === "failed");
          gate.release("end");
          const ended = yield* Deferred.await(terminal);
          assert.equal(ended.status, ends);
          assert.notProperty(ended, "promptDropped");
          assert.equal(prompts, sent);
        }),
    );

    it.effect("keeps a dropped prompt whose execution starts while the turn awaits its start", () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["end"]);
        const seen = yield* Deferred.make<void>();
        const statuses: Array<string> = [];
        const second = yield* Deferred.make<void>();
        let prompts = 0;
        const { runtime, thread } = yield* resumed(
          [
            // A first turn whose prompt may have been admitted leaves the next one awaiting a start.
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            reply("session.prompt", {
              status: 502,
              body: { _tag: "UnknownError", message: "bad" },
            }),
            out("session.active"),
            replyData("session.active", {}),
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            promptDropped,
            event("session.execution.started", { sessionID: SESSION }),
            marker,
            succeeds,
          ],
          { replayGate: gate, onPrompt: () => void (prompts += 1) },
        );
        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (isMarker(event)) yield* Deferred.succeed(seen, undefined);
              if (event.type !== "turn.terminal") return;
              statuses.push(event.status);
              if (statuses.length === 2) yield* Deferred.succeed(second, undefined);
            }),
          ),
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread)).pipe(Effect.ignore);
        const started = yield* runtime
          .startTurn(secondTurn(thread))
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Effect.raceFirst(
          Deferred.await(seen),
          Deferred.await(second).pipe(Effect.andThen(Effect.die(new Error("the turn ended")))),
        );
        assert.isDefined(started.pollUnsafe(), "the send still waits though OpenCode runs it");
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(started)));
        gate.release("end");
        yield* Deferred.await(second);
        assert.deepEqual(statuses, ["failed", "completed"]);
        assert.equal(prompts, 2);
      }),
    );

    it.effect("interrupts OpenCode once a reconnect shows a stopped, dropped prompt running", () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let activeReads = 0;
        const { runtime, thread } = yield* resumed(
          [
            promptOut,
            promptDropped,
            ...droppedTo([sentPrompt], { [SESSION]: { type: "running" } }),
            ...openRequests([]),
            out("session.interrupt", { sessionID: SESSION }),
            reply("session.interrupt", { interrupted: true }),
            event("session.execution.interrupted", { sessionID: SESSION, reason: "user" }),
          ],
          {
            // The load reads the running sessions once before the reconnect does.
            beforeResponse: (path) =>
              path === "/api/session/active" && ++activeReads > 1
                ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release)))
                : Effect.void,
          },
        );
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const started = yield* runtime
          .startTurn(turnInput(thread))
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Effect.raceFirst(
          Deferred.await(reading),
          Fiber.join(started).pipe(Effect.andThen(Effect.die(new Error("the send ended")))),
        );
        const stop = yield* runtime
          .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
          .pipe(Effect.forkScoped);
        // Stop takes the turn from its send at once, but ends it only with OpenCode's answer.
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(started)));
        assert.isUndefined(terminal.pollUnsafe());
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(stop);
        assert.equal((yield* Fiber.join(terminal))?.status, "interrupted");
      }),
    );

    it.effect(
      "keeps a background child's requests when its parent stops during reconciliation",
      () =>
        Effect.gen(function* () {
          const reading = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          const recovered = yield* Deferred.make<void>();
          const permission = { ...shellAsk.data, sessionID: CHILD };
          const form = { ...colorForm, sessionID: CHILD };
          const { runtime, thread } = yield* resumed(
            [
              ...backgroundLaunch(CHILD),
              event("permission.asked", permission),
              event("form.created", { form }),
              ...reconnected({ [SESSION]: { type: "running" }, [CHILD]: { type: "running" } }),
              ...openRequests([]),
              out("permission.list", { sessionID: CHILD }),
              replyData("permission.list", [permission]),
              out("session.form.list", { sessionID: CHILD }),
              replyData("session.form.list", [form]),
              out("session.interrupt", { sessionID: SESSION }),
              reply("session.interrupt", { interrupted: true }),
              event("session.model.selected", {
                sessionID: SESSION,
                model: { providerID: "opencode", id: "recovered" },
              }),
              out("permission.reply", {
                sessionID: CHILD,
                requestID: permission.id,
                decision: "once",
              }),
              reply("permission.reply", null),
              out("session.form.reply", {
                sessionID: CHILD,
                formID: form.id,
                answer: { q0: "Red" },
              }),
              reply("session.form.reply", null),
            ],
            {
              beforeResponse: (path) =>
                path === `/api/session/${CHILD}/form`
                  ? Deferred.succeed(reading, undefined).pipe(
                      Effect.andThen(Deferred.await(resume)),
                    )
                  : Effect.void,
            },
          );
          const requests = new Map<
            string,
            { readonly id: RuntimeRequestId; readonly status: string }
          >();
          yield* runtime.events.pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                if (event.type === "runtime_request.updated") {
                  const nativeId = event.runtimeRequest.nativeRequestRef?.nativeId;
                  if (nativeId != null) requests.set(nativeId, event.runtimeRequest);
                }
                if (
                  event.type === "provider_thread.updated" &&
                  event.providerThread.nativeMetadata?.modelSelection?.model ===
                    "opencode/recovered"
                ) {
                  yield* Deferred.succeed(recovered, undefined);
                }
              }),
            ),
            Effect.forkScoped,
          );
          yield* runtime.startTurn(withLineage(thread));
          yield* Deferred.await(reading);
          const stopping = yield* runtime
            .interruptTurn({
              providerThread: thread,
              providerTurnId: yield* providerTurnId,
              preserveBackgroundWork: true,
            })
            .pipe(Effect.forkScoped);
          yield* Fiber.join(stopping);
          yield* Deferred.succeed(resume, undefined);
          yield* Deferred.await(recovered);
          assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
          assert.equal(requests.get(permission.id)?.status, "pending");
          assert.equal(requests.get(form.id)?.status, "pending");
          yield* runtime.respondToRuntimeRequest({
            requestId: requests.get(permission.id)!.id,
            decision: "accept",
          });
          yield* runtime.respondToRuntimeRequest({
            requestId: requests.get(form.id)!.id,
            answers: { q0: "Red" },
          });
        }),
    );

    const mcpEndpoint = "http://127.0.0.1:3773/mcp";
    const userExecutorName = "t3u-c26f2f1f-executor";
    const userDocsName = "t3u-c26f2f1f-docs";
    const docsUrl = "https://docs.example/mcp";
    // One server of the user's beside `docs`, a URL server, which is always registered.
    const setUserServer = (name: string, transport: McpServerTransport, fingerprint: string) =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const servers: ReadonlyArray<ResolvedMcpServer> = [
          { name, transport },
          { name: "docs", transport: { type: "http", url: docsUrl, headers: [] } },
        ];
        yield* sessions.set({
          environmentId: mcpEnvironmentId,
          threadId,
          providerSessionId: "mcp:opencode2-adapter",
          providerInstanceId: instanceId,
          endpoint: mcpEndpoint,
          authorizationHeader: "Bearer thread-credential",
          browserToolsAvailable: false,
          tools: { servers, disabledSkills: [], fingerprint },
        });
        yield* Effect.addFinalizer(() => sessions.clear(threadId));
      });
    // A user's `executor mcp --host` stdio server, deduplicated against Shuvcode's native Executor.
    const setUserExecutor = (command: string, candidate = true) =>
      setUserServer(
        "executor",
        candidate
          ? { type: "stdio", command, args: ["mcp", `--host=${executorOrigin}`], env: [] }
          : { type: "http", url: `${executorOrigin}/mcp`, headers: [] },
        `${command}:${candidate}`,
      );
    // A skipped Executor gets no allow; one OpenCode still holds is denied.
    const userExecutorRules = (
      executor: "allow" | "deny" | "skipped" = "allow",
      external = false,
    ) => [
      out("session.update", {
        sessionID: SESSION,
        permissions: userServerRules(
          [
            { action: `${userDocsName}_*`, resource: "*", effect: "allow" },
            ...(executor === "skipped"
              ? []
              : [{ action: `${userExecutorName}_*`, resource: "*", effect: executor }]),
          ],
          external,
        ),
      }),
      reply("session.update", null),
    ];
    const addT3Mcp = (directory = WORK) => [
      out("mcp.add", {
        server: threadMcpName,
        "location[directory]": directory,
        config: {
          type: "remote",
          url: mcpEndpoint,
          headers: { Authorization: "Bearer thread-credential" },
          oauth: false,
        },
      }),
      reply("mcp.add", null),
    ];

    it.effect.each([false, true])(
      "restores T3 MCP on reconnect and settles fresh tools before prompting (restore fails: %s)",
      (restoreFails) =>
        Effect.gen(function* () {
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          yield* sessions.set({
            environmentId: mcpEnvironmentId,
            threadId,
            providerSessionId: "mcp:opencode2-adapter",
            providerInstanceId: instanceId,
            endpoint: mcpEndpoint,
            authorizationHeader: "Bearer thread-credential",
            browserToolsAvailable: false,
          });
          yield* Effect.addFinalizer(() => sessions.clear(threadId));
          const [exit, subscribe, ...history] = reconnected({ [SESSION]: { type: "running" } });
          const [add, added] = addT3Mcp();
          const prompts: Array<unknown> = [];
          const { runtime, thread } = yield* resumed(
            [
              ...addT3Mcp(),
              ...listMcp(threadMcpName, "connected"),
              out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
              promptAccepted,
              exit!,
              subscribe!,
              add!,
              restoreFails
                ? reply("mcp.add", { status: 500, body: { message: "Unavailable" } })
                : added!,
              ...history,
              ...openRequests([]),
              event("session.execution.succeeded", { sessionID: SESSION }),
              out("session.get", { sessionID: SESSION }),
              replyData("session.get", sessionInfo()),
              ...addT3Mcp(),
              ...(restoreFails
                ? []
                : [
                    ...listMcp(threadMcpName, "failed"),
                    ...req("mcp.connect", { server: threadMcpName, "location[directory]": WORK }),
                  ]),
              ...listMcp(threadMcpName, "connected"),
              out("session.prompt", { sessionID: SESSION, text: "<any>" }),
              promptAccepted,
              event("session.execution.succeeded", { sessionID: SESSION }),
              removeMcp(threadMcpName),
              reply("mcp.remove", null),
            ],
            { mcpReachable: true, onPrompt: (input) => prompts.push(input) },
          );
          const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
          const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
          yield* TestClock.adjust("250 millis");
          yield* Fiber.join(started);
          if (!restoreFails) {
            yield* TestClock.adjust("249 millis");
            assert.isUndefined(
              terminal.pollUnsafe(),
              "reconnected before the restored tools settled",
            );
            yield* TestClock.adjust("1 millis");
          }
          assert.equal((yield* Fiber.join(terminal))?.status, "completed");
          const nextTerminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
          const next = yield* runtime
            .startTurn({ ...turnInput(thread), runOrdinal: 2, providerTurnOrdinal: 2 })
            .pipe(Effect.forkScoped);
          yield* TestClock.adjust("249 millis");
          assert.lengthOf(prompts, 1, "prompted before the newly registered tools settled");
          yield* TestClock.adjust("1 millis");
          yield* Fiber.join(next);
          assert.equal((yield* Fiber.join(nextTerminal))?.status, "completed");
        }).pipe(Effect.scoped),
    );
    it.effect("sends a dropped prompt again over the T3 MCP server the reconnect restored", () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* sessions.set({
          environmentId: mcpEnvironmentId,
          threadId,
          providerSessionId: "mcp:opencode2-adapter",
          providerInstanceId: instanceId,
          endpoint: mcpEndpoint,
          authorizationHeader: "Bearer thread-credential",
          browserToolsAvailable: false,
        });
        yield* Effect.addFinalizer(() => sessions.clear(threadId));
        const [exit, subscribe, ...unsent] = droppedTo([]);
        const calls: Array<string> = [];
        const { runtime, thread } = yield* resumed(
          [
            ...addT3Mcp(),
            ...listMcp(threadMcpName, "connected"),
            promptOut,
            promptDropped,
            exit!,
            subscribe!,
            // Restored and settled by the reconnect before it reconciles, then re-read by the send.
            ...addT3Mcp(),
            ...unsent,
            ...addT3Mcp(),
            ...listMcp(threadMcpName, "connected"),
            promptOut,
            promptAccepted,
            event("session.execution.succeeded", { sessionID: SESSION }),
            removeMcp(threadMcpName),
            reply("mcp.remove", null),
          ],
          {
            mcpReachable: true,
            onPrompt: () => void calls.push("prompt"),
            onMcpAdd: () => void calls.push("add"),
          },
        );
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
        yield* TestClock.adjust("250 millis");
        yield* TestClock.adjust("250 millis");
        assert.deepEqual(calls, ["add", "prompt", "add", "add"]);
        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(started);
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
        assert.deepEqual(calls, ["add", "prompt", "add", "add", "prompt"]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      { during: "OpenCode starts answering" },
      { during: "OpenCode starts answering and preparing fails", fails: true },
      { during: "the send is cut off", cut: true },
    ] as ReadonlyArray<{
      readonly during: string;
      readonly fails?: boolean;
      readonly cut?: boolean;
    }>)(
      "sends no second prompt when $during while a dropped prompt is prepared again",
      ({ fails, cut }) =>
        Effect.gen(function* () {
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          yield* sessions.set({
            environmentId: mcpEnvironmentId,
            threadId,
            providerSessionId: "mcp:opencode2-adapter",
            providerInstanceId: instanceId,
            endpoint: mcpEndpoint,
            authorizationHeader: "Bearer thread-credential",
            browserToolsAvailable: false,
          });
          yield* Effect.addFinalizer(() => sessions.clear(threadId));
          const [exit, subscribe, ...unsent] = droppedTo([]);
          const [add, added] = addT3Mcp();
          const preparing = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const answering = yield* Deferred.make<void>();
          const terminal = yield* Deferred.make<string>();
          let adds = 0;
          let prompts = 0;
          const { runtime, thread } = yield* resumed(
            [
              ...addT3Mcp(),
              ...listMcp(threadMcpName, "connected"),
              promptOut,
              promptDropped,
              exit!,
              subscribe!,
              ...addT3Mcp(),
              ...unsent,
              // Preparing again is held at this request while the row's event happens.
              add!,
              ...(cut === true
                ? []
                : [
                    event("session.text.delta", {
                      sessionID: SESSION,
                      assistantMessageID: "msg_assistant_after",
                      ordinal: 0,
                      delta: "On it.",
                    }),
                  ]),
              ...(fails === true
                ? [
                    reply("mcp.add", { status: 500, body: { message: "Unavailable" } }),
                    out("session.instructions.entry.put", "<any>"),
                    reply("session.instructions.entry.put", {
                      status: 500,
                      body: { message: "Unavailable" },
                    }),
                  ]
                : [added!, ...(cut === true ? [] : listMcp(threadMcpName, "connected"))]),
              // The kept turn is still OpenCode's to stop. A second prompt here would not match.
              ...(cut === true
                ? []
                : [
                    out("session.interrupt", { sessionID: SESSION }),
                    reply("session.interrupt", { interrupted: true }),
                    event("session.execution.interrupted", { sessionID: SESSION, reason: "user" }),
                  ]),
              removeMcp(threadMcpName),
              reply("mcp.remove", null),
            ],
            {
              mcpReachable: true,
              onPrompt: () => void (prompts += 1),
              beforeResponse: (path) =>
                path.endsWith(threadMcpName) && ++adds === 3
                  ? Deferred.succeed(preparing, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                    )
                  : Effect.void,
            },
          );
          yield* runtime.events.pipe(
            Stream.runForEach((event) =>
              event.type === "turn.terminal"
                ? Deferred.succeed(terminal, event.status)
                : event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
                  ? Deferred.succeed(answering, undefined)
                  : Effect.void,
            ),
            Effect.forkScoped,
          );
          const started = yield* runtime
            .startTurn(turnInput(thread))
            .pipe(Effect.exit, Effect.forkScoped);
          yield* TestClock.adjust("250 millis");
          yield* TestClock.adjust("250 millis");
          yield* Effect.raceFirst(
            Deferred.await(preparing),
            Fiber.join(started).pipe(Effect.andThen(Effect.die(new Error("the send ended")))),
          );
          if (cut === true) {
            yield* Fiber.interrupt(started);
            assert.equal(runtime.providerSession.status, "ready", "the cut-off turn is still open");
          } else {
            yield* Deferred.await(answering);
            yield* Deferred.succeed(release, undefined);
            if (!fails) yield* TestClock.adjust("250 millis");
            assert.isTrue(Exit.isSuccess(yield* Fiber.join(started)));
            assert.isFalse(Deferred.isDoneUnsafe(terminal), "the answering turn was not kept");
            yield* runtime.interruptTurn({
              providerThread: thread,
              providerTurnId: yield* providerTurnId,
            });
          }
          assert.equal(yield* Deferred.await(terminal), "interrupted");
          assert.equal(prompts, 1);
        }).pipe(Effect.scoped),
    );

    const addUserExecutor = (command: string, directory = WORK) => [
      out("mcp.add", {
        server: userExecutorName,
        "location[directory]": directory,
        config: { type: "local", command: [command, "mcp", `--host=${executorOrigin}`] },
      }),
      reply("mcp.add", null),
    ];
    const addUserDocs = (directory = WORK) => [
      out("mcp.add", {
        server: userDocsName,
        "location[directory]": directory,
        config: { type: "remote", url: docsUrl },
      }),
      reply("mcp.add", null),
    ];
    const removeMcp = (server: string, directory = WORK) =>
      out("mcp.remove", { server, "location[directory]": directory });
    const executorPrompt = [
      out("session.prompt", { sessionID: SESSION, text: "<any>" }),
      promptAccepted,
      event("session.execution.succeeded", { sessionID: SESSION }),
    ];

    it.effect.each([
      { label: "matching connected native server", status: "connected", suppress: true },
      {
        label: "pending server on a local external daemon stays unsuppressed",
        status: "pending",
        external: true,
      },
      {
        label: "bare user command on an external daemon whose PATH is unknown",
        status: "connected",
        external: true,
        bareUser: true,
        noDiscovery: true,
      },
      {
        label: "cold directory whose first status lists only S2Code's own server",
        status: "connected",
        ownStatusReads: 1,
        suppress: true,
      },
      {
        label: "bare native command on a local external daemon",
        status: "connected",
        external: true,
        bareNative: true,
      },
      {
        label: "different launch PATH resolves the same bare command to a different binary",
        status: "connected",
        bareUser: true,
        bareNative: true,
        differentLaunchPath: true,
      },
      {
        label: "matching owned daemon with bare commands",
        status: "connected",
        bareUser: true,
        bareNative: true,
        suppress: true,
      },
      {
        label: "relative launch PATH would select a different executable in the project",
        status: "connected",
        bareNative: true,
        relativePath: true,
      },
      { label: "ambient Executor access token", status: "connected", ambientToken: true },
      { label: "daemon-specific Executor profile", status: "connected", daemonProfile: true },
      { label: "different daemon HOME", status: "connected", differentHome: true },
      {
        label: "different daemon D-Bus session with the same HOME",
        status: "connected",
        differentBus: true,
      },
      {
        label: "different daemon XDG runtime directory",
        status: "connected",
        differentRuntimeDirectory: true,
      },
      { label: "absent native config", absent: true },
      { label: "absent status (policy denied) after one bounded boot wait", waits: true },
      {
        label: "cold directory that reports pending after booting stays unsuppressed",
        status: "pending",
        coldReads: 3,
      },
      {
        label: "cold directory that reports connected after booting",
        status: "connected",
        coldReads: 1,
        suppress: true,
      },
      { label: "cold directory that boots to a failed status", status: "failed", coldReads: 2 },
      { label: "cold directory whose status read outlasts the 2 second budget", hangRead: 1 },
      {
        label: "cold directory that boots without the native Executor status",
        status: "connected",
        coldReads: 2,
        otherStatus: true,
      },
      {
        label: "disabled config despite stale connected status",
        status: "connected",
        disabled: true,
      },
      { label: "disabled runtime status", status: "disabled" },
      { label: "failed runtime status", status: "failed" },
      { label: "authentication required", status: "needs_auth" },
      { label: "project override replaces the native entry", status: "connected", override: true },
      { label: "different executable", status: "connected", differentExecutable: true },
      { label: "different registry", status: "connected", differentOrigin: true },
      { label: "unresolved executable", status: "connected", missingExecutable: true },
      { label: "shared prefix is reserved", status: "connected", name: "shared-native" },
      { label: "T3 prefix is reserved", status: "connected", name: "t3-code-native" },
      { label: "thread MCP prefix is reserved", status: "connected", name: "t3u-native" },
      { label: "failed inventory request", status: "connected", unavailable: true },
      {
        label: "no stdio Executor candidate makes no discovery requests",
        status: "connected",
        noCandidate: true,
        noDiscovery: true,
      },
      {
        label: "runtime-replaced native Executor (daemon matches: false)",
        status: "connected",
        matchOutcome: "false" as const,
      },
      {
        label: "older daemon without experimental.mcp.matches (404)",
        status: "connected",
        matchOutcome: "404" as const,
      },
      {
        label: "experimental.mcp.matches server error (500)",
        status: "connected",
        matchOutcome: "500" as const,
      },
      {
        label: "redacted modern /api/config verified by daemon matches: true",
        status: "connected",
        redactedConfig: true,
        suppress: true,
      },
      {
        label: "redacted modern /api/config rejected by daemon matches: false",
        status: "connected",
        redactedConfig: true,
        matchOutcome: "false" as const,
      },
    ])("resolves a user's Executor server for $label", (scenario) =>
      Effect.gen(function* () {
        const { command, other, alias, primaryPath, otherPath, project } =
          yield* makeExecutorFixture;
        const directory = scenario.relativePath === true ? project : WORK;
        const delimiter = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
        const userCommand =
          scenario.bareUser === true
            ? "executor"
            : scenario.missingExecutable === true
              ? `${command}/missing/executor`
              : command;
        yield* setUserExecutor(userCommand, scenario.noCandidate !== true);
        const name = scenario.name ?? "native-executor";
        const nativeCommand =
          scenario.bareNative === true
            ? "executor"
            : scenario.missingExecutable === true
              ? userCommand
              : scenario.differentExecutable === true
                ? other
                : alias;
        const native = nativeLocal(nativeCommand);
        const config =
          scenario.absent === true
            ? []
            : [
                nativeDocument({
                  [name]: {
                    ...native,
                    ...(scenario.redactedConfig === true
                      ? { command: [nativeCommand, "[redacted]", "[redacted]"] }
                      : {}),
                    ...(scenario.disabled === true ? { disabled: true } : {}),
                    ...(scenario.differentOrigin === true
                      ? { command: [command, "mcp", "--host=https://other-executor.test"] }
                      : {}),
                  },
                }),
                ...(scenario.override === true
                  ? [nativeDocument({ [name]: { type: "remote", url: `${executorOrigin}/mcp` } })]
                  : []),
              ];
        const includeExecutor = scenario.suppress !== true;
        const requests: Array<readonly [string, string | null]> = [];
        let statusReads = 0;
        // Announces each 100ms retry sleep as the adapter starts it, so the test moves the clock only
        // once the adapter is waiting on it.
        const clock = yield* Clock.Clock;
        const retrySleeps = yield* Queue.unbounded<void>();
        const hungReads = yield* Queue.unbounded<void>();
        const observedClock: Clock.Clock = {
          ...clock,
          sleep: (duration) => {
            if (Duration.toMillis(duration) === 100) Queue.offerUnsafe(retrySleeps, undefined);
            return clock.sleep(duration);
          },
        };
        const opened = yield* resumed(
          [
            ...userExecutorRules(includeExecutor ? "allow" : "skipped", scenario.external === true),
            ...addT3Mcp(directory),
            ...listMcp(threadMcpName, "connected", directory),
            ...(includeExecutor
              ? scenario.noCandidate === true
                ? [
                    out("mcp.add", {
                      server: userExecutorName,
                      "location[directory]": directory,
                      config: { type: "remote", url: `${executorOrigin}/mcp` },
                    }),
                    reply("mcp.add", null),
                  ]
                : addUserExecutor(userCommand, directory)
              : []),
            ...addUserDocs(directory),
            ...executorPrompt,
            removeMcp(threadMcpName, directory),
            ...(includeExecutor ? [removeMcp(userExecutorName, directory)] : []),
            removeMcp(userDocsName, directory),
            reply("mcp.remove", null),
            ...(includeExecutor ? [reply("mcp.remove", null)] : []),
            reply("mcp.remove", null),
          ],
          {
            version: "2.2.6",
            directory,
            external: scenario.external === true,
            mcpReachable: true,
            hostEnvironment: {
              PATH: primaryPath,
              HOME: primaryPath,
              ...(scenario.differentBus === true
                ? { DBUS_SESSION_BUS_ADDRESS: "unix:path=/host/bus" }
                : {}),
              ...(scenario.differentRuntimeDirectory === true
                ? { XDG_RUNTIME_DIR: "/host/run" }
                : {}),
              ...(scenario.ambientToken === true ? { EXECUTOR_ACCESS_TOKEN: "test-token" } : {}),
            },
            launchEnvironment: {
              PATH:
                scenario.relativePath === true
                  ? `./bin${delimiter}${primaryPath}`
                  : scenario.differentLaunchPath === true
                    ? otherPath
                    : primaryPath,
              HOME: scenario.differentHome === true ? otherPath : primaryPath,
              ...(scenario.differentBus === true
                ? { DBUS_SESSION_BUS_ADDRESS: "unix:path=/daemon/bus" }
                : {}),
              ...(scenario.differentRuntimeDirectory === true
                ? { XDG_RUNTIME_DIR: "/daemon/run" }
                : {}),
              ...(scenario.daemonProfile === true ? { EXECUTOR_PROFILE: "test-profile" } : {}),
            },
            nativeMcp: (resource, directory) => {
              requests.push([resource, directory]);
              if (resource === "config") {
                return Response.json(config, { status: scenario.unavailable === true ? 503 : 200 });
              }
              const location = { directory: directory ?? WORK };
              if (statusReads === scenario.hangRead) {
                statusReads++;
                Queue.offerUnsafe(hungReads, undefined);
                return new Promise<Response>(() => {});
              }
              // S2Code's own registration lists first, before the native servers have booted.
              if (statusReads < (scenario.ownStatusReads ?? 0)) {
                statusReads++;
                return Response.json({
                  location,
                  data: [nativeMcpStatus(threadMcpName, "connected")],
                });
              }
              const booting = statusReads++ < (scenario.coldReads ?? 0);
              const statusName = scenario.otherStatus === true ? "native-docs" : name;
              return Response.json({
                location,
                data:
                  booting || scenario.status === undefined
                    ? []
                    : [nativeMcpStatus(statusName, scenario.status)],
              });
            },
            nativeMcpMatches: ({ server, directory: matchDir, config: candidate }) => {
              requests.push(["matches", matchDir]);
              assert.equal(server, name);
              assert.equal(matchDir, directory);
              if (scenario.matchOutcome === "404") {
                return Response.json({ message: "Not Found" }, { status: 404 });
              }
              if (scenario.matchOutcome === "500") {
                return Response.json({ message: "Internal Error" }, { status: 500 });
              }
              if (scenario.matchOutcome === "false") {
                return Response.json({ location: { directory }, data: { matches: false } });
              }
              assert.deepEqual(candidate, {
                type: "local",
                command: [nativeCommand, "mcp", `--host=${executorOrigin}`],
              });
              return Response.json({ location: { directory }, data: { matches: true } });
            },
          },
        ).pipe(Effect.provideService(Clock.Clock, observedClock), Effect.forkScoped);
        const retries =
          scenario.waits === true
            ? 19
            : (scenario.hangRead ?? scenario.coldReads ?? scenario.ownStatusReads ?? 0);
        yield* Effect.forEach(
          Array.from({ length: retries }),
          () => Queue.take(retrySleeps).pipe(Effect.andThen(TestClock.adjust("100 millis"))),
          { discard: true },
        );
        if (scenario.hangRead !== undefined) {
          yield* Queue.take(hungReads);
          yield* TestClock.adjust(`${2000 - 100 * scenario.hangRead} millis`);
        }
        const { thread, runtime } = yield* Fiber.join(opened);
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn({
          ...turnInput(thread),
          runtimePolicy: { ...policy(), cwd: directory },
        });
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
        const calls = (resource: string) =>
          requests.filter(([path]) => path === resource).map(([, directory]) => directory);
        // Resume reads through the cold boot or its budget; the turn after it reads once.
        const expected =
          scenario.noDiscovery === true ||
          scenario.ambientToken === true ||
          scenario.daemonProfile === true ||
          scenario.differentHome === true ||
          scenario.differentBus === true ||
          scenario.differentRuntimeDirectory === true
            ? []
            : Array.from({ length: 2 + retries }, () => directory);
        assert.deepEqual(calls("config"), expected);
        if (scenario.unavailable !== true)
          assert.deepEqual(calls("mcp"), [
            ...expected,
            ...Array.from({ length: includeExecutor ? 2 : 1 }, () => directory),
          ]);
        const expectedMatches =
          scenario.suppress === true || scenario.matchOutcome !== undefined
            ? [directory, directory]
            : [];
        assert.deepEqual(calls("matches"), expectedMatches);
      }).pipe(Effect.scoped),
    );

    const userNotesName = "t3u-c26f2f1f-notes";
    const notes = "/opt/notes/bin/notes-mcp";
    const userNotes = (command = notes, env: Record<string, string> = {}): McpServerTransport => ({
      type: "stdio",
      command,
      args: ["--stdio", "--team=docs"],
      env: Object.entries(env).map(([name, value]) => ({ name, value, sensitive: true })),
    });
    const nativeNotes = (command = notes, rest: Record<string, unknown> = {}) => ({
      type: "local",
      command: [command, "--stdio", "--team=docs"],
      ...rest,
    });
    const notesUrl: McpServerTransport = {
      type: "http",
      url: "https://notes.example/mcp",
      headers: [],
    };
    // Shuvcode starts both copies itself, so only one verified by the daemon is the same server.
    it.effect.each<{
      readonly label: string;
      readonly skipped?: true;
      readonly status?: string;
      readonly name?: string;
      readonly external?: true;
      readonly user?: McpServerTransport;
      readonly native?: unknown;
      readonly launch?: Record<string, unknown>;
      readonly matchResponse?: "true" | "false" | "404" | "405" | "500" | "malformed";
      readonly expectMatchCalls?: number;
      /** No command server of the user's could be Shuvcode's, so its config is never read. */
      readonly reads?: 0;
    }>([
      { label: "written the same and connected", skipped: true, expectMatchCalls: 2 },
      { label: "written the same and pending stays unsuppressed", status: "pending" },
      {
        label: "mismatched launch summary (argCount) skips matches call and keeps registration",
        launch: { type: "local", command: notes, argCount: 9, cwd: WORK, envKeys: [] },
        expectMatchCalls: 0,
      },
      {
        label: "mismatched launch summary (envKeys) skips matches call and keeps registration",
        launch: { type: "local", command: notes, argCount: 2, cwd: WORK, envKeys: ["EXTRA"] },
        expectMatchCalls: 0,
      },
      {
        label: "mismatched launch summary (remote type) skips matches call and keeps registration",
        launch: { type: "remote", origin: "https://notes.example", queryKeys: [], headerKeys: [] },
        expectMatchCalls: 0,
      },
      {
        label: "the same bare command on an external daemon, with the same variables",
        external: true,
        user: userNotes("notes-mcp", { NOTES_PROFILE: "work", PATH: "/opt/notes/bin" }),
        native: nativeNotes("notes-mcp", {
          environment: { PATH: "/opt/notes/bin", NOTES_PROFILE: "work" },
        }),
        skipped: true,
        expectMatchCalls: 2,
      },
      {
        label: "runtime-replaced via mcp.add (--profile work vs --profile personal)",
        user: {
          type: "stdio",
          command: notes,
          args: ["--stdio", "--profile", "work"],
          env: [],
        },
        native: { type: "local", command: [notes, "--stdio", "--profile", "work"] },
        launch: { type: "local", command: notes, argCount: 3, cwd: WORK, envKeys: [] },
        matchResponse: "false",
        expectMatchCalls: 2,
      },
      {
        label: "redacted modern /api/config confirmed by daemon matches: true",
        user: userNotes(notes, { NOTES_TOKEN: "secret-1" }),
        native: {
          type: "local",
          command: [notes, "[redacted]", "[redacted]"],
          environment: { NOTES_TOKEN: "[redacted]" },
        },
        launch: {
          type: "local",
          command: notes,
          argCount: 2,
          cwd: WORK,
          envKeys: ["NOTES_TOKEN"],
        },
        skipped: true,
        expectMatchCalls: 2,
      },
      {
        label: "redacted modern /api/config rejected by daemon matches: false",
        user: userNotes(notes, { NOTES_TOKEN: "secret-1" }),
        native: {
          type: "local",
          command: [notes, "[redacted]", "[redacted]"],
          environment: { NOTES_TOKEN: "[redacted]" },
        },
        launch: {
          type: "local",
          command: notes,
          argCount: 2,
          cwd: WORK,
          envKeys: ["NOTES_TOKEN"],
        },
        matchResponse: "false",
        expectMatchCalls: 2,
      },
      {
        label: "older daemon returning 404 for experimental.mcp.matches fails closed",
        launch: { type: "local", command: notes, argCount: 2, cwd: WORK, envKeys: [] },
        matchResponse: "404",
        expectMatchCalls: 2,
      },
      {
        label: "older daemon returning 405 for experimental.mcp.matches fails closed",
        matchResponse: "405",
        expectMatchCalls: 2,
      },
      {
        label: "daemon returning 500 for experimental.mcp.matches fails closed",
        matchResponse: "500",
        expectMatchCalls: 2,
      },
      {
        label: "daemon returning malformed JSON for experimental.mcp.matches fails closed",
        matchResponse: "malformed",
        expectMatchCalls: 2,
      },
      {
        label: "special characters in native server name are URL-encoded safely",
        name: "../team/notes?x=1#frag",
        skipped: true,
        expectMatchCalls: 2,
      },
      {
        label: "dot-segment native server name fails closed without issuing a matches request",
        name: "..",
        expectMatchCalls: 0,
      },
      { label: "disabled in its config", native: nativeNotes(notes, { disabled: true }) },
      { label: "failed", status: "failed" },
      { label: "one of S2Code's own registrations", name: "t3u-notes" },
      // The daemon may find another `java` than the one written out in full.
      { label: "a bare command against its full path", user: userNotes("notes-mcp") },
      {
        label: "another path to the same file",
        native: nativeNotes("/opt/notes/current/notes-mcp"),
      },
      {
        label: "a relative path, even the same one",
        user: userNotes("./bin/notes-mcp"),
        native: nativeNotes("./bin/notes-mcp"),
        reads: 0,
      },
      {
        label: "the same arguments in another order",
        native: { type: "local", command: [notes, "--team=docs", "--stdio"] },
      },
      {
        label: "another variable value",
        user: userNotes(notes, { NOTES_PROFILE: "work" }),
        native: nativeNotes(notes, { environment: { NOTES_PROFILE: "home" } }),
      },
      {
        label: "a variable name in another case",
        user: userNotes("notes-mcp", { path: "/opt/notes/bin" }),
        native: nativeNotes("notes-mcp", { environment: { PATH: "/opt/notes/bin" } }),
      },
      {
        label: "a variable S2Code doesn't set",
        native: nativeNotes(notes, { environment: { NOTES_PROFILE: "home" } }),
      },
      { label: "a working folder", native: nativeNotes(notes, { cwd: "/srv/notes" }) },
      { label: "an empty working folder", native: nativeNotes(notes, { cwd: "" }) },
      {
        label: "a URL server at the same address",
        user: notesUrl,
        native: { type: "remote", url: notesUrl.url, oauth: false },
        reads: 0,
      },
    ])("keeps a user's server unless Shuvcode runs one written the same: $label", (scenario) =>
      Effect.gen(function* () {
        const transport = scenario.user ?? userNotes();
        yield* setUserServer("notes", transport, scenario.label);
        const name = scenario.name ?? "notes";
        const kept = scenario.skipped !== true;
        let reads = 0;
        let matchCalls = 0;
        const { runtime, thread } = yield* resumed(
          [
            out("session.update", {
              sessionID: SESSION,
              permissions: userServerRules(
                [
                  { action: `${userDocsName}_*`, resource: "*", effect: "allow" },
                  ...(kept
                    ? [{ action: `${userNotesName}_*`, resource: "*", effect: "allow" }]
                    : []),
                ],
                scenario.external === true,
              ),
            }),
            reply("session.update", null),
            ...addT3Mcp(),
            ...listMcp(threadMcpName, "connected"),
            ...(kept
              ? [
                  out("mcp.add", {
                    server: userNotesName,
                    "location[directory]": WORK,
                    config:
                      transport.type === "stdio"
                        ? { type: "local", command: [transport.command, ...transport.args] }
                        : { type: "remote", url: transport.url },
                  }),
                  reply("mcp.add", null),
                ]
              : []),
            ...addUserDocs(),
            ...executorPrompt,
            removeMcp(threadMcpName),
            ...(kept ? [removeMcp(userNotesName)] : []),
            removeMcp(userDocsName),
            reply("mcp.remove", null),
            ...(kept ? [reply("mcp.remove", null)] : []),
            reply("mcp.remove", null),
          ],
          {
            version: "2.2.6",
            external: scenario.external === true,
            mcpReachable: true,
            nativeMcp: (resource, directory) => {
              reads++;
              return Response.json(
                resource === "config"
                  ? [nativeDocument({ [name]: scenario.native ?? nativeNotes() })]
                  : {
                      location: { directory: directory ?? WORK },
                      data: [
                        {
                          ...nativeMcpStatus(name, scenario.status ?? "connected"),
                          ...(scenario.launch === undefined ? {} : { launch: scenario.launch }),
                        },
                      ],
                    },
              );
            },
            nativeMcpMatches: ({ server, rawServer, directory, config: candidate }) => {
              matchCalls++;
              assert.equal(server, name);
              assert.equal(rawServer, encodeURIComponent(name));
              assert.equal(directory, WORK);
              if (scenario.matchResponse === "404") {
                return Response.json({ message: "Not Found" }, { status: 404 });
              }
              if (scenario.matchResponse === "405") {
                return Response.json({ message: "Method Not Allowed" }, { status: 405 });
              }
              if (scenario.matchResponse === "500") {
                return Response.json({ message: "Internal Error" }, { status: 500 });
              }
              if (scenario.matchResponse === "malformed") {
                return new Response("not json", { status: 200 });
              }
              if (transport.type === "stdio") {
                const env = Object.fromEntries(transport.env.map((v) => [v.name, v.value]));
                assert.deepEqual(candidate, {
                  type: "local",
                  command: [transport.command, ...transport.args],
                  ...(Object.keys(env).length === 0 ? {} : { environment: env }),
                });
              }
              return Response.json({
                location: { directory: WORK },
                data: { matches: scenario.matchResponse !== "false" },
              });
            },
          },
        );
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn(turnInput(thread));
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
        // Resume and the turn each read the config and the status once; each registered user
        // server then lists its status once to decide whether to connect it.
        assert.equal(reads, (scenario.reads ?? 4) + (kept ? 2 : 1));
        assert.equal(matchCalls, scenario.expectMatchCalls ?? 0);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "short-circuits redundant matches calls after 404 within a pass and fails closed on timeout",
      () =>
        Effect.gen(function* () {
          yield* setUserServer("notes", userNotes(), "short-circuit-404");
          let matchCalls = 0;
          let hangMatches = false;
          const hungMatch = yield* Deferred.make<void>();
          const { runtime, thread } = yield* resumed(
            [
              out("session.update", {
                sessionID: SESSION,
                permissions: userServerRules(
                  [
                    { action: `${userDocsName}_*`, resource: "*", effect: "allow" },
                    { action: `${userNotesName}_*`, resource: "*", effect: "allow" },
                  ],
                  false,
                ),
              }),
              reply("session.update", null),
              ...addT3Mcp(),
              ...listMcp(threadMcpName, "connected"),
              out("mcp.add", {
                server: userNotesName,
                "location[directory]": WORK,
                config: { type: "local", command: [notes, "--stdio", "--team=docs"] },
              }),
              reply("mcp.add", null),
              ...addUserDocs(),
              ...executorPrompt,
              ...addT3Mcp(),
              out("mcp.add", {
                server: userNotesName,
                "location[directory]": WORK,
                config: { type: "local", command: [notes, "--stdio", "--team=docs"] },
              }),
              reply("mcp.add", null),
              ...addUserDocs(),
              ...executorPrompt,
              removeMcp(threadMcpName),
              removeMcp(userNotesName),
              removeMcp(userDocsName),
              reply("mcp.remove", null),
              reply("mcp.remove", null),
              reply("mcp.remove", null),
            ],
            {
              version: "2.2.6",
              mcpReachable: true,
              nativeMcp: (resource, directory) =>
                Response.json(
                  resource === "config"
                    ? [nativeDocument({ "notes-a": nativeNotes(), "notes-b": nativeNotes() })]
                    : {
                        location: { directory: directory ?? WORK },
                        data: [
                          nativeMcpStatus("notes-a", "connected"),
                          nativeMcpStatus("notes-b", "connected"),
                        ],
                      },
                ),
              nativeMcpMatches: () => {
                matchCalls++;
                if (hangMatches) {
                  Deferred.doneUnsafe(hungMatch, Exit.void);
                  return new Promise<Response>(() => {});
                }
                return Response.json({ message: "Not Found" }, { status: 404 });
              },
            },
          );
          // Resume had two matching native candidates; 404 on the first short-circuited the second.
          assert.equal(matchCalls, 1);

          const terminal1 = yield* terminalOf(runtime).pipe(Effect.forkScoped);
          yield* runtime.startTurn(turnInput(thread));
          assert.equal((yield* Fiber.join(terminal1))?.status, "completed");
          // Turn 1 also short-circuited after one 404.
          assert.equal(matchCalls, 2);

          // Turn 2: a hung matches call times out after 5s per candidate and fails closed.
          hangMatches = true;
          const terminal2 = yield* terminalOf(runtime).pipe(Effect.forkScoped);
          const turn2 = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
          yield* Deferred.await(hungMatch);
          yield* TestClock.adjust("5 seconds");
          yield* TestClock.adjust("5 seconds");
          yield* Fiber.join(turn2);
          assert.equal((yield* Fiber.join(terminal2))?.status, "completed");
          assert.equal(matchCalls, 4);
        }).pipe(Effect.scoped),
    );

    it.effect("refreshes native Executor each turn and removes a deduplicated user server", () =>
      Effect.gen(function* () {
        const { command } = yield* makeExecutorFixture;
        yield* setUserExecutor(command);
        let nativeEnabled = false;
        const { runtime, thread } = yield* resumed(
          [
            ...userExecutorRules(),
            ...addT3Mcp(),
            ...listMcp(threadMcpName, "connected"),
            ...addUserExecutor(command),
            ...addUserDocs(),
            ...executorPrompt,
            // Skipped while OpenCode still holds it: denied until its removal goes through.
            ...userExecutorRules("deny"),
            ...addT3Mcp(),
            removeMcp(userExecutorName),
            reply("mcp.remove", { status: 500, body: { message: "busy" } }),
            ...addUserDocs(),
            ...executorPrompt,
            ...addT3Mcp(),
            removeMcp(userExecutorName),
            reply("mcp.remove", null),
            ...addUserDocs(),
            ...executorPrompt,
            ...userExecutorRules("allow"),
            ...addT3Mcp(),
            ...addUserExecutor(command),
            ...addUserDocs(),
            ...executorPrompt,
            // A server re-added after its removal is tracked after the ones that stayed.
            removeMcp(threadMcpName),
            removeMcp(userDocsName),
            removeMcp(userExecutorName),
            reply("mcp.remove", null),
            reply("mcp.remove", null),
            reply("mcp.remove", null),
          ],
          {
            version: "2.2.6",
            mcpReachable: true,
            nativeMcp: (resource, directory) =>
              Response.json(
                resource === "config"
                  ? [
                      nativeDocument({
                        executor: { ...nativeLocal(command), disabled: !nativeEnabled },
                      }),
                    ]
                  : {
                      location: { directory: directory ?? WORK },
                      data: [nativeMcpStatus("executor", nativeEnabled ? "connected" : "disabled")],
                    },
              ),
            nativeMcpMatches: ({ server }) =>
              Response.json({
                location: { directory: WORK },
                data: { matches: nativeEnabled && server === "executor" },
              }),
          },
        );
        for (const enabled of [false, true, true, false]) {
          nativeEnabled = enabled;
          const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
          yield* runtime.startTurn(turnInput(thread));
          assert.equal((yield* Fiber.join(terminal))?.status, "completed");
        }
      }).pipe(Effect.scoped),
    );

    it.effect("retries T3 MCP removal on resume and shutdown after unload fails", () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* sessions.set({
          environmentId: mcpEnvironmentId,
          threadId,
          providerSessionId: "mcp:opencode2-adapter",
          providerInstanceId: instanceId,
          endpoint: mcpEndpoint,
          authorizationHeader: "Bearer thread-credential",
          browserToolsAvailable: false,
        });
        yield* Effect.addFinalizer(() => sessions.clear(threadId));
        const busy = reply("mcp.remove", { status: 500, body: { message: "busy" } });
        const { runtime, thread } = yield* resumed(
          [
            ...addT3Mcp(),
            ...listMcp(threadMcpName, "connected"),
            ...executorPrompt,
            removeMcp(threadMcpName),
            busy,
            removeMcp(threadMcpName),
            busy,
            out("session.get", { sessionID: SESSION }),
            replyData("session.get", sessionInfo()),
            ...noOpenRequests,
            ...noLeftoverChildren,
            out("rpc.call", "<any>"),
            reply("rpc.call", { output: null }),
            out("job.list", { kind: "shell" }),
            reply("job.list", { data: [] }),
            out("session.get", { sessionID: SESSION }),
            replyData("session.get", sessionInfo()),
            removeMcp(threadMcpName),
            reply("mcp.remove", null),
          ],
          { version: "2.2.6", mcpReachable: true },
        );
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn(turnInput(thread));
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
        yield* runtime.unloadThread!({ providerThread: thread });
        const resume = runtime.resumeThread({
          providerThread: thread,
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: policy(),
        });
        yield* resume;
        yield* resume;
      }).pipe(Effect.scoped),
    );

    const userMcpName = (server: string) => `t3u-c26f2f1f-${server}`;
    const setUserTools = (
      servers: ReadonlyArray<string>,
      disabledSkills: ReadonlyArray<string>,
      includeGateway = false,
    ) =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const endpoint = "http://127.0.0.1:3773/mcp";
        const authorizationHeader = "Bearer thread-credential";
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment:opencode2-adapter"),
          threadId,
          providerSessionId: "mcp:opencode2-adapter",
          providerInstanceId: instanceId,
          endpoint,
          authorizationHeader,
          browserToolsAvailable: false,
          tools: {
            servers: [
              ...servers.map((name) => ({
                name,
                transport: {
                  type: "http" as const,
                  url: `https://${name}.example/mcp`,
                  headers: [],
                },
              })),
              ...(includeGateway
                ? [
                    {
                      name: "signed-in",
                      viaLocalGateway: true as const,
                      transport: {
                        type: "http" as const,
                        url: `${endpoint}/up/signed-in`,
                        headers: [
                          { name: "Authorization", value: authorizationHeader, sensitive: true },
                        ],
                      },
                    },
                  ]
                : []),
            ],
            disabledSkills,
            fingerprint: [...servers, ...disabledSkills, String(includeGateway)].join(","),
          },
        });
      });
    const userToolRules = (
      servers: ReadonlyArray<string>,
      disabledSkills: ReadonlyArray<string>,
      stale: ReadonlyArray<string> = [],
    ) =>
      out("session.update", {
        sessionID: SESSION,
        permissions: [
          ...userServerRules(
            [
              ...servers.map((name) => ({
                action: `${userMcpName(name)}_*`,
                resource: "*",
                effect: "allow",
              })),
              ...stale.map((name) => ({
                action: `${userMcpName(name)}_*`,
                resource: "*",
                effect: "deny",
              })),
            ].toSorted((left, right) => left.action.length - right.action.length),
            // Every caller here runs against a server T3 did not start.
            true,
          ),
          ...disabledSkills.map((name) => ({ action: "skill", resource: name, effect: "deny" })),
        ],
      });
    const addUserMcp = (server: string) => [
      out("mcp.add", {
        server: userMcpName(server),
        "location[directory]": WORK,
        config: { type: "remote", url: `https://${server}.example/mcp`, disabled: true },
      }),
      reply("mcp.add", null),
      ...req(
        "mcp.list",
        { "location[directory]": WORK },
        {
          location: { directory: WORK },
          data: [{ name: userMcpName(server), status: { status: "disabled" } }],
        },
      ),
      ...req("mcp.connect", { server: userMcpName(server), "location[directory]": WORK }),
    ];
    const removeUserMcp = (server: string) =>
      out("mcp.remove", { server: userMcpName(server), "location[directory]": WORK });

    it.effect("lets a restarted server reload a thread's own MCP tools before sending again", () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
        yield* setUserTools(["docs"], []);
        const readded = yield* Deferred.make<void>();
        let adds = 0;
        let prompts = 0;
        const { runtime, thread } = yield* resumed(
          [
            userToolRules(["docs"], []),
            reply("session.update", null),
            ...addUserMcp("docs"),
            promptOut,
            promptDropped,
            ...droppedTo([]),
            ...addUserMcp("docs"),
            promptOut,
            promptAccepted,
            event("session.execution.succeeded", { sessionID: SESSION }),
            removeUserMcp("docs"),
            reply("mcp.remove", null),
          ],
          {
            external: true,
            mcpReachable: false,
            onPrompt: () => void (prompts += 1),
            onMcpAdd: () => {
              if (++adds === 2) Deferred.doneUnsafe(readded, Exit.void);
            },
          },
        );
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
        yield* TestClock.adjust("250 millis");
        // On a regression the send ends first; fail on that instead of waiting out the timeout.
        yield* Effect.raceFirst(Deferred.await(readded), Fiber.join(started));
        yield* TestClock.adjust("249 millis");
        assert.equal(prompts, 1, "sent again before the reloaded tools settled");
        yield* TestClock.adjust("1 millis");
        yield* Fiber.join(started);
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
        assert.equal(prompts, 2);
        yield* runtime.unloadThread!({ providerThread: thread });
      }),
    );

    it.effect(
      "keeps gateway registrations and permissions local while adding direct servers remotely",
      () =>
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
          yield* setUserTools(["docs"], [], true);
          const runtime = yield* openCode2ReplayRuntime(
            [
              ...opening,
              out("session.get", { sessionID: SESSION }),
              replyData("session.get", sessionInfo()),
              ...noOpenRequests,
              userToolRules(["docs"], []),
              reply("session.update", null),
              ...addUserMcp("docs"),
              out("session.instructions.entry.put", {
                sessionID: SESSION,
                key: "t3-code",
                value: "<any>",
              }),
              reply("session.instructions.entry.put", null),
              out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
              promptAccepted,
              event("session.execution.succeeded", { sessionID: SESSION }),
              removeUserMcp("docs"),
              reply("mcp.remove", null),
            ],
            { external: true, mcpReachable: false },
          );
          const thread = yield* runtime.resumeThread({
            providerThread: providerThread(yield* DateTime.now),
            threadId,
            modelSelection: bigPickle,
            runtimePolicy: policy(),
          });
          const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
          const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
          yield* TestClock.adjust("250 millis");
          yield* Fiber.join(started);
          assert.equal((yield* Fiber.join(terminal))?.status, "completed");
          yield* runtime.unloadThread!({ providerThread: thread });
        }),
    );

    it.effect("removes a thread's MCP server whose add the session closing cut short", () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
        yield* setUserTools(["docs"], []);
        const adding = yield* Deferred.make<void>();
        const { runtime, thread } = yield* resumed(
          [
            userToolRules(["docs"], []),
            reply("session.update", null),
            out("mcp.add", {
              server: userMcpName("docs"),
              "location[directory]": WORK,
              config: { type: "remote", url: "https://docs.example/mcp", disabled: true },
            }),
            reply("mcp.add", null),
            removeUserMcp("docs"),
            reply("mcp.remove", null),
          ],
          {
            external: true,
            beforeResponse: (path) =>
              path.endsWith(userMcpName("docs"))
                ? Deferred.succeed(adding, undefined).pipe(
                    Effect.flatMap((first) => (first ? Effect.never : Effect.void)),
                  )
                : Effect.void,
          },
        );
        yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
        yield* Deferred.await(adding);
      }),
    );

    it.effect("registers a long thread id's MCP server under a name OpenCode accepts", () =>
      Effect.gen(function* () {
        const child = ThreadId.make(
          "thread:delegated-task:command%3Amcp%3A48bef2bf-6d0e-4f7a-9c3b-2e5d8a1f7c40%3Adelegate-task%3Asubproject-b-round1",
        );
        const server = "t3-code-aa73fa1e03099934";
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment:opencode2-adapter"),
          threadId: child,
          providerSessionId: "mcp:opencode2-adapter",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer thread-credential",
          browserToolsAvailable: false,
        });
        yield* Effect.addFinalizer(() => mcpSessions.clear(child));
        const runtime = yield* openCode2ReplayRuntimeWithInstructions([
          ...opening,
          out("session.get", { sessionID: SESSION }),
          replyData(
            "session.get",
            sessionInfo({
              permissions: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "t3-code-*", resource: "*", effect: "deny" },
                { action: `${server}_*`, resource: "*", effect: "allow" },
                { action: "t3u-*", resource: "*", effect: "deny" },
                browserRule,
                ...automationRules,
                ...opencodeApiRules,
              ],
            }),
          ),
          ...noOpenRequests,
          ...noLeftoverChildren,
          out("mcp.add", {
            server,
            "location[directory]": WORK,
            config: {
              type: "remote",
              url: "http://127.0.0.1:3773/mcp",
              headers: { Authorization: "Bearer thread-credential" },
              oauth: false,
            },
          }),
          reply("mcp.add", null),
          ...listMcp(server, "connected"),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.succeeded", { sessionID: SESSION }),
          out("mcp.remove", { server, "location[directory]": WORK }),
          reply("mcp.remove", null),
        ]);
        const thread = yield* runtime.resumeThread({
          providerThread: { ...providerThread(yield* DateTime.now), appThreadId: child },
          threadId: child,
          modelSelection: bigPickle,
          runtimePolicy: policy(),
        });
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const started = yield* runtime
          .startTurn({ ...turnInput(thread), threadId: child })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(started);
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
        yield* runtime.unloadThread!({ providerThread: thread });
      }),
    );

    const continued = (after: ReadonlyArray<ProviderReplayEntry>, external?: string) =>
      Effect.gen(function* () {
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const offered = yield* Deferred.make<void>();
        const { runtime, thread } = yield* resumed([
          ...backgroundLaunch(CHILD),
          event("session.execution.succeeded", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: CHILD }),
          ...(external === undefined
            ? []
            : [
                event("session.inbox.enqueued", {
                  inboxID: external,
                  sessionID: SESSION,
                  item: { type: "user", payload: { text: "qwe!", files: [] }, delivery: "steer" },
                }),
              ]),
          event("session.inbox.enqueued", {
            inboxID: "msg_report",
            sessionID: SESSION,
            item: {
              type: "synthetic",
              payload: {
                text: CONTINUED_REPORT,
                description: "Sleep",
                metadata: {
                  source: "subagent",
                  childID: CHILD,
                  agent: "General",
                  state: "completed",
                },
              },
              delivery: "steer",
            },
          }),
          event("session.execution.started", { sessionID: SESSION }),
          ...(external === undefined
            ? []
            : [event("session.inbox.delivered", { sessionID: SESSION, inboxID: external })]),
          event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report" }),
          event("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_followup",
            ordinal: 0,
            text: "CHILD_OK",
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
          ...after,
        ]).pipe(
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (request) =>
              Effect.sync(() => void offers.push(request)).pipe(
                Effect.andThen(Deferred.succeed(offered, undefined)),
                Effect.asVoid,
              ),
            take: Effect.never,
          }),
        );
        const turns: Array<OrchestrationV2ProviderTurn> = [];
        const bothEnded = yield* Deferred.make<void>();
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (
                event.type === "provider_turn.updated" &&
                event.providerTurn.status !== "running"
              ) {
                turns.push(event.providerTurn);
                if (turns.length === 2) yield* Deferred.succeed(bothEnded, undefined);
              }
            }),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(withLineage(thread));
        yield* Deferred.await(offered);
        yield* runtime.startTurn(continuationTurn(thread, offers[0]!));
        yield* Deferred.await(bothEnded);
        const [first, second] = turns;
        return { runtime, thread, first: first!, second: second! };
      });
    const CONTINUED_PROMPT = `msg_t3_turn_${SESSION}:attempt:attempt:opencode2-adapter`;
    const CONTINUED_REPORT = `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`;

    it.effect("forks before a continuation's report, so the fork leaves out its answer", () =>
      Effect.gen(function* () {
        const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
        const { runtime, thread, first, second } = yield* continued([
          ...messageGet("msg_report", { text: CONTINUED_REPORT, type: "synthetic" }),
          out("session.fork", { sessionID: SESSION, before: "msg_report" }),
          replyData("session.fork", sessionInfo({ id: FORK })),
          out("session.update", { sessionID: FORK, permissions: "<any>" }),
          reply("session.update", null),
        ]);
        const forked = yield* runtime.forkThread({
          sourceProviderThread: thread,
          targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
          providerTurnId: first.id,
          sourceProviderTurns: [first, second],
        });
        assert.equal(forked.nativeThreadRef?.nativeId, FORK);
      }),
    );

    it.effect(
      "reverts OpenCode at another client's prompt queued before a continuation's report",
      () =>
        Effect.gen(function* () {
          const { runtime, thread, first, second } = yield* continued(
            [
              ...messageGet("msg_external"),
              out("session.revert.stage", {
                sessionID: SESSION,
                messageID: "msg_external",
                files: false,
              }),
              replyData("session.revert.stage", { messageID: "msg_external", files: [] }),
              out("session.revert.commit", { sessionID: SESSION }),
              reply("session.revert.commit", null),
              ...newestUserMessage(CONTINUED_PROMPT),
            ],
            "msg_external",
          );
          yield* runtime.rollbackThread({
            providerThread: thread,
            target: {
              type: "provider_turn",
              checkpointId: CheckpointId.make("checkpoint:first"),
              appRunOrdinal: 1,
              providerTurn: first,
            },
            providerThreadTurns: [first, second],
          });
        }),
    );

    it.effect("keeps a subagent a stopped background reply started off the next turn", () =>
      Effect.gen(function* () {
        const CHILD_B = "ses_f1485c529ffeBBBBBBBBBBBBBB";
        const SPAWNED = "ses_f1485c529ffeDDDDDDDDDDDDDD";
        const NESTED = "ses_f1485c529ffeNNNNNNNNNNNNNN";
        const toolB = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-b" };
        const spawn = { sessionID: SESSION, assistantMessageID: "msg_reply", id: "call-spawn" };
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const gate = makeProviderReplayGate(["settled"]);
        const { runtime, thread } = yield* resumed(
          [
            ...backgroundLaunch(CHILD),
            event("session.tool.input.started", { ...toolB, name: "subagent" }),
            event("session.tool.called", {
              ...toolB,
              name: "subagent",
              input: { description: "Sleep", prompt: "sleep", background: true },
              executed: false,
            }),
            event("session.created", { ...childCreated(CHILD_B), sessionID: CHILD_B }),
            ...instructionsPut(CHILD_B),
            event("session.tool.progress", {
              ...toolB,
              metadata: { sessionID: CHILD_B, status: "running" },
            }),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.execution.started", { sessionID: CHILD_B }),
            event("session.execution.succeeded", { sessionID: CHILD }),
            event("session.inbox.enqueued", {
              inboxID: "msg_report",
              sessionID: SESSION,
              item: {
                type: "synthetic",
                payload: {
                  text: `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`,
                  description: "Sleep",
                  metadata: {
                    source: "subagent",
                    childID: CHILD,
                    agent: "General",
                    state: "completed",
                  },
                },
                delivery: "steer",
              },
            }),
            event("session.execution.started", { sessionID: SESSION }),
            event("session.tool.input.started", { ...spawn, name: "subagent" }),
            event("session.tool.called", {
              ...spawn,
              name: "subagent",
              input: { description: "Sleep", prompt: "sleep", background: true },
              executed: false,
            }),
            event("session.created", { ...childCreated(SPAWNED), sessionID: SPAWNED }),
            ...instructionsPut(SPAWNED),
            event("session.tool.progress", {
              ...spawn,
              metadata: { sessionID: SPAWNED, status: "running" },
            }),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.text.ended", {
              sessionID: CHILD_B,
              assistantMessageID: "msg_child_b",
              ordinal: 0,
              text: "B_WORKING",
            }),
            out("session.interrupt", { sessionID: CHILD_B }),
            reply("session.interrupt", { interrupted: true }),
            event("session.execution.interrupted", { sessionID: CHILD_B }),
            out("session.interrupt", { sessionID: SPAWNED }),
            reply("session.interrupt", {
              status: 500,
              body: { _tag: "UnknownError", message: "interrupt failed" },
            }),
            out("session.interrupt", { sessionID: SESSION }),
            reply("session.interrupt", { interrupted: false }),
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            promptAccepted,
            event("session.execution.started", { sessionID: SESSION }),
            event("permission.asked", { ...shellAsk.data, id: "per_spawned", sessionID: SPAWNED }),
            out("permission.reply", {
              sessionID: SPAWNED,
              requestID: "per_spawned",
              decision: "reject",
            }),
            reply("permission.reply", null),
            event("session.created", {
              ...childCreated(NESTED),
              sessionID: NESTED,
              parentID: SPAWNED,
            }),
            event("permission.asked", { ...shellAsk.data, id: "per_nested", sessionID: NESTED }),
            out("permission.reply", {
              sessionID: NESTED,
              requestID: "per_nested",
              decision: "reject",
            }),
            reply("permission.reply", null),
            event("session.text.ended", {
              sessionID: SESSION,
              assistantMessageID: "msg_unrelated",
              ordinal: 0,
              text: "UNRELATED",
            }),
            event("session.execution.succeeded", { sessionID: SESSION }),
            out("session.interrupt", { sessionID: SPAWNED }),
            reply("session.interrupt", { interrupted: true }),
            out("session.interrupt", { sessionID: NESTED }),
            reply("session.interrupt", { interrupted: true }),
            out("session.interrupt", { sessionID: SESSION }),
            reply("session.interrupt", { interrupted: false }),
            event("session.execution.interrupted", { sessionID: SPAWNED }),
            event("session.inbox.enqueued", {
              inboxID: "msg_report_spawned",
              sessionID: SESSION,
              item: {
                type: "synthetic",
                payload: {
                  text: `<subagent sessionID="${SPAWNED}" state="cancelled" description="Sleep">\n</subagent>`,
                  description: "Sleep",
                  metadata: {
                    source: "subagent",
                    childID: SPAWNED,
                    agent: "General",
                    state: "cancelled",
                  },
                },
                delivery: "steer",
              },
            }),
            event("session.execution.started", { sessionID: SESSION }),
            out("session.interrupt", { sessionID: SESSION }),
            reply("session.interrupt", { interrupted: true }),
            out("session.interrupt", { sessionID: SESSION }),
            reply("session.interrupt", { interrupted: false }),
            event("session.execution.interrupted", { sessionID: SESSION }, "settled"),
          ],
          { replayGate: gate },
        ).pipe(
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (request) => Effect.sync(() => void offers.push(request)),
            take: Effect.never,
          }),
        );
        const collected: Array<ProviderAdapter.ProviderAdapterEvent> = [];
        const replyEnded = yield* Deferred.make<void>();
        const bothEnded = yield* Deferred.make<void>();
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              collected.push(event);
              if (
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message"
              ) {
                if (event.turnItem.text === "B_WORKING")
                  yield* Deferred.succeed(replyEnded, undefined);
              }
              if (collected.filter((entry) => entry.type === "turn.terminal").length === 2) {
                yield* Deferred.succeed(bothEnded, undefined);
              }
            }),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(withLineage(thread));
        yield* Deferred.await(replyEnded);
        assert.lengthOf(offers, 1);
        yield* runtime.interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
          requestRuntimeRestart: true,
        });
        yield* runtime.startTurn({
          ...secondTurn(thread),
          appThread: withLineage(thread).appThread,
        });
        yield* Deferred.await(bothEnded);
        for (let stops = 0; stops < 2; stops++) {
          yield* runtime.interruptTurn({
            providerThread: thread,
            providerTurnId: yield* providerTurnId,
            requestRuntimeRestart: true,
          });
        }
        yield* Effect.promise(() => gate.waitForReached("settled"));
        gate.release("settled");
        assert.lengthOf(offers, 1);
        assert.deepEqual(
          collected.flatMap((event) =>
            event.type === "runtime_request.updated"
              ? [
                  `${event.runtimeRequest.nativeRequestRef?.nativeId}:${event.runtimeRequest.status}`,
                ]
              : [],
          ),
          [],
        );
      }),
    );

    // regression: #14752 continuations replayed background replies that were not theirs
    it.effect("ends a continuation while a skipped reply's subagent does not answer its Stop", () =>
      Effect.gen(function* () {
        const CHILD_B = "ses_f1485c529ffeBBBBBBBBBBBBBB";
        const SPAWNED = "ses_f1485c529ffeDDDDDDDDDDDDDD";
        const toolB = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-b" };
        const spawn = { sessionID: SESSION, assistantMessageID: "msg_reply_a", id: "call-spawn" };
        const report = (inboxID: string, child: string) =>
          event("session.inbox.enqueued", {
            inboxID,
            sessionID: SESSION,
            item: {
              type: "synthetic",
              payload: {
                text: `<subagent sessionID="${child}" state="completed" description="Sleep">\nOK\n</subagent>`,
                description: "Sleep",
                metadata: {
                  source: "subagent",
                  childID: child,
                  agent: "General",
                  state: "completed",
                },
              },
              delivery: "steer",
            },
          });
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const bothOffered = yield* Deferred.make<void>();
        const { runtime, thread } = yield* resumed([
          ...backgroundLaunch(CHILD),
          event("session.tool.input.started", { ...toolB, name: "subagent" }),
          event("session.tool.called", {
            ...toolB,
            name: "subagent",
            input: { description: "Sleep", prompt: "sleep", background: true },
            executed: false,
          }),
          event("session.created", { ...childCreated(CHILD_B), sessionID: CHILD_B }),
          ...instructionsPut(CHILD_B),
          event("session.tool.progress", {
            ...toolB,
            metadata: { sessionID: CHILD_B, status: "running" },
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: CHILD }),
          report("msg_report_a", CHILD),
          event("session.execution.started", { sessionID: SESSION }),
          event("session.tool.input.started", { ...spawn, name: "subagent" }),
          event("session.tool.called", {
            ...spawn,
            name: "subagent",
            input: { description: "Sleep", prompt: "sleep", background: true },
            executed: false,
          }),
          event("session.created", { ...childCreated(SPAWNED), sessionID: SPAWNED }),
          ...instructionsPut(SPAWNED),
          event("session.execution.succeeded", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: CHILD_B }),
          report("msg_report_b", CHILD_B),
          event("session.execution.started", { sessionID: SESSION }),
          event("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_reply_b",
            ordinal: 0,
            text: "REPLY_B",
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
          out("session.interrupt", { sessionID: SPAWNED }),
          reply("session.interrupt", "<hang>"),
        ]).pipe(
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (request) =>
              Effect.suspend(() =>
                offers.push(request) === 2
                  ? Deferred.succeed(bothOffered, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            take: Effect.never,
          }),
        );
        const ended = yield* terminals(runtime, 2);
        yield* runtime.startTurn(withLineage(thread));
        yield* Deferred.await(bothOffered);
        yield* runtime.startTurn(continuationTurn(thread, offers[1]!, "wake-b"));
        assert.deepEqual(
          [...(yield* Fiber.join(ended))].map((terminal) => terminal.status),
          ["completed", "completed"],
        );
      }),
    );

    it.effect(
      "reverts a report's continuation at its report after a Stop dropped another client's prompt",
      () =>
        Effect.gen(function* () {
          const kept = `msg_t3_turn_${SESSION}:attempt:opencode2-adapter`;
          const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
          const reportOffered = yield* Deferred.make<void>();
          const { runtime, thread } = yield* resumed([
            event("session.inbox.enqueued", {
              inboxID: "msg_stale",
              sessionID: SESSION,
              item: { type: "user", payload: { text: "qwe!", files: [] }, delivery: "steer" },
            }),
            event("session.execution.started", { sessionID: SESSION }),
            event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_stale" }),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.model.selected", {
              sessionID: SESSION,
              model: { id: "buffered", providerID: "opencode" },
            }),
            out("session.interrupt", { sessionID: SESSION }),
            reply("session.interrupt", { interrupted: false }),
            out("session.switchModel", { sessionID: SESSION, model: "<any>" }),
            reply("session.switchModel", null),
            ...backgroundLaunch(CHILD),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.execution.succeeded", { sessionID: CHILD }),
            event("session.inbox.enqueued", {
              inboxID: "msg_report",
              sessionID: SESSION,
              item: {
                type: "synthetic",
                payload: {
                  text: CONTINUED_REPORT,
                  description: "Sleep",
                  metadata: {
                    source: "subagent",
                    childID: CHILD,
                    agent: "General",
                    state: "completed",
                  },
                },
                delivery: "steer",
              },
            }),
            event("session.execution.started", { sessionID: SESSION }),
            event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report" }),
            event("session.execution.succeeded", { sessionID: SESSION }),
            ...messageGet("msg_report", { text: CONTINUED_REPORT, type: "synthetic" }),
            out("session.revert.stage", {
              sessionID: SESSION,
              messageID: "msg_report",
              files: false,
            }),
            replyData("session.revert.stage", { messageID: "msg_report", files: [] }),
            out("session.revert.commit", { sessionID: SESSION }),
            reply("session.revert.commit", null),
            ...newestUserMessage(kept),
          ]).pipe(
            Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
              offer: (request) =>
                Effect.sync(() => void offers.push(request)).pipe(
                  Effect.andThen(() =>
                    offers.length === 2 ? Deferred.succeed(reportOffered, undefined) : Effect.void,
                  ),
                  Effect.asVoid,
                ),
              take: Effect.never,
            }),
          );
          const turns: Array<OrchestrationV2ProviderTurn> = [];
          const buffered = yield* Deferred.make<void>();
          const bothEnded = yield* Deferred.make<void>();
          yield* runtime.events.pipe(
            Stream.tap((event) =>
              Effect.gen(function* () {
                if (
                  event.type === "provider_thread.updated" &&
                  event.providerThread.nativeMetadata?.modelSelection?.model === "opencode/buffered"
                ) {
                  yield* Deferred.succeed(buffered, undefined);
                }
                if (
                  event.type === "provider_turn.updated" &&
                  event.providerTurn.status !== "running"
                ) {
                  turns.push(event.providerTurn);
                  if (turns.length === 2) yield* Deferred.succeed(bothEnded, undefined);
                }
              }),
            ),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Deferred.await(buffered);
          yield* runtime.interruptTurn({
            providerThread: thread,
            providerTurnId: yield* providerTurnId,
            requestRuntimeRestart: true,
          });
          yield* runtime.startTurn(withLineage(thread));
          yield* Deferred.await(reportOffered);
          yield* runtime.startTurn(continuationTurn(thread, offers[1]!));
          yield* Deferred.await(bothEnded);
          const [first, continuation] = turns;
          yield* runtime.rollbackThread({
            providerThread: thread,
            target: {
              type: "provider_turn",
              checkpointId: CheckpointId.make("checkpoint:first"),
              appRunOrdinal: 1,
              providerTurn: first!,
            },
            providerThreadTurns: [first!, continuation!],
          });
        }),
    );

    it.effect(
      "reverts a report's continuation at its report after a reconnect lost another client's prompt start",
      () =>
        Effect.gen(function* () {
          const kept = `msg_t3_turn_${SESSION}:attempt:opencode2-adapter`;
          const offered =
            yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
          const { runtime, thread } = yield* resumed([
            event("session.inbox.enqueued", {
              inboxID: "msg_stale",
              sessionID: SESSION,
              item: { type: "user", payload: { text: "qwe!", files: [] }, delivery: "steer" },
            }),
            { type: "runtime_exit", status: "success" } as const,
            out("event.subscribe"),
            event("session.model.selected", {
              sessionID: SESSION,
              model: { id: "buffered", providerID: "opencode" },
            }),
            out("session.get", { sessionID: SESSION }),
            replyData("session.get", sessionInfo()),
            out("session.switchModel", { sessionID: SESSION, model: "<any>" }),
            reply("session.switchModel", null),
            ...backgroundLaunch(CHILD),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.execution.succeeded", { sessionID: CHILD }),
            event("session.inbox.enqueued", {
              inboxID: "msg_report",
              sessionID: SESSION,
              item: {
                type: "synthetic",
                payload: {
                  text: CONTINUED_REPORT,
                  description: "Sleep",
                  metadata: {
                    source: "subagent",
                    childID: CHILD,
                    agent: "General",
                    state: "completed",
                  },
                },
                delivery: "steer",
              },
            }),
            event("session.execution.started", { sessionID: SESSION }),
            event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report" }),
            event("session.execution.succeeded", { sessionID: SESSION }),
            ...messageGet("msg_report", { text: CONTINUED_REPORT, type: "synthetic" }),
            out("session.revert.stage", {
              sessionID: SESSION,
              messageID: "msg_report",
              files: false,
            }),
            replyData("session.revert.stage", { messageID: "msg_report", files: [] }),
            out("session.revert.commit", { sessionID: SESSION }),
            reply("session.revert.commit", null),
            ...newestUserMessage(kept),
          ]).pipe(
            Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
              offer: (request) => Deferred.succeed(offered, request).pipe(Effect.asVoid),
              take: Effect.never,
            }),
          );
          const turns: Array<OrchestrationV2ProviderTurn> = [];
          const reconnected = yield* Deferred.make<void>();
          const bothEnded = yield* Deferred.make<void>();
          yield* runtime.events.pipe(
            Stream.tap((event) =>
              Effect.gen(function* () {
                if (
                  event.type === "provider_thread.updated" &&
                  event.providerThread.nativeMetadata?.modelSelection?.model === "opencode/buffered"
                ) {
                  yield* Deferred.succeed(reconnected, undefined);
                }
                if (
                  event.type === "provider_turn.updated" &&
                  event.providerTurn.status !== "running"
                ) {
                  turns.push(event.providerTurn);
                  if (turns.length === 2) yield* Deferred.succeed(bothEnded, undefined);
                }
              }),
            ),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Deferred.await(reconnected);
          yield* runtime.startTurn(withLineage(thread));
          yield* runtime.startTurn(continuationTurn(thread, yield* Deferred.await(offered)));
          yield* Deferred.await(bothEnded);
          const [first, continuation] = turns;
          yield* runtime.rollbackThread({
            providerThread: thread,
            target: {
              type: "provider_turn",
              checkpointId: CheckpointId.make("checkpoint:first"),
              appRunOrdinal: 1,
              providerTurn: first!,
            },
            providerThreadTurns: [first!, continuation!],
          });
        }),
    );

    it.effect.each([false, true])(
      "retains the completed reply when a pending steer starts another execution (reconnect: %s)",
      (reconnect) =>
        Effect.gen(function* () {
          const gate = makeProviderReplayGate(["finish"]);
          const backfilled = yield* Deferred.make<void>();
          let sawSteerTool = false;
          const steerId = `msg_t3_steer_${SESSION}:message:opencode2-adapter:steer`;
          const tool = toolOf(SESSION, "call-steered");
          const steer = {
            id: steerId,
            sessionID: SESSION,
            time: { created: 2 },
            type: "user",
            payload: { text: "Check one more thing" },
            delivery: "steer",
          };
          const { runtime, thread } = yield* resumed(
            [
              out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
              promptAccepted,
              event("session.execution.started", { sessionID: SESSION }),
              out("session.prompt", { sessionID: SESSION, id: steerId, delivery: "steer" }),
              replyData("session.prompt", steer),
              event("session.text.ended", {
                sessionID: SESSION,
                assistantMessageID: "msg_original",
                ordinal: 0,
                text: "Original answer",
              }),
              event("session.execution.succeeded", { sessionID: SESSION }),
              out("session.inbox.list", { sessionID: SESSION }),
              replyData("session.inbox.list", [steer]),
              event("session.execution.started", { sessionID: SESSION }),
              event("session.inbox.delivered", { sessionID: SESSION, inboxID: steerId }),
              event("session.tool.input.started", { ...tool, name: "read" }),
              event("session.tool.called", { ...tool, name: "read", input: {}, executed: true }),
              event("session.tool.success", {
                ...tool,
                content: [{ type: "text", text: "More context" }],
                executed: true,
              }),
              ...(reconnect
                ? [
                    ...reconnected(
                      { [SESSION]: { type: "running" } },
                      undefined,
                      {
                        id: "msg_original",
                        time: { created: 2, streamed: 3 },
                        content: [{ type: "text", text: "Original answer" }],
                      },
                      steerId,
                    ),
                    ...openRequests([]),
                  ]
                : []),
              event(
                "session.text.ended",
                {
                  sessionID: SESSION,
                  assistantMessageID: "msg_steered",
                  ordinal: 0,
                  text: "Steer answer",
                },
                "finish",
              ),
              event("session.execution.succeeded", { sessionID: SESSION }),
            ],
            { replayGate: gate },
          );
          const events = yield* runtime.events.pipe(
            Stream.tap((ev) => {
              if (ev.type !== "turn_item.updated") return Effect.void;
              const item = ev.turnItem;
              if (item.nativeItemRef?.nativeId === "call-steered") sawSteerTool = true;
              return sawSteerTool &&
                item.type === "assistant_message" &&
                item.text === "Original answer"
                ? Deferred.succeed(backfilled, undefined)
                : Effect.void;
            }),
            Stream.takeUntil((ev) => ev.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          const input = turnInput(thread);
          yield* runtime.startTurn(input);
          yield* runtime.steerTurn({
            threadId,
            runId: input.runId,
            providerThread: thread,
            providerTurnId: yield* providerTurnId,
            message: {
              ...input.message,
              messageId: MessageId.make("message:opencode2-adapter:steer"),
              text: "Check one more thing",
            },
          });
          if (reconnect) yield* Deferred.await(backfilled);
          gate.release("finish");
          const collected = yield* Fiber.join(events);
          const items = collected.flatMap((ev) =>
            ev.type === "turn_item.updated" ? [ev.turnItem] : [],
          );
          const replies = items.filter((item) => item.type === "assistant_message");
          if (reconnect) {
            const toolIndex = items.findIndex(
              (item) => item.nativeItemRef?.nativeId === "call-steered",
            );
            assert.isAbove(
              items.findLastIndex(
                (item) => item.type === "assistant_message" && item.text === "Original answer",
              ),
              toolIndex,
              "reconnect must backfill the original reply after the steer tool",
            );
          }
          assert.deepInclude(
            replies.findLast((reply) => reply.text === "Original answer"),
            {
              phase: "final_answer",
              status: "completed",
            },
          );
          assert.deepInclude(replies.at(-1), { text: "Steer answer", status: "completed" });
          assert.isTrue(items.some((item) => item.nativeItemRef?.nativeId === "call-steered"));
          assert.deepInclude(collected.at(-1), { type: "turn.terminal", status: "completed" });
        }),
    );
  });

  const providerTurnId = Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    return ids.derive.providerTurn({
      driver: OPENCODE_PROVIDER,
      nativeTurnId: `${SESSION}:attempt:attempt:opencode2-adapter`,
    });
  }).pipe(Effect.provide(IdAllocator.layer));
}
