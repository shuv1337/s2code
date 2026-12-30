import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PROJECT_ASSIGNMENT_THREAD_PREFIX } from "@t3tools/contracts/environment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import { layer as layerHandlers, normalizeAnswerKeys, queueEntry } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it.effect("t3_queue edit keeps the context a person attached to the waiting message", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const model = "gpt-5";
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  const layerDependencies = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-queue-edit",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    }),
    ProviderRegistryMock.layer([]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "client:queue-edit",
      thread: undefined,
      client: { sessionId: "queue-edit", label: "Test", access: "full-access" as const },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const toolkit = yield* ThreadToolkit;
    const threadId = ThreadId.make("thread:queue-edit");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:queue-edit"),
      title: "Queue edit",
      modelSelection: { instanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const terminal = (id: string) =>
      ({
        version: 1,
        kind: "terminal",
        contextId: ComposerContextId.make(id),
        label: id,
        terminalId: id,
        terminalLabel: id,
        lineStart: 1,
        lineEnd: 1,
        text: `${id} failed`,
      }) as const;
    const [build, tests] = ["build", "tests"].map(
      (id) => `[${id}](t3-context://v1/terminal/${id})`,
    );
    for (const [id, text] of [
      ["active", "Work"],
      [
        "waiting",
        `Fix ${build} and ${tests} on [vps](t3-context://v1/environment/vps), then ${build} again`,
      ],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${id}`),
        threadId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        // A record whose link was already gone from the text stays out.
        context: {
          version: 1,
          records: [
            ...["build", "tests", "removed"].map(terminal),
            {
              version: 1,
              kind: "environment",
              contextId: ComposerContextId.make("vps"),
              label: "vps",
              environmentId: EnvironmentId.make("vps"),
            },
          ],
        },
        dispatchMode: { type: id === "active" ? "start_immediately" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const queuedRunId = runs.find((run) => run.userMessageId === "waiting")!.id;
    const edit = Effect.fnUntraced(function* (text: string) {
      yield* toolkit
        .handle("t3_queue", { action: "edit", threadId, queuedRunId, text })
        .pipe(Stream.unwrap, Stream.runDrain);
      const { messages } = yield* orchestrator.getThreadProjection(threadId);
      return messages.find((message) => message.id === "waiting")!.text;
    });

    // The machine is a word of the old sentence, so it stays out.
    expect(yield* edit("Run the tests")).toBe(`Run the tests\n\n${build} ${tests}`);
    expect(yield* edit(`Fix ${tests} first`)).toBe(`Fix ${tests} first\n\n${build}`);
    expect(yield* edit(`${build}, then ${tests}`)).toBe(`${build}, then ${tests}`);
    // An empty edit stays refused instead of sending the links alone.
    expect(yield* edit(" ")).toBe(`${build}, then ${tests}`);
    // Compaction runs only when the command is the whole text.
    expect(yield* edit("/compact")).toBe("/compact");
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(Layer.provideMerge(layerDependencies)),
    ),
  );
});

it.effect(
  "t3_thread_configure enforces a project assignment's destination-project defaultRuntimeMode ceiling",
  () => {
    const instanceId = ProviderInstanceId.make("codex");
    const model = "gpt-5";
    const clampedProjectId = ProjectId.make("project:clamped-assignment");
    const clampedAssignmentId = ThreadId.make(PROJECT_ASSIGNMENT_THREAD_PREFIX + "clamped");
    const widenedAssignmentId = ThreadId.make(PROJECT_ASSIGNMENT_THREAD_PREFIX + "widened");
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      model,
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns: [],
    });
    const base = McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-assignment-configure-ceiling",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
      settings: {
        projectSettingsOverrides: {
          [clampedProjectId]: { defaultRuntimeMode: "approval-required" },
        },
      },
    });
    const layerDependencies = Layer.mergeAll(
      base,
      ThreadMetadataMcpService.layer.pipe(Layer.provide(base)),
      ProviderRegistryMock.layer([
        {
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          checkedAt: "2026-08-01T00:00:00.000Z",
          auth: { status: "authenticated" },
          models: [
            {
              slug: model,
              name: model,
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "agentMode",
                    label: "Agent mode",
                    type: "select",
                    role: "mode",
                    currentValue: "default",
                    options: [
                      { id: "default", label: "Default" },
                      { id: "yolo", label: "Yolo" },
                    ],
                  },
                ],
              },
            },
          ],
          skills: [],
          slashCommands: [],
        },
      ]),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-local"),
        requestNamespace: "client:assignment-configure",
        thread: undefined,
        client: {
          sessionId: "assignment-configure",
          label: "Test",
          access: "full-access" as const,
        },
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
      }),
    );

    const runConfigure = (
      toolkit: Effect.Success<typeof ThreadToolkit>,
      input: Parameters<typeof toolkit.handle<"t3_thread_configure">>[1],
    ) =>
      toolkit.handle("t3_thread_configure", input).pipe(
        Stream.unwrap,
        Stream.runLast,
        Effect.map((last) => {
          if (last._tag !== "Some") throw new Error("Expected a tool result");
          return last.value;
        }),
      );

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const toolkit = yield* ThreadToolkit;
      const ordinaryThreadId = ThreadId.make("thread:ordinary-supervised");
      for (const [threadId, runtimeMode] of [
        [clampedAssignmentId, "approval-required"],
        [widenedAssignmentId, "full-access"],
        [ordinaryThreadId, "approval-required"],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId: clampedProjectId,
          title: `Assignment ${runtimeMode}`,
          modelSelection: { instanceId, model },
          runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
      }

      // Clamped assignment cannot receive an agent-mode option even from a full-access caller.
      const modePickRefused = yield* runConfigure(toolkit, {
        threadId: clampedAssignmentId,
        modelSelection: {
          instanceId,
          model,
          options: [{ id: "agentMode", value: "yolo" }],
        },
      });
      expect(modePickRefused).toMatchObject({
        isFailure: true,
        result: { code: "runtime_mode_escalation_denied" },
      });

      // Non-widening configuration still works on the clamped assignment.
      const allowed = yield* runConfigure(toolkit, {
        threadId: clampedAssignmentId,
        autoSettle: false,
      });
      expect(allowed.isFailure).toBe(false);

      // writesThreads also refuses targeting an assignment running above its project ceiling.
      const targetAboveCeiling = yield* runConfigure(toolkit, {
        threadId: widenedAssignmentId,
        autoSettle: false,
      });
      expect(targetAboveCeiling).toMatchObject({
        isFailure: true,
        result: { code: "runtime_mode_escalation_denied" },
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("run:widened"),
        threadId: widenedAssignmentId,
        messageId: MessageId.make("msg:widened"),
        text: "Work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const callerScope = {
        ...(yield* McpInvocationContext.McpInvocationContext),
        thread: {
          threadId: widenedAssignmentId,
          providerInstanceId: instanceId,
          providerSessionId: ProviderSessionId.make("s"),
          subagent: false,
        },
        client: undefined,
      };
      expect(
        yield* runConfigure(toolkit, {
          threadId: ordinaryThreadId,
          modelSelection: { instanceId, model, options: [{ id: "agentMode", value: "yolo" }] },
        }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope)),
      ).toMatchObject({ isFailure: true, result: { code: "runtime_mode_escalation_denied" } });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  },
);
