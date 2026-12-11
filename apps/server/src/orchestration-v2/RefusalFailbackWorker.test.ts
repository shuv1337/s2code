import {
  ChatAttachmentId,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type { ProjectionRecords } from "./ProjectionStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RefusalFailbackWorker from "./RefusalFailbackWorker.ts";
import {
  REFUSAL_FAILBACK_ID_PREFIX,
  formatRefusalFailbackRationale,
  refusalFailbackDecision,
} from "./RefusalFailbackWorker.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

type Projection = ProjectionRecords<"runs" | "turnItems" | "runtimeRequests">;

const claudeDriver = ProviderDriverKind.make("claudeAgent");
const codexDriver = ProviderDriverKind.make("codex");
const openCodeDriver = ProviderDriverKind.make("opencode");
const cursorDriver = ProviderDriverKind.make("cursor");

const claudeInstance = ProviderInstanceId.make("claudeAgent");
const claudeBackupInstance = ProviderInstanceId.make("claude_backup");
const codexInstance = ProviderInstanceId.make("codex");
const openCodeInstance = ProviderInstanceId.make("opencode");
const cursorInstance = ProviderInstanceId.make("cursor");

const projectId = ProjectId.make("project:failback");
const threadId = ThreadId.make("thread:failback");
const runId = RunId.make("run:refused");
const rootNodeId = NodeId.make("node:refused");
const userMessageId = MessageId.make("message:user-1");
const at = DateTime.makeUnsafe("2026-12-11T00:00:00.000Z");
const nowMs = DateTime.toEpochMillis(at);

const sourceSelection = { instanceId: claudeInstance, model: "claude-opus-5-5" };
const targetSelection = { instanceId: codexInstance, model: "gpt-6-astra" };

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
  failure: {
    class: "provider_error",
    code: "api_error_400",
    retryable: null,
    message:
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Output blocked by content filtering policy"}}',
  },
};

const makeProvider = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  models: ReadonlyArray<string>,
  overrides?: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-11T00:00:00.000Z",
  models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
  ...overrides,
});

const baseProviders: ReadonlyArray<ServerProvider> = [
  makeProvider(claudeInstance, claudeDriver, ["claude-opus-5-5", "claude-sonnet-5-5"]),
  makeProvider(claudeBackupInstance, claudeDriver, ["claude-sonnet-5-5"]),
  makeProvider(codexInstance, codexDriver, ["gpt-6-astra"]),
  makeProvider(openCodeInstance, openCodeDriver, [
    "anthropic/claude-sonnet-5-5",
    "openai/gpt-5",
    "openrouter/auto",
    "opencode/big-pickle",
  ]),
  makeProvider(cursorInstance, cursorDriver, ["auto", "claude-opus-4-8", "openai/gpt-5"]),
];

const baseSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  refusalFailback: {
    enabled: true,
    target: targetSelection,
  },
  providerInstances: {
    [claudeInstance]: { driver: claudeDriver, enabled: true },
    [claudeBackupInstance]: { driver: claudeDriver, enabled: true },
    [codexInstance]: { driver: codexDriver, enabled: true },
    [openCodeInstance]: { driver: openCodeDriver, enabled: true },
    [cursorInstance]: { driver: cursorDriver, enabled: true },
  },
} as typeof DEFAULT_SERVER_SETTINGS;

function makeProjection(overrides?: {
  readonly thread?: object;
  readonly run?: object;
  readonly extraRuns?: ReadonlyArray<object>;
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
  it("dispatches one deterministic message.dispatch preserving original text and attachments", () => {
    const decision = decide({
      projection: {
        extraTurnItems: [
          { type: "user_message", id: "item:u1", runId, nodeId: rootNodeId },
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

  it("allows cross-vendor failback to a multi-vendor driver with an explicit different vendor prefix", () => {
    const decision = decide({
      settings: {
        ...baseSettings,
        refusalFailback: {
          enabled: true,
          target: { instanceId: openCodeInstance, model: "openai/gpt-5" },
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

  it.each<{
    readonly name: string;
    readonly overrides: Parameters<typeof decide>[0];
    readonly expectedReasonPart: string;
    readonly recordReceipt: boolean;
  }>([
    {
      name: "feature disabled (OFF by default)",
      overrides: {
        settings: { ...baseSettings, refusalFailback: { enabled: false, target: targetSelection } },
      },
      expectedReasonPart: "disabled",
      recordReceipt: false,
    },
    {
      name: "target unset",
      overrides: {
        settings: { ...baseSettings, refusalFailback: { enabled: true, target: null } },
      },
      expectedReasonPart: "No refusal failback target",
      recordReceipt: false,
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
      expectedReasonPart: "active or queued",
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
      expectedReasonPart: "mutating activity",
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
      expectedReasonPart: "mutating activity",
      recordReceipt: true,
    },
    {
      name: "run had dynamic_tool mutating activity",
      overrides: {
        projection: {
          extraTurnItems: [{ type: "dynamic_tool", id: "item:tool", runId, nodeId: rootNodeId }],
        },
      },
      expectedReasonPart: "mutating activity",
      recordReceipt: true,
    },
    {
      name: "run had subagent mutating activity",
      overrides: {
        projection: {
          extraTurnItems: [{ type: "subagent", id: "item:sub", runId, nodeId: rootNodeId }],
        },
      },
      expectedReasonPart: "mutating activity",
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
      expectedReasonPart: "mutating activity",
      recordReceipt: true,
    },
    {
      name: "missing original user message",
      overrides: { hasUserMessageOverride: true, userMessage: undefined },
      expectedReasonPart: "cannot be re-sent safely",
      recordReceipt: true,
    },
    {
      name: "same provider instance as refusing run",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: {
            enabled: true,
            target: { instanceId: claudeInstance, model: "claude-sonnet-5-5" },
          },
        },
      },
      expectedReasonPart: "same provider instance",
      recordReceipt: true,
    },
    {
      name: "different instance but same single-vendor driver (claudeAgent -> claude_backup)",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: {
            enabled: true,
            target: { instanceId: claudeBackupInstance, model: "claude-sonnet-5-5" },
          },
        },
      },
      expectedReasonPart: "same upstream vendor (anthropic)",
      recordReceipt: true,
    },
    {
      name: "different driver but same upstream vendor (claudeAgent -> opencode anthropic/*)",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: {
            enabled: true,
            target: { instanceId: openCodeInstance, model: "anthropic/claude-sonnet-5-5" },
          },
        },
      },
      expectedReasonPart: "same upstream vendor (anthropic)",
      recordReceipt: true,
    },
    {
      name: "indeterminate target upstream vendor (cursor auto)",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: {
            enabled: true,
            target: { instanceId: cursorInstance, model: "auto" },
          },
        },
      },
      expectedReasonPart: "could not determine upstream vendor for failback target",
      recordReceipt: true,
    },
    {
      name: "indeterminate target upstream vendor (opencode openrouter/auto)",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: {
            enabled: true,
            target: { instanceId: openCodeInstance, model: "openrouter/auto" },
          },
        },
      },
      expectedReasonPart: "could not determine upstream vendor for failback target",
      recordReceipt: true,
    },
    {
      name: "indeterminate source upstream vendor (opencode/big-pickle)",
      overrides: {
        projection: {
          thread: { providerInstanceId: openCodeInstance },
          run: {
            providerInstanceId: openCodeInstance,
            modelSelection: { instanceId: openCodeInstance, model: "opencode/big-pickle" },
          },
          failure: {
            failure: {
              class: "provider_error",
              code: "APIError",
              message: "Output blocked by content filtering policy",
            },
          },
        },
      },
      expectedReasonPart: "could not determine upstream vendor for refusing provider",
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
                at: "2026-12-11T00:00:00.000Z",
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
      name: "target model not offered by provider",
      overrides: {
        settings: {
          ...baseSettings,
          refusalFailback: {
            enabled: true,
            target: { instanceId: codexInstance, model: "gpt-nonexistent" },
          },
        },
      },
      expectedReasonPart: "does not offer model",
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

describe("RefusalFailbackWorker layer idempotency", () => {
  effectIt.effect(
    "dispatches at most once per refused runId even when run.updated fires repeatedly",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const firstDispatchDone = yield* Deferred.make<void>();
        const secondEventSettled = yield* Deferred.make<void>();
        const settingsReads = yield* Ref.make(0);

        const persistenceLayer = Layer.mergeAll(
          CommandReceiptStore.layer,
          EventSink.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                EventStore.layer,
                ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
                CommandReceiptStore.layer,
              ),
            ),
          ),
        ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

        const stubOrchestrator = Layer.succeed(
          Orchestrator.OrchestratorV2,
          Orchestrator.OrchestratorV2.of({
            streamDomainEvents: Stream.fromQueue(events),
            getShellSnapshot: () => Effect.succeed({ snapshotSequence: 0, threads: [] }),
            getThreadRecords: () => Effect.succeed(makeProjection()),
            getMessagesById: () => Effect.succeed(new Map([[userMessageId, baseUserMessage]])),
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
        );

        const stubThreads = Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const eventSink = yield* EventSink.EventSinkV2;
            return ThreadManagement.ThreadManagementService.of({
              dispatch: (command: OrchestrationV2ServerCommand) =>
                Effect.gen(function* () {
                  yield* eventSink.commitRejectedCommand({
                    commandId: command.commandId,
                    threadId: command.type === "message.dispatch" ? command.threadId : threadId,
                    commandType: command.type,
                    rejectedAt: at,
                    error: "recorded-receipt-for-test",
                  });
                  yield* Ref.update(dispatched, (list) => [...list, command]);
                  yield* Deferred.succeed(firstDispatchDone, undefined);
                  return { sequence: 2 };
                }),
            } as unknown as ThreadManagement.ThreadManagementService["Service"]);
          }),
        );

        const stubSettings = Layer.succeed(
          ServerSettings.ServerSettingsService,
          ServerSettings.ServerSettingsService.of({
            getSettings: Ref.updateAndGet(settingsReads, (n) => n + 1).pipe(
              Effect.tap((count) =>
                // 1: initial sweep, 2: first failed event, 3: second failed event
                count >= 3 ? Deferred.succeed(secondEventSettled, undefined) : Effect.void,
              ),
              Effect.as(baseSettings),
            ),
          } as unknown as ServerSettings.ServerSettingsService["Service"]),
        );

        const stubRegistry = Layer.succeed(
          ProviderRegistry.ProviderRegistry,
          ProviderRegistry.ProviderRegistry.of({
            getProviders: Effect.succeed(baseProviders),
            streamChanges: Stream.empty,
          } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        );

        const workerLayer = RefusalFailbackWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              stubOrchestrator,
              stubThreads.pipe(Layer.provide(persistenceLayer)),
              stubSettings,
              stubRegistry,
              persistenceLayer,
            ),
          ),
        );

        const failedEvent = {
          type: "run.updated",
          payload: { id: runId, threadId, status: "failed" },
        } as unknown as OrchestrationV2DomainEvent;

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Layer.build(workerLayer);
            yield* Queue.offer(events, failedEvent);
            yield* Deferred.await(firstDispatchDone);
            // Re-emitting the same failed run event hits the persisted SQLite command receipt.
            yield* Queue.offer(events, failedEvent);
            yield* Deferred.await(secondEventSettled);
          }),
        );

        const sent = yield* Ref.get(dispatched);
        expect(sent).toHaveLength(1);
        expect(sent[0]?.commandId).toBe(CommandId.make(`${REFUSAL_FAILBACK_ID_PREFIX}${runId}`));
      }),
  );

  effectIt.effect(
    "persists skip rationale receipt when vendor is indeterminate and never dispatches",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const receiptWritten = yield* Deferred.make<void>();

        const persistenceLayer = Layer.mergeAll(
          CommandReceiptStore.layer,
          EventSink.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                EventStore.layer,
                ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
                CommandReceiptStore.layer,
              ),
            ),
          ),
        ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

        const stubOrchestrator = Layer.succeed(
          Orchestrator.OrchestratorV2,
          Orchestrator.OrchestratorV2.of({
            streamDomainEvents: Stream.fromQueue(events),
            getShellSnapshot: () => Effect.succeed({ snapshotSequence: 0, threads: [] }),
            getThreadRecords: () => Effect.succeed(makeProjection()),
            getMessagesById: () => Effect.succeed(new Map([[userMessageId, baseUserMessage]])),
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
        );

        const stubThreads = Layer.succeed(
          ThreadManagement.ThreadManagementService,
          ThreadManagement.ThreadManagementService.of({
            dispatch: (command: OrchestrationV2ServerCommand) =>
              Ref.update(dispatched, (list) => [...list, command]).pipe(Effect.as({ sequence: 2 })),
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        );

        const indeterminateSettings = {
          ...baseSettings,
          refusalFailback: {
            enabled: true,
            target: { instanceId: cursorInstance, model: "auto" },
          },
        };

        const stubSettings = Layer.succeed(
          ServerSettings.ServerSettingsService,
          ServerSettings.ServerSettingsService.of({
            getSettings: Effect.succeed(indeterminateSettings),
          } as unknown as ServerSettings.ServerSettingsService["Service"]),
        );

        const stubRegistry = Layer.succeed(
          ProviderRegistry.ProviderRegistry,
          ProviderRegistry.ProviderRegistry.of({
            getProviders: Effect.succeed(baseProviders),
            streamChanges: Stream.empty,
          } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        );

        const spyEventSink = Layer.effect(
          EventSink.EventSinkV2,
          Effect.gen(function* () {
            const realSink = yield* EventSink.EventSinkV2;
            return EventSink.EventSinkV2.of({
              ...realSink,
              commitRejectedCommand: (input) =>
                realSink
                  .commitRejectedCommand(input)
                  .pipe(Effect.tap(() => Deferred.succeed(receiptWritten, undefined))),
            });
          }),
        ).pipe(Layer.provide(persistenceLayer));

        const workerLayer = Layer.merge(
          RefusalFailbackWorker.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                persistenceLayer,
                stubOrchestrator,
                stubThreads,
                stubSettings,
                stubRegistry,
                spyEventSink,
              ),
            ),
          ),
          persistenceLayer,
        );

        const failedEvent = {
          type: "run.updated",
          payload: { id: runId, threadId, status: "failed" },
        } as unknown as OrchestrationV2DomainEvent;

        const storedReceipt = yield* Effect.scoped(
          Effect.gen(function* () {
            const services = yield* Layer.build(workerLayer);
            yield* Queue.offer(events, failedEvent);
            yield* Deferred.await(receiptWritten);
            const receiptStore = yield* CommandReceiptStore.CommandReceiptStoreV2.pipe(
              Effect.provide(services),
            );
            return yield* receiptStore.getByCommandId(
              CommandId.make(`${REFUSAL_FAILBACK_ID_PREFIX}${runId}`),
            );
          }),
        );

        expect(yield* Ref.get(dispatched)).toHaveLength(0);
        expect(Option.isSome(storedReceipt)).toBe(true);
        if (Option.isSome(storedReceipt)) {
          expect(storedReceipt.value.error).toContain(
            "could not determine upstream vendor for failback target",
          );
        }
      }),
  );
});
