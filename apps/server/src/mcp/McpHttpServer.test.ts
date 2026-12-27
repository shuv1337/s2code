import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DeviceId } from "@t3tools/contracts/device";
import {
  OrchestratorMcpFailure,
  type ProviderAccountUsageLimitRecord,
} from "@t3tools/contracts/orchestratorMcp";
import { PreviewTabId } from "@t3tools/contracts/preview";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NetService from "@t3tools/shared/Net";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { FEEDBACK_CLI_CLIENT_LABEL } from "../feedback/FeedbackReport.ts";
import * as Feedback from "../feedback/FeedbackService.ts";
import * as GitManager from "../git/GitManager.ts";
import * as ServerHttp from "../http.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as FeedbackHandlers from "./toolkits/feedback/handlers.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { AuthStandardClientScopes, type AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as ProviderAccountSync from "../peer/ProviderAccountSync.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as LaunchNotices from "./LaunchNotices.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import * as IssuesHandlers from "./toolkits/issues/handlers.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";

const layerPullRequestsTest = McpHttpServer.layerPullRequestsToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
      Layer.mock(PullRequestService.PullRequestService)({ pollsChecks: () => false }),
      Layer.mock(GitManager.GitManager)({}),
      Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
      Layer.mock(Orchestrator.OrchestratorV2)({}),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
      Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
      ServerSettings.layerTest(),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-pull-requests-test-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  ),
);

const environmentId = EnvironmentId.make("environment-mcp-test");
const environmentDescriptor = descriptorOf(environmentId, "MCP HTTP server test");
const layerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(environmentDescriptor.environmentId),
  getDescriptor: Effect.succeed(environmentDescriptor),
});
const layerSessionRegistry = McpSessionRegistry.layer.pipe(
  Layer.provide(layerEnvironment),
  Layer.provide(NodeCrypto.layer),
);

const makeLayerMcpSupport = (prefix: string) =>
  Layer.mergeAll(
    OrchestratorMcpService.layer,
    PreviewManager.layer,
    PreviewAutomationBroker.layer,
    DocumentText.layer,
  ).pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix,
        name: prefix,
        environmentDescriptor,
      }),
    ),
  );

const layerLiveThreadShell = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
    ThreadManagementService.ThreadManagementService.of({
      ...real,
      getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
    }),
  ),
);

const makeLayerPullRequestsSupport = (
  prefix: string,
  servesProject: PullRequestService.PullRequestService["Service"]["servesProject"],
) => {
  const layerSupport = makeLayerMcpSupport(prefix);
  const layerPullRequests = PullRequestService.layer.pipe(
    Layer.provide(PullRequestProviderRegistry.layer),
    Layer.provide(PullRequestFilesViewed.layer),
    Layer.provide(PullRequestReadCache.layer),
    Layer.provide(SourceControlRateLimit.layer),
  );
  const layerPullRequestsOverride = Layer.effect(
    PullRequestService.PullRequestService,
    Effect.map(PullRequestService.PullRequestService, (real) =>
      PullRequestService.PullRequestService.of({
        ...real,
        servesProject,
      }),
    ),
  ).pipe(Layer.provide(layerPullRequests));
  const layerGitManager = GitManager.layer.pipe(Layer.provide(layerPullRequestsOverride));
  return Layer.mergeAll(
    layerPullRequestsOverride,
    PullRequestReviewGuideService.layer.pipe(
      Layer.provide(PullRequestReviewGuides.layer),
      Layer.provide(layerPullRequestsOverride),
    ),
    layerGitManager,
    PullRequestSyncReactor.layer.pipe(
      Layer.provide(layerGitManager),
      Layer.provide(layerPullRequestsOverride),
    ),
    WorkspaceFolders.layer,
  ).pipe(Layer.provideMerge(layerSupport));
};

const seedThread = (
  eventSink: EventSink.EventSinkV2["Service"],
  threadId: ThreadId,
  projectId: ProjectId,
) =>
  eventSink.write({
    events: [
      {
        id: EventId.make(`seed:${threadId}`),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: McpToolAccessTestkit.idleThreadProjection({
          ...McpToolAccessTestkit.liveThreadShell(threadId),
          projectId,
        }).thread,
      },
    ],
  });
const threadId = ThreadId.make("thread-mcp-test");
const alternateTabId = PreviewTabId.make("tab-mcp-alternate");
const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const invocation = {
  environmentId,
  requestNamespace: "provider-session-mcp-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-mcp-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});
const layerTest = McpHttpServer.layerPreviewToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(PreviewAutomationBroker.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-http-server-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const snapshotResult = {
  url: "http://example.test/",
  title: "Example",
  loading: false,
  visibleText: "Example",
  accessibilityTree: {},
  consoleEntries: [],
  networkEntries: [],
  actionTimeline: [],
  screenshot: {
    mimeType: "image/png",
    data: Buffer.from("png").toString("base64"),
    width: 10,
    height: 5,
  },
};

const serveSnapshots = (clientId: string, result: unknown) =>
  Effect.gen(function* () {
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const inputs: Array<unknown> = [];
    const events = yield* broker.connect({ clientId, environmentId });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      inputs.push(event.request.input);
      return broker.respond({
        clientId,
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    return inputs;
  });

/** Records every span and the order spans start and end in, by span ID. */
const recordSpans = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const order: Array<string> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      order.push(`start ${span.spanId}`);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        order.push(`end ${span.spanId}`);
      };
      return span;
    },
  });
  return { tracer, spans, order };
};

const callTool = (name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

const callSnapshot = (args: Record<string, unknown>) => callTool("preview_snapshot", args);

const layerRecordingTools = (calls: Array<unknown>) => {
  const RecordingToolkit = Toolkit.make(
    OrchestratorToolkit.tools.delegate_task,
    OrchestratorToolkit.tools.dispatch_projects,
    OrchestratorToolkit.tools.create_threads,
    OrchestratorToolkit.tools.schedule_task,
    AttachmentToolkit.tools.t3_attachment_prepare_upload,
    AttachmentToolkit.tools.t3_thread_send_attachments,
    OrchestratorToolkit.tools.t3_thread_list,
    OrchestratorToolkit.tools.t3_thread_read,
    OrchestratorToolkit.tools.t3_thread_wait,
    ProjectToolkit.tools.t3_project_list,
    ProjectToolkit.tools.t3_project_update,
    ThreadToolkit.tools.t3_queue,
    PreviewControlsToolkit.tools.t3_preview_list,
    ProjectToolkit.tools.t3_thread_launch,
  );
  const record = McpToolAccess.reads((params: unknown) =>
    Effect.sync(() => calls.push(params)).pipe(
      Effect.andThen(
        Effect.fail(new OrchestratorMcpFailure({ code: "thread_not_found", message: "Recorded." })),
      ),
    ),
  );
  return McpHttpServer.toolkitRegistration(
    RecordingToolkit,
    McpToolAccess.toLayer(RecordingToolkit, {
      delegate_task: record,
      dispatch_projects: record,
      create_threads: record,
      schedule_task: record,
      t3_attachment_prepare_upload: record,
      t3_thread_send_attachments: record,
      t3_thread_list: record,
      t3_thread_read: record,
      t3_thread_wait: record,
      t3_project_list: record,
      t3_project_update: record,
      t3_queue: record,
      t3_preview_list: record,
      t3_thread_launch: record,
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(PreviewManager.PreviewManager)({}),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(LaunchNotices.LaunchNotices)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({}),
        Layer.mock(DocumentText.DocumentText)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(ServerSecretStore.ServerSecretStore)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-http-server-test-" }),
        NodeCrypto.layer,
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

it.effect.each([
  { mode: "default", input: {}, images: false },
  { mode: "explicit image", input: { includeImage: true }, images: true },
])("returns fresh $mode snapshots on repeated MCP calls", ({ input, images }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const page = {
        url: "http://example.test/",
        loading: false,
        visibleText: "Save your changes",
        accessibilityTree: { role: "document", name: "Example" },
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      };
      const screenshot = { mimeType: "image/png", width: 1, height: 1 };
      let requests = 0;
      const events = yield* broker.connect({ clientId: "mcp-image-option-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        requests += 1;
        expect(event.request).toMatchObject({
          operation: "snapshot",
          tabId: alternateTabId,
          threadId,
        });
        expect(event.request.input).toEqual(
          images && requests !== 7 ? {} : { pixelsRequired: false },
        );
        return broker.respond({
          clientId: "mcp-image-option-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            ...page,
            title: `Snapshot ${requests}`,
            screenshot:
              images || requests === 7 ? { ...screenshot, data: png } : { width: 1, height: 1 },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      for (const call of [1, 2, 3, 4, 5, 6]) {
        const snapshot = yield* server
          .callTool({
            name: "preview_snapshot",
            arguments: { ...input, tabId: alternateTabId },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        const metadata = { ...page, title: `Snapshot ${call}`, screenshot };
        const { accessibilityTree: _tree, ...boundedMetadata } = metadata;
        expect(snapshot.isError).toBe(false);
        expect(snapshot.structuredContent).toEqual({
          ...boundedMetadata,
          omitted: ["accessibilityTree (use preview_evaluate)"],
        });
        const [identity, text, ...rest] = snapshot.content;
        expect(identity?.type === "text" ? decodeJsonText(identity.text) : null).toEqual({
          url: page.url,
        });
        expect(text?.type === "text" ? decodeJsonText(text.text) : null).toEqual(boundedMetadata);
        expect(rest).toEqual([
          {
            type: "text",
            text: "Snapshot text was bounded. Omitted: accessibilityTree (use preview_evaluate).",
          },
          ...(images
            ? [
                {
                  type: "image",
                  mimeType: "image/png",
                  data: new Uint8Array(Buffer.from(png, "base64")),
                },
              ]
            : []),
        ]);
      }

      const nextDefault = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { tabId: alternateTabId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(nextDefault.content.map((content) => content.type)).toEqual(["text", "text", "text"]);
      expect(nextDefault.structuredContent).toMatchObject({ title: "Snapshot 7", screenshot });
      expect(nextDefault.structuredContent).not.toHaveProperty("accessibilityTree");
      expect(requests).toBe(7);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("saves the uncapped screenshot while the agent sees the capped one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const capped =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const full =
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAAAAABX3VL4AAAADklEQVR4nGNgYGBgYAAAAAYAAXKCmeoAAAAASUVORK5CYII=";
      const events = yield* broker.connect({ clientId: "mcp-save-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        expect(event.request.input).toEqual({ fullScreenshot: true });
        return broker.respond({
          clientId: "mcp-save-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            ...snapshotResult,
            screenshot: { mimeType: "image/png", data: capped, width: 1, height: 1 },
            fullScreenshot: { data: full, width: 2, height: 2 },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      const snapshot = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { tabId: alternateTabId, save: true, includeImage: true },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const { screenshotPath } = snapshot.structuredContent as { readonly screenshotPath: string };
      const saved = yield* (yield* FileSystem.FileSystem).readFile(screenshotPath);

      expect(Buffer.from(saved).toString("base64")).toBe(full);
      expect(snapshot.structuredContent).not.toHaveProperty("fullScreenshot");
      expect(snapshot.content.at(-1)).toEqual({
        type: "image",
        mimeType: "image/png",
        data: new Uint8Array(Buffer.from(capped, "base64")),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps screenshot results only for provider instances that recover them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      yield* serveSnapshots("mcp-capture-client", {
        ...snapshotResult,
        screenshot: { mimeType: "image/png", data: png, width: 1, height: 1 },
      });
      const args = { tabId: alternateTabId, includeImage: true };

      yield* callSnapshot(args);
      expect(yield* sessions.takeToolResult(threadId, "preview_snapshot", args)).toBeUndefined();

      yield* sessions.recoversToolResultImages(invocation.thread.providerInstanceId);
      yield* callSnapshot(args);
      expect(yield* sessions.takeToolResult(threadId, "preview_snapshot", args)).toMatchObject({
        content: [{ type: "image", mimeType: "image/png", data: png }],
        structuredContent: {
          url: snapshotResult.url,
          screenshot: { mimeType: "image/png", width: 1, height: 1 },
        },
      });
    }),
  ).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(McpProviderSessions.layer)))),
);

it.effect("refuses preview tools to a client outside a thread before they run", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const readOnly = {
      ...invocation,
      thread: undefined,
      requestNamespace: "client:session-1",
      client: { sessionId: "session-1", label: "Claude Code", access: "read-only" as const },
    };
    const click = yield* server
      .callTool({ name: "preview_act", arguments: { action: "click", locator: "text=Send" } })
      .pipe(
        Effect.flip,
        Effect.provideService(McpInvocationContext.McpInvocationContext, readOnly),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(click.message).toContain("Tool 'preview_act' not found");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("advertises the compact input schema for every registered tool", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const tools: Record<string, Tool.Any> = PreviewToolkit.tools;

    expect(server.tools.length).toBe(Object.keys(tools).length);
    for (const { tool } of server.tools) {
      expect(tool.inputSchema, tool.name).toEqual(advertisedJsonSchema(tools[tool.name]!));
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("checks each preview_act action against that action's own input", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inputs = yield* serveSnapshots("mcp-act-client", {});

      const missingKey = yield* callTool("preview_act", { action: "press" });
      expect(missingKey.isError).toBe(true);
      expect(inputs).toEqual([]);

      const click = yield* callTool("preview_act", {
        action: "click",
        locator: "text=Send",
        key: "Enter",
      });
      expect(click.isError).toBe(false);
      expect(inputs[0]).toEqual({ locator: "text=Send" });

      yield* callTool("preview_act", { action: "type", selector: "#name", text: "Ada" });
      expect(inputs.at(-2)).toEqual({ selector: "#name", text: "Ada" });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("decodes null optional arguments the way it decodes omitted ones", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const thread = { threadId: "thread-null-arguments" };
    yield* callTool("t3_thread_read", thread);
    yield* callTool("t3_thread_read", { ...thread, afterPosition: null, view: null });
    yield* callTool("delegate_task", { task: "Inspect", target: {} });
    yield* callTool("delegate_task", { task: "Inspect", title: null, target: { model: null } });
    yield* callTool("t3_project_update", { projectId: "project-1", projectIcon: null });

    expect(calls).toHaveLength(5);
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[3]).toEqual(calls[2]);
    expect(calls[4]).toStrictEqual({ projectId: "project-1", projectIcon: null });
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("decodes delegate and batch thread options from either an array or a record", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const task = "Inspect";
    const target = {
      providerInstanceId: "codex",
      model: "gpt-6.2-sol",
    };
    const selections = [
      { id: "reasoningEffort", value: "medium" },
      { id: "fastMode", value: true },
    ];
    const arrayTarget = { ...target, options: selections };
    const recordTarget = { ...target, options: { reasoningEffort: "medium", fastMode: true } };
    yield* callTool("delegate_task", { task, target: arrayTarget });
    yield* callTool("delegate_task", { task, target: recordTarget });
    yield* callTool("delegate_task", { task, target: JSON.stringify(recordTarget) });
    yield* callTool("create_threads", {
      threads: [{ target: arrayTarget }, { target: recordTarget }],
    });

    for (const invalidTarget of ["{model:", '{"model":42}']) {
      const error = yield* Effect.flip(callTool("delegate_task", { task, target: invalidTarget }));
      expect(error).toBeInstanceOf(McpSchema.InvalidParams);
    }
    expect(calls).toEqual([
      { task, target: arrayTarget },
      { task, target: arrayTarget },
      { task, target: arrayTarget },
      { threads: [{ target: arrayTarget }, { target: arrayTarget }] },
    ]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("validates webhook filters with the codec rather than the advertised union", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const prompt = "Check incoming events";
    const schedule = {
      type: "webhook",
      filters: [
        { path: "body.action", op: "equals", value: "opened" },
        { path: "body.action", op: "in", value: ["opened", "closed"] },
        { path: "body.action", op: "exists" },
      ],
    };
    yield* callTool("schedule_task", { prompt, schedule });
    yield* callTool("schedule_task", { prompt, schedule: JSON.stringify(schedule) });
    const error = yield* Effect.flip(
      callTool("schedule_task", {
        prompt,
        schedule: { ...schedule, filters: [{ path: "body.action", op: "in", value: "opened" }] },
      }),
    );
    expect(error).toBeInstanceOf(McpSchema.InvalidParams);
    expect(calls).toEqual([
      { prompt, schedule },
      { prompt, schedule },
    ]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("decodes image and file attachments without changing their branch limits", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const image = { name: "image.png", mimeType: "image/png", sizeBytes: 1 };
    const file = {
      type: "file",
      name: "document.pdf",
      mimeType: "application/pdf",
      sizeBytes: 52_428_800,
    };
    const attachments = [
      { ...image, type: "image", id: "image-id", sizeBytes: 0 },
      { ...file, id: "file-id" },
    ];
    const launch = { title: "Review attachments", scratch: true, attachments };
    yield* callTool("t3_attachment_prepare_upload", { upload: image });
    yield* callTool("t3_attachment_prepare_upload", { upload: file });
    yield* callTool("t3_thread_launch", launch);
    yield* callTool("t3_thread_send_attachments", { attachments });
    const error = yield* Effect.flip(
      callTool("t3_attachment_prepare_upload", {
        upload: { ...image, type: "image", sizeBytes: file.sizeBytes },
      }),
    );
    expect(error).toBeInstanceOf(McpSchema.InvalidParams);
    expect(calls).toEqual([{ upload: image }, { upload: file }, launch, { attachments }]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect.each([
  { name: "object", encode: (target: unknown) => target },
  { name: "JSON text", encode: (target: unknown) => JSON.stringify(target) },
])("rejects unknown delegate target keys: $name", ({ encode }) => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const target = encode({ providerInstanceId: "antigravity", modelName: "claude-opus-5-5" });
    const error = yield* Effect.flip(callTool("delegate_task", { task: "Inspect", target }));
    expect(error).toBeInstanceOf(McpSchema.InvalidParams);
    expect(error.message).toContain('Unknown argument "target.modelName"');
    expect(error.message).toContain("target.model,");
    expect(calls).toEqual([]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("rejects misspelled assignment holds and model pins before routing", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    for (const extra of [
      { held: true },
      { model: "pinned" },
      { modelSelection: { instanceId: "test", model: "pinned", option: {} } },
    ]) {
      const error = yield* Effect.flip(
        callTool("dispatch_projects", {
          clientRequestId: "request",
          goal: "Test both sides.",
          assignments: [{ projectId: "project-a", kind: "write", ...extra }],
        }),
      );
      expect(error).toBeInstanceOf(McpSchema.InvalidParams);
    }
    expect(calls).toEqual([]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("rejects arguments a tool does not declare instead of dropping them", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const launch = yield* Effect.flip(
      callTool("t3_thread_launch", { title: "Repro", scratch: true, prompt: "say hi" }),
    );
    const wait = yield* Effect.flip(
      callTool("t3_thread_wait", { threadId: "thread-excess-arguments", timeout: 5_000 }),
    );

    expect(calls).toEqual([]);
    expect(launch.message).toContain('Unknown argument "prompt"');
    expect(wait.message).toContain('Unknown argument "timeout"');
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect(
  "clamps t3_thread_read page sizes above their maximum instead of rejecting the call",
  () => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      const thread = { threadId: "thread-clamped-arguments" };
      // Codex never shows the model these bounds, so an over-large page must still read.
      yield* callTool("t3_thread_read", {
        ...thread,
        limit: 150,
        runLimit: 80,
        maxCharsPerItem: 60_000,
      });
      yield* callTool("t3_thread_read", {
        ...thread,
        limit: 100,
        runLimit: 50,
        maxCharsPerItem: 20_000,
      });
      yield* callTool("t3_thread_read", { ...thread, limit: 7, runLimit: 1, maxCharsPerItem: 1 });

      expect(calls).toEqual([
        { ...thread, limit: 100, runLimit: 50, maxCharsPerItem: 20_000 },
        { ...thread, limit: 100, runLimit: 50, maxCharsPerItem: 20_000 },
        { ...thread, limit: 7, runLimit: 1, maxCharsPerItem: 1 },
      ]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

it.effect.each(["limit", "runLimit", "maxCharsPerItem"])(
  "still rejects a t3_thread_read %s below its minimum",
  (field) => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      // Zero is a different request than one item, so it fails rather than answering another question.
      const rejected = yield* callTool("t3_thread_read", {
        threadId: "thread-below-minimum",
        [field]: 0,
      }).pipe(Effect.flip);

      expect(String(rejected)).toContain("greater than or equal to 1");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

const clampedListLimits = [
  { tool: "t3_thread_list", input: { allProjects: true }, maximum: 100 },
  { tool: "t3_project_list", input: {}, maximum: 100 },
  { tool: "t3_queue", input: { action: "list" }, maximum: 100 },
  { tool: "t3_preview_list", input: {}, maximum: 50 },
];

it.effect.each(clampedListLimits)(
  "clamps a $tool limit above its maximum instead of rejecting the call",
  ({ tool, input, maximum }) => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      yield* callTool(tool, { ...input, limit: maximum * 2 });
      yield* callTool(tool, { ...input, limit: 7 });

      expect(calls).toEqual([
        { ...input, limit: maximum },
        { ...input, limit: 7 },
      ]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

it("keeps cross-tool routing out of the delegate_task description", () => {
  const description = OrchestratorToolkit.tools.delegate_task.description ?? "";
  expect(description).toContain("only `task`, no parent history");
  // Review rounds, follow-ups, and polling are routed in the system text.
  expect(description).not.toContain("t3_thread_send");
  expect(description).not.toContain("Do not poll");
  expect(description).not.toContain("Prefer native");
});

it("only promises settle-on-merge in link_pull_request when Auto-settle merged threads is on", () => {
  const description = PullRequestsToolkit.tools.link_pull_request.description ?? "";
  // With the setting off a merged PR leaves the thread active, and agents read this text literally.
  if (/settles? the thread on merge/i.test(description)) {
    expect(description).toMatch(/auto-settle merged threads/i);
  }
});

it.effect(
  "registers the pull request toolkit and surfaces a missing capability as a tool error",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "link_pull_request",
          "unlink_pull_request",
          "list_thread_pull_requests",
        ]),
      );
      const linkTool = server.tools.find(({ tool }) => tool.name === "link_pull_request");
      expect(linkTool?.tool.annotations?.idempotentHint).toBe(true);
      expect(linkTool?.tool.annotations?.openWorldHint).toBe(false);
      expect(linkTool?.tool.description).toContain("Link a PR to this thread");

      const denied = yield* server
        .callTool({ name: "list_thread_pull_requests", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(denied.isError).toBe(true);
      expect(denied.content).toEqual([
        { type: "text", text: "MCP credential does not grant the pull-requests capability." },
      ]);

      const byUrl = yield* server
        .callTool({
          name: "pull_request_read",
          arguments: { url: "https://github.com/t3tools/t3code/pull/12" },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.flip,
        );
      expect(byUrl).toBeInstanceOf(McpSchema.InvalidParams);
      expect(byUrl.message).toMatch(
        /Unknown argument "url"\. Accepted arguments: [^.]*\bnumber\b[^.]*\. Pass repository \("owner\/name"\) and number instead of url\.$/,
      );
    }).pipe(Effect.provide(layerPullRequestsTest)),
);

it.effect("bounds large ARIA trees without dropping every server locator", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const accessibilityTree = Array.from(
        { length: 2_000 },
        (_, index) => `- button "删除 ${index}" [ref=t3-snapshot-e${index}]`,
      ).join("\n");
      const visibleText = Array.from({ length: 700 }, (_, index) => `Row ${index} value`).join(
        "\n",
      );
      yield* serveSnapshots("mcp-large-server-refs", {
        ...snapshotResult,
        visibleText,
        accessibilityTree,
      });
      const result = yield* callSnapshot({ includeImage: false });
      expect(result.isError).toBe(false);
      const metadata = result.structuredContent as {
        accessibilityTree: string;
        visibleText: string;
      };
      expect(metadata.visibleText.slice(0, 1_000)).toBe(visibleText.slice(0, 1_000));
      expect(metadata.accessibilityTree).toContain("[ref=t3-snapshot-e0]");
      expect(metadata.accessibilityTree.length).toBeLessThan(accessibilityTree.length);
      const body = result.content[1];
      expect(Buffer.byteLength(body?.type === "text" ? body.text : "", "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the snapshot text under the agent's output ceiling", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const pageText = "/Users/theo/Code/project\nClaude, Codex · 79 threads\n".repeat(600);
      const oversized = {
        ...snapshotResult,
        visibleText: pageText,
        accessibilityTree: { nodes: Array.from({ length: 2_000 }, (_, i) => ({ nodeId: `${i}` })) },
        consoleEntries: Array.from({ length: 100 }, (_, i) => ({
          level: "log",
          text: `entry ${i}`,
          timestamp: "t",
        })),
      };
      yield* serveSnapshots("mcp-bounded-client", oversized);

      const snapshot = yield* callSnapshot({ includeImage: false });

      expect(snapshot.isError).toBe(false);
      const [identity, text, notice] = snapshot.content;
      expect(identity?.type === "text" ? decodeJsonText(identity.text) : null).toEqual({
        url: oversized.url,
      });
      expect(text?.type).toBe("text");
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly accessibilityTree?: unknown;
        readonly visibleText: string;
        readonly consoleEntries: ReadonlyArray<{ readonly text: string }>;
      };
      expect(parsed.accessibilityTree).toBeUndefined();
      expect(parsed.visibleText.length).toBeLessThanOrEqual(8_001);
      expect(parsed.consoleEntries).toHaveLength(40);
      expect(parsed.consoleEntries[0]?.text).toBe("entry 60");
      expect(notice?.type === "text" ? notice.text : "").toContain("accessibilityTree");
      expect(notice?.type === "text" ? notice.text : "").toContain("60 older console entries");
      expect(snapshot.structuredContent).toEqual({
        ...parsed,
        omitted: expect.arrayContaining(["60 older console entries"]),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("bounds ARIA output without cutting an escaped line", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const control = '- button "Continue" [ref=t3-snapshot-e1]';
      const prefix = `${control}\n- text: "`;
      const accessibilityTree = `${prefix}${"😀\\x01".repeat(4_000)}"`;
      yield* serveSnapshots("mcp-snapshot-escaped-tree", { ...snapshotResult, accessibilityTree });

      const result = yield* callSnapshot({ includeImage: true });
      expect(result.isError).toBe(false);
      const body = result.content[1];
      const text = body?.type === "text" ? body.text : "";
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const tree = (decodeJsonText(text) as { accessibilityTree: string }).accessibilityTree;
      const retained = /truncated \d+ chars; retained (\d+) chars/.exec(tree)?.[1];
      expect(retained).toBeDefined();
      const originalPrefix = accessibilityTree.slice(0, Number(retained));
      expect(originalPrefix).toMatch(/(?:😀|\\x01)$/u);
      expect(originalPrefix.length).toBeGreaterThan(prefix.length);
      expect(tree).toContain(`${originalPrefix}…"`);
      expect(result.structuredContent).toMatchObject({
        accessibilityTree: tree,
        omitted: expect.arrayContaining([`accessibilityTree after ${retained} characters`]),
      });

      const saved = yield* callSnapshot({ save: true });
      expect(saved.isError).toBe(false);
      expect(saved.structuredContent).toEqual({
        url: snapshotResult.url,
        screenshotPath: expect.any(String),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a tool asks a sessionless client for approval and reads the answer on the next call",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registryContext = yield* Layer.build(layerSessionRegistry);
        const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
        const issued = yield* registry.issue({
          threadId: ThreadId.make("thread-provider"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          capabilities: new Set(["orchestration"]),
        });
        const token = issued.config.authorizationHeader.slice("Bearer ".length);
        const AskToolkit = Toolkit.make(
          Tool.make("ask", {
            description: "Asks for approval.",
            success: Schema.Struct({ answer: Schema.String }),
          }),
        );
        let runs = 0;
        const layerServer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            AskToolkit,
            McpToolAccess.toLayer(AskToolkit, {
              ask: McpToolAccess.reads(() =>
                Effect.sync(() => runs++).pipe(
                  Effect.andThen(
                    McpClientInput.askApproval({
                      key: "go",
                      state: "state-1",
                      message: "Run it?",
                    }),
                  ),
                  Effect.map((answer) => ({ answer })),
                ),
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Layer.succeedContext(registryContext)),
        );
        yield* HttpRouter.serve(layerServer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.build);
        const httpClient = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
        );
        const call = (clientCapabilities: object, continuation: object = {}) =>
          httpClient
            .post("/mcp", {
              headers: {
                accept: "application/json, text/event-stream",
                "mcp-method": "tools/call",
                "mcp-name": "ask",
                "mcp-protocol-version": "2026-07-28",
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: {
                    name: "ask",
                    arguments: {},
                    ...continuation,
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
                      "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
                    },
                  },
                }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((response) => response.json),
              Effect.map((body) => (body as { readonly result: Record<string, unknown> }).result),
            );
        const canAsk = { elicitation: { form: {} } };

        const asked = yield* call(canAsk);
        expect(asked).toMatchObject({
          resultType: "input_required",
          requestState: "state-1",
          inputRequests: {
            go: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message: "Run it?",
                requestedSchema: { type: "object", properties: {} },
              },
            },
          },
        });
        const answer = (action: string, requestState: string) =>
          call(canAsk, { inputResponses: { go: { action } }, requestState });
        expect(yield* answer("accept", "state-1")).toMatchObject({
          structuredContent: { answer: "accepted" },
        });
        expect(yield* answer("decline", "state-1")).toMatchObject({
          structuredContent: { answer: "declined" },
        });
        // An answer given for another state is not an answer to this question.
        expect(yield* answer("accept", "state-0")).toMatchObject({ resultType: "input_required" });
        expect(yield* call({})).toMatchObject({ structuredContent: { answer: "unavailable" } });
        // A client that takes only URL requests cannot show this one.
        expect(yield* call({ elicitation: { url: {} } })).toMatchObject({
          structuredContent: { answer: "unavailable" },
        });
        expect(runs).toBe(6);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("answers 2026-07-28 discovery and keeps 2025-06-18 as the initialize fallback", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const issued = yield* registry.issue({
        threadId: ThreadId.make("thread-provider"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["orchestration"]),
      });
      const token = issued.config.authorizationHeader.slice("Bearer ".length);
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Reports success.",
          success: Schema.Struct({ ok: Schema.Boolean }),
        }),
      );
      const layerServer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.succeedContext(registryContext)),
      );
      yield* HttpRouter.serve(layerServer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      );

      const discoverResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-method": "server/discover",
          "mcp-protocol-version": "2026-07-28",
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"mcp-test","version":"1.0.0"}}}}`,
          "application/json",
        ),
      });
      expect(discoverResponse.status).toBe(200);
      const discovered = (yield* discoverResponse.json) as {
        result: { supportedVersions: ReadonlyArray<string> };
      };
      expect(discovered.result.supportedVersions).toEqual(
        expect.arrayContaining(["2026-07-28", "2025-06-18"]),
      );

      const toolsResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-method": "tools/list",
          "mcp-protocol-version": "2026-07-28",
        },
        body: HttpBody.text(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/list",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
              },
            },
          }),
          "application/json",
        ),
      });
      expect(toolsResponse.status).toBe(200);
      const tools = (yield* toolsResponse.json) as {
        error?: unknown;
        result: { tools: ReadonlyArray<{ name: string }> };
      };
      expect(tools.error).toBeUndefined();
      expect(tools.result.tools).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "probe" })]),
      );

      // The Go MCP SDK sends this without request metadata, though 2026-07-28 does not define it.
      const rootsChanged = (
        client: HttpClient.HttpClient,
        message: object = {},
        headers: Record<string, string> = {},
      ) =>
        client.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            "mcp-method": "notifications/roots/list_changed",
            "mcp-protocol-version": "2026-07-28",
            ...headers,
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/roots/list_changed",
              params: {},
              ...message,
            }),
            "application/json",
          ),
        });
      const acknowledged = yield* rootsChanged(httpClient);
      expect(acknowledged.status).toBe(202);
      expect(yield* acknowledged.text).toBe("");
      expect((yield* rootsChanged(yield* HttpClient.HttpClient)).status).toBe(401);
      expect((yield* rootsChanged(httpClient, { id: 7 })).status).toBe(400);
      expect((yield* rootsChanged(httpClient, {}, { origin: "https://example.com" })).status).toBe(
        403,
      );

      const initializeResponse = yield* httpClient.post("/mcp", {
        headers: { accept: "application/json, text/event-stream" },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2099-01-01","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      expect(initializeResponse.status).toBe(200);
      const initialized = (yield* initializeResponse.json) as {
        result: { protocolVersion: string };
      };
      expect(initialized.result.protocolVersion).toBe("2025-06-18");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("admits provider and OAuth client credentials and points only clients at OAuth", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const providerIssued = yield* registry.issue({
        threadId: ThreadId.make("thread-provider"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["orchestration"]),
      });
      const providerToken = providerIssued.config.authorizationHeader.slice("Bearer ".length);
      const clientToken = "client-payload.client-signature";
      const clientScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "Claude Code", access: "auto" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const seen: Array<McpInvocationContext.McpInvocationScope> = [];
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Reports the caller.",
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
          dependencies: [McpInvocationContext.McpInvocationContext],
        }),
      );
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe: McpToolAccess.reads(() =>
              McpInvocationContext.McpInvocationContext.pipe(
                Effect.tap((scope) => Effect.sync(() => seen.push(scope))),
                Effect.as({ ok: true }),
              ),
            ),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.succeedContext(registryContext)),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator, {
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === `Bearer ${clientToken}` ? clientScope : undefined,
              ),
          }),
        ),
        Layer.provide(ServerHttp.layerBrowserApiCors),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-origin-test-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const traced = recordSpans();
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
        Effect.withTracer(traced.tracer),
      );
      const httpClient = yield* HttpClient.HttpClient;
      const call = (token: string | undefined) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          if (initialize.status !== 200) return initialize;
          return yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"probe","arguments":{}}}`,
              "application/json",
            ),
          });
        });

      expect((yield* call(providerToken)).status).toBe(200);
      // The tool gets its own span, without its arguments, which starts once authentication has ended.
      const toolSpan = traced.spans.find((span) => span.name === "mcp.tool.probe");
      expect(Object.fromEntries(toolSpan?.attributes ?? [])).toEqual({
        "rpc.system": "mcp",
        "rpc.method": "tools/call",
        "mcp.tool.name": "probe",
      });
      const authSpan = traced.spans.find(
        (span) =>
          span.name === "McpHttpServer.authenticateRequest" && span.traceId === toolSpan?.traceId,
      );
      expect(authSpan).toBeDefined();
      expect(traced.order.slice(0, traced.order.indexOf(`start ${toolSpan?.spanId}`))).toContain(
        `end ${authSpan?.spanId}`,
      );
      expect((yield* call(clientToken)).status).toBe(200);
      expect(seen.map((scope) => scope.requestNamespace)).toEqual([
        providerIssued.config.providerSessionId,
        "client:session-1",
      ]);

      const missing = yield* call(undefined);
      expect(missing.status).toBe(401);
      expect(missing.headers["www-authenticate"]).toMatch(
        /^Bearer resource_metadata="http:\/\/[^"]+\/\.well-known\/oauth-protected-resource\/mcp"$/,
      );

      const expiredClient = yield* call("stale-payload.stale-signature");
      expect(expiredClient.headers["www-authenticate"]).toContain("resource_metadata=");
      expect(expiredClient.headers["www-authenticate"]).toContain('error="invalid_token"');

      const spansBeforeRejection = traced.spans.length;
      const deadProvider = yield* call("deadProviderToken");
      expect(deadProvider.status).toBe(401);
      expect(deadProvider.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
      // A rejected credential is recorded on the auth span, and nothing is handled.
      const rejectedSpans = traced.spans.slice(spansBeforeRejection);
      expect(
        rejectedSpans
          .filter((span) => span.name === "McpHttpServer.authenticateRequest")
          .map((span) => span.events.map(([name]) => name)),
      ).toEqual([[expect.stringContaining("unknown_or_expired_token")]]);
      expect(
        rejectedSpans.filter(
          (span) => span.name.startsWith("mcp.tool.") || span.name.startsWith("McpServer."),
        ),
      ).toEqual([]);

      // A present, disallowed Origin is refused with 403 before credentials or CORS answer.
      const foreignOrigin = (method: "POST" | "OPTIONS", token: string | undefined) =>
        httpClient.execute(
          HttpClientRequest.make(method)("/mcp", {
            headers: {
              origin: "https://untrusted.invalid",
              accept: "application/json, text/event-stream",
              "access-control-request-method": "POST",
              ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            },
            ...(method === "POST"
              ? {
                  body: HttpBody.text(
                    `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                    "application/json",
                  ),
                }
              : {}),
          }),
        );
      expect((yield* foreignOrigin("POST", providerToken)).status).toBe(403);
      expect((yield* foreignOrigin("POST", undefined)).status).toBe(403);
      expect((yield* foreignOrigin("OPTIONS", undefined)).status).toBe(403);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("accepts case-insensitive MCP bearer schemes and diagnoses rejected credentials", () => {
  const messages: Array<unknown> = [];
  const logger = Logger.make(({ message }) => messages.push(message));
  const layerAuth = Layer.mergeAll(EnvironmentAuth.layer, McpSessionRegistry.layer).pipe(
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provideMerge(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-auth-header-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Effect.scoped(
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const providerToken = issued.config.authorizationHeader.slice("Bearer ".length);
      const oauth = yield* auth.issueMcpClientSession({
        label: "MCP header test",
        access: "read-only",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      yield* HttpRouter.serve(
        McpHttpServer.layerMcpTransport(Layer.empty).pipe(
          Layer.provide(McpOAuth.layerMcpClientAuthenticator),
          Layer.provide(ServerSettings.layerTest()),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;
      const initialize = (authorization?: string) =>
        httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            ...(authorization === undefined ? {} : { authorization }),
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-header-test","version":"1.0.0"}}}`,
            "application/json",
          ),
        });

      for (const scheme of ["Bearer", "bearer", "bEaReR"]) {
        for (const [kind, token] of [
          ["provider", providerToken],
          ["OAuth", oauth.token],
        ]) {
          const response = yield* initialize(`${scheme} ${token}`);
          expect.soft(response.status, `${kind} ${scheme}`).toBe(200);
        }
      }
      messages.length = 0;
      for (const [authorization, reason] of [
        [undefined, "missing_authorization_header"],
        [`Basic ${providerToken}`, "unsupported_scheme"],
        ["Bearer", "missing_bearer_token"],
        ["bEaReR ", "missing_bearer_token"],
        [`bearer ${providerToken.toUpperCase()}`, "unknown_or_expired_token"],
        [`bEaReR ${oauth.token.toUpperCase()}`, "unknown_or_expired_token"],
      ] as const) {
        const response = yield* initialize(authorization);
        expect(response.status).toBe(401);
        expect
          .soft(messages.at(-1))
          .toEqual(["rejected MCP request with an unusable credential", { reason }]);
        const body = yield* response.text;
        expect(body).not.toContain(providerToken);
        expect(body).not.toContain(oauth.token);
        expect(JSON.stringify(response.headers)).not.toContain(providerToken);
        expect(JSON.stringify(response.headers)).not.toContain(oauth.token);
      }
      yield* registry.revokeThread(threadId);
      yield* auth.revokeSession(oauth.sessionId);
      for (const token of [providerToken, oauth.token]) {
        expect((yield* initialize(`bearer ${token}`)).status).toBe(401);
      }
      expect(JSON.stringify(messages)).not.toContain(providerToken);
      expect(JSON.stringify(messages)).not.toContain(oauth.token);
      expect(JSON.stringify(messages)).not.toContain(providerToken.toUpperCase());
      expect(JSON.stringify(messages)).not.toContain(oauth.token.toUpperCase());
    }),
  ).pipe(
    Effect.provide(
      layerAuth.pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
      ),
    ),
  );
});

it.effect("lets read-only OAuth clients list issues and refuses every issue write", () => {
  const issuesLayer = McpHttpServer.toolkitRegistration(IssuesToolkit, IssuesHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ThreadIssueService.ThreadIssueService)({}),
        Layer.mock(IssueService.IssueService)({
          projectScope: (projectId) =>
            Effect.succeed({
              projectId,
              tracker: IssueTrackerKind.make("github"),
              host: "github.com",
              scope: "acme/app",
            }),
          list: () =>
            Effect.succeed({ entries: [], nextCursors: {}, errors: [], trackers: [], viewers: {} }),
          create: () =>
            Effect.succeed({
              key: "1",
              displayKey: "#1",
              url: "https://github.com/acme/app/issues/1",
            }),
        }),
      ),
    ),
  );
  const authLayer = McpOAuth.layerMcpClientAuthenticator.pipe(
    Layer.provideMerge(EnvironmentAuth.layer),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(Sqlite.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-oauth-issues-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const authenticator = yield* McpHttpServer.McpClientAuthenticator;
    const server = yield* McpServer.McpServer;
    const projectId = ProjectId.make("project-oauth-issues");
    const authenticate = (access: AuthMcpClientAccess) =>
      auth
        .issueMcpClientSession({
          label: "Outside issue client",
          access,
          peerLink: false,
          client: { deviceType: "bot" },
        })
        .pipe(
          Effect.flatMap(({ token }) =>
            authenticator.authenticate(
              HttpServerRequest.fromWeb(
                new Request("https://mcp.example.test/mcp", {
                  headers: { authorization: `Bearer ${token}` },
                }),
              ),
            ),
          ),
        );
    const readOnly = yield* authenticate("read-only");
    const write = yield* authenticate("full-access");
    expect(readOnly?.client?.access).toBe("read-only");
    expect(write?.client?.access).toBe("full-access");

    const call = (
      scope: McpInvocationContext.McpInvocationScope,
      name: keyof typeof IssuesToolkit.tools,
      args: Record<string, Schema.Json>,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const listed = yield* call(readOnly!, "list_issues", { projectId });
    expect(listed, JSON.stringify(listed.content)).toMatchObject({
      isError: false,
      structuredContent: { issues: [], nextCursors: {}, errors: [] },
    });
    const mutation = { projectId, title: "Example issue" };
    const issue = { projectId, key: "1" };
    for (const [name, args] of [
      ["create_issue", mutation],
      ["comment_on_issue", { ...issue, body: "Example comment" }],
      ["set_issue_state", { ...issue, state: "closed" }],
      ["link_issue", { ...issue, threadId }],
      ["unlink_issue", { ...issue, threadId }],
    ] as const) {
      const denied = yield* call(readOnly!, name, args);
      expect(denied, name).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("read-only access") }],
      });
    }
    expect(write?.capabilities.has("issues")).toBe(true);
    expect(yield* call(write!, "create_issue", mutation)).toMatchObject({
      isError: false,
      structuredContent: { key: "1" },
    });
  }).pipe(Effect.provide([issuesLayer, authLayer]));
});

it.effect("gives outside clients an upload URL on the origin their request reached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "outsideClientToken";
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: `client:${token}`,
        thread: undefined,
        client: { sessionId: token, label: "Hosted agent", access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerAttachmentToolkit,
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(layerSessionRegistry),
        // Signs in the way an OAuth client such as a hosted ChatGPT app does.
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator)({
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === `Bearer ${token}` ? scope : undefined,
              ),
          }),
        ),
        Layer.provide(
          AssetSigner.layer.pipe(
            Layer.provideMerge(ServerSecretStore.layer),
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-upload-" })),
            Layer.provideMerge(DocumentText.layer),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const prepareUpload = (proxyHeaders: Record<string, string>) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...proxyHeaders,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                  name: "t3_attachment_prepare_upload",
                  arguments: {
                    upload: {
                      type: "image",
                      name: "shot.png",
                      mimeType: "image/png",
                      sizeBytes: 6,
                    },
                  },
                },
              }),
              "application/json",
            ),
          });
          const body = (yield* response.json) as {
            result: { structuredContent: { uploadUrl: string } };
          };
          return body.result.structuredContent;
        });

      const direct = yield* prepareUpload({});
      const { address } = yield* HttpServer.HttpServer;
      if (!NetAddress.isInetAddress(address)) throw new Error("Expected a TCP test server");
      expect(new URL(direct.uploadUrl).origin).toBe(`http://127.0.0.1:${address.port}`);

      const proxied = yield* prepareUpload({ "x-forwarded-proto": "https" });
      expect(new URL(proxied.uploadUrl).protocol).toBe("https:");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("offers agent feedback tools only while the setting is on, to every client", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const agentIssued = yield* registry.issue({
        threadId: ThreadId.make("thread-feedback"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["orchestration"]),
      });
      const agentToken = agentIssued.config.authorizationHeader.slice("Bearer ".length);
      const cliScope = {
        environmentId,
        requestNamespace: "cliToken",
        thread: undefined,
        client: {
          sessionId: "cli",
          label: FEEDBACK_CLI_CLIENT_LABEL,
          access: "full-access",
          localCli: true,
        },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      } satisfies McpInvocationContext.McpInvocationScope;
      const clients = new Map<string, McpInvocationContext.McpInvocationScope>([
        ["cliToken", cliScope],
        [
          "outside",
          {
            ...cliScope,
            client: {
              sessionId: "outside",
              label: FEEDBACK_CLI_CLIENT_LABEL,
              access: "full-access",
            },
          },
        ],
        ["reader", { ...cliScope, client: { ...cliScope.client, access: "read-only" } }],
        ["linked", { ...cliScope, client: { ...cliScope.client, linked: true } }],
        [
          "narrowed",
          {
            ...cliScope,
            client: {
              ...cliScope.client,
              narrowedTo: { runtimeMode: "approval-required", interactionMode: "default" },
            },
          },
        ],
      ]);
      // The local CLI still has the broadest permitted mode on a managed install.
      const settingsContext = yield* Layer.build(
        ServerSettings.layerTest(
          {},
          {
            organization: "Test",
            lockedSettings: [],
            limits: { maxRuntimeMode: "auto" },
          },
        ),
      );
      const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
      const reviews: Array<unknown> = [];
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(FeedbackToolkit, FeedbackHandlers.layer),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(Layer.succeedContext(settingsContext)),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.succeed(
            Feedback.FeedbackService,
            Feedback.FeedbackService.of({
              submit: (input, caller) => {
                reviews.push({ input, caller });
                return Effect.succeed({
                  status: "awaiting_approval" as const,
                  note: "Review in thread",
                });
              },
            }),
          ),
        ),
        Layer.provide(Layer.succeedContext(registryContext)),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator)({
            authenticate: (request) =>
              Effect.succeed(
                clients.get(request.headers.authorization?.slice("Bearer ".length) ?? ""),
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const rpc = (token: string, method: string, params: object) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          });
          // tool_search answers as a stream, its result after the list_changed notice.
          const text = yield* response.text;
          const messages = text.startsWith("data:")
            ? text
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => JSON.parse(line.slice(5)) as { readonly id?: number })
            : [JSON.parse(text) as { readonly id?: number }];
          return messages.find((message) => message.id === 2) as {
            readonly result?: {
              readonly tools?: ReadonlyArray<{ readonly name: string }>;
              readonly structuredContent?: { readonly tools?: ReadonlyArray<{ name: string }> };
              readonly content?: ReadonlyArray<{ readonly text: string }>;
            };
            readonly error?: unknown;
          };
        });
      const listed = (token: string) =>
        rpc(token, "tools/list", {}).pipe(
          Effect.map((body) => body.result?.tools?.map((tool) => tool.name)),
        );
      // Only provider sessions can search.
      const found = rpc(agentToken, "tools/call", {
        name: "tool_search",
        arguments: { query: "t3_feedback feedback report" },
      }).pipe(
        Effect.map((body) => body.result?.structuredContent?.tools?.map((tool) => tool.name)),
      );
      const report = (token: string) =>
        rpc(token, "tools/call", {
          name: "t3_feedback",
          arguments: { kind: "bug", subject: "", expected: "a", actual: "b", workaround: "" },
        });

      expect((yield* settings.getSettings).agentFeedback.mode).toBe("off");
      expect(yield* found).toEqual([]);
      for (const token of [agentToken, "cliToken"]) {
        expect(yield* listed(token)).toEqual([]);
        // `t3 feedback` turns exactly this answer into the feedback-off message.
        expect(yield* report(token)).toMatchObject({
          error: { code: -32602, message: "Tool 't3_feedback' not found" },
        });
      }

      yield* settings.updateSettings({ agentFeedback: { mode: "on-request" } });
      expect(yield* found).toEqual(expect.arrayContaining(["t3_feedback"]));
      expect(yield* listed(agentToken)).toEqual(["t3_feedback"]);
      expect(yield* listed("cliToken")).toEqual(["t3_feedback", "t3_feedback_review"]);
      const proposal = {
        kind: "missing_capability",
        subject: "general",
        expected: "a",
        actual: "b",
        workaround: "",
      };
      const review = (token: string) =>
        rpc(token, "tools/call", {
          name: "t3_feedback_review",
          arguments: { ...proposal, threadId: "thread-feedback" },
        });
      for (const token of [agentToken, "reader", "linked", "narrowed", "outside"]) {
        expect(yield* listed(token)).not.toContain("t3_feedback_review");
        expect(yield* review(token)).toMatchObject({ error: { code: -32602 } });
      }
      expect(reviews).toEqual([]);
      expect(yield* review("cliToken")).toMatchObject({
        result: { structuredContent: { status: "awaiting_approval" } },
      });
      expect(reviews).toEqual([
        {
          input: { ...proposal, userRequested: true, turns: 1 },
          caller: { source: "cli", threadId: "thread-feedback" },
        },
      ]);
      yield* settings.updateSettings({ agentFeedback: { mode: "off" } });
      expect(yield* review("cliToken")).toMatchObject({ error: { code: -32602 } });
      expect(reviews).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "blocks OAuth clients registered with the feedback CLI label from t3_feedback_review",
  () => {
    const settingsLayer = ServerSettings.layerTest({ agentFeedback: { mode: "on-request" } });
    const authBaseLayer = Layer.mergeAll(
      EnvironmentAuth.layer,
      McpSessionRegistry.layer,
      settingsLayer,
    ).pipe(
      Layer.provideMerge(layerEnvironment),
      Layer.provideMerge(Sqlite.layerMemory),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ManagedPolicy.layerTest()),
      Layer.provideMerge(ServerEnvironment.layerIdentity),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-feedback-oauth-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const oauthLayer = Layer.mergeAll(McpOAuth.layer, McpOAuth.layerMcpClientAuthenticator).pipe(
      Layer.provideMerge(authBaseLayer),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const oauth = yield* McpOAuth.McpOAuth;
        const urls: McpOAuth.McpOAuthUrls = {
          issuer: "http://127.0.0.1",
          resource: "http://127.0.0.1/mcp",
        };
        const redirectUri = "http://localhost:51234/callback";
        const codeVerifier = `${"a".repeat(43)}-verifier-for-tests`;
        const codeChallenge = "DeB41nTVkPwpbbYecrnqtVq7VXLezustdHAK4SWt13c";

        const registered = yield* oauth.register({
          client_name: FEEDBACK_CLI_CLIENT_LABEL,
          redirect_uris: ["http://localhost/callback"],
          token_endpoint_auth_method: "none",
        });
        const authorization = yield* oauth.validateAuthorization({
          urls,
          request: {
            response_type: "code",
            client_id: registered.clientId,
            redirect_uri: redirectUri,
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
            resource: urls.resource,
          },
        });
        const pairing = yield* auth.issuePairingCredential({ scopes: AuthStandardClientScopes });
        const approvalRequest = HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1/oauth/mcp/decision", { method: "POST" }),
        );
        const redirectTo = yield* oauth.approve({
          request: approvalRequest,
          authorization,
          decision: { _tag: "pairing-code", code: pairing.credential, access: "full-access" },
        });
        const code = new URL(redirectTo).searchParams.get("code")!;
        const oauthToken = yield* oauth.exchangeCode({
          request: HttpServerRequest.fromWeb(
            new Request("http://127.0.0.1/oauth/mcp/token", { method: "POST" }),
          ),
          urls,
          token: {
            grant_type: "authorization_code",
            code: Redacted.make(code),
            redirect_uri: redirectUri,
            client_id: registered.clientId,
            code_verifier: Redacted.make(codeVerifier),
            resource: urls.resource,
          },
        });
        const localCli = yield* auth.issueMcpClientSession({
          label: FEEDBACK_CLI_CLIENT_LABEL,
          access: "full-access",
          peerLink: false,
          localCli: true,
          client: { deviceType: "bot" },
        });

        const submissions: Array<{ readonly input: unknown; readonly caller: unknown }> = [];
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(FeedbackToolkit, FeedbackHandlers.layer),
        ).pipe(
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.succeed(
              Feedback.FeedbackService,
              Feedback.FeedbackService.of({
                submit: (input, caller) => {
                  submissions.push({ input, caller });
                  return Effect.succeed({
                    status: "awaiting_approval" as const,
                    note: "Review in thread",
                  });
                },
              }),
            ),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );

        const httpClient = yield* HttpClient.HttpClient;
        const rpc = (token: string, method: string, params: object) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                "application/json",
              ),
            });
            return (yield* response.json) as {
              readonly result?: {
                readonly tools?: ReadonlyArray<{ readonly name: string }>;
                readonly structuredContent?: { readonly status?: string };
              };
              readonly error?: unknown;
            };
          });

        const listed = (token: string) =>
          rpc(token, "tools/list", {}).pipe(
            Effect.map((body) => body.result?.tools?.map((tool) => tool.name)),
          );
        const proposal = {
          kind: "bug",
          subject: "general",
          expected: "a",
          actual: "b",
          workaround: "",
        };

        expect(yield* listed(oauthToken.access_token)).toEqual(["t3_feedback"]);
        expect(
          yield* rpc(oauthToken.access_token, "tools/call", {
            name: "t3_feedback_review",
            arguments: { ...proposal, threadId: "thread-feedback" },
          }),
        ).toMatchObject({ error: { code: -32602 } });
        expect(
          yield* rpc(oauthToken.access_token, "tools/call", {
            name: "t3_feedback",
            arguments: proposal,
          }),
        ).toMatchObject({ result: { structuredContent: { status: "awaiting_approval" } } });
        expect(submissions).toEqual([
          {
            input: { ...proposal, userRequested: false, turns: 1 },
            caller: { source: "mcp" },
          },
        ]);

        expect(yield* listed(localCli.token)).toEqual(["t3_feedback", "t3_feedback_review"]);
        expect(
          yield* rpc(localCli.token, "tools/call", {
            name: "t3_feedback_review",
            arguments: { ...proposal, threadId: "thread-feedback" },
          }),
        ).toMatchObject({ result: { structuredContent: { status: "awaiting_approval" } } });
        expect(submissions.at(-1)).toEqual({
          input: { ...proposal, userRequested: true, turns: 1 },
          caller: { source: "cli", threadId: "thread-feedback" },
        });
      }),
    ).pipe(Effect.provide(oauthLayer.pipe(Layer.provideMerge(NodeHttpServer.layerTest))));
  },
);

it.effect(
  "lists watch tools only to threads that are not delegated children, and forge tools only where the project has a forge",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registryContext = yield* Layer.build(layerSessionRegistry);
        const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
        const supportContext = yield* Layer.build(
          makeLayerPullRequestsSupport("t3-mcp-pr-list-", (projectId) =>
            Effect.succeed(projectId !== "project-noForgeToken"),
          ),
        );
        const eventSink = Context.get(supportContext, EventSink.EventSinkV2);
        const issueFor = (name: string, subagent: boolean) =>
          Effect.gen(function* () {
            const tid = ThreadId.make(`thread-${name}`);
            yield* seedThread(eventSink, tid, ProjectId.make(`project-${name}`));
            const issued = yield* registry.issue({
              threadId: tid,
              providerInstanceId: ProviderInstanceId.make("codex"),
              capabilities: new Set(["pull-requests"]),
              subagent,
            });
            return issued.config.authorizationHeader.slice("Bearer ".length);
          });
        const parentToken = yield* issueFor("parentToken", false);
        const childToken = yield* issueFor("childToken", true);
        const noForgeToken = yield* issueFor("noForgeToken", false);
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.layerPullRequestsToolkit,
        ).pipe(
          Layer.provide(Layer.succeedContext(registryContext)),
          Layer.provide(Layer.succeedContext(supportContext)),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const listedTools = (token: string) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const listed = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
                "application/json",
              ),
            });
            const body = (yield* listed.json) as {
              readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
            };
            return body.result.tools.map((tool) => tool.name);
          });

        const parentTools = yield* listedTools(parentToken);
        const childTools = yield* listedTools(childToken);
        expect(parentTools).toEqual(
          expect.arrayContaining([
            "link_pull_request",
            "watch_pull_request",
            "unwatch_pull_request",
          ]),
        );
        expect(childTools).toContain("link_pull_request");
        expect(childTools).not.toContain("watch_pull_request");
        expect(childTools).not.toContain("unwatch_pull_request");
        expect(parentTools).toEqual(
          expect.arrayContaining([
            "pull_request_read",
            "pull_request_review",
            "pull_request_merge",
            "ci_logs",
            "ci_rerun",
          ]),
        );
        const noForgeTools = yield* listedTools(noForgeToken);
        expect(noForgeTools).toEqual(
          expect.arrayContaining(["link_pull_request", "watch_pull_request"]),
        );
        expect(
          noForgeTools.filter((name) => name.startsWith("pull_request_") || name.startsWith("ci_")),
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// Claude retries an MCP request after 5 seconds and gives up on the server after 30.
it.effect("waits on a thread's unanswered forge lookup once, not once per MCP request", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const lookupStarted = yield* Deferred.make<void>();
      const firstAnswer = yield* Deferred.make<boolean>();
      let lookups = 0;
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      // A `gh auth token` stuck on the secret service never hands back an answer in time.
      const supportContext = yield* Layer.build(
        makeLayerPullRequestsSupport("t3-mcp-pr-hung-", () =>
          Effect.suspend(() => {
            lookups += 1;
            return lookups === 1
              ? Deferred.succeed(lookupStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(firstAnswer)),
                )
              : Effect.succeed(false);
          }),
        ),
      );
      const eventSink = Context.get(supportContext, EventSink.EventSinkV2);
      const hungThreadId = ThreadId.make("thread-hungForge");
      yield* seedThread(eventSink, hungThreadId, ProjectId.make("project-1"));
      const issued = yield* registry.issue({
        threadId: hungThreadId,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        capabilities: new Set(["pull-requests"]),
        subagent: false,
      });
      const token = issued.config.authorizationHeader.slice("Bearer ".length);
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerPullRequestsToolkit,
      ).pipe(
        Layer.provide(Layer.succeedContext(registryContext)),
        Layer.provide(Layer.succeedContext(supportContext)),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      };
      const initialize = yield* httpClient
        .post("/mcp", {
          headers,
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
            "application/json",
          ),
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(lookupStarted);
      yield* TestClock.adjust("1 second");
      const initialized = yield* Fiber.join(initialize);
      expect(initialized.status).toBe(200);
      const listTools = httpClient
        .post("/mcp", {
          headers: {
            ...headers,
            "mcp-session-id": initialized.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
            "application/json",
          ),
        })
        .pipe(
          Effect.flatMap((response) => response.json),
          Effect.map((body) =>
            (
              body as {
                readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
              }
            ).result.tools.map((tool) => tool.name),
          ),
        );

      // The handshake's next request answers at once, with forge tools listed, while the
      // lookup is still out.
      expect(yield* listTools).toContain("pull_request_read");
      expect(lookups).toBe(1);

      // Once the cached answer expires, a new lookup gets its own wait.
      yield* Deferred.succeed(firstAnswer, true);
      yield* TestClock.adjust("1 millis");
      yield* TestClock.adjust("61 seconds");
      expect(yield* listTools).not.toContain("pull_request_read");
      expect(lookups).toBe(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "narrows an OAuth client's modes to the T3-Mode-Limit it sends, and never widens them",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const clientToken = "client-payload.client-signature";
        const clientScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "client:linked",
          thread: undefined,
          client: { sessionId: "linked", label: "T3 Code · laptop", access: "auto" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        // Starts a thread at the modes the gate hands it, so the outcome is those modes.
        const StartsToolkit = Toolkit.make(
          Tool.make("starts", {
            description: "Reports the modes a started thread would run with.",
            parameters: Schema.Struct({
              runtimeMode: Schema.optional(RuntimeMode),
              interactionMode: Schema.optional(ProviderInteractionMode),
            }),
            success: Schema.Struct({ modes: Schema.String }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
            dependencies: [
              McpInvocationContext.McpInvocationContext,
              ThreadManagementService.ThreadManagementService,
            ],
          }),
        );
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            StartsToolkit,
            McpToolAccess.toLayer(StartsToolkit, {
              starts: McpToolAccess.startsThreads(
                (input) => input,
                (_, modes) =>
                  Effect.succeed({ modes: `${modes.runtimeMode}/${modes.interactionMode}` }),
                "stamped",
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(layerSessionRegistry),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === `Bearer ${clientToken}`
                    ? clientScope
                    : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const decodeOutcome = Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              result: Schema.Struct({
                content: Schema.Array(Schema.Struct({ text: Schema.String })),
              }),
            }),
          ),
        );
        const decodeText = Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Union([
              Schema.Struct({ modes: Schema.String }),
              Schema.Struct({ code: Schema.String }),
            ]),
          ),
        );
        /** Starts a thread as the client, with `limit` as T3-Mode-Limit; the HTTP status or the outcome. */
        const start = (limit: string | undefined, args: Record<string, string> = {}) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${clientToken}`,
              ...(limit === undefined ? {} : { "t3-mode-limit": limit }),
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            if (initialize.status !== 200) return initialize.status;
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 2,
                  method: "tools/call",
                  params: { name: "starts", arguments: args },
                }),
                "application/json",
              ),
            });
            const body = yield* decodeOutcome(yield* response.text);
            const outcome = yield* decodeText(
              body.result.content.map((part) => part.text).join(""),
            );
            return "code" in outcome ? outcome.code : outcome.modes;
          });

        // Approved for auto: without the header the client keeps its ceiling.
        expect(yield* start(undefined)).toBe("auto/default");
        // The header narrows both modes, and asking above it is refused.
        expect(yield* start("approval-required/plan")).toBe("approval-required/plan");
        expect(yield* start("approval-required/plan", { runtimeMode: "auto" })).toBe(
          "runtime_mode_escalation_denied",
        );
        expect(yield* start("auto-accept-edits/plan", { interactionMode: "default" })).toBe(
          "interaction_mode_escalation_denied",
        );
        // A broader header changes nothing: the approved ceiling still holds.
        expect(yield* start("full-access/default")).toBe("auto/default");
        expect(yield* start("full-access/default", { runtimeMode: "full-access" })).toBe(
          "runtime_mode_escalation_denied",
        );
        // A malformed header is refused before anything runs.
        expect(yield* start("auto")).toBe(400);
        expect(yield* start("auto/default/extra")).toBe(400);
        expect(yield* start("root/default")).toBe(400);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "exchanges account states only with a full-access peer link",
  (denyLinks) =>
    Effect.scoped(
      Effect.gen(function* () {
        const record = (account: string): ProviderAccountUsageLimitRecord => ({
          account,
          driver: ProviderDriverKind.make("codex"),
          spent: true,
          changedAt: "2026-11-03T00:00:00.000Z",
          origin: { environmentId, label: "Box" },
        });
        const exchanged: Array<
          [ReadonlyArray<ProviderAccountUsageLimitRecord>, ProviderAccountSync.RecordSource]
        > = [];
        const laptop = EnvironmentId.make("env-laptop");
        const clientScope = (
          access: AuthMcpClientAccess,
          linked: boolean,
        ): McpInvocationContext.McpInvocationScope => ({
          environmentId,
          requestNamespace: "client:sync",
          thread: undefined,
          client: { sessionId: "sync", label: "T3 Code · laptop", access, linked },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        });
        const clients = new Map([
          ["link", clientScope("full-access", true)],
          ["readOnlyLink", clientScope("read-only", true)],
          ["outside", clientScope("full-access", false)],
        ]);
        const threadScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "agent",
          thread: {
            threadId: ThreadId.make("thread-sync"),
            providerSessionId: "agent",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const policy = yield* ManagedPolicy.fromDocument("/test/policy.json", {
          schemaVersion: 1,
          organization: "Test",
          limits: { linkedEnvironments: !denyLinks },
        });
        const settingsContext = yield* Layer.build(ServerSettings.layerTest({}, policy.summary));
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.layerProviderAccountSyncToolkit,
        ).pipe(
          Layer.provide(Layer.succeedContext(settingsContext)),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(ProviderAccountSync.ProviderAccountSync)({
              exchange: (records, from) =>
                Effect.sync(() => {
                  exchanged.push([records, from]);
                  return [record("here@example.com")];
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(token === "agent" ? threadScope : undefined),
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(clients.get(request.headers.authorization?.slice(7) ?? "")),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        /** Lists and calls the tool as `token`; the HTTP status when the session is refused. */
        const sync = (token: string, limit?: string) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
              ...(limit === undefined ? {} : { "t3-mode-limit": limit }),
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            if (initialize.status !== 200) return initialize.status;
            const rpc = (id: number, method: string, params: object) =>
              httpClient
                .post("/mcp", {
                  headers: {
                    ...headers,
                    "mcp-session-id": initialize.headers["mcp-session-id"]!,
                    "mcp-protocol-version": "2025-06-18",
                  },
                  body: HttpBody.text(
                    JSON.stringify({ jsonrpc: "2.0", id, method, params }),
                    "application/json",
                  ),
                })
                .pipe(Effect.flatMap((response) => response.json));
            const listed = (yield* rpc(2, "tools/list", {})) as {
              readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
            };
            const called = (yield* rpc(3, "tools/call", {
              name: "t3_provider_account_sync",
              arguments: { from: laptop, records: [record("there@example.com")] },
            })) as {
              readonly error?: { readonly message: string };
              readonly result?: {
                readonly isError?: boolean;
                readonly structuredContent?: unknown;
                readonly content: ReadonlyArray<{ readonly text: string }>;
              };
            };
            return {
              listed: listed.result.tools.map((tool) => tool.name),
              outcome:
                called.error?.message ??
                (called.result?.isError === true
                  ? (decodeJsonText(called.result.content[0]!.text) as { code: string }).code
                  : called.result?.structuredContent),
            };
          });

        if (denyLinks) {
          expect(yield* sync("link")).toBe(403);
          expect(exchanged).toHaveLength(0);
          return;
        }
        expect(yield* sync("link")).toEqual({
          listed: ["t3_provider_account_sync"],
          outcome: { environmentId, records: [record("here@example.com")] },
        });
        // The caller is named by the label its session was paired under, whatever its records say.
        expect(exchanged).toEqual([
          [[record("there@example.com")], { environmentId: laptop, label: "T3 Code · laptop" }],
        ]);

        const hidden = { listed: [], outcome: "Tool 't3_provider_account_sync' not found" };
        expect(yield* sync("outside")).toEqual(hidden);
        expect(yield* sync("agent")).toEqual(hidden);
        // A link sees the tool, but one paired or narrowed below full access cannot change settings.
        expect(yield* sync("readOnlyLink")).toEqual({
          listed: ["t3_provider_account_sync"],
          outcome: "capability_denied",
        });
        expect(yield* sync("link", "auto/default")).toEqual({
          listed: ["t3_provider_account_sync"],
          outcome: "capability_denied",
        });
        expect(exchanged).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tool_search for pull_request finds the tools that create and merge one", () =>
  Effect.gen(function* () {
    // Registration order in PullRequestsToolkit.
    const registered = [
      "link_pull_request",
      "link_pull_requests",
      "unlink_pull_request",
      "unlink_pull_requests",
      "list_thread_pull_requests",
      "watch_pull_request",
      "unwatch_pull_request",
      "write_pull_request_guides",
      "read_pull_request_guide",
      "pull_request_read",
      "pull_request_list",
      "pull_request_create",
      "pull_request_update",
      "pull_request_respond",
      "pull_request_review",
      "pull_request_merge",
    ].map((name) => ({ name, description: name, inputSchema: { type: "object" } }));
    const exposure = McpToolExposure.make(
      () => registered,
      () => Effect.void,
    );
    const found = yield* exposure.search("session", "pull_request", "deferred-proxy");
    expect(found.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["pull_request_create", "pull_request_merge"]),
    );
    expect(found.notice).toContain("6 omitted");
  }),
);

// regression: #64624 Qwen Code's own tool_search answers for T3's and only finds listed tools.
it("lists t3_submit_output to a proxying client before any search", () => {
  const exposure = McpToolExposure.make(
    () => [],
    () => Effect.void,
  );
  expect(exposure.isListed("session", "t3_submit_output", "deferred-proxy")).toBe(true);
});

it.effect("lists optional tools per exposure mode only after tool_search loads them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const issueFor = (name: string) =>
        registry
          .issue({
            threadId: ThreadId.make(`thread-${name}`),
            providerInstanceId: ProviderInstanceId.make("copilot"),
            capabilities: new Set(["orchestration", "device"]),
          })
          .pipe(Effect.map((issued) => issued.config.authorizationHeader.slice("Bearer ".length)));
      const deferringToken = yield* issueFor("deferringToken");
      const compactToken = yield* issueFor("compactToken");
      const compactOtherToken = yield* issueFor("compactOtherToken");
      const proxyToken = yield* issueFor("proxyToken");
      const otherToken = yield* issueFor("otherToken");
      const tool = (name: string, description: string) =>
        Tool.make(name, {
          description,
          parameters: Schema.Struct({ url: Schema.optional(Schema.String) }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      const disabledTool = Tool.make("disabled_secret", {
        description: "Hidden browser tool.",
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      }).annotate(McpSchema.EnabledWhen, () => false);
      const oversizedTool = Tool.make("oversized_budget_tool", {
        description: "Budget boundary test tool with a giant schema.",
        parameters: Schema.Struct({
          payload: Schema.String.annotate({ description: "x".repeat(8_500) }),
        }),
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      });
      const smallBudgetTool = Tool.make("small_budget_tool", {
        description: "Budget boundary test tool with a small schema.",
        parameters: Schema.Struct({ flag: Schema.optional(Schema.Boolean) }),
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      });
      const OptionalToolkit = Toolkit.make(
        tool("delegate_task", "Delegates a task."),
        tool("preview_open", "Opens a browser preview."),
        tool("schedule_task", "Schedules a task."),
        oversizedTool,
        smallBudgetTool,
        disabledTool,
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
      const pngBytes = new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
      ]);
      const layerDevice = Layer.effect(
        DeviceService.DeviceService,
        Effect.map(DeviceService.DeviceService, (real) =>
          DeviceService.DeviceService.of({
            ...real,
            locateSession: () => Effect.succeedNone,
            sessionsForThread: (tid) =>
              Effect.succeed([
                {
                  threadId: tid,
                  hostId: "local",
                  deviceId: DeviceId.make("phone"),
                  platform: "ios",
                  openedAt: "2026-10-23T00:00:00Z",
                },
              ]),
            screenshot: () =>
              Effect.succeed({
                device: {
                  hostId: "local",
                  id: DeviceId.make("phone"),
                  platform: "ios" as const,
                  name: "iPhone",
                  version: "18.0",
                  booted: true,
                  physical: false,
                },
                png: pngBytes,
              }),
          }),
        ),
      ).pipe(Layer.provide(DeviceService.layer.pipe(Layer.provide(NetService.layer))));
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            OptionalToolkit,
            McpToolAccess.toLayer(OptionalToolkit, {
              delegate_task: reads,
              preview_open: reads,
              schedule_task: reads,
              oversized_budget_tool: reads,
              small_budget_tool: reads,
              disabled_secret: reads,
            }),
          ),
          McpHttpServer.layerDeviceToolkit,
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(layerDevice),
        Layer.provide(layerLiveThreadShell),
        Layer.provide(makeLayerMcpSupport("t3-mcp-proxy-test-")),
        Layer.provide(Layer.succeedContext(registryContext)),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = (token: string, exposureHeader?: string) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(exposureHeader === undefined ? {} : { "t3-tool-exposure": exposureHeader }),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpcRaw = (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialize.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(Effect.flatMap((response) => response.text));
          const rpc = (method: string, params: object) =>
            rpcRaw(method, params).pipe(
              // tool_search answers over SSE, after its list_changed notification.
              Effect.map((text): unknown =>
                text
                  .split("\n")
                  .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                  .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                  .find((message) => message.id === 2),
              ),
            );
          return {
            listed: rpc("tools/list", {}).pipe(
              Effect.map((body) =>
                (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools
                  .map((listed) => listed.name)
                  .sort(),
              ),
            ),
            callRaw: (name: string, args: object) =>
              rpcRaw("tools/call", { name, arguments: args }),
            call: (name: string, args: object) =>
              rpc("tools/call", { name, arguments: args }).pipe(
                Effect.map(
                  (body) =>
                    body as {
                      readonly result?: {
                        readonly isError?: boolean;
                        readonly structuredContent?: unknown;
                        readonly content?: ReadonlyArray<{
                          readonly type: string;
                          readonly text?: string;
                          readonly mimeType?: string;
                        }>;
                      };
                      readonly error?: { readonly message: string };
                    },
                ),
              ),
          };
        });

      const deferring = yield* session(deferringToken, "deferred");
      const compact = yield* session(compactToken, "compact");
      const compactOther = yield* session(compactOtherToken, "compact");
      const proxying = yield* session(proxyToken, "deferred-proxy");
      const other = yield* session(otherToken);
      const unknownExposure = yield* session(otherToken, "unknown");
      expect(yield* deferring.listed).toEqual(["delegate_task", "tool_search"]);
      expect(yield* proxying.listed).toEqual(["delegate_task", "tool_call", "tool_search"]);
      expect(yield* other.listed).toEqual([
        "delegate_task",
        "device_close",
        "device_list",
        "device_open",
        "device_screenshot",
        "oversized_budget_tool",
        "preview_open",
        "schedule_task",
        "small_budget_tool",
      ]);
      expect(yield* unknownExposure.listed).toEqual(yield* other.listed);
      expect(yield* compact.listed).toEqual(["delegate_task", "schedule_task", "tool_search"]);
      // Unlisted tools stay callable.
      expect((yield* deferring.call("schedule_task", {})).result?.structuredContent).toEqual({
        ok: true,
      });
      expect((yield* compact.call("preview_open", {})).result?.structuredContent).toEqual({
        ok: true,
      });

      // Dynamic deferred mode (Copilot): omits inputSchema and adds matches to tools/list.
      expect(
        (yield* deferring.call("tool_search", { query: "browser" })).result?.structuredContent,
      ).toEqual({ tools: [{ name: "preview_open", description: "Opens a browser preview." }] });
      expect(yield* deferring.listed).toEqual(["delegate_task", "preview_open", "tool_search"]);
      expect(yield* deferring.callRaw("tool_search", { query: "delegate_task" })).not.toContain(
        "notifications/tools/list_changed",
      );
      const sameTokenCompact = yield* session(deferringToken, "compact");
      expect(yield* sameTokenCompact.listed).toEqual([
        "delegate_task",
        "schedule_task",
        "tool_search",
      ]);
      expect(
        (yield* other.call("tool_search", { query: "browser" })).result?.structuredContent,
      ).toEqual({ tools: [{ name: "preview_open", description: "Opens a browser preview." }] });
      expect(yield* other.callRaw("tool_search", { query: "browser" })).not.toContain(
        "notifications/tools/list_changed",
      );
      expect(
        (yield* compact.call("tool_search", { query: "schedule_task" })).result?.structuredContent,
      ).toEqual({ tools: [] });
      expect(yield* compact.callRaw("tool_search", { query: "browser" })).toContain(
        "notifications/tools/list_changed",
      );
      expect(yield* compact.listed).toEqual([
        "delegate_task",
        "preview_open",
        "schedule_task",
        "tool_search",
      ]);
      expect(yield* compact.callRaw("tool_search", { query: "browser" })).not.toContain(
        "notifications/tools/list_changed",
      );
      expect(yield* compactOther.listed).toEqual(["delegate_task", "schedule_task", "tool_search"]);

      // Proxy deferred mode (Antigravity): returns inputSchema, skips disabled tools and list_changed, keeps fixed list.
      const proxySearchRaw = yield* proxying.callRaw("tool_search", { query: "browser" });
      expect(proxySearchRaw).not.toContain("notifications/tools/list_changed");
      const proxySearch = yield* proxying.call("tool_search", { query: "browser" });
      expect(proxySearch.result?.structuredContent).toEqual({
        tools: [
          {
            name: "preview_open",
            description: "Opens a browser preview.",
            inputSchema: expect.objectContaining({ type: "object" }),
          },
        ],
      });
      expect(yield* proxying.listed).toEqual(["delegate_task", "tool_call", "tool_search"]);

      expect(
        (yield* proxying.call("tool_search", { query: "remind me tomorrow" })).result
          ?.structuredContent,
      ).toEqual({
        tools: [
          {
            name: "schedule_task",
            description: "Schedules a task.",
            inputSchema: expect.objectContaining({ type: "object" }),
          },
        ],
      });

      // An oversized schema falls back to name + description so the whole response stays <= 8 KB, while small matches keep schemas.
      const budgetSearch = yield* proxying.call("tool_search", { query: "budget" });
      const budgetPayload = budgetSearch.result?.structuredContent as {
        readonly tools: ReadonlyArray<{
          readonly name: string;
          readonly description: string;
          readonly inputSchema?: unknown;
        }>;
      };
      expect(Buffer.byteLength(JSON.stringify(budgetPayload), "utf8")).toBeLessThanOrEqual(8_000);
      expect(budgetPayload.tools).toEqual([
        {
          name: "oversized_budget_tool",
          description: "Budget boundary test tool with a giant schema.",
        },
        {
          name: "small_budget_tool",
          description: "Budget boundary test tool with a small schema.",
          inputSchema: expect.objectContaining({ type: "object" }),
        },
      ]);

      // tool_call invokes optional tools, preserves image content, blocks disabled/meta tools, and returns schema on bad args.
      expect(
        (yield* proxying.call("tool_call", { name: "schedule_task", arguments: {} })).result
          ?.structuredContent,
      ).toEqual({ ok: true });
      // Antigravity models copy agy's display-only toolSummary into the proxied arguments.
      expect(
        (yield* proxying.call("tool_call", {
          name: "schedule_task",
          arguments: { toolSummary: "Schedule a task" },
        })).result?.structuredContent,
      ).toEqual({ ok: true });
      // Core tools such as delegate_task also work through tool_call if the agent evicts them.
      expect(
        (yield* proxying.call("tool_call", { name: "delegate_task", arguments: {} })).result
          ?.structuredContent,
      ).toEqual({ ok: true });
      const imageCall = yield* proxying.call("tool_call", {
        name: "device_screenshot",
        arguments: {},
      });
      expect(imageCall.result?.content).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "image", mimeType: "image/png" })]),
      );
      const blockedMeta = yield* proxying.call("tool_call", { name: "tool_call", arguments: {} });
      expect(blockedMeta.error?.message).toContain("Cannot invoke 'tool_call'");
      const blockedDisabled = yield* proxying.call("tool_call", {
        name: "disabled_secret",
        arguments: {},
      });
      expect(blockedDisabled.error?.message).toContain("Tool 'disabled_secret' not found");
      const badArgs = yield* proxying.call("tool_call", {
        name: "preview_open",
        arguments: { url: 123 },
      });
      expect(badArgs.result?.isError).toBe(true);
      expect(badArgs.result?.content?.[0]?.text).toContain("Expected inputSchema:");
      const withToolSummary = yield* proxying.call("tool_call", {
        name: "delegate_task",
        arguments: {},
        toolSummary: "Delegate a child task",
      });
      expect(withToolSummary.result?.structuredContent).toEqual({ ok: true });
      const unknownToolCallArg = yield* proxying.call("tool_call", {
        name: "schedule_task",
        args: {},
      });
      expect(unknownToolCallArg.error?.message).toContain('Unknown argument "args"');
      expect(unknownToolCallArg.error?.message).toContain("Accepted arguments: name, arguments.");
      expect(yield* other.listed).toEqual([
        "delegate_task",
        "device_close",
        "device_list",
        "device_open",
        "device_screenshot",
        "oversized_budget_tool",
        "preview_open",
        "schedule_task",
        "small_budget_tool",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
it.effect("compact exposure still honors EnabledWhen predicates for subagent sessions", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scopeFor = (
        token: string,
        subagent: boolean,
      ): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make(`thread-${token}`),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          ...(subagent ? { subagent: true } : {}),
        },
        client: undefined,
        capabilities: new Set(["pull-requests"]),
        issuedAt: 1,
      });
      const scopes = new Map([
        ["parentCompactToken", scopeFor("parentCompactToken", false)],
        ["subagentCompactToken", scopeFor("subagentCompactToken", true)],
      ]);
      const makeTool = (name: string, description: string, hideFromSubagents: boolean) => {
        const base = Tool.make(name, {
          description,
          success: Schema.Struct({}),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
        return hideFromSubagents
          ? base.annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents)
          : base;
      };
      const WatchToolkit = Toolkit.make(
        makeTool("link_pull_request", "Links a pull request.", false),
        makeTool("watch_pull_request", "Watches a pull request.", true),
        makeTool("unwatch_pull_request", "Unwatches a pull request.", true),
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({}));
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            WatchToolkit,
            McpToolAccess.toLayer(WatchToolkit, {
              link_pull_request: reads,
              watch_pull_request: reads,
              unwatch_pull_request: reads,
            }),
          ),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(scopes.get(token)),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const openCompactSession = (token: string) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            "t3-tool-exposure": "compact",
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          return yield* httpClient
            .post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((response) => response.text),
              Effect.map((text) => {
                const body = JSON.parse(
                  text
                    .split("\n")
                    .find((line) => line.startsWith("data: ") || line.startsWith("{"))!
                    .replace(/^data: /u, ""),
                ) as { result: { tools: ReadonlyArray<{ name: string }> } };
                return body.result.tools.map((tool) => tool.name).sort();
              }),
            );
        });

      expect(yield* openCompactSession("parentCompactToken")).toEqual([
        "link_pull_request",
        "tool_search",
        "unwatch_pull_request",
        "watch_pull_request",
      ]);
      expect(yield* openCompactSession("subagentCompactToken")).toEqual([
        "link_pull_request",
        "tool_search",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
