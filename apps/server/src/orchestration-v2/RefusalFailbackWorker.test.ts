import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestMessageId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { describe, expect, it } from "vite-plus/test";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { providerFailureFromResult } from "./Adapters/ClaudeAdapter.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type { ProjectionRecords } from "./ProjectionStore.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RefusalFailbackWorker from "./RefusalFailbackWorker.ts";
import {
  REFUSAL_FAILBACK_ID_PREFIX,
  formatRefusalFailbackRationale,
  refusalFailbackDecision,
} from "./RefusalFailbackWorker.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  REFUSAL_FAILBACK_MAX_AGE_MS,
  refusalFailbackDispatchIssue,
} from "./refusalFailbackDetector.ts";

type Projection = ProjectionRecords<"runs" | "nodes" | "turnItems" | "runtimeRequests">;

const claudeDriver = ProviderDriverKind.make("claudeAgent");
const codexDriver = ProviderDriverKind.make("codex");
const openCodeDriver = ProviderDriverKind.make("opencode");
const cursorDriver = ProviderDriverKind.make("cursor");
const antigravityDriver = ProviderDriverKind.make("antigravity");

const claudeInstance = ProviderInstanceId.make("claudeAgent");
const claudeBackupInstance = ProviderInstanceId.make("claude_backup");
const codexInstance = ProviderInstanceId.make("codex");
const codexPeerInstance = ProviderInstanceId.make("codex_peer");
const openCodeInstance = ProviderInstanceId.make("opencode");
const shuvcodeOpenCodeInstance = ProviderInstanceId.make("opencode_shuvcode");
const customLocalInstance = ProviderInstanceId.make("local_custom");
const customLocalDriver = ProviderDriverKind.make("customLocal");
const cursorInstance = ProviderInstanceId.make("cursor");
const antigravityInstance = ProviderInstanceId.make("antigravity");

const projectId = ProjectId.make("project:failback");
const threadId = ThreadId.make("thread:failback");
const runId = RunId.make("run:refused");
const rootNodeId = NodeId.make("node:refused");
const childApprovalNodeId = NodeId.make("node:refused:approval:1");
const olderRunId = RunId.make("run:older");
const olderApprovalNodeId = NodeId.make("node:older:approval:1");
const userMessageId = MessageId.make("message:user-1");
const enabledAtIso = "2026-12-11T00:00:00.000Z";
const at = DateTime.makeUnsafe("2026-12-11T00:05:00.000Z");
const beforeEnabledAt = DateTime.makeUnsafe("2026-12-10T23:59:00.000Z");
const nowMs = DateTime.toEpochMillis(at);

const sourceSelection: ModelSelection = { instanceId: claudeInstance, model: "claude-opus-5-5" };
const targetSelection: ModelSelection = { instanceId: codexInstance, model: "gpt-6-astra" };

const claudeSafetyFailure = providerFailureFromResult(
  {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: [
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Output blocked by content filtering policy"}}',
    ],
    num_turns: 1,
    duration_ms: 100,
    duration_api_ms: 90,
    total_cost_usd: 0,
    session_id: "sess-1",
    uuid: "uuid-1",
    usage: {},
    modelUsage: {},
    permission_denials: [],
  } as never,
  at,
)!;

const attachment = {
  type: "image" as const,
  id: ChatAttachmentId.make("thread-failback-att-1"),
  name: "diagram.png",
  mimeType: "image/png",
  sizeBytes: 128,
};

const baseUserMessage: OrchestrationV2ConversationMessage = {
  id: userMessageId,
  threadId,
  runId,
  nodeId: rootNodeId,
  role: "user",
  text: "Explain how memory protection works in this kernel module.",
  attachments: [attachment],
  streaming: false,
  createdBy: "user",
  creationSource: "web",
  createdAt: at,
  updatedAt: at,
};

const baseRun = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId: claudeInstance,
  modelSelection: sourceSelection,
  userMessageId,
  rootNodeId,
  status: "failed",
  startedAt: at,
  completedAt: at,
};

const baseFailureItem = {
  type: "error",
  id: "turn-item:failure",
  runId,
  nodeId: rootNodeId,
  status: "failed",
  ordinal: 2,
  updatedAt: at,
  failure: claudeSafetyFailure,
};

const makeProvider = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  models: ReadonlyArray<
    | string
    | {
        readonly slug: string;
        readonly isCustom?: boolean;
        readonly aliases?: ReadonlyArray<string>;
      }
  >,
  overrides?: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: enabledAtIso,
  models: models.map((entry) =>
    typeof entry === "string"
      ? { slug: entry, name: entry, isCustom: false, capabilities: null }
      : {
          slug: entry.slug,
          name: entry.slug,
          ...(entry.aliases === undefined ? {} : { aliases: entry.aliases }),
          isCustom: entry.isCustom ?? false,
          capabilities: null,
        },
  ),
  slashCommands: [],
  skills: [],
  ...overrides,
});

const baseProviders: ReadonlyArray<ServerProvider> = [
  makeProvider(claudeInstance, claudeDriver, [
    { slug: "claude-opus-5-5", aliases: ["opus"] },
    "claude-sonnet-5-5",
  ]),
  makeProvider(claudeBackupInstance, claudeDriver, ["claude-opus-5-5", "claude-sonnet-5-5"]),
  makeProvider(codexInstance, codexDriver, [
    { slug: "gpt-6-astra", aliases: ["codex-latest"] },
    "gpt-5-codex",
  ]),
  makeProvider(codexPeerInstance, codexDriver, ["gpt-6-astra"]),
  makeProvider(openCodeInstance, openCodeDriver, [
    "anthropic/claude-sonnet-5-5",
    "openai/gpt-5",
    "openrouter/auto",
    "opencode/big-pickle",
    "uni/medium-gpt",
    "uni/gpt-5",
  ]),
  makeProvider(shuvcodeOpenCodeInstance, openCodeDriver, [
    "deepseek/deepseek-v4",
    "morph/morph-v3-fast",
  ]),
  makeProvider(customLocalInstance, customLocalDriver, ["llama-4-local"]),
  makeProvider(cursorInstance, cursorDriver, [
    "auto",
    "claude-opus-4-8",
    "openai/gpt-5",
    { slug: "gpt-5-my-local-alias", isCustom: true },
  ]),
  makeProvider(antigravityInstance, antigravityDriver, [
    { slug: "claude-opus-4-6", aliases: ["antigravity-default"] },
    "gemini-3-pro",
  ]),
];

const baseSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  refusalFailback: {
    enabled: true,
    target: targetSelection,
    enabledAt: enabledAtIso,
  },
  providerInstances: {
    [claudeInstance]: { driver: claudeDriver, enabled: true },
    [claudeBackupInstance]: { driver: claudeDriver, enabled: true },
    [codexInstance]: { driver: codexDriver, enabled: true },
    [codexPeerInstance]: { driver: codexDriver, enabled: true },
    [openCodeInstance]: { driver: openCodeDriver, enabled: true },
    [shuvcodeOpenCodeInstance]: { driver: openCodeDriver, enabled: true },
    [customLocalInstance]: { driver: customLocalDriver, enabled: true },
    [cursorInstance]: { driver: cursorDriver, enabled: true },
    [antigravityInstance]: { driver: antigravityDriver, enabled: true },
  },
} as typeof DEFAULT_SERVER_SETTINGS;

function makeProjection(overrides?: {
  readonly thread?: object;
  readonly run?: object;
  readonly extraRuns?: ReadonlyArray<object>;
  readonly extraNodes?: ReadonlyArray<object>;
  readonly failure?: object;
  readonly extraTurnItems?: ReadonlyArray<object>;
  readonly runtimeRequests?: ReadonlyArray<object>;
}): Projection {
  return {
    thread: {
      id: threadId,
      projectId,
      providerInstanceId: claudeInstance,
      modelSelection: sourceSelection,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      lineage: { relationshipToParent: "root" },
      delegatedFrom: null,
      ...overrides?.thread,
    },
    runs: [{ ...baseRun, ...overrides?.run }, ...(overrides?.extraRuns ?? [])],
    nodes: [{ id: rootNodeId, runId, rootNodeId, kind: "turn" }, ...(overrides?.extraNodes ?? [])],
    turnItems: [
      { ...baseFailureItem, ...overrides?.failure },
      ...(overrides?.extraTurnItems ?? []),
    ],
    runtimeRequests: overrides?.runtimeRequests ?? [],
  } as unknown as Projection;
}

function decide(overrides?: {
  readonly projection?: Parameters<typeof makeProjection>[0];
  readonly userMessage?: OrchestrationV2ConversationMessage | undefined;
  readonly hasUserMessageOverride?: boolean;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly settings?: typeof DEFAULT_SERVER_SETTINGS;
  readonly now?: number;
}) {
  return refusalFailbackDecision({
    projection: makeProjection(overrides?.projection),
    runId,
    userMessage: overrides?.hasUserMessageOverride ? overrides.userMessage : baseUserMessage,
    providers: overrides?.providers ?? baseProviders,
    settings: overrides?.settings ?? baseSettings,
    now: overrides?.now ?? nowMs,
  });
}

describe("refusalFailbackDecision", () => {
  it("dispatches one deterministic message.dispatch preserving user text and attachments with honest server provenance", () => {
    const decision = decide({
      projection: {
        extraTurnItems: [
          {
            type: "user_message",
            id: "item:u1",
            runId,
            nodeId: rootNodeId,
            messageId: userMessageId,
          },
          { type: "reasoning", id: "item:r1", runId, nodeId: rootNodeId },
          { type: "file_search", id: "item:fs1", runId, nodeId: rootNodeId },
        ],
      },
    });
    expect(decision.kind).toBe("dispatch");
    if (decision.kind !== "dispatch") return;

    const expectedId = `${REFUSAL_FAILBACK_ID_PREFIX}${runId}`;
    const expectedRationale = formatRefusalFailbackRationale(claudeInstance, sourceSelection.model);
    expect(expectedRationale).toBe(
      "failback after safety refusal from claudeAgent · claude-opus-5-5",
    );
    expect(decision.command).toEqual({
      type: "message.dispatch",
      commandId: CommandId.make(expectedId),
      messageId: MessageId.make(expectedId),
      threadId,
      failoverChainId: runId,
      refusalFailbackOfRunId: runId,
      modelSelection: targetSelection,
      modelSelectionExplicit: true,
      modelRouting: {
        alias: null,
        rationale: expectedRationale,
        at,
      },
      text: baseUserMessage.text,
      attachments: baseUserMessage.attachments,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "server",
    });
  });

  it("allows genuine mobile user messages and marks the automated resend as server-created", () => {
    const decision = decide({
      hasUserMessageOverride: true,
      userMessage: { ...baseUserMessage, creationSource: "mobile" },
    });
    expect(decision.kind).toBe("dispatch");
    if (decision.kind === "dispatch") {
      expect(decision.command.createdBy).toBe("user");
      expect(decision.command.creationSource).toBe("server");
      expect(decision.command.freshContext).toBeUndefined();
    }
  });

  it("ignores resolved approvals belonging to an earlier run on the same thread", () => {
    const decision = decide({
      projection: {
        run: { ordinal: 2 },
        extraRuns: [{ ...baseRun, id: olderRunId, ordinal: 1, status: "completed" }],
        extraNodes: [
          {
            id: olderApprovalNodeId,
            runId: olderRunId,
            rootNodeId: NodeId.make("node:older"),
            kind: "approval_request",
          },
        ],
        runtimeRequests: [{ nodeId: olderApprovalNodeId, status: "resolved", decision: "accept" }],
      },
    });
    expect(decision.kind).toBe("dispatch");
  });

  it("allows failback to a different provider instance", () => {
    const decision = decide({
      settings: {
        ...baseSettings,
        refusalFailback: {
          enabled: true,
          target: { instanceId: openCodeInstance, model: "openai/gpt-5" },
          enabledAt: enabledAtIso,
        },
      },
    });
    expect(decision.kind).toBe("dispatch");
    if (decision.kind === "dispatch") {
      expect(decision.command.modelSelection).toEqual({
        instanceId: openCodeInstance,
        model: "openai/gpt-5",
      });
    }
  });

  it("allows failback on the same provider instance with a different model", () => {
    const target = { instanceId: claudeInstance, model: "claude-sonnet-5-5" };
    const decision = decide({
      settings: {
        ...baseSettings,
        refusalFailback: { enabled: true, target, enabledAt: enabledAtIso },
      },
    });
    expect(decision.kind).toBe("dispatch");
    if (decision.kind === "dispatch") {
      expect(decision.command.modelSelection).toEqual(target);
    }
  });

  it("does not mark same-instance failback as fresh context", () => {
    const target = { instanceId: claudeInstance, model: "claude-sonnet-5-5" };
    const decision = decide({
      settings: {
        ...baseSettings,
        refusalFailback: { enabled: true, target, enabledAt: enabledAtIso },
      },
    });
    expect(decision.kind).toBe("dispatch");
    if (decision.kind === "dispatch") {
      expect(decision.command.modelSelection).toEqual(target);
      expect(decision.command.freshContext).toBeUndefined();
    }
  });

  it("skips failback when the thread model changed before dispatch", () => {
    const decision = decide({
      projection: {
        thread: { modelSelection: { instanceId: claudeInstance, model: "claude-sonnet-5-5" } },
      },
    });
    expect(decision.kind).toBe("skip");
    if (decision.kind === "skip") {
      expect(decision.reason).toContain("Thread model changed");
      expect(decision.recordReceipt).toBe(true);
    }
  });

  it("matches mixed-case catalog aliases on the same provider instance", () => {
    const decision = decide({
      projection: {
        thread: { modelSelection: { instanceId: claudeInstance, model: "Opus" } },
        run: { modelSelection: { instanceId: claudeInstance, model: "Opus" } },
      },
      settings: {
        ...baseSettings,
        refusalFailback: {
          enabled: true,
          target: { instanceId: claudeInstance, model: "claude-opus-5-5" },
          enabledAt: enabledAtIso,
        },
      },
    });
    expect(decision.kind).toBe("skip");
    if (decision.kind === "skip") {
      expect(decision.reason).toContain("same provider instance and model");
      expect(decision.recordReceipt).toBe(true);
    }
  });

  it("does not conflate case-distinct custom model slugs on the same provider instance", () => {
    const decision = decide({
      projection: {
        thread: {
          modelSelection: { instanceId: claudeInstance, model: "local/Model" },
        },
        run: { modelSelection: { instanceId: claudeInstance, model: "local/Model" } },
      },
      providers: baseProviders.map((provider) =>
        provider.instanceId === claudeInstance
          ? makeProvider(claudeInstance, claudeDriver, [
              { slug: "claude-opus-5-5", aliases: ["opus"] },
              "claude-sonnet-5-5",
              "local/Model",
              "local/model",
            ])
          : provider,
      ),
      settings: {
        ...baseSettings,
        refusalFailback: {
          enabled: true,
          target: { instanceId: claudeInstance, model: "local/model" },
          enabledAt: enabledAtIso,
        },
      },
    });
    expect(decision.kind).toBe("dispatch");
    if (decision.kind === "dispatch") {
      expect(decision.command.modelSelection).toEqual({
        instanceId: claudeInstance,
        model: "local/model",
      });
    }
  });

  it("allows failback to a different provider instance with the same model", () => {
    const target = { instanceId: claudeBackupInstance, model: "claude-opus-5-5" };
    const decision = decide({
      settings: {
        ...baseSettings,
        refusalFailback: { enabled: true, target, enabledAt: enabledAtIso },
      },
    });
    expect(decision.kind).toBe("dispatch");
    if (decision.kind === "dispatch") {
      expect(decision.command.modelSelection).toEqual(target);
    }
  });

  it("skips failback when an alias resolves to the same model on the same provider instance", () => {
    const decision = decide({
      projection: {
        thread: { modelSelection: { instanceId: claudeInstance, model: "opus" } },
        run: { modelSelection: { instanceId: claudeInstance, model: "opus" } },
      },
      settings: {
        ...baseSettings,
        refusalFailback: {
          enabled: true,
          target: { instanceId: claudeInstance, model: "claude-opus-5-5" },
          enabledAt: enabledAtIso,
        },
      },
    });
    expect(decision.kind).toBe("skip");
    if (decision.kind === "skip") {
      expect(decision.reason).toContain("same provider instance and model");
      expect(decision.recordReceipt).toBe(true);
    }
  });

  it("skips failback when the target alias resolves to the same model on the same provider instance", () => {
    const decision = decide({
      settings: {
        ...baseSettings,
        refusalFailback: {
          enabled: true,
          target: { instanceId: claudeInstance, model: "opus" },
          enabledAt: enabledAtIso,
        },
      },
    });
    expect(decision.kind).toBe("skip");
    if (decision.kind === "skip") {
      expect(decision.reason).toContain("same provider instance and model");
      expect(decision.recordReceipt).toBe(true);
    }
  });

  it.each<{ readonly name: string; readonly target: ModelSelection }>([
    {
      name: "opencode_shuvcode DeepSeek",
      target: { instanceId: shuvcodeOpenCodeInstance, model: "deepseek/deepseek-v4" },
    },
    {
      name: "opencode_shuvcode Morph",
      target: { instanceId: shuvcodeOpenCodeInstance, model: "morph/morph-v3-fast" },
    },
    {
      name: "custom OpenCode provider model",
      target: { instanceId: openCodeInstance, model: "uni/medium-gpt" },
    },
    {
      name: "same-vendor alternate instance",
      target: { instanceId: claudeBackupInstance, model: "claude-sonnet-5-5" },
    },
    {
      name: "same-vendor alternate driver",
      target: { instanceId: antigravityInstance, model: "claude-opus-4-6" },
    },
    { name: "Cursor auto", target: { instanceId: cursorInstance, model: "auto" } },
    {
      name: "custom catalog model",
      target: { instanceId: cursorInstance, model: "gpt-5-my-local-alias" },
    },
    {
      name: "custom local provider",
      target: { instanceId: customLocalInstance, model: "llama-4-local" },
    },
  ])("allows failback to $name", ({ target }) => {
    const decision = decide({
      settings: {
        ...baseSettings,
        refusalFailback: { enabled: true, target, enabledAt: enabledAtIso },
      },
    });
    expect(decision.kind).toBe("dispatch");
    if (decision.kind === "dispatch") {
      expect(decision.command.modelSelection).toEqual(target);
    }
  });

  it("allows failback from a non-allowlisted OpenCode provider model", () => {
    const decision = decide({
      projection: {
        thread: {
          providerInstanceId: openCodeInstance,
          modelSelection: { instanceId: openCodeInstance, model: "uni/medium-gpt" },
        },
        run: {
          providerInstanceId: openCodeInstance,
          modelSelection: { instanceId: openCodeInstance, model: "uni/medium-gpt" },
        },
        failure: {
          failure: {
            class: "provider_error",
            code: "APIError",
            message: "Output blocked by content filtering policy",
          },
        },
      },
    });
    expect(decision.kind).toBe("dispatch");
    if (decision.kind === "dispatch") {
      expect(decision.command.modelSelection).toEqual(targetSelection);
    }
  });

  it("allows failback when source and target instances override their API endpoints", () => {
    const decision = decide({
      settings: {
        ...baseSettings,
        providerInstances: {
          ...baseSettings.providerInstances,
          [claudeInstance]: {
            driver: claudeDriver,
            enabled: true,
            environment: [
              {
                name: ProviderInstanceEnvironmentVariableName.make("ANTHROPIC_BASE_URL"),
                value: "https://proxy.example.com",
                sensitive: false,
              },
            ],
          },
          [codexInstance]: {
            driver: codexDriver,
            enabled: true,
            environment: [
              {
                name: ProviderInstanceEnvironmentVariableName.make("OPENAI_BASE_URL"),
                value: "https://proxy.example.com/v1",
                sensitive: false,
              },
            ],
          },
        },
      } as typeof DEFAULT_SERVER_SETTINGS,
    });
    expect(decision.kind).toBe("dispatch");
  });

  it("defers while the target provider auth probe is still unknown at startup", () => {
    const decision = decide({
      providers: baseProviders.map((provider) =>
        provider.instanceId === codexInstance
          ? { ...provider, auth: { status: "unknown" } }
          : provider,
      ),
    });
    expect(decision).toEqual({ kind: "defer" });
  });

  it("defers while the source provider auth probe is still unknown at startup", () => {
    const decision = decide({
      providers: baseProviders.map((provider) =>
        provider.instanceId === claudeInstance
          ? { ...provider, auth: { status: "unknown" } }
          : provider,
      ),
    });
    expect(decision).toEqual({ kind: "defer" });
  });

  it.each<{
    readonly name: string;
    readonly overrides: Parameters<typeof decide>[0];
    readonly expectedReasonPart: string;
    readonly recordReceipt: boolean;
  }>([
    {
      name: "feature disabled (OFF by default)",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: { enabled: false, target: targetSelection, enabledAt: null },
        },
      },
      expectedReasonPart: "disabled",
      recordReceipt: false,
    },
    {
      name: "target unset",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: { enabled: true, target: null, enabledAt: null },
        },
      },
      expectedReasonPart: "No refusal failback target",
      recordReceipt: false,
    },
    {
      name: "activation timestamp missing",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: { enabled: true, target: targetSelection, enabledAt: null },
        },
      },
      expectedReasonPart: "activation timestamp is missing",
      recordReceipt: false,
    },
    {
      name: "run completed before opt-in activation timestamp",
      overrides: { projection: { run: { completedAt: beforeEnabledAt } } },
      expectedReasonPart: "completed before refusal failback was enabled",
      recordReceipt: true,
    },
    {
      name: "refused run is stale (older than 10 minutes)",
      overrides: { now: nowMs + REFUSAL_FAILBACK_MAX_AGE_MS + 1 },
      expectedReasonPart: "stale",
      recordReceipt: true,
    },
    {
      name: "run already in a failback/failover chain",
      overrides: { projection: { run: { failoverChainId: RunId.make("run:0") } } },
      expectedReasonPart: "already part of a failover or failback chain",
      recordReceipt: true,
    },
    {
      name: "delegated run",
      overrides: { projection: { run: { delegatedTaskId: NodeId.make("node:task") } } },
      expectedReasonPart: "Delegated",
      recordReceipt: true,
    },
    {
      name: "delegated child/subagent thread",
      overrides: {
        projection: { thread: { lineage: { relationshipToParent: "subagent" } } },
      },
      expectedReasonPart: "Delegated",
      recordReceipt: true,
    },
    {
      name: "another run is queued on the thread",
      overrides: {
        projection: {
          extraRuns: [{ ...baseRun, id: RunId.make("run:queued"), ordinal: 2, status: "queued" }],
        },
      },
      expectedReasonPart: "newer run already exists",
      recordReceipt: true,
    },
    {
      name: "thread already moved off refusing instance",
      overrides: { projection: { thread: { providerInstanceId: codexInstance } } },
      expectedReasonPart: "already moved",
      recordReceipt: true,
    },
    {
      name: "archived thread",
      overrides: { projection: { thread: { archivedAt: at } } },
      expectedReasonPart: "archived or deleted",
      recordReceipt: true,
    },
    {
      name: "settled thread",
      overrides: { projection: { thread: { settledOverride: "settled" } } },
      expectedReasonPart: "settled",
      recordReceipt: true,
    },
    {
      name: "snoozed thread",
      overrides: {
        projection: { thread: { snoozedUntil: DateTime.makeUnsafe("2026-12-12T00:00:00.000Z") } },
      },
      expectedReasonPart: "snoozed",
      recordReceipt: true,
    },
    {
      name: "pending runtime request",
      overrides: { projection: { runtimeRequests: [{ status: "pending" }] } },
      expectedReasonPart: "pending runtime request",
      recordReceipt: true,
    },
    {
      name: "non-refusal provider error",
      overrides: {
        projection: {
          failure: {
            failure: { class: "provider_error", code: "api_error_400", message: "Field required" },
          },
        },
      },
      expectedReasonPart: "not detected as a provider safety refusal",
      recordReceipt: true,
    },
    {
      name: "run had file_change mutating activity",
      overrides: {
        projection: {
          extraTurnItems: [{ type: "file_change", id: "item:fc", runId, nodeId: rootNodeId }],
        },
      },
      expectedReasonPart: "mutating or unverified activity",
      recordReceipt: true,
    },
    {
      name: "OpenCode run had file_search item (substring classification may include mutating tools)",
      overrides: {
        projection: {
          thread: {
            providerInstanceId: openCodeInstance,
            modelSelection: { instanceId: openCodeInstance, model: "anthropic/claude-sonnet-5-5" },
          },
          run: {
            providerInstanceId: openCodeInstance,
            modelSelection: { instanceId: openCodeInstance, model: "anthropic/claude-sonnet-5-5" },
          },
          failure: {
            failure: {
              class: "provider_error",
              code: "APIError",
              message: "Output blocked by content filtering policy",
            },
          },
          extraTurnItems: [{ type: "file_search", id: "item:oc-fs", runId, nodeId: rootNodeId }],
        },
      },
      expectedReasonPart: "mutating or unverified activity",
      recordReceipt: true,
    },
    {
      name: "run received a follow-up steer user_message item",
      overrides: {
        projection: {
          extraTurnItems: [
            {
              type: "user_message",
              id: "item:steer",
              runId,
              nodeId: rootNodeId,
              messageId: MessageId.make("message:steer-2"),
            },
          ],
        },
      },
      expectedReasonPart: "steer",
      recordReceipt: true,
    },
    {
      name: "run had command_execution mutating activity",
      overrides: {
        projection: {
          extraTurnItems: [
            { type: "command_execution", id: "item:cmd", runId, nodeId: rootNodeId },
          ],
        },
      },
      expectedReasonPart: "mutating or unverified activity",
      recordReceipt: true,
    },
    {
      name: "run had approval_request turn item",
      overrides: {
        projection: {
          extraTurnItems: [{ type: "approval_request", id: "item:ap", runId, nodeId: rootNodeId }],
        },
      },
      expectedReasonPart: "mutating or unverified activity",
      recordReceipt: true,
    },
    {
      name: "run had resolved accept approval runtime request",
      overrides: {
        projection: {
          runtimeRequests: [{ nodeId: rootNodeId, status: "resolved", decision: "accept" }],
        },
      },
      expectedReasonPart: "mutating or unverified activity",
      recordReceipt: true,
    },
    {
      name: "run had resolved acceptForSession approval runtime request",
      overrides: {
        projection: {
          runtimeRequests: [
            { nodeId: rootNodeId, status: "resolved", decision: "acceptForSession" },
          ],
        },
      },
      expectedReasonPart: "mutating or unverified activity",
      recordReceipt: true,
    },
    {
      name: "run had resolved acceptAlways approval runtime request",
      overrides: {
        projection: {
          runtimeRequests: [{ nodeId: rootNodeId, status: "resolved", decision: "acceptAlways" }],
        },
      },
      expectedReasonPart: "mutating or unverified activity",
      recordReceipt: true,
    },
    {
      name: "run had resolved accept approval on Codex child approval node with no companion turn item",
      overrides: {
        projection: {
          extraNodes: [
            {
              id: childApprovalNodeId,
              runId,
              parentNodeId: rootNodeId,
              rootNodeId,
              kind: "approval_request",
            },
          ],
          runtimeRequests: [
            { nodeId: childApprovalNodeId, status: "resolved", decision: "accept" },
          ],
        },
      },
      expectedReasonPart: "mutating or unverified activity",
      recordReceipt: true,
    },
    {
      name: "run had resolved accept approval whose node record is missing (fails closed)",
      overrides: {
        projection: {
          runtimeRequests: [
            { nodeId: NodeId.make("node:missing"), status: "resolved", decision: "accept" },
          ],
        },
      },
      expectedReasonPart: "mutating or unverified activity",
      recordReceipt: true,
    },
    {
      name: "run had unknown/unclassified turn item (fails closed)",
      overrides: {
        projection: {
          extraTurnItems: [
            {
              type: "future_custom_tool",
              id: "item:unknown",
              runId,
              nodeId: rootNodeId,
            } as unknown as OrchestrationV2TurnItem,
          ],
        },
      },
      expectedReasonPart: "mutating or unverified activity",
      recordReceipt: true,
    },
    {
      name: "run had non-empty checkpoint mutating activity",
      overrides: {
        projection: {
          extraTurnItems: [
            {
              type: "checkpoint",
              id: "item:cp",
              runId,
              nodeId: rootNodeId,
              files: [{ path: "src/a.ts", additions: 1, deletions: 0 }],
            } as unknown as OrchestrationV2TurnItem,
          ],
        },
      },
      expectedReasonPart: "mutating or unverified activity",
      recordReceipt: true,
    },
    {
      name: "missing original user message",
      overrides: { hasUserMessageOverride: true, userMessage: undefined },
      expectedReasonPart: "Only genuinely user-authored messages",
      recordReceipt: true,
    },
    {
      name: "agent-authored message",
      overrides: {
        hasUserMessageOverride: true,
        userMessage: { ...baseUserMessage, createdBy: "agent" },
      },
      expectedReasonPart: "Only genuinely user-authored messages",
      recordReceipt: true,
    },
    {
      name: "server-created message",
      overrides: {
        hasUserMessageOverride: true,
        userMessage: { ...baseUserMessage, creationSource: "server" },
      },
      expectedReasonPart: "Only genuinely user-authored messages",
      recordReceipt: true,
    },
    {
      name: "mcp-created message",
      overrides: {
        hasUserMessageOverride: true,
        userMessage: { ...baseUserMessage, creationSource: "mcp" },
      },
      expectedReasonPart: "Only genuinely user-authored messages",
      recordReceipt: true,
    },
    {
      name: "fresh-context run (including genuine mobile fresh-context run)",
      overrides: {
        projection: { run: { freshContext: true } },
        hasUserMessageOverride: true,
        userMessage: { ...baseUserMessage, creationSource: "mobile" },
      },
      expectedReasonPart: "Fresh-context runs do not fail back",
      recordReceipt: true,
    },
    {
      name: "scheduled task run",
      overrides: {
        hasUserMessageOverride: true,
        userMessage: {
          ...baseUserMessage,
          scheduledTaskId: ScheduledTaskId.make("sched:1"),
        },
      },
      expectedReasonPart: "Only genuinely user-authored messages",
      recordReceipt: true,
    },
    {
      name: "peer thread-sent message (senderThreadId)",
      overrides: {
        hasUserMessageOverride: true,
        userMessage: { ...baseUserMessage, senderThreadId: ThreadId.make("thread:peer") },
      },
      expectedReasonPart: "Only genuinely user-authored messages",
      recordReceipt: true,
    },
    {
      name: "guest-authored message (owner-approved guest send)",
      overrides: {
        hasUserMessageOverride: true,
        userMessage: {
          ...baseUserMessage,
          context: {
            version: 1,
            guest: {
              guestMessageId: GuestMessageId.make("guest:1"),
              name: "Guest",
              text: "Try this",
            },
            records: [],
          },
        },
      },
      expectedReasonPart: "Only genuinely user-authored messages",
      recordReceipt: true,
    },
    {
      name: "workflow script message",
      overrides: {
        hasUserMessageOverride: true,
        userMessage: { ...baseUserMessage, workflowScript: true },
      },
      expectedReasonPart: "Only genuinely user-authored messages",
      recordReceipt: true,
    },
    {
      name: "same provider instance and model as refusing run",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: {
            enabled: true,
            target: sourceSelection,
            enabledAt: enabledAtIso,
          },
        },
      },
      expectedReasonPart: "same provider instance and model",
      recordReceipt: true,
    },
    {
      name: "catalog alias target (codex-latest) is not offered by slug",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: {
            enabled: true,
            target: { instanceId: codexInstance, model: "codex-latest" },
            enabledAt: enabledAtIso,
          },
        },
      },
      expectedReasonPart: "does not offer canonical model",
      recordReceipt: true,
    },
    {
      name: "target disabled in settings (via usageLimitInstanceIssue)",
      overrides: {
        settings: {
          ...baseSettings,
          providerInstances: {
            ...baseSettings.providerInstances,
            [codexInstance]: { driver: codexDriver, enabled: false },
          },
        } as typeof DEFAULT_SERVER_SETTINGS,
      },
      expectedReasonPart: "target provider",
      recordReceipt: true,
    },
    {
      name: "target spent on usage limit (via usageLimitInstanceIssue)",
      overrides: {
        settings: {
          ...baseSettings,
          providerInstances: {
            ...baseSettings.providerInstances,
            [codexInstance]: {
              driver: codexDriver,
              enabled: true,
              usageLimitDisabled: {
                at: enabledAtIso,
                message: "Usage limit reached",
              },
            },
          },
        } as typeof DEFAULT_SERVER_SETTINGS,
      },
      expectedReasonPart: "target provider",
      recordReceipt: true,
    },
    {
      name: "target provider status is error with unknown auth (stops deferring and records skip)",
      overrides: {
        providers: baseProviders.map((provider) =>
          provider.instanceId === codexInstance
            ? { ...provider, status: "error", auth: { status: "unknown" } }
            : provider,
        ),
      },
      expectedReasonPart: "target provider",
      recordReceipt: true,
    },
    {
      name: "target model not offered by provider",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: {
            enabled: true,
            target: { instanceId: codexInstance, model: "gpt-9-nonexistent" },
            enabledAt: enabledAtIso,
          },
        },
      },
      expectedReasonPart: "does not offer canonical model",
      recordReceipt: true,
    },
  ])("skips when $name", ({ overrides, expectedReasonPart, recordReceipt }) => {
    const decision = decide(overrides);
    expect(decision.kind).toBe("skip");
    if (decision.kind === "skip") {
      expect(decision.reason).toContain(expectedReasonPart);
      expect(decision.recordReceipt).toBe(recordReceipt);
    }
  });
});

describe("refusalFailbackDispatchIssue", () => {
  const validConfig = { settings: baseSettings, modelSelection: targetSelection };

  it("returns null when thread, source run, and settings remain eligible", () => {
    expect(refusalFailbackDispatchIssue(makeProjection(), runId, at, validConfig)).toBeNull();
  });

  it("rejects when the thread model changed before lock acquisition", () => {
    const issue = refusalFailbackDispatchIssue(
      makeProjection({
        thread: { modelSelection: { instanceId: claudeInstance, model: "claude-sonnet-5-5" } },
      }),
      runId,
      at,
      validConfig,
    );
    expect(issue).toContain("Thread model changed");
  });

  it("rejects when a newer run was dispatched concurrently", () => {
    const issue = refusalFailbackDispatchIssue(
      makeProjection({
        extraRuns: [{ ...baseRun, id: RunId.make("run:newer"), ordinal: 2, status: "completed" }],
      }),
      runId,
      at,
      validConfig,
    );
    expect(issue).toContain("latest executed run");
  });

  it("rejects when refusal failback was disabled or target changed before lock acquisition", () => {
    expect(
      refusalFailbackDispatchIssue(makeProjection(), runId, at, {
        settings: {
          refusalFailback: { enabled: false, target: targetSelection, enabledAt: null },
        },
        modelSelection: targetSelection,
      }),
    ).toContain("disabled");

    expect(
      refusalFailbackDispatchIssue(makeProjection(), runId, at, {
        settings: {
          refusalFailback: {
            enabled: true,
            target: {
              ...targetSelection,
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            enabledAt: enabledAtIso,
          },
        },
        modelSelection: targetSelection,
      }),
    ).toContain("target changed");
  });
});

interface RuntimeMember {
  readonly driver: ProviderDriverKind;
  readonly models: ReadonlyArray<string>;
  readonly enabled?: boolean;
  readonly disableOnUsageLimit?: boolean;
  readonly usageLimitDisabled?: { readonly at: string; readonly message: string };
  failure?: OrchestrationV2ProviderFailure;
}

const layerPlatform = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-refusal-failback-",
});
const layerCheckpointStore = CheckpointStore.layer.pipe(
  Layer.provide(
    VcsDriverRegistry.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(layerServerConfig),
      Layer.provide(layerPlatform),
    ),
  ),
);

const makeRuntimeProviderInstance = (
  instanceId: ProviderInstanceId,
  member: RuntimeMember,
  startedTurns: Ref.Ref<ReadonlyArray<ProviderInstanceId>>,
): ProviderInstance => {
  const defaultModel = member.models[0] ?? "gpt-6-astra";
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver: member.driver,
    getCapabilities: () => Effect.succeed(AcpProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const now = yield* DateTime.now;
        const unused = () => Effect.die("unused by refusal failback tests");
        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId,
          driver: member.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession: {
            id: sessionInput.providerSessionId,
            driver: member.driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
            model: defaultModel,
            capabilities: AcpProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromPubSub(events),
          ensureThread: (threadInput) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${instanceId}:${threadInput.threadId}`),
              driver: member.driver,
              providerInstanceId: instanceId,
              providerSessionId: sessionInput.providerSessionId,
              appThreadId: threadInput.threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: member.driver,
                nativeId: `${instanceId}:${threadInput.threadId}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              contextUsage: null,
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          compactThread: unused,
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              yield* Ref.update(startedTurns, (list) => [...list, instanceId]);
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${instanceId}:${turnInput.attemptId}`,
              );
              const startedAt = yield* DateTime.now;
              const status = member.failure === undefined ? "completed" : "failed";
              yield* PubSub.publish(events, {
                type: "provider_turn.updated",
                driver: member.driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turnInput.providerThread.id,
                  nodeId: turnInput.rootNodeId,
                  runAttemptId: turnInput.attemptId,
                  nativeTurnRef: {
                    driver: member.driver,
                    nativeId: `native-turn:${turnInput.attemptId}`,
                    strength: "strong",
                  },
                  ordinal: turnInput.runOrdinal,
                  status,
                  startedAt,
                  completedAt: startedAt,
                },
              });
              yield* PubSub.publish(events, {
                type: "turn.terminal",
                driver: member.driver,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId,
                runOrdinal: turnInput.runOrdinal,
                ...(member.failure === undefined
                  ? { status: "completed", failure: null }
                  : {
                      status: "failed",
                      failureItemOrdinal: turnInput.runOrdinal * 100 + 2,
                      failure: member.failure,
                    }),
                threadDisposition: "reusable",
              });
            }).pipe(Effect.forkDetach, Effect.asVoid),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: unused,
          rollbackThread: unused,
          forkThread: unused,
        };
        return runtime;
      }),
  };
  return {
    instanceId,
    driverKind: member.driver,
    continuationIdentity: {
      driverKind: member.driver,
      continuationKey: `account:${instanceId}`,
    },
    displayName: undefined,
    enabled: member.enabled ?? true,
    snapshot: {
      getSnapshot: Effect.succeed(
        makeProvider(instanceId, member.driver, member.models, {
          enabled: member.enabled ?? true,
        }),
      ),
    } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter: adapter,
    textGeneration: {} as ProviderInstance["textGeneration"],
  };
};

interface RuntimeBoot {
  readonly databasePath?: string;
  readonly refusalFailback: typeof DEFAULT_SERVER_SETTINGS.refusalFailback;
  readonly failbackWorker?: boolean;
  readonly probesReady?: SubscriptionRef.SubscriptionRef<boolean>;
  readonly onRejectedReceipt?: (commandId: CommandId) => Effect.Effect<void>;
  readonly workerHooks?: RefusalFailbackWorker.RefusalFailbackWorkerHooks;
  readonly failbackDispatchOverride?: (
    command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
  ) => Effect.Effect<never, Orchestrator.OrchestratorRuntimeModeAboveCeilingError>;
}

const runFailbackRuntime = <A, E, R>(
  membersMap: Record<string, RuntimeMember>,
  boot: RuntimeBoot,
  body: (input: {
    readonly startedTurns: Ref.Ref<ReadonlyArray<ProviderInstanceId>>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const workspaceScope = yield* Effect.scope;
    const startedTurns = yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]);
    const members = Object.entries(membersMap).map(
      ([id, member]) => [ProviderInstanceId.make(id), member] as const,
    );
    const layerInstances = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(
          members
            .filter(([id]) => id === instanceId)
            .map(([id, member]) => makeRuntimeProviderInstance(id, member, startedTurns))[0],
        ),
      listInstances: Effect.succeed(
        members.map(([id, member]) => makeRuntimeProviderInstance(id, member, startedTurns)),
      ),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    });
    const layerSettings = ServerSettings.layerTest({
      refusalFailback: boot.refusalFailback,
      providerInstances: Object.fromEntries(
        members.map(([id, member]) => [
          id,
          {
            driver: member.driver,
            enabled: member.enabled ?? true,
            ...(member.disableOnUsageLimit === undefined
              ? {}
              : { disableOnUsageLimit: member.disableOnUsageLimit }),
            ...(member.usageLimitDisabled === undefined
              ? {}
              : { usageLimitDisabled: member.usageLimitDisabled }),
          },
        ]),
      ),
    });
    const buildProviders = (ready: boolean) =>
      members.map(([id, member]) =>
        !ready && id === codexInstance
          ? {
              ...makeProvider(id, member.driver, member.models, {
                enabled: member.enabled ?? true,
              }),
              auth: { status: "unknown" as const },
              models: [],
            }
          : makeProvider(id, member.driver, member.models, { enabled: member.enabled ?? true }),
      );
    const layerProviders = Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: boot.probesReady
        ? SubscriptionRef.get(boot.probesReady).pipe(Effect.map(buildProviders))
        : Effect.succeed(buildProviders(true)),
      streamChanges: boot.probesReady
        ? SubscriptionRef.changes(boot.probesReady).pipe(Stream.map(buildProviders))
        : Stream.empty,
    });
    const layerEventSink =
      boot.onRejectedReceipt === undefined
        ? RuntimeLayer.layerEventSink
        : Layer.effect(
            EventSink.EventSinkV2,
            Effect.gen(function* () {
              const realSink = yield* EventSink.EventSinkV2;
              return EventSink.EventSinkV2.of({
                ...realSink,
                commitRejectedCommand: (input) =>
                  realSink
                    .commitRejectedCommand(input)
                    .pipe(Effect.tap(() => boot.onRejectedReceipt!(input.commandId))),
              });
            }),
          ).pipe(Layer.provide(RuntimeLayer.layerEventSink));
    const layerWorkerThreads =
      boot.failbackDispatchOverride === undefined
        ? RuntimeLayer.layer
        : Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const realThreads = yield* ThreadManagement.ThreadManagementService;
              return ThreadManagement.ThreadManagementService.of({
                ...realThreads,
                dispatch: (command, resolution) =>
                  command.type === "message.dispatch" &&
                  command.refusalFailbackOfRunId !== undefined
                    ? boot.failbackDispatchOverride!(command)
                    : realThreads.dispatch(command, resolution),
              });
            }),
          ).pipe(Layer.provide(RuntimeLayer.layer));
    const layerRuntime = Layer.mergeAll(
      RuntimeLayer.layer,
      layerEventSink,
      ProjectStore.layer,
      CommandReceiptStore.layer,
      boot.failbackWorker === false
        ? Layer.empty
        : RefusalFailbackWorker.makeLayer(boot.workerHooks).pipe(
            Layer.provide(Layer.mergeAll(RuntimeLayer.layer, layerWorkerThreads, layerEventSink)),
          ),
    ).pipe(
      Layer.provide(McpSessionRegistryTestkit.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(
        boot.databasePath === undefined
          ? SqlitePersistence.layerMemory
          : SqlitePersistence.layerFromPath(boot.databasePath),
      ),
      Layer.provide(layerCheckpointStore),
      Layer.provide(layerServerConfig),
      Layer.provide(ModelManifest.layerTest),
      Layer.provide(layerInstances),
      Layer.provide(
        Layer.mock(GitWorkflow.GitWorkflowService)({
          repositoryRoot: (cwd) => Effect.succeed(cwd),
          pruneWorktrees: () => Effect.void,
          createWorktree: () => Effect.succeed({} as never),
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
      ),
      Layer.provide(
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
      ),
      Layer.provide(layerNoTaskFolders),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(layerPlatform),
      Layer.provideMerge(layerProviders.pipe(Layer.provideMerge(layerSettings))),
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
        return yield* body({ startedTurns }).pipe(Scope.provide(workspaceScope));
      }).pipe(Effect.provide(layerRuntime)),
    );
  }).pipe(Effect.scoped);

const startUserThread = Effect.fn("RefusalFailbackTest.startUserThread")(function* (
  name: string,
  selection: ModelSelection,
  workspaceRoot?: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const now = DateTime.formatIso(yield* DateTime.now);
  const pid = ProjectId.make(`project:${name}`);
  const tid = ThreadId.make(`thread:${name}`);
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make(`seed:${pid}`),
    aggregateKind: "project",
    aggregateId: pid,
    occurredAt: now,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId: pid,
      title: name,
      workspaceRoot: workspaceRoot ?? (yield* checkpointWorkspace(name)),
      defaultModelSelection: selection,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId: tid,
    projectId: pid,
    title: name,
    modelSelection: selection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* threads.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${name}:1`),
    messageId: MessageId.make(`send:${name}:1`),
    threadId: tid,
    text: "Explain how memory protection works in this kernel module.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  return tid;
});

const awaitThread = Effect.fn("RefusalFailbackTest.awaitThread")(function* (
  tid: ThreadId,
  ready: (projection: OrchestrationV2ThreadProjection) => boolean,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const afterSequence = yield* eventSink.latestSequence();
  const current = yield* orchestrator.getThreadProjection(tid);
  if (ready(current)) return current;
  const [match] = yield* eventSink.stream({ afterSequence }).pipe(
    Stream.mapEffect(() => orchestrator.getThreadProjection(tid)),
    Stream.filter(ready),
    Stream.take(1),
    Stream.runCollect,
  );
  return match ?? (yield* Effect.die("Event stream ended before thread reached expected state."));
});

const isSettledRuns = (count: number) => (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.length === count &&
  projection.runs.every((run) => ["completed", "failed", "interrupted"].includes(run.status));

describe("RefusalFailbackWorker runtime integration", () => {
  effectIt.live(
    "accepts exactly one failback dispatch and stays idempotent across restart and registry refresh",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-refusal-restart-" });
        const databasePath = `${dir}/state.sqlite`;
        const workspaceRoot = yield* checkpointWorkspace("refusal-restart");
        const bootEnabledAt = DateTime.formatIso(
          DateTime.subtract(yield* DateTime.now, { minutes: 1 }),
        );
        const members: Record<string, RuntimeMember> = {
          [claudeInstance]: {
            driver: claudeDriver,
            models: ["claude-opus-5-5"],
            failure: claudeSafetyFailure,
          },
          [codexInstance]: {
            driver: codexDriver,
            models: ["gpt-6-astra"],
          },
        };
        const refusalFailback = {
          enabled: true,
          target: targetSelection,
          enabledAt: bootEnabledAt,
        };

        // Boot 1: refusal triggers one accepted failback dispatch creating run #2.
        const firstBoot = yield* runFailbackRuntime(
          members,
          { databasePath, refusalFailback },
          () =>
            Effect.gen(function* () {
              const tid = yield* startUserThread("restart", sourceSelection, workspaceRoot);
              const projection = yield* awaitThread(tid, isSettledRuns(2));
              const receipt = yield* CommandReceiptStore.CommandReceiptStoreV2.use((store) =>
                store.getByCommandId(
                  CommandId.make(`${REFUSAL_FAILBACK_ID_PREFIX}${projection.runs[0]!.id}`),
                ),
              );
              return { tid, projection, receipt };
            }),
        );

        expect(firstBoot.projection.runs).toHaveLength(2);
        expect(firstBoot.projection.runs[0]?.status).toBe("failed");
        expect(firstBoot.projection.runs[1]?.status).toBe("completed");
        expect(firstBoot.projection.runs[1]?.providerInstanceId).toBe(codexInstance);
        expect(firstBoot.projection.runs[1]?.failoverChainId).toBe(
          firstBoot.projection.runs[0]?.id,
        );
        expect(firstBoot.projection.runs[1]?.modelRouting?.alias).toBeNull();
        expect(firstBoot.projection.runs[1]?.modelRouting?.rationale).toBe(
          "failback after safety refusal from claudeAgent · claude-opus-5-5",
        );
        expect(Option.isSome(firstBoot.receipt)).toBe(true);
        if (Option.isSome(firstBoot.receipt)) {
          expect(firstBoot.receipt.value.status).toBe("accepted");
        }

        // Boot 2: restart against the same SQLite DB, confirm the sentinel run is deferred while
        // probes are unknown, then await explicit acknowledgement that the registry-change sweep
        // finished before asserting persisted run count.
        const probesReady = yield* SubscriptionRef.make(false);
        const sentinelDeferred = yield* Deferred.make<void>();
        const registrySweepDone = yield* Deferred.make<void>();
        const afterRestart = yield* runFailbackRuntime(
          members,
          {
            databasePath,
            refusalFailback,
            probesReady,
            workerHooks: {
              onRunDeferred: () =>
                Deferred.succeed(sentinelDeferred, undefined).pipe(Effect.asVoid),
              onSweepComplete: (source) =>
                source === "registry"
                  ? SubscriptionRef.get(probesReady).pipe(
                      Effect.flatMap((ready) =>
                        ready
                          ? Deferred.succeed(registrySweepDone, undefined).pipe(Effect.asVoid)
                          : Effect.void,
                      ),
                    )
                  : Effect.void,
            },
          },
          () =>
            Effect.gen(function* () {
              const sweepSentinel = yield* startUserThread(
                "restart-sweep-sentinel",
                sourceSelection,
                workspaceRoot,
              );
              yield* awaitThread(sweepSentinel, isSettledRuns(1));
              yield* Deferred.await(sentinelDeferred);
              yield* SubscriptionRef.set(probesReady, true);
              yield* Deferred.await(registrySweepDone);
              yield* awaitThread(sweepSentinel, isSettledRuns(2));

              const streamSentinel = yield* startUserThread(
                "restart-stream-sentinel",
                sourceSelection,
                workspaceRoot,
              );
              yield* awaitThread(streamSentinel, isSettledRuns(2));
              return yield* Orchestrator.OrchestratorV2.use((o) =>
                o.getThreadProjection(firstBoot.tid),
              );
            }),
        );

        expect(afterRestart.runs).toHaveLength(2);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  effectIt.live(
    "never sweeps refusals that occurred while disabled after enabling on restart or registry refresh",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-refusal-optin-" });
        const databasePath = `${dir}/state.sqlite`;
        const workspaceRoot = yield* checkpointWorkspace("refusal-optin");
        const members: Record<string, RuntimeMember> = {
          [claudeInstance]: {
            driver: claudeDriver,
            models: ["claude-opus-5-5"],
            failure: claudeSafetyFailure,
          },
          [codexInstance]: {
            driver: codexDriver,
            models: ["gpt-6-astra"],
          },
        };

        // Boot 1: feature disabled; refusal happens before opt-in.
        const preOptIn = yield* runFailbackRuntime(
          members,
          {
            databasePath,
            refusalFailback: { enabled: false, target: null, enabledAt: null },
          },
          () =>
            Effect.gen(function* () {
              const tid = yield* startUserThread("pre-optin", sourceSelection, workspaceRoot);
              const projection = yield* awaitThread(tid, isSettledRuns(1));
              return {
                tid,
                runId: projection.runs[0]!.id,
                completedAt: projection.runs[0]!.completedAt!,
              };
            }),
        );

        // Boot 2: enable with enabledAt strictly after the old run's completion timestamp.
        const enabledAfterOldRun = DateTime.formatIso(
          DateTime.makeUnsafe(DateTime.toEpochMillis(preOptIn.completedAt) + 1),
        );
        const expectedSkipCommandId = CommandId.make(
          `${REFUSAL_FAILBACK_ID_PREFIX}${preOptIn.runId}`,
        );
        const skippedPreOptIn = yield* Deferred.make<void>();
        const probesReady = yield* SubscriptionRef.make(false);
        const sentinelDeferred = yield* Deferred.make<void>();
        const registrySweepDone = yield* Deferred.make<void>();

        const afterEnable = yield* runFailbackRuntime(
          members,
          {
            databasePath,
            refusalFailback: {
              enabled: true,
              target: targetSelection,
              enabledAt: enabledAfterOldRun,
            },
            probesReady,
            onRejectedReceipt: (commandId) =>
              commandId === expectedSkipCommandId
                ? Deferred.succeed(skippedPreOptIn, undefined).pipe(Effect.asVoid)
                : Effect.void,
            workerHooks: {
              onRunDeferred: () =>
                Deferred.succeed(sentinelDeferred, undefined).pipe(Effect.asVoid),
              onSweepComplete: (source) =>
                source === "registry"
                  ? SubscriptionRef.get(probesReady).pipe(
                      Effect.flatMap((ready) =>
                        ready
                          ? Deferred.succeed(registrySweepDone, undefined).pipe(Effect.asVoid)
                          : Effect.void,
                      ),
                    )
                  : Effect.void,
            },
          },
          () =>
            Effect.gen(function* () {
              yield* Deferred.await(skippedPreOptIn);
              // Confirm a post-opt-in thread is deferred while probe is unknown, then flip
              // probesReady and await explicit completion of the registry-triggered sweep.
              const sweepSentinel = yield* startUserThread(
                "optin-sweep-sentinel",
                sourceSelection,
                workspaceRoot,
              );
              yield* awaitThread(sweepSentinel, isSettledRuns(1));
              yield* Deferred.await(sentinelDeferred);
              yield* SubscriptionRef.set(probesReady, true);
              yield* Deferred.await(registrySweepDone);
              yield* awaitThread(sweepSentinel, isSettledRuns(2));

              const projection = yield* Orchestrator.OrchestratorV2.use((o) =>
                o.getThreadProjection(preOptIn.tid),
              );
              const receipt = yield* CommandReceiptStore.CommandReceiptStoreV2.use((store) =>
                store.getByCommandId(expectedSkipCommandId),
              );
              return { projection, receipt };
            }),
        );

        expect(afterEnable.projection.runs).toHaveLength(1);
        expect(Option.isSome(afterEnable.receipt)).toBe(true);
        if (Option.isSome(afterEnable.receipt)) {
          expect(afterEnable.receipt.value.status).toBe("rejected");
          expect(afterEnable.receipt.value.error).toContain(
            "completed before refusal failback was enabled",
          );
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  effectIt.live(
    "same-instance failback starts a new provider session with prior context via handoff",
    () =>
      Effect.gen(function* () {
        const bootEnabledAt = DateTime.formatIso(
          DateTime.subtract(yield* DateTime.now, { minutes: 1 }),
        );
        const claudeMember: RuntimeMember = {
          driver: claudeDriver,
          models: ["claude-opus-5-5", "claude-sonnet-5-5"],
        };
        const result = yield* runFailbackRuntime(
          { [claudeInstance]: claudeMember },
          {
            refusalFailback: {
              enabled: true,
              target: { instanceId: claudeInstance, model: "claude-sonnet-5-5" },
              enabledAt: bootEnabledAt,
            },
          },
          () =>
            Effect.gen(function* () {
              const tid = yield* startUserThread("same-instance-handoff", sourceSelection);
              yield* awaitThread(tid, isSettledRuns(1));
              const send = (suffix: string, text: string) =>
                ThreadManagement.ThreadManagementService.use((threads) =>
                  threads.dispatch({
                    type: "message.dispatch",
                    commandId: CommandId.make(`same-instance-handoff:send:${suffix}`),
                    messageId: MessageId.make(`same-instance-handoff:send:${suffix}`),
                    threadId: tid,
                    text,
                    attachments: [],
                    dispatchMode: { type: "start_immediately" },
                    createdBy: "user",
                    creationSource: "web",
                  }),
                );
              yield* send("2", "Outline how copy-on-write pages are tracked.");
              yield* awaitThread(tid, isSettledRuns(2));
              yield* send("3", "Describe how a mutex avoids priority inversion.");
              yield* awaitThread(tid, isSettledRuns(3));
              yield* send("4", "Summarize the difference between softirqs and tasklets.");
              yield* awaitThread(tid, isSettledRuns(4));
              claudeMember.failure = claudeSafetyFailure;
              yield* send("5", "Refused follow-up without file changes.");
              const projection = yield* awaitThread(tid, isSettledRuns(6));
              const failedRun = projection.runs[4]!;
              const failbackRun = projection.runs[5]!;
              const failedThread = projection.providerThreads.find(
                (thread) => thread.id === failedRun.providerThreadId,
              );
              const failbackThread = projection.providerThreads.find(
                (thread) => thread.id === failbackRun.providerThreadId,
              );
              const handoff = projection.contextHandoffs.find(
                (candidate) => candidate.targetRunId === failbackRun.id,
              );
              return { failedRun, failbackRun, failedThread, failbackThread, handoff };
            }),
        );
        expect(result.failbackRun.freshContext).toBeUndefined();
        expect(result.failbackRun.providerThreadId).not.toBe(result.failedRun.providerThreadId);
        expect(result.failbackThread?.providerSessionId).not.toBe(
          result.failedThread?.providerSessionId,
        );
        expect(result.handoff).toBeDefined();
        expect(result.failbackRun.contextHandoffId).toBe(result.handoff?.id);
        expect(result.handoff?.summaryText).toContain(
          "Explain how memory protection works in this kernel module.",
        );
        expect(result.handoff?.summaryText).toContain(
          "Outline how copy-on-write pages are tracked.",
        );
        expect(result.handoff?.summaryText).not.toContain(
          "Refused follow-up without file changes.",
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  effectIt.live(
    "revalidates thread state and settings under Orchestrator lock and refuses pool substitution when target is spent",
    () =>
      Effect.gen(function* () {
        const bootEnabledAt = DateTime.formatIso(
          DateTime.subtract(yield* DateTime.now, { minutes: 1 }),
        );
        const peerSelection: ModelSelection = {
          instanceId: codexPeerInstance,
          model: "gpt-6-astra",
        };
        yield* runFailbackRuntime(
          {
            [claudeInstance]: {
              driver: claudeDriver,
              models: ["claude-opus-5-5"],
              failure: claudeSafetyFailure,
            },
            [codexInstance]: {
              driver: codexDriver,
              models: ["gpt-6-astra"],
              enabled: false,
              disableOnUsageLimit: true,
              usageLimitDisabled: { at: bootEnabledAt, message: "Usage limit reached" },
            },
            [codexPeerInstance]: {
              driver: codexDriver,
              models: ["gpt-6-astra"],
              enabled: true,
              disableOnUsageLimit: true,
            },
          },
          {
            refusalFailback: {
              enabled: true,
              target: targetSelection,
              enabledAt: bootEnabledAt,
            },
            failbackWorker: false,
          },
          ({ startedTurns }) =>
            Effect.gen(function* () {
              const tid = yield* startUserThread("dispatch-guards", sourceSelection);
              const failed = yield* awaitThread(tid, isSettledRuns(1));
              const sourceRunId = failed.runs[0]!.id;

              const dispatchFailback = (suffix: string, modelSelection: ModelSelection) => ({
                type: "message.dispatch" as const,
                commandId: CommandId.make(`${REFUSAL_FAILBACK_ID_PREFIX}${sourceRunId}:${suffix}`),
                messageId: MessageId.make(`${REFUSAL_FAILBACK_ID_PREFIX}${sourceRunId}:${suffix}`),
                threadId: tid,
                failoverChainId: sourceRunId,
                refusalFailbackOfRunId: sourceRunId,
                modelSelection,
                modelSelectionExplicit: true,
                text: "Explain memory protection.",
                attachments: [],
                dispatchMode: { type: "start_immediately" as const },
                createdBy: "user" as const,
                creationSource: "web" as const,
              });

              // 1. Target codex instance is spent while codex_peer is healthy: fail closed, no pool failover.
              const poolError = yield* ThreadManagement.ThreadManagementService.use((threads) =>
                threads.dispatch(dispatchFailback("pool", targetSelection)),
              ).pipe(Effect.flip);
              expect(poolError._tag).toBe("OrchestratorDispatchError");
              expect(yield* Ref.get(startedTurns)).not.toContain(codexPeerInstance);

              // 2. Target changed (different options/model) before Orchestrator acquires lock: reject.
              const changedTargetError = yield* Orchestrator.OrchestratorV2.use((o) =>
                o.dispatch(dispatchFailback("stale-target", peerSelection)),
              ).pipe(Effect.flip);
              expect(changedTargetError._tag).toBe("OrchestratorDispatchError");
              expect(String(changedTargetError.cause)).toContain("target changed");

              // 3. User disabled refusal failback before Orchestrator acquires lock: reject.
              yield* ServerSettings.ServerSettingsService.use((s) =>
                s.updateSettings({ refusalFailback: { enabled: false } }),
              );
              const disabledError = yield* Orchestrator.OrchestratorV2.use((o) =>
                o.dispatch(dispatchFailback("disabled", targetSelection)),
              ).pipe(Effect.flip);
              expect(disabledError._tag).toBe("OrchestratorDispatchError");
              expect(String(disabledError.cause)).toContain("disabled");

              // 4. Re-enable with peerSelection (stamped before run via updateSettings? No, stamp is now,
              // so test settled check with a fresh thread refused after re-enabling).
              yield* ServerSettings.ServerSettingsService.use((s) =>
                s.updateSettings({
                  refusalFailback: { enabled: true, target: peerSelection },
                }),
              );
              const tid2 = yield* startUserThread("dispatch-settled", sourceSelection);
              const failed2 = yield* awaitThread(tid2, isSettledRuns(1));
              const sourceRunId2 = failed2.runs[0]!.id;
              yield* Orchestrator.OrchestratorV2.use((o) =>
                o.dispatch({
                  type: "thread.settle",
                  commandId: CommandId.make("settle:dispatch-settled"),
                  threadId: tid2,
                }),
              );
              const settledError = yield* Orchestrator.OrchestratorV2.use((o) =>
                o.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`${REFUSAL_FAILBACK_ID_PREFIX}${sourceRunId2}:settled`),
                  messageId: MessageId.make(`${REFUSAL_FAILBACK_ID_PREFIX}${sourceRunId2}:settled`),
                  threadId: tid2,
                  failoverChainId: sourceRunId2,
                  refusalFailbackOfRunId: sourceRunId2,
                  modelSelection: peerSelection,
                  modelSelectionExplicit: true,
                  text: "Explain memory protection.",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                }),
              ).pipe(Effect.flip);
              expect(settledError._tag).toBe("OrchestratorDispatchError");
              expect(String(settledError.cause)).toContain("Thread is settled");

              const finalProjection = yield* Orchestrator.OrchestratorV2.use((o) =>
                o.getThreadProjection(tid),
              );
              const finalProjection2 = yield* Orchestrator.OrchestratorV2.use((o) =>
                o.getThreadProjection(tid2),
              );
              expect(finalProjection.runs).toHaveLength(1);
              expect(finalProjection2.runs).toHaveLength(1);
            }),
        );
      }),
  );

  effectIt.live(
    "persists skip rationale receipt when target model is not offered and dispatches no run",
    () =>
      Effect.gen(function* () {
        const receiptWritten = yield* Deferred.make<CommandId>();
        const bootEnabledAt = DateTime.formatIso(
          DateTime.subtract(yield* DateTime.now, { minutes: 1 }),
        );
        const result = yield* runFailbackRuntime(
          {
            [claudeInstance]: {
              driver: claudeDriver,
              models: ["claude-opus-5-5"],
              failure: claudeSafetyFailure,
            },
            [openCodeInstance]: {
              driver: openCodeDriver,
              models: ["uni/medium-gpt"],
            },
          },
          {
            refusalFailback: {
              enabled: true,
              target: { instanceId: openCodeInstance, model: "missing-model" },
              enabledAt: bootEnabledAt,
            },
            onRejectedReceipt: (commandId) =>
              Deferred.succeed(receiptWritten, commandId).pipe(Effect.asVoid),
          },
          () =>
            Effect.gen(function* () {
              const tid = yield* startUserThread("missing-model", sourceSelection);
              const projection = yield* awaitThread(tid, isSettledRuns(1));
              const commandId = yield* Deferred.await(receiptWritten);
              const receipt = yield* CommandReceiptStore.CommandReceiptStoreV2.use((store) =>
                store.getByCommandId(commandId),
              );
              const finalProjection = yield* Orchestrator.OrchestratorV2.use((o) =>
                o.getThreadProjection(tid),
              );
              return { projection, finalProjection, receipt };
            }),
        );

        expect(result.finalProjection.runs).toHaveLength(1);
        expect(Option.isSome(result.receipt)).toBe(true);
        if (Option.isSome(result.receipt)) {
          expect(result.receipt.value.status).toBe("rejected");
          expect(result.receipt.value.error).toContain("does not offer canonical model");
        }
      }),
  );

  effectIt.live(
    "commits a rejected receipt when dispatch fails on an unreceipted mode-ceiling rejection",
    () =>
      Effect.gen(function* () {
        const receiptWritten = yield* Deferred.make<CommandId>();
        const dispatchCalls = yield* Ref.make(0);
        const bootEnabledAt = DateTime.formatIso(
          DateTime.subtract(yield* DateTime.now, { minutes: 1 }),
        );
        const result = yield* runFailbackRuntime(
          {
            [claudeInstance]: {
              driver: claudeDriver,
              models: ["claude-opus-5-5"],
              failure: claudeSafetyFailure,
            },
            [codexInstance]: {
              driver: codexDriver,
              models: ["gpt-6-astra"],
            },
          },
          {
            refusalFailback: {
              enabled: true,
              target: targetSelection,
              enabledAt: bootEnabledAt,
            },
            onRejectedReceipt: (commandId) =>
              Deferred.succeed(receiptWritten, commandId).pipe(Effect.asVoid),
            failbackDispatchOverride: (command) =>
              Ref.update(dispatchCalls, (n) => n + 1).pipe(
                Effect.andThen(
                  Effect.fail(
                    new Orchestrator.OrchestratorRuntimeModeAboveCeilingError({
                      commandId: command.commandId,
                      threadId: command.type === "message.dispatch" ? command.threadId : threadId,
                      refused: "turn",
                      runtimeMode: "full-access",
                      maxRuntimeMode: "approval-required",
                      organization: "TestOrg",
                    }),
                  ),
                ),
              ),
          },
          () =>
            Effect.gen(function* () {
              const tid = yield* startUserThread("ceiling-reject", sourceSelection);
              yield* awaitThread(tid, isSettledRuns(1));
              const commandId = yield* Deferred.await(receiptWritten);
              const receipt = yield* CommandReceiptStore.CommandReceiptStoreV2.use((store) =>
                store.getByCommandId(commandId),
              );
              const finalProjection = yield* Orchestrator.OrchestratorV2.use((o) =>
                o.getThreadProjection(tid),
              );
              return { finalProjection, receipt };
            }),
        );

        expect(yield* Ref.get(dispatchCalls)).toBe(1);
        expect(result.finalProjection.runs).toHaveLength(1);
        expect(Option.isSome(result.receipt)).toBe(true);
        if (Option.isSome(result.receipt)) {
          expect(result.receipt.value.status).toBe("rejected");
        }
      }),
  );
});
