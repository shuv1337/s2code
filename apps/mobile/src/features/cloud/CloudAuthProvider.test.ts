import { ManagedRelay, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { RelayMobileRegistrationScope } from "@t3tools/contracts/relay";
import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import { appAtomRegistry } from "../../state/atom-registry";
import { runtime } from "../../lib/runtime";
import {
  activateCloudRelayAccount,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import {
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { reconcileIosAgentNotifications } from "../agent-awareness/notificationBadge";
import { requestConnectOnboarding } from "./connectOnboarding";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";

vi.mock("@clerk/expo", () => ({
  ClerkProvider: vi.fn(),
  useAuth: vi.fn(),
}));

vi.mock("@clerk/expo/token-cache", () => ({
  tokenCache: {},
}));

vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: vi.fn(async () => Exit.void),
  },
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

const teardown = vi.hoisted(() => ({
  removeAlerts: vi.fn<() => Promise<void>>(),
  removeEnvironments: vi.fn<(accountId: string | null) => void>(),
  persistNotice: vi.fn((_registry: unknown, _patch: unknown) => Effect.void),
}));
vi.mock("../../state/preferences", () => ({
  saveMobilePreferences: { label: "cleanup notice", run: teardown.persistNotice },
}));
class TestCloudCleanupError extends Schema.TaggedError<TestCloudCleanupError>()(
  "TestCloudCleanupError",
  { cause: Schema.Defect() },
) {}

vi.mock("./cloud-drafts", () => ({
  stopCloudEnvironmentAlerts: {
    label: "test:remove-direct-ios-alerts",
    run: () =>
      Effect.tryPromise({
        try: () => teardown.removeAlerts(),
        catch: (cause) => new TestCloudCleanupError({ cause }),
      }),
  },
  removeCloudEnvironments: {
    label: "test:remove-cloud-environments",
    run: (_registry: unknown, accountId: string | null) =>
      Effect.sync(() => teardown.removeEnvironments(accountId)),
  },
}));
vi.mock("./connectOnboarding", () => ({
  clearConnectOnboardingRequest: vi.fn(),
  requestConnectOnboarding: vi.fn(),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerCloudAccountId: vi.fn(async () => null),
  restoreCloudComposerDrafts: vi.fn(async () => undefined),
}));

vi.mock("./publicConfig", () => ({
  resolveCloudPublicConfig: vi.fn(() => ({
    clerk: { publishableKey: null },
    relay: { url: null },
  })),
  resolveRelayClerkTokenOptions: vi.fn(),
}));

vi.mock("../agent-awareness/remoteRegistration", () => ({
  releaseAgentAwarenessRelayTokenProvider: vi.fn(),
  setAgentAwarenessRelayTokenProvider: vi.fn(),
  unregisterAgentAwarenessDeviceForCurrentUser: vi.fn(),
}));
vi.mock("../agent-awareness/directIosPush", () => ({ refreshDirectIosPush: vi.fn() }));
vi.mock("../agent-awareness/notificationBadge", () => ({
  reconcileIosAgentNotifications: vi.fn(),
}));

type ClerkListener = (resources: { readonly user: { readonly id: string } | null }) => void;

function clerkJwt(accountId: string, sessionId: string, exp?: number) {
  const encode = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, "");
  return `${encode({ alg: "HS256" })}.${encode({ sub: accountId, sid: sessionId, exp })}.dGVzdA`;
}

function fakeClerk() {
  const listeners = new Set<ClerkListener>();
  const source = {
    session: null as {
      readonly id: string;
      readonly user: { readonly id: string };
      readonly getToken: () => Promise<string | null>;
    } | null,
    addListener: (listener: ClerkListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const clerk = source as unknown as Parameters<typeof cloudAccountService.attach>[0];
  const emit = (userId: string | null) => {
    source.session = userId
      ? {
          id: `session-${userId}`,
          user: { id: userId },
          getToken: async () =>
            source.session?.user.id === userId ? clerkJwt(userId, `session-${userId}`) : null,
        }
      : null;
    for (const listener of listeners) listener({ user: userId === null ? null : { id: userId } });
  };
  return { clerk, emit, source };
}

afterEach(() => {
  deactivateCloudRelayAccount();
  vi.clearAllMocks();
});

describe("CloudAuthProvider relay account isolation", () => {
  it("clears relay and agent-awareness credentials before cleanup can fail", async () => {
    const tokenProvider = async () => "account-1-token";
    activateCloudRelayAccount("account-1", tokenProvider);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");

    deactivateCloudRelayAccount();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(vi.mocked(setAgentAwarenessRelayTokenProvider)).toHaveBeenLastCalledWith(null);
    expect(reconcileIosAgentNotifications).toHaveBeenLastCalledWith({ transport: "relay" });
    await cleanup;
  });
});

describe("cloudAccountService", () => {
  it.each([false, true])(
    "records failed cleanup and prefers a fresh outgoing token (%s)",
    async (fresh) => {
      const expired = clerkJwt("account-1", "session-account-1", 1);
      const valid = clerkJwt("account-1", "session-account-1");
      const { clerk, emit, source } = fakeClerk();
      const active = Promise.withResolvers<() => Promise<string | null>>();
      const finished = Promise.withResolvers<void>();
      vi.mocked(setAgentAwarenessRelayTokenProvider).mockImplementationOnce((read) =>
        active.resolve(read!),
      );
      using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
      emit("account-1");
      vi.spyOn(source.session!, "getToken")
        .mockResolvedValueOnce(expired)
        .mockResolvedValue(fresh ? valid : null);
      expect(await (await active.promise)()).toBe(expired);
      let outgoing = Promise.resolve<string | null>(null);
      vi.mocked(unregisterAgentAwarenessDeviceForCurrentUser).mockImplementationOnce((read) => {
        outgoing = read();
        return Effect.void;
      });
      vi.mocked(runtime.runPromiseExit)
        .mockImplementationOnce(async () =>
          (await outgoing) === valid
            ? Exit.void
            : Exit.fail(
                new TestCloudCleanupError({ cause: "Relay token exchange rejected expired token" }),
              ),
        )
        .mockImplementationOnce(async () => {
          finished.resolve();
          return Exit.void;
        });
      emit(null);
      await finished.promise;
      expect(await outgoing).toBe(fresh ? valid : expired);
      expect(teardown.persistNotice.mock.calls.map(([, patch]) => patch)).toEqual(
        fresh ? [] : [{ relayAlertCleanupPending: true }],
      );
    },
  );

  effectIt.effect.each([null, "account-2"])(
    "sends a relay DELETE with the outgoing account's authorization on transition to %s",
    (next) =>
      Effect.gen(function* () {
        const { clerk, emit } = fakeClerk();
        const observedReader = Promise.withResolvers<() => Promise<string | null>>();
        const relayUrl = "https://relay.example.test";
        const requests: Array<{
          url: string;
          method: string | undefined;
          authorization: string | null;
        }> = [];
        const fetch: typeof globalThis.fetch = async (input, init) => {
          requests.push({
            url: String(input),
            method: init?.method,
            authorization: new Headers(init?.headers).get("authorization"),
          });
          return Response.json({ ok: true });
        };
        const relay = ManagedRelay.layer({
          relayUrl,
          clientId: "t3-mobile",
          accessTokenStore: {
            load: Effect.succeed(
              ["account-1", "account-2"].map((accountId) => ({
                accountId,
                clientId: "t3-mobile" as const,
                relayUrl,
                thumbprint: "test-key",
                scopes: [RelayMobileRegistrationScope],
                accessToken: `relay-${accountId}`,
                expiresAtMillis: Number.MAX_SAFE_INTEGER,
              })),
            ),
            save: () => Effect.void,
            clear: Effect.void,
          },
        }).pipe(
          Layer.provide(
            Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
              thumbprint: Effect.succeed("test-key"),
              createProof: () => Effect.succeed("test-proof"),
            }),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
        );
        vi.mocked(unregisterAgentAwarenessDeviceForCurrentUser).mockImplementationOnce(
          (readToken) => {
            observedReader.resolve(readToken);
            return Effect.void;
          },
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => cloudAccountService.attach(clerk)),
          (detach) => Effect.sync(detach),
        );
        emit("account-1");
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
          ),
        );
        const reader = vi.mocked(setAgentAwarenessRelayTokenProvider).mock.lastCall?.[0];
        expect(yield* Effect.promise(async () => reader?.())).toBe(
          clerkJwt("account-1", "session-account-1"),
        );
        emit(next);
        const readToken = yield* Effect.promise(() => observedReader.promise);
        const token = yield* Effect.promise(readToken);
        expect(token).not.toBeNull();
        yield* ManagedRelay.ManagedRelayClient.pipe(
          Effect.flatMap((client) =>
            client.unregisterDevice({ clerkToken: token!, deviceId: "device-1" }),
          ),
          Effect.provide(relay),
        );
        expect(requests).toEqual([
          {
            url: `${relayUrl}/v1/mobile/devices/device-1`,
            method: "DELETE",
            authorization: "DPoP relay-account-1",
          },
        ]);
        if (next)
          yield* Effect.promise(() =>
            vi.waitFor(() =>
              expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe(next),
            ),
          );
      }).pipe(Effect.scoped),
  );

  it("cleans up the persisted outgoing account on the first Clerk emission of a different account", async () => {
    const { clerk, emit } = fakeClerk();
    vi.mocked(getComposerCloudAccountId).mockResolvedValueOnce("old-cold-account");
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
    emit("first-observed-account");
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe(
        "first-observed-account",
      ),
    );
    expect(teardown.removeEnvironments).toHaveBeenCalledWith("old-cold-account");
    expect(teardown.removeAlerts).not.toHaveBeenCalled();
    expect(
      await vi.mocked(unregisterAgentAwarenessDeviceForCurrentUser).mock.lastCall?.[0](),
    ).toBeNull();
  });

  it.each([false, true])(
    "attempts DELETE with the outgoing relay-only session before teardown (failure: %s)",
    async (fail) => {
      const { clerk, emit } = fakeClerk();
      const removed = Promise.withResolvers<void>();
      teardown.removeEnvironments.mockImplementationOnce(() => {
        expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
        removed.resolve();
      });
      teardown.removeAlerts.mockImplementationOnce(async () => {
        expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");
        if (fail) throw new Error("Host unreachable");
      });
      using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
      emit("account-1");
      await vi.waitFor(() =>
        expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
      );
      emit(null);
      await removed.promise;
      expect(teardown.removeAlerts).toHaveBeenCalledOnce();
    },
  );

  it("activates the signed-in account once its drafts are restored", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };

    emit("account-1");
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
    expect(vi.mocked(restoreCloudComposerDrafts)).toHaveBeenCalledWith("account-1");
    // Clerk already had this account on its first emission, so this is not a fresh sign-in.
    expect(vi.mocked(requestConnectOnboarding)).not.toHaveBeenCalled();
  });

  it("retries an activation whose draft restore failed on the next emission", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
    vi.mocked(restoreCloudComposerDrafts).mockRejectedValueOnce(new Error("Storage busy."));

    emit("account-1");
    await vi.waitFor(() => expect(cloudAccountService.getState()._tag).toBe("Failed"));
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    emit("account-1");
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
  });
});
