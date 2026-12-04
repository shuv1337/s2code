import type { ListRunsOptions, SDKAgent } from "@cursor/sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import * as NodeDiagnosticsChannel from "node:diagnostics_channel";

import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { makeCursorAdapterV2 } from "./adapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import { runCursorSdkWorkerWithStdio } from "./CursorAgentSdkWorker.ts";
import {
  type CursorWorkerRequest,
  encodeWorkerFrame,
  decodeWorkerFrame,
  deserializeRunResult,
  type CursorWorkerMessage,
} from "./CursorAgentSdkWorkerProtocol.ts";
import * as CursorSdk from "./CursorSdk.ts";
import { forwardCursorSdkDiagnosticLine } from "./cursorRetry.ts";

const cursorSdkMock = vi.hoisted(() => {
  const closeExecutionOrder: Array<string> = [];
  const runOperations: Array<string> = [];
  let agentCloseFailure: unknown;
  // The local store lists runs oldest first, like the real SDK.
  let storedRuns: Array<{ readonly id: string; readonly status: string }> = [];
  const runWait = vi.fn(async () => ({
    id: "run-cursor-agent-sdk-test",
    requestId: "request-cursor-agent-sdk-test",
    status: "finished",
    result: "ok",
    model: { id: "default" },
    durationMs: 1,
  }));
  const runCancel = vi.fn(async () => {});
  const runSteer = vi.fn(async () => "complete_delivered" as const);
  const agentClose = vi.fn(() => {
    closeExecutionOrder.push("sdk:agent.close");
    if (agentCloseFailure !== undefined) {
      throw agentCloseFailure;
    }
  });
  const send = vi.fn(
    async (
      _message: unknown,
      options: { readonly onDelta?: (input: { readonly update: unknown }) => Promise<void> },
    ) => {
      runOperations.push("run.start");
      if (storedRuns.some((run) => run.status === "running")) {
        throw new Error("Agent agent-cursor-agent-sdk-test already has active run");
      }
      await options.onDelta?.({
        update: {
          type: "assistant-message-chunk",
          text: "hello",
        },
      });
      return {
        id: "run-cursor-agent-sdk-test",
        agentId: "agent-cursor-agent-sdk-test",
        wait: runWait,
        cancel: runCancel,
        steer: runSteer as typeof runSteer | undefined,
      };
    },
  );
  const create = vi.fn(async (_options?: unknown) => ({
    agentId: "agent-cursor-agent-sdk-test",
    send,
    close: agentClose,
  }));
  const resumeTurn = vi.fn<NonNullable<SDKAgent["resumeTurn"]>>();
  const resume = vi.fn(async () => ({
    agentId: "agent-cursor-agent-sdk-test",
    send,
    resumeTurn,
    close: agentClose,
  }));
  const listRuns = vi.fn(async (_agentId: string, options?: ListRunsOptions) => {
    runOperations.push("agent.listRuns");
    // Mirrors the SDK's opaque cursor pagination with its default page size of 50.
    const offset = options?.cursor === undefined ? 0 : Number(options.cursor);
    const end = offset + (options?.limit ?? 50);
    return {
      items: storedRuns.slice(offset, end),
      ...(end < storedRuns.length ? { nextCursor: String(end) } : {}),
    };
  });
  const cancelRun = vi.fn(async (runId: string) => {
    runOperations.push("agent.cancelRun");
    storedRuns = storedRuns.map((run) =>
      run.id === runId ? { ...run, status: "cancelled" } : run,
    );
  });

  const sqliteOpen = vi.fn<() => Promise<unknown>>(async () => undefined);

  return {
    agentClose,
    cancelRun,
    closeExecutionOrder,
    create,
    listRuns,
    resume,
    resumeTurn,
    runOperations,
    runCancel,
    runSteer,
    runWait,
    send,
    sqliteOpen,
    setAgentCloseFailure: (failure: unknown) => {
      agentCloseFailure = failure;
    },
    setStoredRuns: (runs: Array<{ readonly id: string; readonly status: string }>) => {
      storedRuns = runs;
    },
  };
});

vi.mock("./sdk.ts", () => ({
  loadCursorSdk: () => ({
    Agent: {
      create: cursorSdkMock.create,
      resume: cursorSdkMock.resume,
      listRuns: cursorSdkMock.listRuns,
      cancelRun: cursorSdkMock.cancelRun,
      messages: {
        list: vi.fn(async () => []),
      },
    },
    createAgentPlatform: vi.fn(),
  }),
  loadCursorSqlite: () => ({ SqliteLocalAgentStore: { open: cursorSdkMock.sqliteOpen } }),
}));

const layerTest = CursorAgentSdk.layer.pipe(
  Layer.provide(
    Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, {
      native: {
        filePath: "cursor-agent-sdk-test.log",
        write: (event: unknown) =>
          Effect.sync(() => {
            if (
              typeof event === "object" &&
              event !== null &&
              Reflect.get(Reflect.get(event, "event"), "payload")?.type === "agent.close"
            ) {
              cursorSdkMock.closeExecutionOrder.push("protocol:agent.close");
            }
          }),
        close: () => Effect.void,
      },
      canonical: undefined,
    }),
  ),
  Layer.provide(CursorSdk.layer),
  Layer.provide(NodeServices.layer),
);

describe("CursorAgentSdkRunner", () => {
  it.effect.each([
    { message: "", fallback: true },
    { message: "Unknown error", fallback: true, status: 503 },
    { message: "Explicit SDK failure", fallback: false },
  ])("reports worker errors ($message)", ({ message, fallback, status }) =>
    Effect.gen(function* () {
      const input = yield* Queue.unbounded<Uint8Array>();
      const output = yield* Queue.unbounded<CursorWorkerMessage>();
      const releaseRun = Promise.withResolvers<void>();
      cursorSdkMock.send.mockImplementationOnce(async () => {
        NodeDiagnosticsChannel.channel("s2code.cursor.retry").publish({
          requestId: "request-worker",
          originalRequestId: "request-worker",
          attempt: 1,
          decision: "retry",
          turnEnded: false,
          checkpoint: "none",
          cause: new Error("Transport closed"),
        });
        const completion = releaseRun.promise.then(async () => {
          forwardCursorSdkDiagnosticLine(
            "cursor-sdk WARN [AGENT_ERROR_DIAGNOSTICS] requestId=request-worker decision=THROW authorization=hidden-secret",
          );
          NodeDiagnosticsChannel.channel("s2code.cursor.retry").publish({
            requestId: "request-worker",
            originalRequestId: "request-worker",
            attempt: 2,
            decision: "throw",
            turnEnded: false,
            checkpoint: "none",
            cause:
              status === undefined
                ? new Error(
                    "RetriableError: [internal] Tool service unavailable. Authorization: Token hidden-credential",
                  )
                : { status },
          });
          return { ...(await cursorSdkMock.runWait()), status: "error", error: { message } };
        });
        return {
          id: "run-worker",
          agentId: "agent-cursor-agent-sdk-test",
          wait: vi.fn(() => completion),
          cancel: cursorSdkMock.runCancel,
          steer: undefined,
        };
      });
      const send = (frame: CursorWorkerRequest) =>
        Queue.offer(input, new TextEncoder().encode(encodeWorkerFrame(frame)));
      const worker = yield* runCursorSdkWorkerWithStdio().pipe(
        Effect.provideService(
          Stdio.Stdio,
          Stdio.make({
            args: Effect.succeed([]),
            stdin: Stream.fromQueue(input),
            stdout: () =>
              Sink.forEach((line: string | Uint8Array) =>
                Queue.offer(output, decodeWorkerFrame(String(line)) as CursorWorkerMessage),
              ),
            stderr: () => Sink.drain,
          }),
        ),
        Effect.forkScoped,
      );
      const providerSessionId = ProviderSessionId.make("cursor-worker-diagnostics");
      yield* send({
        id: 1,
        type: "open",
        operation: "create",
        options: {},
        threadId: ThreadId.make("cursor-worker-diagnostics"),
        providerSessionId,
      });
      expect(yield* Queue.take(output)).toMatchObject({ type: "response", id: 1, ok: true });
      yield* send({ id: 2, type: "send", sessionId: 1, message: "continue" });
      expect(yield* Queue.take(output)).toMatchObject({
        type: "protocolLog",
        sessionId: 1,
        providerSessionId,
        event: {
          payload: { type: "run.retry", runId: "run-worker", diagnostic: { attempt: 1 } },
        },
      });
      expect(yield* Queue.take(output)).toMatchObject({ type: "response", id: 2, ok: true });
      releaseRun.resolve();
      expect(yield* Queue.take(output)).toMatchObject({
        type: "protocolLog",
        sessionId: 1,
        event: {
          payload: {
            type: "run.diagnostic",
            runId: "run-worker",
            message:
              "[AGENT_ERROR_DIAGNOSTICS] requestId=request-worker decision=THROW authorization=[REDACTED]",
          },
        },
      });
      expect(yield* Queue.take(output)).toMatchObject({
        type: "protocolLog",
        event: { payload: { type: "run.retry", diagnostic: { decision: "throw" } } },
      });
      const done = yield* Queue.take(output);
      assert(done.type === "runDone" && done.ok);
      if (status !== undefined) assert.equal(done.result.error?.status, status);
      const result = deserializeRunResult(done.result);
      yield* send({ id: 3, type: "close" });
      yield* Fiber.join(worker);

      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-worker-diagnostics");
      const modelSelection = { instanceId, model: "cursor-test" };
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd,
      });
      const adapter = yield* makeCursorAdapterV2({ instanceId, environment: { HOME: cwd } }).pipe(
        Effect.provide(TestProviderHost.layer({ cwd })),
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "agent-cursor-agent-sdk-test",
              listMessages: Effect.succeed([]),
              send: () =>
                Effect.succeed({
                  agentId: "agent-cursor-agent-sdk-test",
                  runId: "run-worker",
                  wait: Effect.succeed(result),
                  cancel: Effect.void,
                }),
              close: Effect.void,
            }),
        }),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn({
        threadId,
        modelSelection,
        runtimePolicy,
        providerThread,
        runId: RunId.make("worker-run"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("worker-attempt"),
        rootNodeId: NodeId.make("worker-root"),
        message: {
          messageId: MessageId.make("worker-message"),
          createdBy: "user",
          creationSource: "web",
          text: "continue",
          attachments: [],
        },
        appThread: {
          id: threadId,
          projectId: ProjectId.make("worker-project"),
          title: "Cursor worker",
          createdBy: "user",
          creationSource: "web",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          forkedFrom: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const terminal = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      expect(terminal).toMatchObject({
        _tag: "Some",
        value: {
          status: "failed",
          failure: {
            class: fallback ? "transport_error" : "provider_error",
            message: fallback
              ? status === undefined
                ? "RetriableError: [internal] Tool service unavailable. Authorization: [REDACTED]"
                : `HTTP ${status}`
              : message,
          },
        },
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          CursorSdk.layer.pipe(Layer.provideMerge(NodeServices.layer)),
          IdAllocator.layer,
          McpProviderSessions.layer,
        ),
      ),
    ),
  );

  it.effect("redacts nested completion errors before writing provider NDJSON", () =>
    Effect.gen(function* () {
      const lines: string[] = [];
      const log = CursorAgentSdk.makeCursorAgentSdkProtocolLogger({
        threadId: ThreadId.make("cursor-log"),
        providerSessionId: ProviderSessionId.make("cursor-log"),
        nativeEventLogger: {
          filePath: "cursor-log.ndjson",
          write: (record) =>
            Effect.sync(() => {
              lines.push(`${JSON.stringify(record)}\n`);
            }),
          close: () => Effect.void,
        },
      });
      assert(log !== undefined);
      yield* log({
        direction: "incoming",
        stage: "decoded",
        payload: {
          type: "run.completed",
          result: {
            id: "worker-run",
            status: "error",
            error: Object.assign(new Error("Authorization: Token private-message"), {
              code: "TOOL_SERVICE_UNAVAILABLE",
              status: 503,
              reason: "http:/user:private-reason@host/?key=private-query",
              cause: new Error("Authorization: Basic private-cause"),
            }),
          },
        },
      });
      assert.lengthOf(lines, 1);
      assert.notInclude(lines[0], "private-");
      expect(JSON.parse(lines[0]!)).toMatchObject({
        event: {
          payload: {
            result: {
              error: {
                message: "Authorization: [REDACTED]",
                reason: "[REDACTED_URL]",
                code: "TOOL_SERVICE_UNAVAILABLE",
                status: 503,
                cause: { message: "Authorization: [REDACTED]" },
              },
            },
          },
        },
      });
    }),
  );

  it.effect("logs an early retry failure under its run without recording request state", () =>
    Effect.gen(function* () {
      const events: CursorAgentSdk.CursorAgentSdkProtocolLogEvent[] = [];
      const retryCause = Object.assign(new Error("Checkpoint persistence failed"), {
        cause: Object.assign(new Error("disk full"), { code: "ENOSPC" }),
        request: { authorization: "must-not-be-logged", prompt: "private prompt" },
      });
      cursorSdkMock.send.mockImplementationOnce(async () => {
        NodeDiagnosticsChannel.channel("s2code.cursor.retry").publish({
          requestId: "request-cursor-agent-sdk-test",
          originalRequestId: "request-cursor-agent-sdk-test",
          attempt: 0,
          decision: "blocked_after_turn_ended",
          turnEnded: true,
          checkpoint: "none",
          cause: retryCause,
        });
        return {
          id: "run-cursor-agent-sdk-test",
          agentId: "agent-cursor-agent-sdk-test",
          wait: cursorSdkMock.runWait,
          cancel: cursorSdkMock.runCancel,
          steer: undefined,
        };
      });
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(
        () => (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      );
      const session = yield* runner.open({
        operation: "create",
        options: {},
        threadId: ThreadId.make("cursor-diagnostics"),
        providerSessionId: ProviderSessionId.make("cursor-diagnostics"),
      });
      const run = yield* session.send({ message: "hi" });
      yield* run.wait;
      const retry = events.find((event) => event.payload.type === "run.retry");
      assert.equal(retry?.payload.type, "run.retry");
      if (retry?.payload.type !== "run.retry") return;
      assert.equal(retry.payload.runId, "run-cursor-agent-sdk-test");
      assert.deepEqual(retry.payload.diagnostic.cause, {
        name: "Error",
        message: "Checkpoint persistence failed",
        cause: { name: "Error", message: "disk full", code: "ENOSPC" },
      });
      assert.deepEqual(
        events.map((event) => event.payload.type),
        ["agent.open", "agent.opened", "run.start", "run.started", "run.retry", "run.completed"],
      );
    }).pipe(Effect.provide(CursorSdk.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  );

  it.effect("resumes from the original store after the working directory changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-resume-" });
      const loaders = yield* Effect.promise(() =>
        vi.importActual<typeof import("./sdk.ts")>("./sdk.ts"),
      );
      const sdk = loaders.loadCursorSdk();
      const store = new sdk.JsonlLocalAgentStore(workspace);
      const storeCwd = `${workspace}/checkout`;
      const cwd = `${workspace}/worktree`;
      const platform = yield* Effect.promise(() =>
        sdk.createAgentPlatform({ localStore: store, workspaceRef: storeCwd }),
      );
      const { agent, run } = yield* Effect.promise(() =>
        platform.store.createAgent({ agentId: "agent-moved", workspaceRef: storeCwd }),
      );
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provideService(CursorSdk.CursorSdk, {
          load: loaders.loadCursorSdk,
          loadSqlite: loaders.loadCursorSqlite,
        }),
      );
      const session = yield* runner.open({
        operation: "resume",
        agentId: agent.agentId,
        storeCwd,
        options: { apiKey: "synthetic-cursor-key", local: { cwd, store } },
        threadId: ThreadId.make("moved-workspace"),
        providerSessionId: ProviderSessionId.make("moved-workspace"),
      });
      assert.equal(session.agentId, agent.agentId);
      assert.deepStrictEqual(yield* session.listMessages, []);
      assert.strictEqual(yield* session.readContextUsage!, undefined);

      // Cursor's conversation holds a run's request only once that run saved its own checkpoint.
      assert.isFalse(yield* session.runCheckpointed!());
      yield* Effect.promise(() => platform.store.markRunStarting(agent.agentId, run.runId));
      yield* Effect.promise(() =>
        platform.store.patchCheckpoint(agent.agentId, run.runId, {
          blobId: "checkpoint-1",
          storeKind: "local",
        }),
      );
      assert.isTrue(yield* session.runCheckpointed!());
      yield* Effect.promise(() =>
        platform.store.markRunTerminal(agent.agentId, run.runId, { status: "CANCELLED" }),
      );
      // This run predates resume metadata. Reaching model validation needs no Cursor account.
      const resumeFailure = yield* session.send({ message: "", resume: true }).pipe(Effect.flip);
      assert.match(String(resumeFailure.cause), /local SDK agents require an explicit `model`/i);
      const followUp = yield* Effect.promise(() =>
        platform.store.createFollowUpRun(agent.agentId, {}),
      );
      assert.isFalse(yield* session.runCheckpointed!(), "the follow-up has no checkpoint yet");
      assert.isTrue(yield* session.runCheckpointed!(run.runId));
      assert.isFalse(yield* session.runCheckpointed!(followUp.runId));
      yield* session.close;
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rewinds the agent to the state its first unwound run started from", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-rewind-" });
      const loaders = yield* Effect.promise(() =>
        vi.importActual<typeof import("./sdk.ts")>("./sdk.ts"),
      );
      const sdk = loaders.loadCursorSdk();
      const store = new sdk.JsonlLocalAgentStore(workspace);
      const platform = yield* Effect.promise(() =>
        sdk.createAgentPlatform({ localStore: store, workspaceRef: workspace }),
      );
      const { agent, run: first } = yield* Effect.promise(() =>
        platform.store.createAgent({ agentId: "agent-rewind", workspaceRef: workspace }),
      );
      const finishRun = (runId: string, state: string) =>
        Effect.promise(async () => {
          const checkpoint = await platform.checkpointStore.saveCheckpoint(agent.agentId, {
            toBinary: () => new TextEncoder().encode(state),
          });
          await platform.store.patchCheckpoint(agent.agentId, runId, checkpoint);
          await platform.store.markRunTerminal(agent.agentId, runId, { status: "FINISHED" });
          return checkpoint.blobId;
        });
      const followUp = Effect.promise(() => platform.store.createFollowUpRun(agent.agentId, {}));
      const head = Effect.promise(
        async () => (await platform.store.getAgent(agent.agentId))?.latestCheckpointRef?.blobId,
      );

      const afterFirst = yield* finishRun(first.runId, "after first");
      const second = yield* followUp;
      yield* finishRun(second.runId, "after second");
      const third = yield* followUp;
      const afterThird = yield* finishRun(third.runId, "after third");

      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provideService(CursorSdk.CursorSdk, {
          load: loaders.loadCursorSdk,
          loadSqlite: loaders.loadCursorSqlite,
        }),
      );
      const session = yield* runner.open({
        operation: "resume",
        agentId: agent.agentId,
        storeCwd: workspace,
        options: { apiKey: "synthetic-cursor-key", local: { cwd: workspace, store } },
        threadId: ThreadId.make("rewind"),
        providerSessionId: ProviderSessionId.make("rewind"),
      });

      yield* session.rewindAfterRun!(third.runId);
      assert.strictEqual(yield* head, afterThird, "nothing ran after the kept run");
      yield* session.rewindAfterRun!(first.runId);
      assert.strictEqual(yield* head, afterFirst);
      yield* session.close;
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("constructs without loading and reports first-use load failures as runner errors", () =>
    Effect.gen(function* () {
      const failure = new Error("missing SDK chunk");
      const load = vi.fn(() => {
        throw failure;
      });
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provideService(CursorSdk.CursorSdk, {
          load,
          loadSqlite: () => {
            throw new Error("unused SQLite");
          },
        }),
      );
      assert.strictEqual(load.mock.calls.length, 0);
      const result = yield* runner
        .open({
          operation: "create",
          options: {},
          threadId: ThreadId.make("lazy-load"),
          providerSessionId: ProviderSessionId.make("lazy-load"),
        })
        .pipe(Effect.exit);
      assert(Exit.isFailure(result));
      assert.deepStrictEqual(
        Cause.squash(result.cause),
        new CursorAgentSdk.CursorAgentSdkRunnerError({
          method: "agent.create",
          cause: failure,
        }),
      );
      assert.strictEqual(load.mock.calls.length, 1);
    }),
  );

  it.effect("recovers abandoned sends and leaves native resume conflicts to the SDK", () =>
    Effect.gen(function* () {
      cursorSdkMock.runOperations.length = 0;
      cursorSdkMock.listRuns.mockClear();
      cursorSdkMock.cancelRun.mockClear();
      cursorSdkMock.setStoredRuns([
        ...Array.from({ length: 50 }, (_, index) => ({
          id: `run-terminal-${index}`,
          status: index === 0 ? "cancelled" : "finished",
        })),
        { id: "run-stale", status: "running" },
      ]);

      const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
      const session = yield* runner.open({
        operation: "resume",
        agentId: "agent-cursor-agent-sdk-test",
        options: { model: { id: "default" }, mode: "agent", local: { cwd: process.cwd() } },
        threadId: ThreadId.make("thread-cursor-agent-sdk-stale-run-test"),
        providerSessionId: ProviderSessionId.make(
          "provider-session-cursor-agent-sdk-stale-run-test",
        ),
      });
      assert.deepStrictEqual(cursorSdkMock.runOperations, []);
      const busy = new Error("Agent agent-cursor-agent-sdk-test already has active run");
      cursorSdkMock.resumeTurn.mockRejectedValueOnce(busy);
      const failure = yield* session.send({ message: "", resume: true }).pipe(Effect.flip);
      assert.strictEqual(failure.cause, busy);
      assert.deepStrictEqual(cursorSdkMock.runOperations, []);

      const run = yield* session.send({ message: "continue" });
      yield* run.wait;

      assert.deepStrictEqual(cursorSdkMock.runOperations, [
        "run.start",
        "agent.listRuns",
        "agent.listRuns",
        "agent.cancelRun",
        "run.start",
      ]);
      assert.deepStrictEqual(cursorSdkMock.listRuns.mock.calls[0], [
        "agent-cursor-agent-sdk-test",
        { runtime: "local", cwd: process.cwd() },
      ]);
      assert.strictEqual(cursorSdkMock.listRuns.mock.calls.length, 2);
      assert.deepStrictEqual(cursorSdkMock.listRuns.mock.calls[1], [
        "agent-cursor-agent-sdk-test",
        { runtime: "local", cwd: process.cwd(), cursor: "50" },
      ]);
      assert.deepStrictEqual(cursorSdkMock.cancelRun.mock.calls[0], [
        "run-stale",
        {
          runtime: "local",
          cwd: process.cwd(),
        },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reports the SDK's startup phases only to the send that is starting", () =>
    Effect.gen(function* () {
      const publish = (phase: string) =>
        (Reflect.get(globalThis, Symbol.for("@cursor/sdk.startupPhase")) as Function)(phase);
      const startSend = cursorSdkMock.send.getMockImplementation()!;
      cursorSdkMock.send.mockImplementationOnce(async (message, options) => {
        await Promise.resolve();
        publish("plugins");
        return startSend(message, options);
      });
      const phases: Array<string> = [];
      const reported = yield* Deferred.make<void>();
      const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
      const session = yield* runner.open({
        operation: "create",
        options: {},
        threadId: ThreadId.make("thread-cursor-agent-sdk-phase"),
        providerSessionId: ProviderSessionId.make("provider-session-cursor-agent-sdk-phase"),
      });
      const run = yield* session.send({
        message: "start",
        onStartupPhase: (phase) =>
          Effect.sync(() => phases.push(phase)).pipe(
            Effect.andThen(Deferred.succeed(reported, undefined)),
          ),
      });
      yield* Deferred.await(reported);
      publish("mcp");
      yield* run.wait;

      assert.deepStrictEqual(phases, ["plugins"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps an agent's background shells and reports each start and end in order", () =>
    Effect.gen(function* () {
      const start = (conversationId: string, id: number) => {
        let complete: (completion: object) => void = () => {};
        const abort = vi.fn();
        const kept: unknown = (
          Reflect.get(globalThis, Symbol.for("@cursor/sdk.backgroundShell")) as Function
        )({
          conversationId,
          command: "sleep 60",
          shell: {
            id,
            pid: id + 1,
            abort,
            onComplete: (listener: typeof complete) => (complete = listener),
          },
        });
        return { kept, abort, complete: (completion: object) => complete(completion) };
      };
      const events: Array<object> = [];
      const stops: Array<() => void> = [];
      const reported = yield* Deferred.make<void>();
      const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
      const session = yield* runner.open({
        operation: "create",
        options: {},
        threadId: ThreadId.make("thread-cursor-agent-sdk-background"),
        providerSessionId: ProviderSessionId.make("provider-session-cursor-agent-sdk-background"),
      });
      const run = yield* session.send({
        message: "watch it",
        onBackgroundShell: (event) =>
          Effect.gen(function* () {
            if (event.type === "started") {
              const { stop, ...started } = event;
              stops.push(stop);
              events.push(started);
              return;
            }
            events.push(event);
            if (!event.stopped) yield* Deferred.succeed(reported, undefined);
          }),
      });
      yield* run.wait;

      const killed = start("agent-cursor-agent-sdk-test", 10);
      const finished = start("agent-cursor-agent-sdk-test", 20);
      const foreign = start("agent-someone-else", 30);
      killed.complete({ code: null, aborted: true });
      finished.complete({ code: 3, aborted: false, outputPath: "/terminals/20.txt" });
      yield* Deferred.await(reported);
      stops[0]!();

      assert.deepStrictEqual([killed.kept, finished.kept, foreign.kept], [true, true, false]);
      assert.strictEqual(killed.abort.mock.calls.length, 1);
      const shell = (id: string, pid: number) => ({ id, pid, command: "sleep 60" });
      assert.deepStrictEqual(events, [
        { ...shell("10", 11), type: "started" },
        { ...shell("20", 21), type: "started" },
        {
          ...shell("10", 11),
          type: "ended",
          stopped: true,
          exitCode: undefined,
          outputPath: undefined,
        },
        {
          ...shell("20", 21),
          type: "ended",
          stopped: false,
          exitCode: 3,
          outputPath: "/terminals/20.txt",
        },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("forwards Run.steer and reports a missing method as a follow-up", () =>
    Effect.gen(function* () {
      cursorSdkMock.runSteer.mockClear();
      const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
      const session = yield* runner.open({
        operation: "create",
        options: {},
        threadId: ThreadId.make("thread-cursor-agent-sdk-steer"),
        providerSessionId: ProviderSessionId.make("provider-session-cursor-agent-sdk-steer"),
      });
      const run = yield* session.send({ message: "continue" });
      assert.equal(yield* run.steer!("keep going"), "complete_delivered");
      assert.deepStrictEqual(cursorSdkMock.runSteer.mock.calls, [["keep going"]]);

      cursorSdkMock.runSteer.mockImplementationOnce(async () => {
        throw new Error("steer transport failed");
      });
      const failed = yield* run.steer!("again").pipe(Effect.exit);
      assert(Exit.isFailure(failed));

      cursorSdkMock.send.mockImplementationOnce(async () => ({
        id: "run-without-steer",
        agentId: "agent-cursor-agent-sdk-test",
        wait: cursorSdkMock.runWait,
        cancel: cursorSdkMock.runCancel,
        steer: undefined,
      }));
      const plain = yield* session.send({ message: "plain" });
      assert.equal(yield* plain.steer!("later"), "revert_to_followup");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "ref-counts one disposable SqliteLocalAgentStore with run-event persistence disabled per workspace",
    () =>
      Effect.gen(function* () {
        const dispose = vi.fn(async () => {});
        const fakeStore = {
          persistRunEvents: true,
          agents: { get: vi.fn() },
          runs: { list: vi.fn() },
          checkpoints: { save: vi.fn() },
          runEvents: { append: vi.fn(), list: vi.fn(), delete: vi.fn() },
          retainAgent: vi.fn(),
          dispose,
        };
        cursorSdkMock.sqliteOpen.mockClear();
        cursorSdkMock.sqliteOpen.mockResolvedValueOnce(fakeStore);
        cursorSdkMock.create.mockClear();

        const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
        const session = yield* runner.open({
          operation: "create",
          options: { local: { cwd: "/workspace/cursor-store-test" } },
          threadId: ThreadId.make("thread-cursor-agent-sdk-store"),
          providerSessionId: ProviderSessionId.make("provider-session-cursor-agent-sdk-store"),
        });
        const peer = yield* runner.open({
          operation: "create",
          options: { local: { cwd: "/workspace/cursor-store-test" } },
          threadId: ThreadId.make("thread-cursor-agent-sdk-store-peer"),
          providerSessionId: ProviderSessionId.make("provider-session-cursor-agent-sdk-store-peer"),
        });

        assert.deepStrictEqual(cursorSdkMock.sqliteOpen.mock.calls, [
          [{ workspaceRef: "/workspace/cursor-store-test" }],
        ]);
        const passedOptions = cursorSdkMock.create.mock.calls[0]?.[0] as
          | { readonly local?: { readonly store?: { readonly persistRunEvents?: boolean } } }
          | undefined;
        const peerOptions = cursorSdkMock.create.mock.calls[1]?.[0] as typeof passedOptions;
        const passedStore = passedOptions?.local?.store;
        assert.strictEqual(passedStore, fakeStore);
        assert.strictEqual(peerOptions?.local?.store, passedStore);
        assert.strictEqual(passedStore?.persistRunEvents, false);
        assert.equal(dispose.mock.calls.length, 0);

        // Closing one session keeps the shared workspace store alive; repeated close does not double-release.
        yield* session.close;
        yield* session.close;
        assert.equal(dispose.mock.calls.length, 0);

        yield* peer.close;
        assert.equal(dispose.mock.calls.length, 1);

        // Failed open disposes the newly opened store instead of leaking SQLite FDs.
        const failingDispose = vi.fn(async () => {});
        cursorSdkMock.sqliteOpen.mockResolvedValueOnce({ ...fakeStore, dispose: failingDispose });
        cursorSdkMock.create.mockRejectedValueOnce(new Error("boom"));
        const failed = yield* runner
          .open({
            operation: "create",
            options: { local: { cwd: "/workspace/cursor-store-fail" } },
            threadId: ThreadId.make("thread-cursor-agent-sdk-store-fail"),
            providerSessionId: ProviderSessionId.make(
              "provider-session-cursor-agent-sdk-store-fail",
            ),
          })
          .pipe(Effect.exit);
        assert(Exit.isFailure(failed));
        assert.equal(failingDispose.mock.calls.length, 1);
      }).pipe(Effect.provide(layerTest)),
  );
});
