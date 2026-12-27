import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  RunId,
  ThreadId,
  NodeId,
} from "@t3tools/contracts/baseSchemas";
import {
  DeviceHostUnavailableError,
  DeviceId,
  DeviceOperationError,
} from "@t3tools/contracts/device";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as DeviceService from "../device/DeviceService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { agentDeviceSession } from "../device/AgentDeviceTarget.ts";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as DeviceHost from "../device/DeviceHost.ts";
import * as DeviceSessionReconciler from "../orchestration-v2/DeviceSessionReconciler.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";

const environmentId = EnvironmentId.make("environment-device-test");
const threadId = ThreadId.make("thread-device-test");
const invocation = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) => ({
  environmentId,
  requestNamespace: "provider-session-device-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-device-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});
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

const device = {
  hostId: "local",
  id: "UDID-1",
  platform: "ios" as const,
  name: "iPhone 17 Pro",
  version: "iOS 27.0",
  booted: true,
  physical: false,
};
const state = {
  hosts: [
    {
      id: "local",
      kind: "local" as const,
      label: "This machine",
      platforms: [
        { platform: "ios" as const, available: true },
        { platform: "android" as const, available: false, reason: "No SDK" },
      ],
      hubInstalled: true,
      agentDeviceInstalled: true,
    },
  ],
  hostStatus: "ready" as const,
  hostStatuses: { local: { status: "ready" as const } },
  devices: [device],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
};
const png = new Uint8Array(24);
new DataView(png.buffer).setUint32(0, 0x89504e47);
new DataView(png.buffer).setUint32(4, 0x0d0a1a0a);
new DataView(png.buffer).setUint32(12, 0x49484452);
new DataView(png.buffer).setUint32(16, 1206);
new DataView(png.buffer).setUint32(20, 2622);

const unused = Effect.die("not used");
const readiness = {
  hostId: "local",
  nodePath: process.execPath,
  hub: { origin: "http://hub.test" },
  devices: {
    list: unused,
    boot: () => unused,
    attach: () => unused,
    shutdown: () => unused,
    screenshot: () => unused,
  },
  run: () => unused,
  helpers: { serveSimAxSettings: null, serveSimCli: null },
  agentDevice: null,
};
const layerProjectsMock = Layer.mock(ProjectService.ProjectService)({
  getById: () => Effect.succeedNone,
});

const openSession = {
  threadId,
  hostId: "local",
  deviceId: DeviceId.make("UDID-1"),
  platform: "ios" as const,
  openedAt: "2026-09-08T00:00:00.000Z",
};
const layerDeviceServiceMock = Layer.mock(DeviceService.DeviceService)({
  state: Effect.succeed(state),
  list: Effect.succeed(state),
  agentReadinessIfSupported: () => Effect.succeed(readiness),
  open: (input) =>
    Effect.succeed({
      threadId: input.threadId,
      hostId: "local",
      deviceId: input.deviceId,
      platform: input.platform,
      openedAt: "2026-09-08T00:00:00.000Z",
    }),

  sessionsForThread: (id) => Effect.succeed(id === threadId ? [openSession] : []),
  agentSessionOwners: () => Effect.succeed(new Map()),
  agentClaims: () => Effect.succeed([]),
  locateSession: (input) =>
    Effect.succeed(
      input.threadId === threadId && input.deviceId === openSession.deviceId
        ? Option.some(openSession)
        : Option.none(),
    ),
  screenshot: () => Effect.succeed({ device, png }),
  close: () => Effect.void,
  testHost: () => Effect.die("not used"),
  // As for an Expo device, agent-device knows the device by a different id than T3.
  agentTarget: () =>
    Effect.succeed({
      agentDeviceId: "SIM-UDID",
      session: "thread-device",
      args: ["--config", "/host.json", "--session", "thread-device"],
    }),
  agentLauncher: ({ targetArgs }) =>
    Effect.succeedSome(`/state/device/targets/thread-device/${targetArgs.join("_")}/agent-device`),
});

const layerTest = McpHttpServer.layerDeviceToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(layerDeviceServiceMock),
  Layer.provide(layerProjectsMock),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-toolkit-test-" })),
  Layer.provide(NodeServices.layer),
);

it.effect.each(["run.updated", "thread.settled"] as const)(
  "device_open releases the finished delegate's daemon claim on %s without shutting down its device",
  (type) =>
    Effect.gen(function* () {
      const claims = new Set<string>();
      const launchers = new Set<string>();
      let shutdowns = 0;
      const ready = {
        ...readiness,
        agentDevice: { baseUrl: "http://device.test", token: "fixture", entryPath: "/agent" },
        releaseAgentSession: (name: string) =>
          Effect.sync(() => {
            expect(claims.delete(name)).toBe(true);
          }),
        devices: {
          ...readiness.devices,
          list: Effect.succeed({ devices: [device], detail: undefined }),
          attach: () => Effect.void,
          shutdown: () =>
            Effect.sync(() => {
              shutdowns++;
            }),
        },
      };
      const host = DeviceHost.DeviceHost.of({
        id: "local",
        label: "Local",
        summary: Effect.succeed(state.hosts[0]!),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.succeed(ready),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      });
      const devices = yield* DeviceService.makeWithHosts(
        new Map([[host.id, host]]),
        undefined,
        () => Effect.succeed("/config"),
        undefined,
        {
          bind: ({ session }) =>
            Effect.sync(() => {
              launchers.add(session);
              return `/fixture/${session}`;
            }),
          prune: (live) =>
            Effect.sync(() => {
              for (const name of launchers) if (!live.has(name)) launchers.delete(name);
            }),
          release: () => Effect.die("RPC already closed the claim"),
        },
      );
      const parent = ThreadId.make("parent");
      const sibling = ThreadId.make("sibling");
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      for (const id of [parent, sibling, threadId]) {
        const shell = McpToolAccessTestkit.liveThreadShell(id);
        const { thread } = McpToolAccessTestkit.idleThreadProjection(shell);
        yield* projections.apply({
          type: "thread.created",
          id: EventId.make(`create:${id}`),
          threadId: id,
          occurredAt: thread.createdAt,
          payload: {
            ...thread,
            lineage:
              id === parent
                ? thread.lineage
                : {
                    rootThreadId: parent,
                    parentThreadId: parent,
                    relationshipToParent: "subagent",
                  },
          },
        });
      }
      const names = yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        return yield* Effect.forEach([parent, sibling, threadId], (id) =>
          Effect.gen(function* () {
            const scope = invocation(["device"]);
            const opened = yield* server
              .callTool({
                name: "device_open",
                arguments: { deviceId: device.id, hostId: "local" },
              })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, {
                  ...scope,
                  thread: { ...scope.thread, threadId: id },
                }),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
            expect(opened.isError).toBe(false);
            const { agentDevice } = opened.structuredContent as {
              agentDevice: { session: string };
            };
            claims.add(agentDevice.session);
            return agentDevice.session;
          }),
        );
      }).pipe(
        Effect.provide(
          McpHttpServer.layerDeviceToolkit.pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
            Layer.provide(layerProjectsMock),
            Layer.provide(Layer.succeed(DeviceService.DeviceService, devices)),
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "device-settle-" })),
          ),
        ),
      );
      const thread = yield* projections.getThread(threadId);
      const event: OrchestrationV2DomainEvent = {
        id: EventId.make("finish"),
        threadId,
        occurredAt: thread.createdAt,
        ...(type === "thread.settled"
          ? ({
              type,
              payload: { ...thread, settledOverride: "settled", settledAt: thread.createdAt },
            } as const)
          : ({
              type,
              payload: {
                id: RunId.make("child-run"),
                threadId,
                ordinal: 1,
                providerInstanceId: thread.providerInstanceId,
                modelSelection: thread.modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make("child-message"),
                rootNodeId: NodeId.make("child-node"),
                activeAttemptId: null,
                status: "completed",
                requestedAt: thread.createdAt,
                startedAt: thread.createdAt,
                completedAt: thread.createdAt,
                checkpointId: null,
                contextHandoffId: null,
              },
            } as const)),
      };
      yield* projections.apply(event);
      const consumed = yield* Deferred.make<void>();
      const worker = yield* DeviceSessionReconciler.make.pipe(
        Effect.provideService(DeviceService.DeviceService, devices),
        Effect.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.make(event).pipe(
              Stream.ensuring(Deferred.succeed(consumed, undefined)),
            ),
          }),
        ),
      );
      yield* Deferred.await(consumed);
      yield* worker.drain;
      expect(claims).toEqual(new Set(names.slice(0, 2)));
      expect(launchers).toEqual(claims);
      expect((yield* devices.state).sessions.map((s) => s.threadId)).toEqual([parent, sibling]);
      expect(shutdowns).toBe(0);
    }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.merge(ProjectionStore.layer, EffectOutbox.layer).pipe(
            Layer.provide(SqlitePersistence.layerMemory),
          ),
          ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
        ).pipe(Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer))),
      ),
    ),
);

it.effect("registers the device tools and returns the screenshot as image content", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name).toSorted();
      expect(names).toEqual(["device_close", "device_list", "device_open", "device_screenshot"]);

      const callWith = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) =>
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities));

      const opened = yield* server
        .callTool({ name: "device_open", arguments: { platform: "ios" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(opened.isError).toBe(false);
      const openedContent = opened.structuredContent as {
        agentDevice: { command: string; targetArgs: ReadonlyArray<string>; session: string };
        quickStart: string;
      };
      // Callers that pass the target flags, like test-t3-mobile's pair-client.sh, keep working.
      expect(openedContent.agentDevice).toMatchObject({
        targetArgs: [
          "--platform",
          "ios",
          "--udid",
          "SIM-UDID",
          "--config",
          "/host.json",
          "--session",
          "thread-device",
        ],
        session: "thread-device",
      });
      expect(openedContent.quickStart).toContain(
        `${openedContent.agentDevice.command} snapshot -i`,
      );
      // The launcher selects the device by agent-device's id for it, not T3's.
      expect(openedContent.agentDevice.command).toBe(
        "/state/device/targets/thread-device/--platform_ios_--udid_SIM-UDID_--config_/host.json_--session_thread-device/agent-device",
      );

      const shot = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-1" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(shot.isError).toBe(false);
      expect(shot.content.map((entry) => entry.type)).toEqual(["text", "image"]);
      expect(shot.structuredContent).toMatchObject({
        screenshot: { mimeType: "image/png", width: 1206, height: 2622 },
      });

      const foreign = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-2" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(foreign.isError).toBe(true);
      expect(foreign.content.map((entry) => entry.type)).toEqual(["text"]);

      const listed = yield* server
        .callTool({ name: "device_list", arguments: { hostId: "THIS MACHINE" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(listed.structuredContent).toMatchObject({
        hosts: [{ id: "local" }],
        devices: [device],
      });

      const unknownHost = yield* server
        .callTool({ name: "device_screenshot", arguments: { hostId: "oliverMac" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(unknownHost.isError).toBe(true);
      expect(unknownHost.content).toEqual([
        { type: "text", text: "No device host oliverMac. Known hosts: This machine (local)." },
      ]);

      const denied = yield* server
        .callTool({ name: "device_list", arguments: {} })
        .pipe(callWith(["preview"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(denied.isError).toBe(true);
      // The agent can't see Settings, and a running session keeps the capabilities it started with,
      // so the error says where the user turns access on and when it applies.
      expect(denied.content).toEqual([
        {
          type: "text",
          text: "Agent device access is turned off for this environment. Ask the user to turn on the Device hub and Agent device access in Settings > Integrations > Devices; it applies when the agent session next starts, such as in a new thread.",
        },
      ]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("rejects unavailable agent access before booting or opening a device", () => {
  const layerUnavailable = Layer.mock(DeviceService.DeviceService)({
    state: Effect.succeed(state),
    list: Effect.succeed(state),
    agentReadinessIfSupported: () =>
      Effect.fail(
        new DeviceHostUnavailableError({ hostId: "local", reason: "Agent access is disabled." }),
      ),
    open: () => Effect.die("Must not boot or register a device when agent access fails"),
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "device_open", arguments: { platform: "ios" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("Agent access is disabled."),
        }),
      ]),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      McpHttpServer.layerDeviceToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(layerUnavailable),
        Layer.provide(layerProjectsMock),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-toolkit-test-" }),
        ),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
});

describe("device targeting across hosts", () => {
  const macHost = {
    id: "mac-mini",
    kind: "ssh" as const,
    label: "Mac Mini",
    platforms: [
      { platform: "ios" as const, available: true },
      { platform: "android" as const, available: true },
    ],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
  const macIphone = { ...device, hostId: "mac-mini", id: "MAC-UDID" };
  const localPixel = {
    hostId: "local",
    id: "Pixel_10",
    platform: "android" as const,
    name: "Pixel 10",
    version: "Android 16",
    booted: false,
    physical: false,
  };
  const macPixel = { ...localPixel, hostId: "mac-mini" };
  const multiHostState = {
    ...state,
    hosts: [...state.hosts, macHost],
    hostStatuses: {
      local: { status: "ready" as const },
      "mac-mini": { status: "ready" as const },
    },
    devices: [device, macIphone, localPixel, macPixel],
  };
  const session = (hostId: string, deviceId: string, platform: "ios" | "android") => ({
    threadId,
    hostId,
    deviceId: DeviceId.make(deviceId),
    platform,
    openedAt: "2026-09-08T00:00:00.000Z",
  });

  const run = <A, E>(
    sessions: ReadonlyArray<ReturnType<typeof session>>,
    program: (calls: {
      readonly opened: Array<{ hostId: string; deviceId: string }>;
      readonly closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }>;
      readonly call: (
        name: string,
        args: Record<string, unknown>,
      ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.McpErrorBase, McpServer.McpServer>;
    }) => Effect.Effect<A, E, McpServer.McpServer>,
    overrides: Partial<DeviceService.DeviceService["Service"]> = {},
    shell: (
      id: ThreadId,
    ) => OrchestrationV2ThreadShell | null = McpToolAccessTestkit.liveThreadShell,
  ) => {
    const opened: Array<{ hostId: string; deviceId: string }> = [];
    const closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }> = [];
    const layerDevices = Layer.mock(DeviceService.DeviceService)({
      state: Effect.succeed(multiHostState),
      list: Effect.succeed({ ...multiHostState, sessions }),
      agentReadinessIfSupported: () => Effect.succeed(readiness),
      open: (input) =>
        Effect.sync(() => {
          opened.push({ hostId: input.hostId ?? "local", deviceId: input.deviceId });
          return session(input.hostId ?? "local", input.deviceId, input.platform);
        }),
      sessionsForThread: () => Effect.succeed(sessions),
      agentSessionOwners: () => Effect.succeed(new Map()),
      agentClaims: () => Effect.succeed([]),
      locateDevice: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            multiHostState.devices.find(
              (candidate) =>
                candidate.id === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      locateSession: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            sessions.find(
              (candidate) =>
                candidate.deviceId === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      screenshot: (target) =>
        Effect.succeed({
          device:
            multiHostState.devices.find(
              (candidate) => candidate.hostId === target.hostId && candidate.id === target.deviceId,
            ) ?? device,
          png,
        }),
      close: (input) =>
        Effect.sync(() => {
          closed.push({ hostId: input.hostId, deviceId: input.deviceId });
        }),
      agentTarget: () =>
        Effect.succeed({
          agentDeviceId: "MAC-UDID",
          session: "thread-device",
          args: ["--config", "/mac.json", "--session", "thread-device"],
        }),
      agentLauncher: () => Effect.succeedSome("/state/device/targets/thread-device/agent-device"),
      ...overrides,
    });
    const call = (name: string, args: Record<string, unknown>) =>
      McpServer.McpServer.pipe(
        Effect.flatMap((server) => server.callTool({ name, arguments: args })),
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    return program({ opened, closed, call }).pipe(
      Effect.scoped,
      Effect.provide(
        McpHttpServer.layerDeviceToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(shell(id)),
            }),
          ),
          Layer.provide(layerDevices),
          Layer.provide(layerProjectsMock),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-toolkit-test-" }),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  };
  const text = (result: McpSchema.CallToolResult) =>
    result.content.flatMap((entry) => (entry.type === "text" ? [entry.text] : [])).join("\n");

  const localOpen = { hostId: device.hostId, deviceId: device.id };
  const macOpen = { hostId: macIphone.hostId, deviceId: macIphone.id };

  it.effect.each([{ selection: "without a host filter", args: {}, open: [localOpen, macOpen] }])(
    "lists open devices for the current thread $selection",
    ({ args, open }) =>
      run(
        [
          openSession,
          session(macIphone.hostId, macIphone.id, macIphone.platform),
          {
            ...session(macPixel.hostId, macPixel.id, macPixel.platform),
            threadId: ThreadId.make("other-thread"),
          },
        ],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_list", args);
            expect(result.structuredContent).toHaveProperty("open", open);
          }),
      ),
  );

  it.effect("opens a device on another host, listing only when it is not already known", () => {
    let lists = 0;
    return run(
      [],
      ({ opened, call }) =>
        Effect.gen(function* () {
          const known = yield* call("device_open", { deviceId: "MAC-UDID", hostId: "MAC MINI" });
          expect(known.isError).toBe(false);
          expect(lists).toBe(0);

          const byId = yield* call("device_open", { deviceId: "MAC-UDID" });
          expect(byId.isError).toBe(false);
          const byLabel = yield* call("device_open", { platform: "ios", hostId: "MAC MINI" });
          expect(byLabel.isError).toBe(false);
          expect(lists).toBe(2);
          expect(opened).toEqual([macOpen, macOpen, macOpen]);
        }),
      {
        list: Effect.sync(() => {
          lists += 1;
          return multiHostState;
        }),
      },
    );
  });

  it.effect.each(["ssh", "eas"] as const)(
    "reports a daemon-owned device on %s and still returns the caller's launcher",
    (kind) =>
      Effect.gen(function* () {
        const holder = ThreadId.make("thread-older-session");
        const ownerSession =
          kind === "ssh"
            ? yield* agentDeviceSession(holder, macIphone.hostId, macIphone.id)
            : "older-session";
        const name = yield* Ref.make(ownerSession);
        const ready = {
          ...readiness,
          hostId: macHost.id,
          agentDevice: { baseUrl: "http://device.test", token: "fixture", entryPath: "/agent" },
          devices: {
            ...readiness.devices,
            list: Effect.succeed({ devices: [macIphone], detail: undefined }),
            attach: () => Effect.void,
            ...(kind === "eas"
              ? { agentEndpoint: () => Effect.die("Inventory should not open an Expo endpoint") }
              : {}),
          },
          listAgentSessions: Ref.get(name).pipe(
            Effect.map((session) => [{ name: session, deviceId: macIphone.id }]),
          ),
        };
        const host = DeviceHost.DeviceHost.of({
          id: macHost.id,
          label: macHost.label,
          summary: Effect.succeed({ ...macHost, kind }),
          platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
          ensureReady: () => Effect.succeed(ready),
          ensureAgentReady: () => Effect.succeed(ready),
          current: Effect.succeed(ready),
          stopAgent: Effect.void,
          stop: Effect.void,
        });
        const service = yield* DeviceService.makeWithHosts(
          new Map([[host.id, host]]),
          undefined,
          () => Effect.succeed("/config"),
        );
        const callerSession = yield* agentDeviceSession(threadId, macIphone.hostId, macIphone.id);
        if (kind === "ssh") {
          yield* service.open({
            threadId: holder,
            hostId: macIphone.hostId,
            deviceId: macIphone.id,
            platform: macIphone.platform,
          });
        }
        const owner = {
          session: ownerSession,
          isCurrentThread: false,
          ...(kind === "ssh" ? { threadId: holder, threadTitle: "Design review" } : {}),
        };
        const launcher = "C:\\Users\\O'Neil\\T3 Code\\agent-device.cmd";
        yield* run(
          [],
          ({ opened, call }) =>
            Effect.gen(function* () {
              const listed = yield* call("device_list", {});
              expect(listed.structuredContent).toMatchObject({
                devices: [
                  device,
                  {
                    ...macIphone,
                    agentSessionOwner: owner,
                  },
                  localPixel,
                  macPixel,
                ],
                open: [],
              });
              const busy = yield* call("device_open", { deviceId: macIphone.id });
              expect(busy.isError).toBe(false);
              expect(busy.structuredContent).toMatchObject({
                device: { agentSessionOwner: owner },
                agentDevice: { command: expect.any(String) },
              });
              const { quickStart } = busy.structuredContent as { quickStart: string };
              expect(quickStart.split("\n")[0]).toMatch(/^DEVICE_IN_USE:/);
              expect(quickStart.split("\n")[0]).toContain(
                `& 'C:\\Users\\O''Neil\\T3 Code\\agent-device.cmd' close --session=${ownerSession}`,
              );
              if (kind === "ssh")
                expect(quickStart.split("\n")[0]).toContain(`"Design review" (${holder})`);
              expect(opened).toEqual([macOpen]);
              yield* Ref.set(name, callerSession);
              const reopened = yield* call("device_open", { deviceId: macIphone.id });
              expect(reopened.isError).toBe(false);
              expect(reopened.structuredContent).toMatchObject({
                device: {
                  ...macIphone,
                  agentSessionOwner: { session: callerSession, isCurrentThread: true },
                },
                agentDevice: { command: expect.any(String) },
              });
            }),
          {
            agentSessionOwners: service.agentSessionOwners,
            agentLauncher: () => Effect.succeedSome(launcher),
          },
          (id) =>
            id === holder
              ? { ...McpToolAccessTestkit.liveThreadShell(id), title: "Design review" }
              : McpToolAccessTestkit.liveThreadShell(id),
        );
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
          ),
        ),
      ),
  );

  it.effect(
    "frees a device from a thread that stopped running and names one that is still running",
    () => {
      const idle = ThreadId.make("thread-idle");
      const gone = ThreadId.make("thread-deleted");
      const running = ThreadId.make("thread-running");
      const waking = ThreadId.make("thread-waking");
      const released: Array<string> = [];
      return run(
        [],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", { deviceId: "MAC-UDID" });
            expect(result.isError).toBe(false);
            expect(released).toEqual([idle, gone]);
            const { quickStart } = result.structuredContent as { quickStart: string };
            expect(quickStart.split("\n")[0]).toBe(
              "Threads 'Fix login' (thread-running), 'Nightly check' (thread-waking) also have this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for those threads.",
            );
          }),
        {
          agentClaims: (opened) =>
            Effect.succeed(
              [idle, gone, running, waking].map((holder) => ({
                ...session(opened.hostId, opened.deviceId, "ios"),
                threadId: holder,
              })),
            ),
          releaseIdleClaim: (claim, idle) =>
            idle.pipe(
              Effect.tap((isIdle) =>
                Effect.sync(() => {
                  if (isIdle) released.push(claim.threadId);
                }),
              ),
            ),
        },
        (id) =>
          id === gone
            ? null
            : id === idle
              ? {
                  ...McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null }),
                  status: "idle" as const,
                  // A dev server left running does not keep the device.
                  pendingBackgroundTasks: [
                    { kind: "command" as const, taskId: "task-1", description: "vp run dev" },
                  ],
                }
              : id === waking
                ? {
                    ...McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null }),
                    status: "idle" as const,
                    title: "Nightly check",
                    // A scheduled wakeup resumes the thread, so it keeps the device.
                    pendingBackgroundTasks: [
                      { kind: "background_task" as const, taskId: "claude-scheduled-wakeup" },
                    ],
                  }
                : { ...McpToolAccessTestkit.liveThreadShell(id), title: "Fix login" },
      );
    },
  );

  it.effect("writes a Windows launcher path as a PowerShell command", () =>
    run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { platform: "android", hostId: "local" });
          const { quickStart } = result.structuredContent as { quickStart: string };
          expect(quickStart).toContain(
            "  & 'C:\\Users\\O''Neil\\T3 Code\\O’’Brien\\agent-device.cmd' snapshot -i  #",
          );
        }),
      {
        agentLauncher: () =>
          Effect.succeedSome("C:\\Users\\O'Neil\\T3 Code\\O’Brien\\agent-device.cmd"),
      },
    ).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("binds the launcher to the id the device booted with", () => {
    const targets: Array<string> = [];
    const holder = ThreadId.make("thread-android-holder");
    const serial = "emulator-5554";
    return run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { deviceId: "Pixel_10", hostId: "mac-mini" });
          expect(result.isError).toBe(false);
          expect(targets).toEqual([serial, serial, serial]);
          expect(result.structuredContent).toMatchObject({
            device: {
              id: serial,
              agentSessionOwner: {
                session: "android-owner",
                isCurrentThread: false,
                threadId: holder,
              },
            },
            quickStart: expect.stringMatching(
              /^DEVICE_IN_USE:.*android-owner.*thread-android-holder/,
            ),
          });
        }),
      {
        open: (input) => Effect.succeed(session(input.hostId ?? "local", serial, "android")),
        agentClaims: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return [];
          }),
        agentSessionOwners: () =>
          Effect.succeed(
            new Map([
              [serial, { session: "android-owner", threadId: holder, isCurrentThread: false }],
            ]),
          ),
        agentTarget: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return { agentDeviceId: target.deviceId, session: "thread-device", args: [] };
          }),
        agentLauncher: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return Option.some("/state/device/targets/thread-device/agent-device");
          }),
      },
    );
  });

  it.effect("advises calling device_list when locateDevice or open reports a listing failure", () =>
    Effect.gen(function* () {
      const listFailure = new DeviceService.DeviceListFailedError({
        deviceId: DeviceId.make("Medium_Phone"),
        hosts: [{ id: "local", label: "This machine", detail: "hub unreachable" }],
      });
      const expected =
        "Device Medium_Phone is not in the last device list, and listing devices failed on This machine (hub unreachable). Call device_list to retry.";
      yield* run(
        [],
        ({ opened, call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", { deviceId: "Medium_Phone" });
            expect(result.isError).toBe(true);
            expect(text(result)).toBe(expected);
            expect(opened).toEqual([]);
          }),
        { locateDevice: () => Effect.fail(listFailure) },
      );
      yield* run(
        [],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", {
              deviceId: "Pixel_10",
              hostId: "local",
            });
            expect(result.isError).toBe(true);
            expect(text(result)).toBe(expected);
          }),
        {
          open: () =>
            Effect.fail(
              new DeviceOperationError({
                operation: "list",
                reason: "request_failed",
                cause: listFailure,
              }),
            ),
        },
      );
    }),
  );
  it.effect("screenshots an open device by id on whichever host it is on", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ call }) =>
      Effect.gen(function* () {
        const result = yield* call("device_screenshot", { deviceId: "MAC-UDID" });
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
        const byLabel = yield* call("device_screenshot", { hostId: "MAC MINI" });
        expect(byLabel.isError).toBe(false);
        expect(byLabel.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
      }),
    ),
  );

  it.effect.each(["request_failed", "hub_rejected"] as const)(
    "points a %s screenshot at the bound agent-device command",
    (reason) =>
      run(
        [session("mac-mini", "MAC-UDID", "ios")],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_screenshot", { deviceId: "MAC-UDID" });
            expect(result.isError).toBe(true);
            expect(text(result)).toMatch(/agent-device.*screenshot/);
          }),
        {
          screenshot: () =>
            Effect.fail(
              new DeviceOperationError({ operation: "screenshot", reason, cause: "hub failure" }),
            ),
        },
      ),
  );

  it.effect("closes an open device on its host and treats an unopened one as closed", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ closed, call }) =>
      Effect.gen(function* () {
        expect((yield* call("device_close", { deviceId: "MAC-UDID" })).isError).toBe(false);
        expect((yield* call("device_close", { deviceId: "Pixel_9" })).isError).toBe(false);
        expect((yield* call("device_close", { hostId: "MAC MINI" })).isError).toBe(false);
        const unknown = yield* call("device_close", { hostId: "unknown-host" });
        expect(unknown.isError).toBe(true);
        expect(text(unknown)).toContain("No device host unknown-host.");
        expect(closed).toEqual([
          { hostId: "mac-mini", deviceId: "MAC-UDID" },
          { hostId: undefined, deviceId: "Pixel_9" },
          { hostId: "mac-mini", deviceId: undefined },
        ]);
      }),
    ),
  );

  it.effect("lists open devices for the current thread", () =>
    run(
      [
        openSession,
        session(macIphone.hostId, macIphone.id, macIphone.platform),
        {
          ...session(macPixel.hostId, macPixel.id, macPixel.platform),
          threadId: ThreadId.make("other-thread"),
        },
      ],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_list", {});
          expect(result.structuredContent).toHaveProperty("open", [localOpen, macOpen]);
        }),
    ),
  );
});
