/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { beforeEach, vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import Constants from "expo-constants";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { Cookies, FetchHttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ManagedRelay } from "@t3tools/client-runtime/relay";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { verifyDpopProof } from "@t3tools/shared/dpop";
import * as Dpop from "../cloud/dpop";
import * as ManagedRelayLayer from "../cloud/managedRelayLayer";
import {
  loadAgentAwarenessDeviceId,
  loadAgentAwarenessRegistrationRecord,
  loadOrCreateAgentAwarenessDeviceId,
  loadPreferences,
} from "../../persistence/imperative";
import {
  MobilePreferencesLoadError,
  MobilePreferencesStore,
  type Preferences,
} from "../../persistence/mobile-preferences";
import { MobileSecureStorageError } from "../../persistence/mobile-secure-storage";
import * as MobileStorage from "../../persistence/mobile-storage";
import { makeRelayDeviceRegistrationRequest } from "./registrationPayload";
import {
  __resetAgentAwarenessRemoteRegistrationForTest,
  agentAwarenessNotificationsReady,
  getAgentAwarenessRegistrationStatus,
  refreshActiveLiveActivityRemoteRegistration,
  refreshAgentAwarenessRegistration,
  registerLiveActivityPushToken,
  releaseAgentAwarenessRelayTokenProvider,
  requestAgentAwarenessRegistrationRepair,
  setAgentAwarenessRelayTokenProvider as setRelayTokenProvider,
  subscribeAgentAwarenessRegistrationStatus,
  updateAgentAwarenessRegistrationPreferences,
  type AgentAwarenessRegistrationError,
  type AgentAwarenessRegistrationServices,
} from "./remoteRegistration";
import {
  dismissRelayRegistrationCleanupNotice,
  hasPendingRelayRegistrationCleanup,
  observeRelayRegistrationAccount,
  resetRelayRegistrationCleanupForTest,
  retryRelayRegistrationCleanup,
  subscribeToRelayRegistrationCleanup,
} from "./relayRegistrationCleanup";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { configureAndroidAgentNotifications } from "./androidNotifications";
import { supportsAgentAwarenessPush } from "./capabilities";

vi.mock("./androidNotifications", () => ({
  supportsAndroidAgentNotifications: vi.fn(() => true),
  configureAndroidAgentNotifications: vi.fn(),
  clearAndroidAgentNotifications: vi.fn(),
}));

const secureStore = vi.hoisted(() => new Map<string, string>());
const signNativeDpop = vi.hoisted(() =>
  vi.fn<(privateKey: Uint8Array, input: Uint8Array) => Promise<Uint8Array>>(),
);
const widgetMocks = vi.hoisted(() => ({
  dismissEnded: vi.fn(),
  getInstances: vi.fn(() => []),
  start: vi.fn(() => ({})),
}));
const publishWidgetMock = vi.hoisted(() => vi.fn((_source: unknown) => Promise.resolve()));
const environmentConfigsMock = vi.hoisted(() => ({
  configs: new Map<
    string,
    { environment: { capabilities: { agentActivityPublishing?: boolean } } }
  >(),
}));
const backgroundRuntime = vi.hoisted(() => ({
  pending: [] as Array<{
    readonly operation: unknown;
    readonly resolve: (exit: Exit.Exit<unknown, unknown>) => void;
  }>,
}));
const appStateMock = vi.hoisted(() => ({
  listeners: [] as Array<(state: string) => void>,
}));
const registrationRecordStore = vi.hoisted(() => ({
  current: null as {
    readonly identity: string;
    readonly signature: string;
    readonly pushToStartToken?: string;
  } | null,
}));
const relayRegistrationStore = vi.hoisted(() => ({
  current: null as string | null,
  save: vi.fn(async (_key: string, json: string) => {
    relayRegistrationStore.current = json;
  }),
}));

vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemAsync: async () => relayRegistrationStore.current,
    setItemAsync: relayRegistrationStore.save,
  },
}));

function setAgentAwarenessRelayTokenProvider(
  provider: (() => Promise<string | null>) | null,
  accountId = "user-a",
) {
  if (provider) setRelayTokenProvider(provider, accountId);
  else setRelayTokenProvider(null);
}

const iosPushIdentity = vi.hoisted(() => ({
  readProfileEnvironment: vi.fn<() => Promise<"development" | "production" | null>>(),
  readIosPushIdentityConfig:
    vi.fn<() => { hasEmbeddedProfile: boolean; apsEnvironment?: unknown } | null>(),
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      version: "1.0.0",
      ios: { bundleIdentifier: "dev.example.ota" },
      extra: {},
    },
  },
}));

vi.mock("expo-application", () => ({
  applicationId: "dev.shuv.shuv2code.nightly",
  getIosPushNotificationServiceEnvironmentAsync: iosPushIdentity.readProfileEnvironment,
}));

vi.mock("expo-widgets", () => ({
  addPushToStartTokenListener: vi.fn(() => ({ remove: vi.fn() })),
}));

vi.mock("../../widgets/publishAgentActivityWidget", () => ({
  publishAgentActivityWidget: publishWidgetMock,
}));

vi.mock("./agentLiveActivity", () => ({
  dismissEndedAgentLiveActivities: widgetMocks.dismissEnded,
  getAgentLiveActivities: widgetMocks.getInstances,
  startAgentLiveActivity: widgetMocks.start,
}));

// Avoid importing the native connection stack; this gate only needs configs.
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: () => environmentConfigsMock.configs,
  },
}));

vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: Symbol("environmentServerConfigsAtom"),
}));

vi.mock("expo-notifications", () => ({
  AndroidImportance: { NONE: 0, HIGH: 4 },
  getNotificationChannelAsync: vi.fn(() => Promise.resolve(null)),
  addPushTokenListener: vi.fn(() => ({ remove: vi.fn() })),
  getDevicePushTokenAsync: vi.fn(() => Promise.resolve({ type: "ios", data: "apns-token" })),
  getPermissionsAsync: vi.fn(() => Promise.resolve({ granted: true })),
}));

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: {
    SHA1: "SHA-1",
    SHA256: "SHA-256",
    SHA384: "SHA-384",
    SHA512: "SHA-512",
  },
  getRandomBytes: (byteCount: number) => new Uint8Array(NodeCrypto.randomBytes(byteCount)),
  getRandomBytesAsync: (byteCount: number) =>
    Promise.resolve(new Uint8Array(NodeCrypto.randomBytes(byteCount))),
  digestStringAsync: async (algorithm: string, data: string) =>
    NodeCrypto.createHash(algorithm).update(data).digest("hex"),
  digest: (algorithm: string, data: unknown) => {
    if (!(data instanceof Uint8Array)) {
      return Promise.reject(new TypeError("expo-crypto digest data must be a typed array."));
    }
    return Promise.resolve(
      new Uint8Array(NodeCrypto.createHash(algorithm).update(data).digest()).buffer,
    );
  },
}));

vi.mock("expo", async () => {
  const { createNodeDpopKeysModule } = await import("../cloud/dpop.testing");
  const dpopKeys = createNodeDpopKeysModule();
  signNativeDpop.mockImplementation(dpopKeys.signDpop);
  return {
    requireNativeModule: () => ({ ...dpopKeys, signDpop: signNativeDpop }),
    requireOptionalNativeModule: () => ({
      readIosPushIdentityConfig: iosPushIdentity.readIosPushIdentityConfig,
    }),
  };
});

vi.mock("expo-secure-store", () => ({
  getItemAsync: (key: string) => Promise.resolve(secureStore.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    secureStore.set(key, value);
    return Promise.resolve();
  },
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return "ios";
    },
    get Version() {
      return "18.0";
    },
  },
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appStateMock.listeners.push(listener);
      return {
        remove: () => {
          const index = appStateMock.listeners.indexOf(listener);
          if (index >= 0) {
            appStateMock.listeners.splice(index, 1);
          }
        },
      };
    },
  },
}));

vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: (operation: unknown) =>
      new Promise((resolve) => {
        backgroundRuntime.pending.push({ operation, resolve });
      }),
  },
}));

vi.mock("../../persistence/imperative", () => ({
  loadAgentAwarenessDeviceId: vi.fn(() => Promise.resolve("device-1")),
  loadOrCreateAgentAwarenessDeviceId: vi.fn(() => Promise.resolve("device-1")),
  loadPreferences: vi.fn(() => Promise.resolve({ liveActivitiesEnabled: false })),
  loadAgentAwarenessRegistrationRecord: vi.fn(() =>
    Promise.resolve(registrationRecordStore.current),
  ),
}));

function proofIat(proof: string): number {
  const payload = proof.split(".")[1];
  if (!payload) {
    throw new Error("Missing DPoP payload.");
  }
  const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    readonly iat: number;
  };
  return decoded.iat;
}

const storageFailure = (cause: unknown) =>
  new MobileSecureStorageError({ operation: "read", key: "test", cause });
const unexpectedStorage = () => Effect.die("Unexpected storage request");

// Delegates to the persistence/imperative mocks so each test steers both paths the same way.
const layerPersistenceTest = Layer.merge(
  Layer.succeed(
    MobileStorage.MobileStorage,
    MobileStorage.MobileStorage.of({
      loadOrCreateAgentAwarenessDeviceId: Effect.tryPromise({
        try: () => loadOrCreateAgentAwarenessDeviceId(),
        catch: storageFailure,
      }),
      loadOrCreateAnalyticsDeviceId: Effect.succeed("analytics-device-1"),
      loadAgentAwarenessDeviceId: Effect.tryPromise({
        try: () => loadAgentAwarenessDeviceId(),
        catch: storageFailure,
      }),
      loadAgentAwarenessRegistrationRecord: Effect.tryPromise({
        try: () => loadAgentAwarenessRegistrationRecord(),
        catch: storageFailure,
      }),
      clearAgentAwarenessRegistrationRecord: Effect.sync(() => {
        registrationRecordStore.current = null;
      }),
      loadRecentThreadShortcuts: unexpectedStorage(),
      saveRecentThreadShortcuts: unexpectedStorage,
    }),
  ),
  Layer.succeed(
    MobilePreferencesStore,
    MobilePreferencesStore.of({
      load: Effect.tryPromise({
        try: () => loadPreferences(),
        catch: (cause) => new MobilePreferencesLoadError({ cause }),
      }),
      savePatch: unexpectedStorage,
      update: unexpectedStorage,
    }),
  ),
);

const layerRelayTest = ManagedRelayLayer.layer("https://relay.example.test").pipe(
  Layer.provide(Layer.mergeAll(FetchHttpClient.layer, Dpop.layer)),
  Layer.merge(layerPersistenceTest),
);

// A relay that issues a DPoP token and accepts every registration.
const stubRelayFetch = () => {
  const fetchMock = vi.fn((request: RequestInfo | URL) => {
    const url = request instanceof Request ? request.url : String(request);
    return Promise.resolve(
      Response.json(
        url.endsWith("/v1/client/dpop-token")
          ? {
              access_token: "relay-dpop-token",
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: "DPoP",
              expires_in: 300,
              scope: "mobile:registration",
            }
          : { ok: true },
      ),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

const runBackgroundOperations = Effect.fn("TestRemoteRegistration.runBackgroundOperations")(
  function* () {
    let idlePasses = 0;
    // oxlint-disable-next-line t3code/no-polling-loop-in-tests -- This harness drains mocked runtime jobs and their promise continuations, not external I/O or elapsed time.
    for (;;) {
      yield* Effect.promise(() => Promise.resolve());
      const pending = backgroundRuntime.pending.shift();
      if (!pending) {
        idlePasses++;
        if (idlePasses >= 3) {
          return;
        }
        continue;
      }
      idlePasses = 0;
      const exit = yield* Effect.exit(
        pending.operation as Effect.Effect<
          unknown,
          AgentAwarenessRegistrationError,
          AgentAwarenessRegistrationServices
        >,
      );
      yield* Effect.sync(() => {
        pending.resolve(exit);
      });
    }
  },
);

describe("makeRelayDeviceRegistrationRequest", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
      type: "ios",
      data: "apns-token",
    });
    iosPushIdentity.readProfileEnvironment.mockReset().mockResolvedValue("production");
    iosPushIdentity.readIosPushIdentityConfig
      .mockReset()
      .mockReturnValue({ hasEmbeddedProfile: true });
    vi.mocked(Notifications.getPermissionsAsync).mockReset();
    vi.mocked(Notifications.getPermissionsAsync).mockResolvedValue({
      granted: true,
    } as Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>);
    vi.mocked(Notifications.getNotificationChannelAsync).mockResolvedValue(null);
    vi.unstubAllGlobals();
    vi.stubGlobal("__DEV__", false);
    secureStore.clear();
    backgroundRuntime.pending.length = 0;
    Constants.expoConfig!.extra = {};
    __resetAgentAwarenessRemoteRegistrationForTest();
    appStateMock.listeners.length = 0;
    registrationRecordStore.current = null;
    relayRegistrationStore.current = null;
    relayRegistrationStore.save.mockClear();
    vi.mocked(loadAgentAwarenessRegistrationRecord).mockClear();
    vi.mocked(loadOrCreateAgentAwarenessDeviceId).mockResolvedValue("device-1");
    vi.mocked(loadPreferences).mockResolvedValue({ liveActivitiesEnabled: false });
    widgetMocks.getInstances.mockReset();
    widgetMocks.getInstances.mockReturnValue([]);
    widgetMocks.start.mockClear();
    publishWidgetMock.mockClear();
    widgetMocks.dismissEnded.mockReset();
    environmentConfigsMock.configs.clear();
  });

  it("disables push features in Personal Team relay registrations", () => {
    Constants.expoConfig!.extra = { iosPersonalTeamBuild: true };

    expect(
      makeRelayDeviceRegistrationRequest({
        deviceId: "device-1",
        label: "Julius's iPhone",
        iosMajorVersion: 18,
        appVersion: "1.0.0",
        pushToken: "apns-token",
        pushToStartToken: "push-to-start-token",
        notificationsEnabled: true,
        preferences: {},
      }).preferences,
    ).toMatchObject({
      liveActivitiesEnabled: false,
      notificationsEnabled: false,
    });
  });

  it.effect("registers one push-token listener per Live Activity across wrappers", () => {
    const addPushTokenListener = vi.fn();
    // getInstances() returns a new wrapper for the same native activity each call.
    const wrapper = () => ({
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve(null)),
      addPushTokenListener,
    });

    return Effect.gen(function* () {
      expect(yield* registerLiveActivityPushToken({ activity: wrapper() as never })).toBe(false);
      expect(yield* registerLiveActivityPushToken({ activity: wrapper() as never })).toBe(false);

      expect(addPushTokenListener).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(layerRelayTest));
  });

  it.effect("registers a Live Activity push token that rotates after registration", () => {
    const registeredTokens: Array<string> = [];
    vi.stubGlobal("fetch", async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = request instanceof Request ? request.url : String(request);
      if (url.endsWith("/v1/client/dpop-token")) {
        return Response.json({
          access_token: "relay-dpop-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 300,
          scope: "mobile:registration",
        });
      }
      if (url.endsWith("/v1/mobile/live-activities")) {
        const body = request instanceof Request ? await request.text() : String(init?.body);
        registeredTokens.push(
          (JSON.parse(body) as { readonly activityPushToken: string }).activityPushToken,
        );
      }
      return Response.json({ ok: true });
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
        tokenListener = listener;
        return { remove: vi.fn() };
      }),
    };

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(yield* registerLiveActivityPushToken({ activity: activity as never })).toBe(true);

      tokenListener?.({ pushToken: "rotated-activity-token" });
      yield* runBackgroundOperations();

      expect(registeredTokens).toEqual(["activity-token", "rotated-activity-token"]);
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect("reasserts the rotated Live Activity token when an older POST finishes last", () => {
    const arrivals: Array<string> = [];
    let openOldRequest: (() => void) | undefined;
    const oldRequestGate = new Promise<void>((resolve) => {
      openOldRequest = resolve;
    });
    let markOldRequestArrived: (() => void) | undefined;
    const oldRequestArrived = new Promise<void>((resolve) => {
      markOldRequestArrived = resolve;
    });
    vi.stubGlobal("fetch", async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = request instanceof Request ? request.url : String(request);
      if (url.endsWith("/v1/client/dpop-token")) {
        return Response.json({
          access_token: "relay-dpop-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 300,
          scope: "mobile:registration",
        });
      }
      if (url.endsWith("/v1/mobile/live-activities")) {
        const body = request instanceof Request ? await request.text() : String(init?.body);
        const token = (JSON.parse(body) as { readonly activityPushToken: string })
          .activityPushToken;
        arrivals.push(token);
        if (token === "activity-token") {
          markOldRequestArrived?.();
          await oldRequestGate;
        }
      }
      return Response.json({ ok: true });
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
        tokenListener = listener;
        return { remove: vi.fn() };
      }),
    };

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      const lookup = yield* Effect.forkChild(
        registerLiveActivityPushToken({ activity: activity as never }),
      );
      yield* Effect.promise(() => oldRequestArrived);

      tokenListener?.({ pushToken: "rotated-activity-token" });
      yield* runBackgroundOperations();
      expect(arrivals).toEqual(["activity-token", "rotated-activity-token"]);

      openOldRequest?.();
      yield* Fiber.join(lookup);
      expect(arrivals).toEqual([
        "activity-token",
        "rotated-activity-token",
        "rotated-activity-token",
      ]);
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect("reasserts again when a newer token overtakes the reassert itself", () => {
    const arrivals: Array<string> = [];
    const oldArrived = Promise.withResolvers<void>();
    const releaseOld = Promise.withResolvers<void>();
    const reassertArrived = Promise.withResolvers<void>();
    const releaseReassert = Promise.withResolvers<void>();
    let rotatedArrivals = 0;
    vi.stubGlobal("fetch", async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = request instanceof Request ? request.url : String(request);
      if (url.endsWith("/v1/client/dpop-token")) {
        return Response.json({
          access_token: "relay-dpop-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 300,
          scope: "mobile:registration",
        });
      }
      if (url.endsWith("/v1/mobile/live-activities")) {
        const body = request instanceof Request ? await request.text() : String(init?.body);
        const token = (JSON.parse(body) as { readonly activityPushToken: string })
          .activityPushToken;
        arrivals.push(token);
        if (token === "activity-token") {
          oldArrived.resolve();
          await releaseOld.promise;
        }
        if (token === "rotated-activity-token" && ++rotatedArrivals === 2) {
          reassertArrived.resolve();
          await releaseReassert.promise;
        }
      }
      return Response.json({ ok: true });
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
        tokenListener = listener;
        return { remove: vi.fn() };
      }),
    };

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      const lookup = yield* Effect.forkChild(
        registerLiveActivityPushToken({ activity: activity as never }),
      );
      yield* Effect.promise(() => oldArrived.promise);
      tokenListener?.({ pushToken: "rotated-activity-token" });
      yield* runBackgroundOperations();

      releaseOld.resolve();
      yield* Effect.promise(() => reassertArrived.promise);
      tokenListener?.({ pushToken: "third-activity-token" });
      yield* runBackgroundOperations();
      expect(arrivals).toEqual([
        "activity-token",
        "rotated-activity-token",
        "rotated-activity-token",
        "third-activity-token",
      ]);

      releaseReassert.resolve();
      yield* Fiber.join(lookup);
      expect(arrivals).toEqual([
        "activity-token",
        "rotated-activity-token",
        "rotated-activity-token",
        "third-activity-token",
        "third-activity-token",
      ]);
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect("does not reassert after a Live Activity dispatch skipped by a failed mark", () => {
    const arrivals: Array<string> = [];
    vi.stubGlobal("fetch", async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = request instanceof Request ? request.url : String(request);
      if (url.endsWith("/v1/client/dpop-token")) {
        return Response.json({
          access_token: "relay-dpop-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 300,
          scope: "mobile:registration",
        });
      }
      if (url.endsWith("/v1/mobile/live-activities")) {
        const body = request instanceof Request ? await request.text() : String(init?.body);
        arrivals.push(
          (JSON.parse(body) as { readonly activityPushToken: string }).activityPushToken,
        );
      }
      return Response.json({ ok: true });
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
        tokenListener = listener;
        return { remove: vi.fn() };
      }),
    };
    const persist = relayRegistrationStore.save.getMockImplementation()!;

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      let markFailed = false;
      relayRegistrationStore.save.mockImplementation(async (key, json) => {
        if (!markFailed && json.includes('"registerAt"')) {
          markFailed = true;
          tokenListener?.({ pushToken: "rotated-activity-token" });
          throw new Error("disk full");
        }
        await persist(key, json);
      });

      expect(yield* registerLiveActivityPushToken({ activity: activity as never })).toBe(false);
      expect(arrivals).toEqual([]);
      yield* runBackgroundOperations();
      expect(arrivals).toEqual(["rotated-activity-token"]);
    }).pipe(
      Effect.ensuring(Effect.sync(() => relayRegistrationStore.save.mockImplementation(persist))),
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect("does not reassert when a rotation during the saved mark skips the POST", () => {
    const arrivals: Array<string> = [];
    vi.stubGlobal("fetch", async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = request instanceof Request ? request.url : String(request);
      if (url.endsWith("/v1/client/dpop-token")) {
        return Response.json({
          access_token: "relay-dpop-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 300,
          scope: "mobile:registration",
        });
      }
      if (url.endsWith("/v1/mobile/live-activities")) {
        const body = request instanceof Request ? await request.text() : String(init?.body);
        arrivals.push(
          (JSON.parse(body) as { readonly activityPushToken: string }).activityPushToken,
        );
      }
      return Response.json({ ok: true });
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
        tokenListener = listener;
        return { remove: vi.fn() };
      }),
    };
    const persist = relayRegistrationStore.save.getMockImplementation()!;

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      let rotated = false;
      relayRegistrationStore.save.mockImplementation(async (key, json) => {
        if (!rotated && json.includes('"registerAt"')) {
          rotated = true;
          tokenListener?.({ pushToken: "rotated-activity-token" });
        }
        await persist(key, json);
      });

      expect(yield* registerLiveActivityPushToken({ activity: activity as never })).toBe(false);
      expect(arrivals).toEqual([]);
      yield* runBackgroundOperations();
      expect(arrivals).toEqual(["rotated-activity-token"]);
    }).pipe(
      Effect.ensuring(Effect.sync(() => relayRegistrationStore.save.mockImplementation(persist))),
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect("registers a Live Activity rotation while the native token read is stuck", () => {
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test" } };
    const requested = Promise.withResolvers<void>();
    const registrations: string[] = [];
    const fetchRelay: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) return exchangeResponse("user-a-dpop");
      if (request.url.endsWith("/v1/mobile/live-activities")) {
        registrations.push((await request.json()).activityPushToken);
      }
      return Response.json({ ok: true });
    };
    let rotate!: (event: { pushToken: string }) => void;
    const activity = {
      getId: () => "stalled-live-activity",
      addPushTokenListener: (listener: typeof rotate) => {
        rotate = listener;
      },
      getPushToken: () => {
        requested.resolve();
        return new Promise<null>(() => {});
      },
    };
    return Effect.gen(function* () {
      setAgentAwarenessRelayTokenProvider(async () => outgoingJwt("current"));
      yield* runBackgroundOperations();
      yield* Effect.forkChild(registerLiveActivityPushToken({ activity: activity as never }));
      yield* Effect.promise(() => requested.promise);
      rotate({ pushToken: "new-activity-token" });
      yield* runBackgroundOperations();
      expect(registrations).toEqual(["new-activity-token"]);
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect("still registers the active card when ended-card cleanup throws", () => {
    const registrations: unknown[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) {
        return Response.json({
          access_token: "relay-dpop-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 300,
          scope: "mobile:registration",
        });
      }
      if (request.url.endsWith("/v1/mobile/live-activities")) {
        registrations.push(await request.json());
      }
      return Response.json({ ok: true });
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn(),
      end: vi.fn(),
    };

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      widgetMocks.dismissEnded.mockReset();
      widgetMocks.dismissEnded.mockImplementation(() => {
        throw new Error("Cannot find function dismissEnded");
      });
      widgetMocks.getInstances.mockReturnValue([activity] as never);

      for (const listener of appStateMock.listeners) listener("active");
      yield* runBackgroundOperations();

      expect(widgetMocks.dismissEnded).toHaveBeenCalledOnce();
      expect(registrations).toEqual([
        { deviceId: "device-1", activityPushToken: "activity-token" },
      ]);
      expect(activity.end).not.toHaveBeenCalled();
      expect(widgetMocks.start).not.toHaveBeenCalled();
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it("ends local Live Activities and stops foreground reconciliation on cloud sign-out", () => {
    const end = vi.fn(() => Promise.resolve());
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn(),
      end,
    };
    widgetMocks.getInstances.mockReturnValue([activity] as never);
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    expect(appStateMock.listeners).toHaveLength(1);

    setAgentAwarenessRelayTokenProvider(null);

    expect(end).toHaveBeenCalledWith("immediate");
    expect(widgetMocks.dismissEnded).toHaveBeenCalled();
    expect(appStateMock.listeners).toHaveLength(0);
  });

  it("disables push capability when fork push is disabled", () => {
    expect(supportsAgentAwarenessPush()).toBe(true);
    Constants.expoConfig!.extra = { pushEnabled: false };
    expect(supportsAgentAwarenessPush()).toBe(false);
  });

  it.effect(
    "does not request native push or Live Activity tokens when fork push is disabled",
    () => {
      Constants.expoConfig!.extra = { pushEnabled: false };
      const activity = {
        getPushToken: vi.fn(() => Promise.resolve("activity-token")),
        addPushTokenListener: vi.fn(),
      };
      widgetMocks.getInstances.mockReturnValue([activity] as never);
      setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
      return Effect.gen(function* () {
        yield* runBackgroundOperations();
        yield* refreshAgentAwarenessRegistration();
        yield* refreshActiveLiveActivityRemoteRegistration();
        expect(Notifications.getDevicePushTokenAsync).not.toHaveBeenCalled();
        expect(activity.getPushToken).not.toHaveBeenCalled();
      }).pipe(Effect.provide(layerRelayTest));
    },
  );

  it.effect("registers the APNs device when cloud auth becomes available", () => {
    const fetchMock = stubRelayFetch();
    Constants.expoConfig!.extra = {
      appVariant: "development",
      widgetPushEnabled: false,
      relay: {
        url: "https://relay.example.test/",
      },
    };

    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));

    return Effect.gen(function* () {
      yield* runBackgroundOperations();

      const requestUrl = (request: unknown) =>
        request instanceof Request ? request.url : String(request);
      const deviceCalls = fetchMock.mock.calls.filter(([request]) =>
        requestUrl(request).endsWith("/v1/mobile/devices"),
      );
      expect(deviceCalls).toHaveLength(1);
      const [request, init] = deviceCalls[0] as unknown as [unknown, RequestInit | undefined];
      const url = requestUrl(request);
      const method = request instanceof Request ? request.method : init?.method;
      const headers = request instanceof Request ? request.headers : new Headers(init?.headers);
      const body = yield* Effect.promise(() => new Request(request as Request, init).json());
      expect(body).toMatchObject({
        bundleId: "dev.shuv.shuv2code.nightly",
        apsEnvironment: "production",
        pushToken: "apns-token",
        preferences: { notificationsEnabled: true, liveActivitiesEnabled: false },
      });
      expect(widgetMocks.getInstances).not.toHaveBeenCalled();
      const dpop = headers.get("dpop");
      expect(url).toBe("https://relay.example.test/v1/mobile/devices");
      expect(method).toBe("POST");
      expect(headers.get("authorization")).toBe("DPoP relay-dpop-token");
      expect(dpop).toEqual(expect.any(String));
      if (!dpop) {
        throw new Error("Missing DPoP header.");
      }
      expect(
        verifyDpopProof({
          proof: dpop,
          method: "POST",
          url: "https://relay.example.test/v1/mobile/devices",
          expectedAccessToken: "relay-dpop-token",
          nowEpochSeconds: proofIat(dpop),
        }),
      ).toMatchObject({ ok: true });
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
    }).pipe(Effect.provide(layerRelayTest));
  });

  const relayUrl = "https://relay.example.test";
  const deviceOwner = { accountId: "user-a", deviceId: "device-1", relayUrl };
  const outgoingJwt = (nonce: string) =>
    `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "user-a", nonce })).toString("base64url")}.c2ln`;
  const exchangeResponse = (accessToken: string) =>
    Response.json({
      access_token: accessToken,
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      token_type: "DPoP",
      expires_in: 300,
      scope: "mobile:registration",
    });

  it.effect.each(["DELETE first", "register first"] as const)(
    "removes the outgoing device even when the network completes %s",
    (order) => {
      const registerArrived = Promise.withResolvers<void>();
      const allowRegister = Promise.withResolvers<void>();
      const deleteArrived = Promise.withResolvers<void>();
      const allowDelete = Promise.withResolvers<void>();
      const completions: string[] = [];
      let deleteCount = 0;
      let row = false;
      const fetchRelay: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/v1/client/dpop-token")) return exchangeResponse("user-a-dpop");
        expect(request.headers.get("authorization")).toBe("DPoP user-a-dpop");
        if (request.method === "POST") {
          expect(JSON.parse(relayRegistrationStore.current!)).toMatchObject({ owner: deviceOwner });
          registerArrived.resolve();
          await allowRegister.promise;
          row = true;
          completions.push("POST user-a");
        } else {
          expect(request.url).toBe(`${relayUrl}/v1/mobile/devices/device-1`);
          if (++deleteCount === 1) {
            deleteArrived.resolve();
            await allowDelete.promise;
          }
          row = false;
          completions.push("DELETE user-a");
        }
        return Response.json({ ok: true });
      };
      Constants.expoConfig!.extra = { relay: { url: relayUrl } };
      const outgoing = () => Promise.resolve(outgoingJwt("fresh"));
      const incoming = vi.fn(async () => "incoming-account-token");
      return Effect.gen(function* () {
        yield* observeRelayRegistrationAccount({ accountId: "user-a", readClerkToken: outgoing });
        setAgentAwarenessRelayTokenProvider(outgoing);
        const register = yield* Effect.forkChild(refreshAgentAwarenessRegistration());
        yield* Effect.promise(() => registerArrived.promise);

        setAgentAwarenessRelayTokenProvider(null);
        const logout = yield* Effect.forkChild(
          observeRelayRegistrationAccount({ accountId: "user-b", readClerkToken: incoming }),
        );
        yield* Effect.promise(() => deleteArrived.promise);
        expect(hasPendingRelayRegistrationCleanup()).toBe(false);

        if (order === "DELETE first") {
          allowDelete.resolve();
          yield* Fiber.join(logout);
          expect(hasPendingRelayRegistrationCleanup()).toBe(true);
          allowRegister.resolve();
          yield* Fiber.join(register);
        } else {
          allowRegister.resolve();
          yield* Fiber.join(register);
          allowDelete.resolve();
          yield* Fiber.join(logout);
        }
        expect(incoming).not.toHaveBeenCalled();
        expect(deleteCount).toBe(2);
        expect(completions.at(-1)).toBe("DELETE user-a");
        expect(row).toBe(false);
        expect(hasPendingRelayRegistrationCleanup()).toBe(false);
      }).pipe(
        Effect.provide(layerRelayTest),
        Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
      );
    },
  );

  it.effect("finishes sign-out when both registration and the outgoing Clerk read hang", () => {
    relayRegistrationStore.current = JSON.stringify({ owner: deviceOwner, pendingCleanup: [] });
    Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
    const registrationStarted = Promise.withResolvers<void>();
    const teardownStarted = Promise.withResolvers<void>();
    const neverRead = new Promise<null>(() => {});
    const readRegistrationToken = () => {
      registrationStarted.resolve();
      return neverRead;
    };
    const readOutgoingToken = () => {
      teardownStarted.resolve();
      return neverRead;
    };
    const unexpectedFetch = vi.fn<typeof fetch>();
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount({
        accountId: "user-a",
        readClerkToken: readOutgoingToken,
      });
      setAgentAwarenessRelayTokenProvider(readRegistrationToken);
      yield* Effect.forkChild(refreshAgentAwarenessRegistration());
      yield* Effect.promise(() => registrationStarted.promise);
      setAgentAwarenessRelayTokenProvider(null);
      const logout = yield* Effect.forkChild(observeRelayRegistrationAccount(null));
      yield* Effect.promise(() => teardownStarted.promise);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(logout);
      expect(hasPendingRelayRegistrationCleanup()).toBe(true);
      expect(unexpectedFetch).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, unexpectedFetch),
    );
  });

  it.effect("records cleanup while a registration's native proof signing is stuck", () => {
    Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
    const signingStarted = Promise.withResolvers<void>();
    signNativeDpop.mockImplementationOnce(() => {
      signingStarted.resolve();
      return new Promise<Uint8Array>(() => {});
    });
    const unexpectedFetch = vi.fn<typeof fetch>();
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount({
        accountId: "user-a",
        readClerkToken: async () => null,
      });
      setAgentAwarenessRelayTokenProvider(async () => outgoingJwt("before-sign-out"));
      yield* Effect.forkChild(refreshAgentAwarenessRegistration());
      yield* Effect.promise(() => signingStarted.promise);

      setAgentAwarenessRelayTokenProvider(null);
      yield* observeRelayRegistrationAccount(null);
      expect(hasPendingRelayRegistrationCleanup()).toBe(true);
      expect(unexpectedFetch).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, unexpectedFetch),
    );
  });

  it.effect.each(["persisted owner", "legacy record"] as const)(
    "records cleanup on cold signed-out startup with a %s and no Clerk session",
    (stored) => {
      if (stored === "persisted owner") {
        relayRegistrationStore.current = JSON.stringify({ owner: deviceOwner, pendingCleanup: [] });
      } else {
        registrationRecordStore.current = {
          identity: "user-a",
          signature: `${relayUrl}/|device-1|old-push-token`,
        };
      }
      const unexpectedFetch = vi.fn<typeof fetch>();
      return Effect.gen(function* () {
        yield* observeRelayRegistrationAccount(null);
        expect(hasPendingRelayRegistrationCleanup()).toBe(true);
        expect(JSON.parse(relayRegistrationStore.current!)).toEqual({
          owner: null,
          pendingCleanup: [{ owner: deviceOwner, attempted: true }],
        });
        expect(unexpectedFetch).not.toHaveBeenCalled();
        const noticeChanged = vi.fn();
        subscribeToRelayRegistrationCleanup(noticeChanged);

        yield* observeRelayRegistrationAccount({
          accountId: "user-a",
          readClerkToken: async () => null,
        });
        expect(JSON.parse(relayRegistrationStore.current!).pendingCleanup).toHaveLength(1);
        expect(hasPendingRelayRegistrationCleanup()).toBe(false);

        yield* observeRelayRegistrationAccount(null);
        expect(hasPendingRelayRegistrationCleanup()).toBe(true);
        expect(noticeChanged).toHaveBeenCalledTimes(2);
      }).pipe(
        Effect.provide(layerRelayTest),
        Effect.provideService(FetchHttpClient.Fetch, unexpectedFetch),
      );
    },
  );

  it.effect.each(["exchange rejected", "fresh token accepted"] as const)(
    "handles an expired cached credential: %s",
    (outcome) => {
      Constants.expoConfig!.extra = { relay: { url: relayUrl } };
      const beforeSignOut = outgoingJwt("before-sign-out");
      const fresh = outgoingJwt("post-sign-out");
      const exchangedSubjects: Array<string | null> = [];
      const deletedWith: Array<string | null> = [];
      const fetchRelay: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/v1/client/dpop-token")) {
          const subject = new URLSearchParams(await request.text()).get("subject_token");
          exchangedSubjects.push(subject);
          if (subject === beforeSignOut) return exchangeResponse("expired-relay-token");
          return outcome === "fresh token accepted"
            ? exchangeResponse("fresh-relay-token")
            : Response.json({}, { status: 401 });
        }
        if (request.method === "DELETE") deletedWith.push(request.headers.get("authorization"));
        return Response.json({ ok: true });
      };
      return Effect.gen(function* () {
        yield* observeRelayRegistrationAccount({
          accountId: "user-a",
          readClerkToken: async () => fresh,
        });
        setAgentAwarenessRelayTokenProvider(async () => beforeSignOut);
        yield* refreshAgentAwarenessRegistration();
        expect(getAgentAwarenessRegistrationStatus()).toBe("registered");

        yield* TestClock.adjust("5 minutes");
        setAgentAwarenessRelayTokenProvider(null);
        yield* observeRelayRegistrationAccount(null);
        expect(exchangedSubjects).toEqual([beforeSignOut, fresh]);
        expect(deletedWith).toEqual(
          outcome === "fresh token accepted" ? ["DPoP fresh-relay-token"] : [],
        );
        expect(hasPendingRelayRegistrationCleanup()).toBe(outcome === "exchange rejected");
      }).pipe(
        Effect.provide(layerRelayTest),
        Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
      );
    },
  );

  it.effect("uses the cached outgoing credential to clear a pending notice after restart", () => {
    Constants.expoConfig!.extra = { relay: { url: relayUrl } };
    const jwt = outgoingJwt("before-sign-out");
    const deletedWith: Array<string | null> = [];
    const fetchRelay: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) return exchangeResponse("cached-a");
      if (request.method === "DELETE") {
        deletedWith.push(request.headers.get("authorization"));
        if (deletedWith.length === 1) return Response.json({}, { status: 500 });
      }
      return Response.json({ ok: true });
    };
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount({
        accountId: "user-a",
        readClerkToken: async () => null,
      });
      setAgentAwarenessRelayTokenProvider(async () => jwt);
      yield* refreshAgentAwarenessRegistration();
      setAgentAwarenessRelayTokenProvider(null);
      yield* observeRelayRegistrationAccount(null);
      expect(hasPendingRelayRegistrationCleanup()).toBe(true);

      yield* dismissRelayRegistrationCleanupNotice;
      resetRelayRegistrationCleanupForTest();
      yield* observeRelayRegistrationAccount(null).pipe(Effect.provide(layerRelayTest));
      expect(deletedWith).toEqual(["DPoP cached-a", "DPoP cached-a"]);
      expect(hasPendingRelayRegistrationCleanup()).toBe(false);
      expect(JSON.parse(relayRegistrationStore.current!).pendingCleanup).toEqual([]);
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect.each(["times out", "is interrupted"] as const)(
    "retains pending cleanup when a POST %s and removes the late row after grace",
    (outcome) => {
      Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const landed = Promise.withResolvers<void>();
      const operations: string[] = [];
      const jwt = () => Promise.resolve(outgoingJwt("outgoing"));
      let registered = false;
      const fetchRelay: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/v1/client/dpop-token")) return exchangeResponse("device-a");
        if (request.method === "POST") {
          started.resolve();
          await release.promise;
          registered = true;
          operations.push("POST");
          landed.resolve();
        } else {
          registered = false;
          operations.push("DELETE");
        }
        return Response.json({ ok: true });
      };
      return Effect.gen(function* () {
        yield* observeRelayRegistrationAccount({ accountId: "user-a", readClerkToken: jwt });
        setAgentAwarenessRelayTokenProvider(jwt);
        const registration = yield* Effect.forkChild(refreshAgentAwarenessRegistration());
        yield* Effect.promise(() => started.promise);
        const beforeExit = relayRegistrationStore.current;
        if (outcome === "is interrupted") yield* Fiber.interrupt(registration);
        yield* TestClock.adjust("10 seconds");
        if (outcome === "times out") yield* Fiber.join(registration);

        setAgentAwarenessRelayTokenProvider(null);
        yield* observeRelayRegistrationAccount(null);
        expect(operations).toEqual(["DELETE"]);
        expect(hasPendingRelayRegistrationCleanup()).toBe(true);

        release.resolve();
        yield* Effect.promise(() => landed.promise);
        expect(registered).toBe(true);
        if (outcome === "times out") relayRegistrationStore.current = beforeExit;
        resetRelayRegistrationCleanupForTest();
        yield* observeRelayRegistrationAccount(null);
        expect(hasPendingRelayRegistrationCleanup()).toBe(true);
        yield* TestClock.adjust("110 seconds");
        yield* dismissRelayRegistrationCleanupNotice;
        expect(JSON.parse(relayRegistrationStore.current!).uncertainWrites ?? []).toEqual([]);
        yield* retryRelayRegistrationCleanup;
        expect(operations.at(-1)).toBe("DELETE");
        expect(registered).toBe(false);
        expect(hasPendingRelayRegistrationCleanup()).toBe(false);
      }).pipe(
        Effect.provide(layerRelayTest),
        Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
      );
    },
  );

  it.effect(
    "re-registers the returning account after the grace period for a timed-out DELETE",
    () => {
      Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const landed = Promise.withResolvers<void>();
      const returning = Promise.withResolvers<void>();
      const jwt = () => Promise.resolve(outgoingJwt("account-a"));
      const operations: string[] = [];
      let deletes = 0;
      const fetchRelay: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/v1/client/dpop-token")) return exchangeResponse("device-a");
        if (request.method === "DELETE") {
          if (++deletes > 1) return Response.json({ ok: true });
          started.resolve();
          await release.promise;
          operations.push("DELETE");
          landed.resolve();
        } else {
          operations.push("POST");
        }
        return Response.json({ ok: true });
      };
      const account = { accountId: "user-a", readClerkToken: jwt, relayUrl };
      return Effect.gen(function* () {
        yield* observeRelayRegistrationAccount(account);
        setAgentAwarenessRelayTokenProvider(jwt);
        yield* refreshAgentAwarenessRegistration();
        setAgentAwarenessRelayTokenProvider(null);
        const cleanup = yield* Effect.forkChild(observeRelayRegistrationAccount(null));
        yield* Effect.promise(() => started.promise);
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(cleanup);
        expect(hasPendingRelayRegistrationCleanup()).toBe(true);

        yield* observeRelayRegistrationAccount(account);
        // The returning registration has already read its native push identity when this fires.
        vi.mocked(Notifications.getDevicePushTokenAsync).mockImplementationOnce(async () => {
          returning.resolve();
          return { type: "ios", data: "apns-token" };
        });
        setAgentAwarenessRelayTokenProvider(jwt);
        const refresh = yield* Effect.forkChild(refreshAgentAwarenessRegistration());
        yield* Effect.promise(() => returning.promise);
        yield* TestClock.adjust("100 seconds");
        expect(operations).toEqual(["POST"]);
        yield* observeRelayRegistrationAccount(null);
        expect(deletes).toBe(2);
        yield* observeRelayRegistrationAccount(account);
        release.resolve();
        yield* Effect.promise(() => landed.promise);
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(refresh);
        expect(operations).toEqual(["POST", "DELETE", "POST"]);
        expect(hasPendingRelayRegistrationCleanup()).toBe(false);
      }).pipe(
        Effect.provide(layerRelayTest),
        Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
      );
    },
  );

  it.effect.each(["ok", "timeout", "restart"])("repairs push token (%s)", (outcome) => {
    Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
    const aStarted = Promise.withResolvers<void>();
    const releaseA = Promise.withResolvers<void>();
    const registrations: string[] = [];
    let tokenOwner: string | undefined;
    const fetchRelay: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) {
        const subject = new URLSearchParams(await request.text()).get("subject_token");
        return exchangeResponse(subject === "account-b" ? "b" : "a");
      }
      if (request.method === "POST") {
        const account = request.headers.get("authorization") === "DPoP a" ? "a" : "b";
        if (account === "a") {
          aStarted.resolve();
          await releaseA.promise;
        }
        registrations.push(account);
        tokenOwner = account;
      }
      return Response.json({ ok: true });
    };
    const outgoing = async () => outgoingJwt("outgoing");
    const incoming = async () => "account-b";
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount({ accountId: "user-a", readClerkToken: outgoing });
      setAgentAwarenessRelayTokenProvider(outgoing);
      const registerA = yield* Effect.forkChild(refreshAgentAwarenessRegistration());
      yield* Effect.promise(() => aStarted.promise);

      setAgentAwarenessRelayTokenProvider(null);
      if (outcome !== "ok") {
        yield* observeRelayRegistrationAccount(null);
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(registerA);
      }
      const accountB = {
        accountId: "user-b",
        readClerkToken: incoming,
        repairRegistration: () => requestAgentAwarenessRegistrationRepair("user-b"),
      };
      yield* observeRelayRegistrationAccount(accountB);
      setAgentAwarenessRelayTokenProvider(incoming, "user-b");
      yield* runBackgroundOperations();
      expect(tokenOwner).toBe("b");
      if (outcome === "restart") {
        resetRelayRegistrationCleanupForTest();
        yield* observeRelayRegistrationAccount({ ...accountB });
      }

      releaseA.resolve();
      yield* Fiber.join(registerA);
      if (outcome !== "ok") yield* TestClock.adjust("110 seconds");
      yield* runBackgroundOperations();
      expect(registrations).toEqual(["b", "a", "b"]);
      expect(tokenOwner).toBe("b");
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect("retries a failed scheduled repair on the next reconcile", () => {
    Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
    const aStarted = Promise.withResolvers<void>();
    const releaseA = Promise.withResolvers<void>();
    const registrations: string[] = [];
    let failRepair = false;
    let tokenOwner: string | undefined;
    const fetchRelay: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) {
        const subject = new URLSearchParams(await request.text()).get("subject_token");
        return exchangeResponse(subject === "account-b" ? "b" : "a");
      }
      if (request.method === "POST") {
        const account = request.headers.get("authorization") === "DPoP a" ? "a" : "b";
        if (account === "a") {
          aStarted.resolve();
          await releaseA.promise;
        }
        registrations.push(account);
        if (account === "b" && failRepair) {
          failRepair = false;
          return Response.json({}, { status: 500 });
        }
        tokenOwner = account;
      }
      return Response.json({ ok: true });
    };
    const outgoing = async () => outgoingJwt("outgoing");
    const incoming = async () => "account-b";
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount({ accountId: "user-a", readClerkToken: outgoing });
      setAgentAwarenessRelayTokenProvider(outgoing);
      const registerA = yield* Effect.forkChild(refreshAgentAwarenessRegistration());
      yield* Effect.promise(() => aStarted.promise);
      setAgentAwarenessRelayTokenProvider(null);
      yield* observeRelayRegistrationAccount(null);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(registerA);

      yield* observeRelayRegistrationAccount({
        accountId: "user-b",
        readClerkToken: incoming,
        repairRegistration: () => requestAgentAwarenessRegistrationRepair("user-b"),
      });
      setAgentAwarenessRelayTokenProvider(incoming, "user-b");
      yield* runBackgroundOperations();
      releaseA.resolve();
      yield* Fiber.join(registerA);
      failRepair = true;
      yield* TestClock.adjust("110 seconds");
      yield* runBackgroundOperations();
      expect(registrations).toEqual(["b", "a", "b"]);
      expect(tokenOwner).toBe("a");

      yield* retryRelayRegistrationCleanup;
      // The repair is already due, so its detached fiber only needs a scheduler turn.
      yield* Effect.yieldNow;
      yield* runBackgroundOperations();
      expect(registrations).toEqual(["b", "a", "b", "b"]);
      expect(tokenOwner).toBe("b");
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect("adopts the new relay and deletes the old tuple for the same account", () => {
    Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
    const newRelay = "https://new-relay.example.test";
    const account = { accountId: "user-a", readClerkToken: async () => outgoingJwt("account-a") };
    const oldDeletions: string[] = [];
    const posts: string[] = [];
    const fetchRelay: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) return exchangeResponse("device-a");
      if (request.method === "DELETE") oldDeletions.push(request.url);
      else posts.push(request.url);
      return Response.json({ ok: true });
    };
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount({ ...account, relayUrl });
      setAgentAwarenessRelayTokenProvider(account.readClerkToken);
      yield* refreshAgentAwarenessRegistration();
      resetRelayRegistrationCleanupForTest();
      Constants.expoConfig!.extra = { relay: { url: newRelay }, widgetPushEnabled: false };
      yield* Effect.gen(function* () {
        yield* observeRelayRegistrationAccount({ ...account, relayUrl: newRelay });
        yield* refreshAgentAwarenessRegistration();
        yield* retryRelayRegistrationCleanup;
      }).pipe(
        Effect.provide(
          ManagedRelayLayer.layer(newRelay).pipe(
            Layer.provide(Layer.mergeAll(FetchHttpClient.layer, Dpop.layer)),
          ),
        ),
      );
      expect(posts).toEqual([`${relayUrl}/v1/mobile/devices`, `${newRelay}/v1/mobile/devices`]);
      expect(oldDeletions).toEqual([`${relayUrl}/v1/mobile/devices/device-1`]);
      expect(JSON.parse(relayRegistrationStore.current!).owner.relayUrl).toBe(newRelay);
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect("sends the DELETE while its deleteAt save is pending, then persists the mark", () => {
    Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
    const deleteArrived = Promise.withResolvers<void>();
    const fetchRelay: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) return exchangeResponse("device-a");
      if (request.method !== "DELETE") return Response.json({ ok: true });
      deleteArrived.resolve();
      return Response.json({}, { status: 500 });
    };
    const saving = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    let held = false;
    relayRegistrationStore.save.mockImplementation(async (_key, json) => {
      if (!held && json.includes('"deleteAt"')) {
        held = true;
        saving.resolve(json);
        await release.promise;
      }
      relayRegistrationStore.current = json;
    });
    const jwt = async () => outgoingJwt("account-a");
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount({
        accountId: "user-a",
        readClerkToken: jwt,
        relayUrl,
      });
      setAgentAwarenessRelayTokenProvider(jwt);
      yield* refreshAgentAwarenessRegistration();
      setAgentAwarenessRelayTokenProvider(null);
      const logout = yield* Effect.forkChild(observeRelayRegistrationAccount(null));
      const heldJson = yield* Effect.promise(() => saving.promise);
      yield* Effect.promise(() => deleteArrived.promise);

      release.resolve();
      yield* Fiber.join(logout);
      const mark = [{ owner: deviceOwner, deleteAt: expect.any(Number) }];
      expect(JSON.parse(heldJson).uncertainWrites).toMatchObject(mark);
      expect(JSON.parse(relayRegistrationStore.current!).uncertainWrites).toMatchObject(mark);
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect("leaves no DELETE mark when the account returns before the DELETE is sent", () => {
    Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
    const methods: string[] = [];
    const exchanging = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let signedOut = false;
    const fetchRelay: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) {
        if (signedOut) {
          exchanging.resolve();
          await release.promise;
        }
        return exchangeResponse("device-a");
      }
      methods.push(request.method);
      return Response.json({ ok: true });
    };
    const jwt = async () => outgoingJwt("account-a");
    const account = { accountId: "user-a", readClerkToken: jwt, relayUrl };
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount(account);
      setAgentAwarenessRelayTokenProvider(jwt);
      yield* refreshAgentAwarenessRegistration();
      setAgentAwarenessRelayTokenProvider(null);
      signedOut = true;
      const logout = yield* Effect.forkChild(observeRelayRegistrationAccount(null));
      yield* Effect.promise(() => exchanging.promise);

      signedOut = false;
      const returning = observeRelayRegistrationAccount(account);
      release.resolve();
      yield* Fiber.join(logout);
      yield* returning;
      expect(methods).toEqual(["POST"]);
      expect(JSON.parse(relayRegistrationStore.current!).uncertainWrites ?? []).toEqual([]);

      setAgentAwarenessRelayTokenProvider(jwt);
      yield* refreshAgentAwarenessRegistration();
      expect(methods).toEqual(["POST", "POST"]);
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect("saves every DELETE mark recorded while an earlier save was in flight", () => {
    Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
    const secondDevice = { ...deviceOwner, deviceId: "device-2" };
    relayRegistrationStore.current = JSON.stringify({
      owner: null,
      pendingCleanup: [{ owner: secondDevice, attempted: true }],
    });
    let deletes = 0;
    let retrying = false;
    let exchanges = 0;
    const bothSent = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fetchRelay: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) {
        // The second retry DELETE is dispatched while the first one's mark is being saved.
        if (retrying && ++exchanges === 2) await saving.promise;
        return exchangeResponse("device-a");
      }
      if (request.method !== "DELETE") return Response.json({ ok: true });
      if (++deletes === 4) bothSent.resolve();
      return Response.json({}, { status: 500 });
    };
    let hold = false;
    relayRegistrationStore.save.mockImplementation(async (_key, json) => {
      if (hold) {
        hold = false;
        saving.resolve();
        await release.promise;
      }
      relayRegistrationStore.current = json;
    });
    const jwt = async () => outgoingJwt("account-a");
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount({
        accountId: "user-a",
        readClerkToken: jwt,
        relayUrl,
      });
      setAgentAwarenessRelayTokenProvider(jwt);
      yield* refreshAgentAwarenessRegistration();
      setAgentAwarenessRelayTokenProvider(null);
      yield* observeRelayRegistrationAccount(null);
      expect(deletes).toBe(2);

      yield* TestClock.adjust("1 second");
      hold = true;
      retrying = true;
      const retry = yield* Effect.forkChild(retryRelayRegistrationCleanup);
      yield* Effect.promise(() => bothSent.promise);
      release.resolve();
      yield* Fiber.join(retry);
      expect(JSON.parse(relayRegistrationStore.current!).uncertainWrites).toEqual(
        expect.arrayContaining([
          { owner: deviceOwner, deleteAt: 1000 },
          { owner: secondDevice, deleteAt: 1000 },
        ]),
      );
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect("rolls back the DELETE mark when the last dispatch guard skips the DELETE", () => {
    Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
    relayRegistrationStore.current = JSON.stringify({ owner: deviceOwner, pendingCleanup: [] });
    const posts: string[] = [];
    const fetchRelay: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) return exchangeResponse("device-a");
      posts.push(request.method);
      return Response.json({ ok: true });
    };
    const jwt = async () => outgoingJwt("account-a");
    const account = { accountId: "user-a", readClerkToken: jwt, relayUrl };
    let returning: ReturnType<typeof observeRelayRegistrationAccount> | undefined;
    const skippingRelay = Effect.gen(function* () {
      const client = yield* ManagedRelay.ManagedRelayClient;
      return ManagedRelay.ManagedRelayClient.of({
        ...client,
        unregisterDevice: (input) =>
          Effect.gen(function* () {
            if (!input.canDispatch()) return false;
            if ((yield* input.onDispatch!(0)) === false) return false;
            // The account returns between the mark and the final guard.
            returning = observeRelayRegistrationAccount(account);
            return input.canDispatch();
          }),
      });
    });
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount(account);
      yield* observeRelayRegistrationAccount(null);
      yield* returning!;
      expect(JSON.parse(relayRegistrationStore.current!).uncertainWrites ?? []).toEqual([]);

      setAgentAwarenessRelayTokenProvider(jwt);
      yield* refreshAgentAwarenessRegistration();
      expect(posts).toEqual(["POST"]);
    }).pipe(
      Effect.provideServiceEffect(ManagedRelay.ManagedRelayClient, skippingRelay),
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect("keeps cleanup visible and sends DELETE when a local write fails", () => {
    relayRegistrationStore.current = JSON.stringify({ owner: deviceOwner, pendingCleanup: [] });
    const deletions: string[] = [];
    const fetchRelay: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) return exchangeResponse("device-a");
      deletions.push(request.method);
      return Response.json({}, { status: 500 });
    };
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount({
        accountId: "user-a",
        readClerkToken: async () => outgoingJwt("a"),
      });
      relayRegistrationStore.save.mockRejectedValue(new Error("disk busy"));
      yield* observeRelayRegistrationAccount(null);
      relayRegistrationStore.save.mockImplementation(async (_key, json) => {
        relayRegistrationStore.current = json;
      });
      // Outgoing credentials may expire, so an unwritable store must not hold back the DELETE.
      expect(deletions).toEqual(["DELETE"]);
      expect(hasPendingRelayRegistrationCleanup()).toBe(true);
      expect(JSON.parse(relayRegistrationStore.current!).owner).toEqual(deviceOwner);
      yield* retryRelayRegistrationCleanup;
      const saved = JSON.parse(relayRegistrationStore.current!);
      expect(saved.pendingCleanup[0].attempted).toBe(true);
      expect(saved.uncertainWrites).toMatchObject([
        { owner: deviceOwner, deleteAt: expect.any(Number) },
      ]);
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect("registers a device after discarding a corrupt persisted record", () => {
    Constants.expoConfig!.extra = { relay: { url: relayUrl }, widgetPushEnabled: false };
    relayRegistrationStore.current = "{malformed";
    const fetchRelay: typeof fetch = async (input, init) =>
      new Request(input, init).url.endsWith("/v1/client/dpop-token")
        ? exchangeResponse("device-a")
        : Response.json({ ok: true });
    return Effect.gen(function* () {
      setAgentAwarenessRelayTokenProvider(async () => outgoingJwt("signed-in"));
      yield* refreshAgentAwarenessRegistration();
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
      expect(JSON.parse(relayRegistrationStore.current!).owner).toMatchObject(deviceOwner);
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect(
    "loads the pending notice before Clerk confirms an account and dismisses it without discarding cleanup",
    () => {
      relayRegistrationStore.current = JSON.stringify({
        owner: null,
        pendingCleanup: [{ owner: deviceOwner, attempted: true }],
      });
      const shown = Promise.withResolvers<void>();
      const fetchRelay = vi.fn<typeof fetch>();
      return Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => subscribeToRelayRegistrationCleanup(shown.resolve)),
          (unsubscribe) => Effect.sync(unsubscribe),
        );
        yield* Effect.promise(() => shown.promise);
        expect(hasPendingRelayRegistrationCleanup()).toBe(true);
        expect(fetchRelay).not.toHaveBeenCalled();
        yield* dismissRelayRegistrationCleanupNotice;
        expect(hasPendingRelayRegistrationCleanup()).toBe(false);
        expect(JSON.parse(relayRegistrationStore.current!).pendingCleanup).toMatchObject([
          { owner: deviceOwner, attempted: true, dismissed: true },
        ]);
        yield* retryRelayRegistrationCleanup;
        expect(fetchRelay).not.toHaveBeenCalled();
      }).pipe(
        Effect.scoped,
        Effect.provide(layerRelayTest),
        Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
      );
    },
  );

  it.effect("dismisses only the notice entries it shows while an account holds its own", () => {
    const otherOwner = { ...deviceOwner, accountId: "user-b" };
    relayRegistrationStore.current = JSON.stringify({
      owner: null,
      pendingCleanup: [
        { owner: deviceOwner, attempted: true },
        { owner: otherOwner, attempted: true },
      ],
    });
    const unexpectedFetch = vi.fn<typeof fetch>();
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount({
        accountId: "user-a",
        readClerkToken: async () => null,
      });
      expect(hasPendingRelayRegistrationCleanup()).toBe(true);
      yield* dismissRelayRegistrationCleanupNotice;
      expect(hasPendingRelayRegistrationCleanup()).toBe(false);
      expect(JSON.parse(relayRegistrationStore.current!).pendingCleanup).toEqual([
        { owner: deviceOwner, attempted: true },
        { owner: otherOwner, attempted: true, dismissed: true },
      ]);

      yield* observeRelayRegistrationAccount(null);
      expect(hasPendingRelayRegistrationCleanup()).toBe(true);
      expect(unexpectedFetch).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, unexpectedFetch),
    );
  });

  it.effect("coalesces overlapping cleanup triggers and sends at most two DELETEs at once", () => {
    const owners = ["1", "2", "3"].map((id) => ({ ...deviceOwner, deviceId: id }));
    relayRegistrationStore.current = JSON.stringify({
      owner: null,
      pendingCleanup: owners.map((owner) => ({ owner, attempted: true })),
    });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const arrivals: string[] = [];
    const fetchRelay: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) return exchangeResponse("device-a");
      arrivals.push(request.url.split("/").at(-1)!);
      if (arrivals.length === 2) started.resolve();
      await release.promise;
      return Response.json({ ok: true });
    };
    return Effect.gen(function* () {
      yield* observeRelayRegistrationAccount({
        accountId: "user-a",
        readClerkToken: async () => outgoingJwt("a"),
      });
      const cleanup = yield* Effect.forkChild(observeRelayRegistrationAccount(null));
      yield* Effect.promise(() => started.promise);
      yield* retryRelayRegistrationCleanup;
      expect(arrivals).toHaveLength(2);
      release.resolve();
      yield* Fiber.join(cleanup);
      expect(arrivals.toSorted()).toEqual(["1", "2", "3"]);
      expect(hasPendingRelayRegistrationCleanup()).toBe(false);
    }).pipe(
      Effect.provide(layerRelayTest),
      Effect.provideService(FetchHttpClient.Fetch, fetchRelay),
    );
  });

  it.effect("refuses iOS registration when the signed push identity is unresolved", () => {
    const fetchMock = vi.fn((_request: Request) => Promise.resolve(Response.json({ ok: true })));
    vi.stubGlobal("fetch", fetchMock);
    Constants.expoConfig!.extra = {
      appVariant: "preview",
      relay: { url: "https://relay.example.test/" },
    };
    iosPushIdentity.readProfileEnvironment.mockResolvedValue(null);
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(getAgentAwarenessRegistrationStatus()).toBe("failed");
      expect(
        fetchMock.mock.calls.some(([request]) =>
          (request instanceof Request ? request.url : String(request)).endsWith(
            "/v1/mobile/devices",
          ),
        ),
      ).toBe(false);
      expect(Notifications.getPermissionsAsync).not.toHaveBeenCalled();
      expect(relayRegistrationStore.save).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerRelayTest));
  });

  it.effect("keeps a registered status when a later refresh fails", () => {
    stubRelayFetch();
    Constants.expoConfig!.extra = {
      relay: {
        url: "https://relay.example.test/",
      },
    };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");

      vi.mocked(loadOrCreateAgentAwarenessDeviceId).mockRejectedValueOnce(
        new Error("transient failure"),
      );
      yield* refreshAgentAwarenessRegistration();
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
    }).pipe(Effect.provide(layerRelayTest));
  });

  it.effect("leaves the signed-out status alone when an obsolete registration fails", () => {
    Constants.expoConfig!.extra = {
      relay: {
        url: "https://relay.example.test/",
      },
    };
    vi.mocked(loadOrCreateAgentAwarenessDeviceId).mockRejectedValue(new Error("storage failure"));
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    setAgentAwarenessRelayTokenProvider(null);

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(getAgentAwarenessRegistrationStatus()).toBe("unknown");
    }).pipe(Effect.provide(layerRelayTest));
  });

  it.effect("does not re-register the same account when nothing has changed", () => {
    stubRelayFetch();
    Constants.expoConfig!.extra = {
      relay: {
        url: "https://relay.example.test/",
      },
    };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));

    return Effect.gen(function* () {
      yield* refreshAgentAwarenessRegistration();
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
      expect(relayRegistrationStore.current).toContain("signatureHash");

      relayRegistrationStore.save.mockClear();
      yield* refreshAgentAwarenessRegistration();
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
      expect(relayRegistrationStore.save).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerRelayTest));
  });

  it.effect("continues queued device registration after a failed auth lookup", () => {
    Constants.expoConfig!.extra = {
      relay: {
        url: "https://relay.example.test/",
      },
    };

    // Sign-in first reads the widget snapshot, then registers the device; fail
    // both lookups so the queued registration is the one that must recover.
    const tokenProvider = vi
      .fn<() => Promise<string | null>>()
      .mockRejectedValueOnce(new Error("auth unavailable"))
      .mockRejectedValueOnce(new Error("auth unavailable"))
      .mockResolvedValue("clerk-token-user-a");
    setAgentAwarenessRelayTokenProvider(tokenProvider);
    const tokenListener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)?.[0];
    expect(tokenListener).toBeDefined();
    tokenListener?.({ type: "ios", data: "rotated-apns-token" } as never);

    return Effect.gen(function* () {
      yield* runBackgroundOperations();

      expect(backgroundRuntime.pending).toHaveLength(0);
      expect(tokenProvider).toHaveBeenCalledTimes(3);
    }).pipe(Effect.provide(layerRelayTest));
  });

  it.effect.each(["ios", "android"] as const)(
    "does not enable %s notifications when a token rotates after permission is revoked",
    (os) => {
      vi.mocked(loadPreferences).mockResolvedValue({ liveActivitiesEnabled: true });
      vi.spyOn(Platform, "OS", "get").mockReturnValue(os);
      vi.spyOn(Platform, "Version", "get").mockReturnValue(os === "ios" ? 18 : 36);
      vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
        type: os,
        data: "initial",
      });
      const registrations: unknown[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/v1/client/dpop-token")) {
          return Response.json({
            access_token: "dpop",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 300,
            scope: "mobile:registration",
          });
        }
        registrations.push(await request.json());
        return Response.json({ ok: true });
      });
      Constants.expoConfig!.extra = { relay: { url: "https://permission-relay.example.test" } };
      setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk"), "user-a");
      return Effect.gen(function* () {
        yield* runBackgroundOperations();
        expect(registrations.at(-1)).toMatchObject({
          preferences: { notificationsEnabled: true, liveActivitiesEnabled: true },
        });
        vi.mocked(Notifications.getPermissionsAsync).mockResolvedValueOnce({
          granted: false,
        } as Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>);
        const listener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)![0];
        listener({ type: os, data: "rotated" });
        yield* runBackgroundOperations();
        expect(registrations.at(-1)).toMatchObject({
          preferences: { notificationsEnabled: false, liveActivitiesEnabled: os === "ios" },
        });
        if (os === "android") {
          expect(registrations.at(-1)).toMatchObject({ pushToken: "rotated" });
          vi.mocked(Notifications.getPermissionsAsync).mockResolvedValueOnce({
            granted: false,
          } as Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>);
          yield* refreshAgentAwarenessRegistration();
          expect(registrations.at(-1)).toMatchObject({
            pushToken: "initial",
            preferences: { notificationsEnabled: false, liveActivitiesEnabled: false },
          });
        } else {
          expect(registrations.at(-1)).not.toHaveProperty("pushToken");
        }
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
        Effect.provide(
          ManagedRelayLayer.layer("https://permission-relay.example.test").pipe(
            Layer.provide(Layer.mergeAll(FetchHttpClient.layer, Dpop.layer)),
            Layer.merge(layerPersistenceTest),
          ),
        ),
      );
    },
  );

  const stubAndroidDeviceRelay = () => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
    vi.spyOn(Platform, "Version", "get").mockReturnValue(36);
    const registrations: Array<{
      readonly preferences: { readonly notificationsEnabled: boolean };
    }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) {
        return Response.json({
          access_token: "relay-dpop-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 300,
          scope: "mobile:registration",
        });
      }
      if (request.url.endsWith("/v1/mobile/devices")) {
        registrations.push(await request.json());
      }
      return Response.json({ ok: true });
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test" } };
    return registrations;
  };

  it.effect("does not report notifications ready when its push token lookup fails", () => {
    const registrations = stubAndroidDeviceRelay();
    vi.mocked(Notifications.getDevicePushTokenAsync).mockRejectedValue(
      new Error("Default FirebaseApp is not initialized"),
    );
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"), "user-a");

    return Effect.gen(function* () {
      yield* runBackgroundOperations();

      // Live Activities register with their own tokens, so the device stays registered.
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
      expect(agentAwarenessNotificationsReady()).toBe(false);
      expect(registrations).toMatchObject([{ preferences: { notificationsEnabled: true } }]);
      expect(registrations[0]).not.toHaveProperty("pushToken");

      const onStatusChange = vi.fn();
      subscribeAgentAwarenessRegistrationStatus(onStatusChange);
      const listener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)![0];
      listener({ type: "android", data: "fcm-token" } as never);
      yield* runBackgroundOperations();

      expect(agentAwarenessNotificationsReady()).toBe(true);
      expect(onStatusChange).toHaveBeenCalled();
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect("keeps notifications enabled when a refresh cannot read the push token", () => {
    const registrations = stubAndroidDeviceRelay();
    vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
      type: "android",
      data: "fcm-token",
    });
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"), "user-a");

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(registrations).toMatchObject([{ preferences: { notificationsEnabled: true } }]);
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");

      vi.mocked(Notifications.getDevicePushTokenAsync).mockRejectedValueOnce(
        new Error("SERVICE_NOT_AVAILABLE"),
      );
      yield* refreshAgentAwarenessRegistration();

      expect(registrations).toMatchObject([{ preferences: { notificationsEnabled: true } }]);
      expect(agentAwarenessNotificationsReady()).toBe(true);

      // A lookup that started before a rotation must not replace the rotated token.
      let resolveStaleLookup: (token: { type: "android"; data: string }) => void = () => {};
      let markLookupStarted: () => void = () => {};
      const lookupStarted = new Promise<void>((resolve) => {
        markLookupStarted = resolve;
      });
      vi.mocked(Notifications.getDevicePushTokenAsync).mockImplementationOnce(() => {
        markLookupStarted();
        return new Promise((resolve) => {
          resolveStaleLookup = resolve;
        });
      });
      const staleRefresh = yield* Effect.forkChild(refreshAgentAwarenessRegistration());
      yield* Effect.promise(() => lookupStarted);
      const listener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)![0];
      listener({ type: "android", data: "rotated-fcm-token" } as never);
      yield* runBackgroundOperations();
      resolveStaleLookup({ type: "android", data: "fcm-token" });
      yield* Fiber.join(staleRefresh);
      vi.mocked(Notifications.getDevicePushTokenAsync).mockRejectedValueOnce(
        new Error("SERVICE_NOT_AVAILABLE"),
      );
      yield* refreshAgentAwarenessRegistration();

      expect(registrations.at(-1)).toMatchObject({ pushToken: "rotated-fcm-token" });
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect.each(["blocked", "unavailable"] as const)(
    "keeps Android push delivery registered when the alert channel is %s",
    (channelState) => {
      vi.mocked(loadPreferences).mockResolvedValue({ liveActivitiesEnabled: true });
      vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
      vi.spyOn(Platform, "Version", "get").mockReturnValue(36);
      vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
        type: "android",
        data: "fcm-token",
      });
      vi.mocked(Notifications.getNotificationChannelAsync).mockResolvedValue({
        id: "agent-alerts",
        name: "Agent alerts",
        importance: Notifications.AndroidImportance.NONE,
      } as Awaited<ReturnType<typeof Notifications.getNotificationChannelAsync>>);
      if (channelState === "unavailable") {
        vi.mocked(Notifications.getNotificationChannelAsync).mockRejectedValue(
          new Error("Android channel lookup failed"),
        );
      }
      const registrations: unknown[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/v1/client/dpop-token")) {
          return Response.json({
            access_token: "dpop",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 300,
            scope: "mobile:registration",
          });
        }
        registrations.push(await request.json());
        return Response.json({ ok: true });
      });
      Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test" } };
      setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk"), "user-a");
      return Effect.gen(function* () {
        yield* runBackgroundOperations();
        expect(registrations.at(-1)).toMatchObject({
          pushToken: "fcm-token",
          preferences: { notificationsEnabled: false, liveActivitiesEnabled: true },
        });
        expect(getAgentAwarenessRegistrationStatus()).toBe("registered");

        const listener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)![0];
        listener({ type: "android", data: "rotated-fcm-token" });
        yield* runBackgroundOperations();
        expect(registrations.at(-1)).toMatchObject({
          pushToken: "rotated-fcm-token",
          preferences: { notificationsEnabled: false, liveActivitiesEnabled: true },
        });

        vi.mocked(Notifications.getNotificationChannelAsync).mockResolvedValue(null);
        yield* refreshAgentAwarenessRegistration();
        expect(registrations.at(-1)).toMatchObject({
          pushToken: "fcm-token",
          preferences: { notificationsEnabled: true },
        });
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
        Effect.provide(layerRelayTest),
      );
    },
  );
  it.effect("preserves relay rejection errors with React Native response headers", () => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
    vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
      type: "android",
      data: "fcm-token",
    });
    const rejectedResponse = new Response("Unsupported device platform", { status: 400 });
    Object.defineProperty(rejectedResponse.headers, "getSetCookie", { value: undefined });
    vi.stubGlobal("fetch", (request: RequestInfo | URL) => {
      const url = request instanceof Request ? request.url : String(request);
      const response = url.endsWith("/v1/client/dpop-token")
        ? Response.json({
            access_token: "relay-dpop-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 300,
            scope: "mobile:registration",
          })
        : rejectedResponse;
      Object.defineProperty(response.headers, "getSetCookie", { value: undefined });
      return Promise.resolve(response);
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test" } };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"), "user-a");

    return Effect.gen(function* () {
      // Hermes' compiled error hashing reads the response's cookie getter.
      const httpResponse = HttpClientResponse.fromWeb(
        HttpClientRequest.post("https://relay.example.test/v1/mobile/devices"),
        rejectedResponse,
      );
      expect(httpResponse.cookies).toEqual(Cookies.empty);
      const result = yield* Effect.exit(
        updateAgentAwarenessRegistrationPreferences({ liveActivitiesEnabled: true }),
      );
      expect(Exit.isFailure(result)).toBe(true);
      if (Exit.isFailure(result)) {
        expect(Cause.hasDies(result.cause)).toBe(false);
        expect(Cause.squash(result.cause)).toBeInstanceOf(
          ManagedRelay.ManagedRelayRequestFailedError,
        );
      }
      expect(getAgentAwarenessRegistrationStatus()).toBe("failed");
      expect(relayRegistrationStore.current).not.toContain("signatureHash");
    }).pipe(Effect.provide(layerRelayTest));
  });

  it.effect(
    "does not reconfigure or register a detached Android account from an in-flight operation",
    () => {
      vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
      vi.spyOn(Platform, "Version", "get").mockReturnValue(36);
      Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test" } };
      setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token"), "user-a");
      releaseAgentAwarenessRelayTokenProvider();
      vi.mocked(configureAndroidAgentNotifications).mockClear();
      return Effect.gen(function* () {
        yield* runBackgroundOperations();
        expect(configureAndroidAgentNotifications).not.toHaveBeenCalled();
        expect(relayRegistrationStore.save).not.toHaveBeenCalled();
      }).pipe(Effect.provide(layerRelayTest));
    },
  );

  describe("home-screen widget", () => {
    // These cover the widget path only, so keep the Live Activity from priming.
    beforeEach(() => {
      vi.mocked(loadPreferences).mockResolvedValue({ liveActivitiesEnabled: false } as Preferences);
    });

    const aggregate: RelayAgentActivityAggregateState = {
      title: "T3 Code",
      subtitle: "Agent work in progress",
      activeCount: 1,
      updatedAt: "2026-10-18T10:00:00.000Z",
      activities: [
        {
          environmentId: "env-1" as EnvironmentId,
          threadId: "thread-1" as ThreadId,
          projectTitle: "t3code",
          threadTitle: "Fix the widget",
          modelTitle: "GPT-5.5",
          phase: "running",
          status: "Working",
          updatedAt: "2026-10-18T10:00:00.000Z",
          deepLink: "/threads/env-1/thread-1",
        },
      ],
    };

    // The shared fetch-backed relay layer keeps the first test's fetch stub,
    // so these tests answer the snapshot read through a fake client instead.
    function fakeRelay(
      getAgentActivitySnapshot: () => Effect.Effect<
        { readonly aggregate: typeof aggregate },
        ManagedRelay.ManagedRelayRequestFailedError
      >,
    ) {
      Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
      const unexpected = () => Effect.die("Unexpected relay request");
      return Layer.succeed(
        ManagedRelay.ManagedRelayClient,
        ManagedRelay.ManagedRelayClient.of({
          relayUrl: "https://relay.example.test",
          listEnvironments: unexpected,
          listDevices: unexpected,
          getT3ChatLink: unexpected,
          createT3ChatLinkRequest: unexpected,
          unlinkT3Chat: unexpected,
          createEnvironmentLinkChallenge: unexpected,
          linkEnvironment: unexpected,
          unlinkEnvironment: unexpected,
          getEnvironmentStatus: unexpected,
          connectEnvironment: unexpected,
          registerDevice: unexpected,
          unregisterDevice: unexpected,
          registerLiveActivity: unexpected,
          getAgentActivitySnapshot,
          resetTokenCache: Effect.void,
        }),
      ).pipe(Layer.merge(layerPersistenceTest));
    }

    it.effect("registers an existing Live Activity before waiting on the widget read", () => {
      const order: Array<string> = [];
      const activity = {
        getId: () => "activity-1",
        getPushToken: vi.fn(() => {
          order.push("push-token");
          return Promise.resolve(null);
        }),
        addPushTokenListener: vi.fn(),
      };
      widgetMocks.getInstances.mockReturnValue([activity] as never);
      const relay = fakeRelay(() =>
        Effect.sync(() => {
          order.push("widget-snapshot");
          return { aggregate };
        }),
      );
      setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token"), "user-a");

      return Effect.gen(function* () {
        yield* refreshActiveLiveActivityRemoteRegistration();

        expect(order).toEqual(["push-token", "widget-snapshot"]);
        expect(publishWidgetMock).toHaveBeenLastCalledWith({
          kind: "snapshot",
          aggregate,
        });
      }).pipe(Effect.provide(relay));
    });

    it.effect("keeps the newest rows when an older overlapping read finishes last", () =>
      Effect.gen(function* () {
        const newer = { ...aggregate, activeCount: 2 };
        const olderRequested = yield* Deferred.make<void>();
        const olderResponse = yield* Deferred.make<{ readonly aggregate: typeof aggregate }>();
        let reads = 0;
        const relay = fakeRelay(() => {
          reads++;
          return reads === 1
            ? Deferred.succeed(olderRequested, undefined).pipe(
                Effect.andThen(Deferred.await(olderResponse)),
              )
            : Effect.succeed({ aggregate: newer });
        });
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token"), "user-a");

        const older = yield* Effect.forkChild(
          refreshActiveLiveActivityRemoteRegistration().pipe(Effect.provide(relay)),
        );
        yield* Deferred.await(olderRequested);
        yield* refreshActiveLiveActivityRemoteRegistration().pipe(Effect.provide(relay));
        yield* Deferred.succeed(olderResponse, { aggregate });
        yield* Fiber.join(older);

        expect(publishWidgetMock).toHaveBeenLastCalledWith({
          kind: "snapshot",
          aggregate: newer,
        });
      }),
    );

    it.effect("an obsolete refresh does not discard the next account's read", () =>
      Effect.gen(function* () {
        let markTokenRequested = () => {};
        const tokenRequested = new Promise<void>((resolve) => {
          markTokenRequested = resolve;
        });
        let releaseToken = () => {};
        widgetMocks.getInstances.mockReturnValueOnce([
          {
            getId: () => "activity-a",
            getPushToken: () => {
              markTokenRequested();
              return new Promise<null>((resolve) => {
                releaseToken = () => resolve(null);
              });
            },
            addPushTokenListener: vi.fn(),
          },
        ] as never);
        const requested = yield* Deferred.make<void>();
        const response = yield* Deferred.make<{ readonly aggregate: typeof aggregate }>();
        const relay = fakeRelay(() =>
          Deferred.succeed(requested, undefined).pipe(Effect.andThen(Deferred.await(response))),
        );
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-a"), "user-a");

        const refreshA = yield* Effect.forkChild(
          refreshActiveLiveActivityRemoteRegistration().pipe(Effect.provide(relay)),
        );
        yield* Effect.promise(() => tokenRequested);
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-b"), "user-b");
        const refreshB = yield* Effect.forkChild(
          refreshActiveLiveActivityRemoteRegistration().pipe(Effect.provide(relay)),
        );
        yield* Deferred.await(requested);
        releaseToken();
        yield* Fiber.join(refreshA);
        yield* Deferred.succeed(response, { aggregate });
        yield* Fiber.join(refreshB);

        expect(publishWidgetMock).toHaveBeenLastCalledWith({
          kind: "snapshot",
          aggregate,
        });
      }),
    );

    it.effect("does not prime a Live Activity from a read a newer one replaced", () =>
      Effect.gen(function* () {
        let markRequested = () => {};
        const requested = new Promise<void>((resolve) => {
          markRequested = resolve;
        });
        let resolvePreferences = (_preferences: Preferences) => {};
        vi.mocked(loadPreferences).mockImplementationOnce(() => {
          markRequested();
          return new Promise((resolve) => {
            resolvePreferences = resolve;
          });
        });
        const idle = { ...aggregate, activeCount: 0, activities: [] };
        let reads = 0;
        const relay = fakeRelay(() =>
          Effect.succeed({ aggregate: ++reads === 1 ? aggregate : idle }),
        );
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token"), "user-a");

        const older = yield* Effect.forkChild(
          refreshActiveLiveActivityRemoteRegistration().pipe(Effect.provide(relay)),
        );
        yield* Effect.promise(() => requested);
        yield* refreshActiveLiveActivityRemoteRegistration().pipe(Effect.provide(relay));
        resolvePreferences({ liveActivitiesEnabled: true } as Preferences);
        yield* Fiber.join(older);

        expect(widgetMocks.start).not.toHaveBeenCalled();
      }),
    );

    it.effect("drops a snapshot that arrives after a sign-out, even on re-sign-in", () =>
      Effect.gen(function* () {
        const requested = yield* Deferred.make<void>();
        const response = yield* Deferred.make<{ readonly aggregate: typeof aggregate }>();
        const relay = fakeRelay(() =>
          Deferred.succeed(requested, undefined).pipe(Effect.andThen(Deferred.await(response))),
        );
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-a"), "user-a");

        const refresh = yield* Effect.forkChild(
          refreshActiveLiveActivityRemoteRegistration().pipe(Effect.provide(relay)),
        );
        yield* Deferred.await(requested);
        setAgentAwarenessRelayTokenProvider(null);
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-a"), "user-a");
        publishWidgetMock.mockClear();
        yield* Deferred.succeed(response, { aggregate });
        yield* Fiber.join(refresh);

        expect(publishWidgetMock).not.toHaveBeenCalled();
      }),
    );

    it.effect("does not prime a Live Activity after sign-out during the preference read", () =>
      Effect.gen(function* () {
        let markRequested = () => {};
        const requested = new Promise<void>((resolve) => {
          markRequested = resolve;
        });
        let resolvePreferences = (_preferences: Preferences) => {};
        vi.mocked(loadPreferences).mockImplementationOnce(() => {
          markRequested();
          return new Promise((resolve) => {
            resolvePreferences = resolve;
          });
        });
        const relay = fakeRelay(() => Effect.succeed({ aggregate }));
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token"), "user-a");

        const refresh = yield* Effect.forkChild(
          refreshActiveLiveActivityRemoteRegistration().pipe(Effect.provide(relay)),
        );
        yield* Effect.promise(() => requested);
        setAgentAwarenessRelayTokenProvider(null);
        resolvePreferences({ liveActivitiesEnabled: true } as Preferences);
        yield* Fiber.join(refresh);

        expect(widgetMocks.start).not.toHaveBeenCalled();
      }),
    );

    it.effect(
      "refuses both device and Live Activity token registration when signed iOS push identity is contradictory",
      () => {
        const registrationUrls: Array<string> = [];
        vi.stubGlobal("fetch", async (request: RequestInfo | URL) => {
          const url = request instanceof Request ? request.url : String(request);
          if (url.endsWith("/v1/mobile/devices") || url.endsWith("/v1/mobile/live-activities")) {
            registrationUrls.push(url);
          }
          if (url.endsWith("/v1/client/dpop-token")) {
            return Response.json({
              access_token: "relay-dpop-token",
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: "DPoP",
              expires_in: 300,
              scope: "mobile:registration",
            });
          }
          return Response.json({ aggregate: null });
        });
        Constants.expoConfig!.extra = {
          relay: { url: "https://relay.example.test/" },
          pushEnabled: true,
          widgetPushEnabled: true,
        };
        iosPushIdentity.readProfileEnvironment.mockResolvedValue("development");
        iosPushIdentity.readIosPushIdentityConfig.mockReturnValue({
          hasEmbeddedProfile: true,
          apsEnvironment: "production",
        });
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token"));
        let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
        const activity = {
          getId: () => "activity-contradictory",
          getPushToken: vi.fn(() => Promise.resolve("activity-token-1")),
          addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
            tokenListener = listener;
            return { remove: vi.fn() };
          }),
        };
        widgetMocks.getInstances.mockReturnValue([activity] as never);

        const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
        return Effect.gen(function* () {
          yield* runBackgroundOperations();
          yield* refreshAgentAwarenessRegistration();
          yield* refreshActiveLiveActivityRemoteRegistration();
          expect(getAgentAwarenessRegistrationStatus()).toBe("failed");
          expect(yield* registerLiveActivityPushToken({ activity: activity as never })).toBe(false);
          tokenListener?.({ pushToken: "activity-token-rotated" });
          yield* runBackgroundOperations();
          expect(registrationUrls).toEqual([]);
          expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 15_000)).toEqual([]);
        }).pipe(
          Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
          Effect.provide(layerRelayTest),
        );
      },
    );
  });

  it("treats an absent widgetPushEnabled flag as enabled for older coupled builds and false as disabled", () => {
    Constants.expoConfig!.extra = { pushEnabled: true };
    expect(
      makeRelayDeviceRegistrationRequest({
        deviceId: "device-1",
        label: "iPhone",
        iosMajorVersion: 18,
        appVersion: "1.0.0",
        pushToken: "apns-token",
        notificationsEnabled: true,
        preferences: {},
      }).preferences.liveActivitiesEnabled,
    ).toBe(true);

    Constants.expoConfig!.extra = { pushEnabled: true, widgetPushEnabled: false };
    expect(
      makeRelayDeviceRegistrationRequest({
        deviceId: "device-1",
        label: "iPhone",
        iosMajorVersion: 18,
        appVersion: "1.0.0",
        pushToken: "apns-token",
        notificationsEnabled: true,
        preferences: {},
      }).preferences.liveActivitiesEnabled,
    ).toBe(false);
  });
});
