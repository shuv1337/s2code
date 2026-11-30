import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { observeRelayRegistrationAccount } from "../agent-awareness/relayRegistrationCleanup";
import {
  activateCloudRelayAccount,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import { setAgentAwarenessRelayTokenProvider } from "../agent-awareness/remoteRegistration";
import { requestConnectOnboarding } from "./connectOnboarding";
import { restoreCloudComposerDrafts } from "../../state/use-composer-drafts";

vi.mock("@clerk/expo", () => ({
  ClerkProvider: vi.fn(),
  useAuth: vi.fn(),
}));

vi.mock("@clerk/expo/token-cache", () => ({
  tokenCache: {},
}));

vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: vi.fn(async () => ({ _tag: "Success", value: undefined })),
  },
}));

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

vi.mock("./cloud-drafts", () => ({ removeCloudEnvironments: { run: () => Effect.void } }));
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
}));

vi.mock("../agent-awareness/relayRegistrationCleanup", () => ({
  observeRelayRegistrationAccount: vi.fn(),
}));

vi.mock("../agent-awareness/directIosPushRuntime", () => ({
  stopOutgoingDirectIosPush: vi.fn(async () => {}),
}));

vi.mock("../agent-awareness/notificationBadge", () => ({
  reconcileIosAgentNotifications: vi.fn(),
}));

type ClerkListener = (resources: { readonly user: { readonly id: string } | null }) => void;

function fakeClerk() {
  const listeners = new Set<ClerkListener>();
  const clerk = {
    session: null,
    addListener: (listener: ClerkListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as Parameters<typeof cloudAccountService.attach>[0];
  const emit = (userId: string | null) => {
    for (const listener of listeners) listener({ user: userId === null ? null : { id: userId } });
  };
  return { clerk, emit };
}

function whenRelayAccountActivates(accountId: string) {
  const active = Promise.withResolvers<void>();
  const unsubscribe = appAtomRegistry.subscribe(managedRelaySessionAtom, (session) => {
    if (session?.accountId === accountId) active.resolve();
  });
  return { promise: active.promise, [Symbol.dispose]: unsubscribe };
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
    await cleanup;
  });
});

describe("cloudAccountService", () => {
  it("activates the signed-in account once its drafts are restored", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
    using active = whenRelayAccountActivates("account-1");

    emit("account-1");
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    await active.promise;
    expect(vi.mocked(restoreCloudComposerDrafts)).toHaveBeenCalledWith("account-1");
    // Clerk already had this account on its first emission, so this is not a fresh sign-in.
    expect(vi.mocked(requestConnectOnboarding)).not.toHaveBeenCalled();
  });

  it("retries an activation whose draft restore failed on the next emission", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
    vi.mocked(restoreCloudComposerDrafts).mockRejectedValueOnce(new Error("Storage busy."));
    const failed = Promise.withResolvers<void>();
    using _error = vi.spyOn(console, "error").mockImplementation(() => failed.resolve());
    using active = whenRelayAccountActivates("account-1");

    emit("account-1");
    await failed.promise;
    expect(cloudAccountService.getState()._tag).toBe("Failed");
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    emit("account-1");
    await active.promise;
  });

  it("keeps the outgoing Clerk token reader pinned when Clerk switches accounts", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
    const session = (accountId: string) => {
      const jwt = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: accountId }), "utf8").toString("base64url")}.c2ln`;
      return { jwt, user: { id: accountId }, getToken: vi.fn(async () => jwt) };
    };
    using outgoingActive = whenRelayAccountActivates("account-1");
    using incomingActive = whenRelayAccountActivates("account-2");
    const outgoing = session("account-1");
    const incoming = session("account-2");
    Object.assign(clerk, { session: outgoing });
    emit("account-1");
    await outgoingActive.promise;
    const pinned = vi.mocked(observeRelayRegistrationAccount).mock.lastCall?.[0];

    Object.assign(clerk, { session: incoming });
    emit("account-2");
    expect(await pinned?.readClerkToken()).toBe(outgoing.jwt);
    expect(outgoing.getToken).toHaveBeenCalledOnce();
    expect(incoming.getToken).not.toHaveBeenCalled();
    await incomingActive.promise;
  });
});
