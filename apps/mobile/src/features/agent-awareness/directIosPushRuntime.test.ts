import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as Atom from "effect/reactivity/Atom";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { IosPushPreference, IosPushPreferences } from "../../persistence/ios-push-preferences";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentCatalog } from "../../connection/catalog";
import { defaultIosPushPreference } from "./directIosPushRegistration";
import {
  directIosPush,
  directIosPushStatusAtom,
  installDirectIosPush,
  iosPushPreferencesAtom,
  stopDirectIosPushForDisconnect,
  stopOutgoingDirectIosPush,
} from "./directIosPushRuntime";

const store = vi.hoisted(() => ({
  preferences: {} as Record<string, unknown>,
  read: "ok" as "ok" | "fail" | "hang",
  committed: [] as Array<() => void>,
}));
const alerts = vi.hoisted(() => [] as string[]);

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("expo-notifications", () => ({
  addPushTokenListener: () => ({ remove: () => {} }),
  getPermissionsAsync: async () => ({ granted: true }),
  getDevicePushTokenAsync: async () => ({ type: "ios", data: "token" }),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (title: string) => alerts.push(title),
}));
vi.mock("../../lib/runtime", async () => {
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const ManagedRuntime = await import("effect/ManagedRuntime");
  const { IosPushPreferencesStore } = await import("../../persistence/ios-push-preferences");
  const load = Effect.suspend(() =>
    store.read === "fail"
      ? Effect.die(new Error("Preference read failed."))
      : store.read === "hang"
        ? Effect.never
        : Effect.succeed({ ...store.preferences } as IosPushPreferences),
  );
  const layer = Layer.succeed(
    IosPushPreferencesStore,
    IosPushPreferencesStore.of({
      load,
      update: (id, change) =>
        Effect.map(load, (current) => {
          const next: Record<string, IosPushPreference> = { ...current };
          const preference = change(current[id]);
          if (preference) next[id] = preference;
          else delete next[id];
          store.preferences = next;
          for (const resolve of store.committed.splice(0)) resolve();
          return next;
        }),
    }),
  );
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- stands in for the app runtime the module under test runs its Promise callbacks on
  return { layer, runtime: ManagedRuntime.make(layer) };
});
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentCatalog: {
      catalogValueAtom: Atom.make({ entries: new Map<string, unknown>() }).pipe(Atom.keepAlive),
    },
  };
});
vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentPresentations: {
      presentationAtom: Atom.family((_id: string) => Atom.make(undefined)),
    },
  };
});
vi.mock("../../state/session", async () => {
  const { Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  return {
    environmentSession: {
      preparedConnectionValueAtom: Atom.family((_id: string) => Atom.make(Option.none())),
      sessionStateAtom: Atom.family((_id: string) => Atom.make(null)),
    },
    sessionHasScope: () => false,
  };
});
vi.mock("@t3tools/client-runtime/connection", () => ({ hasRelayRoute: () => false }));
vi.mock("@t3tools/client-runtime/state/ios-push", () => ({}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  createEnvironmentCommand: () => ({}),
  createRuntimeCommand: () => ({}),
  runAtomCommand: vi.fn(),
  squashAtomCommandFailure: vi.fn(),
}));
vi.mock("../../persistence/imperative", () => ({
  loadOrCreateAgentAwarenessDeviceId: async () => "phone",
}));
vi.mock("./capabilities", () => ({ supportsAgentAwarenessPush: () => false }));
vi.mock("./iosPushIdentity", () => ({ resolveIosPushIdentity: async () => undefined }));
vi.mock("./notificationBadge", () => ({ reconcileIosAgentNotifications: vi.fn() }));

const catalogAtom = environmentCatalog.catalogValueAtom as unknown as Atom.Writable<{
  readonly entries: ReadonlyMap<string, unknown>;
}>;
const owner = { accountId: null, sessionId: AuthSessionId.make("session-a") };
const enabled = { ...defaultIosPushPreference, installationId: "phone", owners: [owner] };

function committed() {
  const commit = Promise.withResolvers<void>();
  store.committed.push(commit.resolve);
  return commit.promise;
}

beforeEach(() => {
  store.read = "ok";
  store.preferences = {};
  store.committed.length = 0;
  alerts.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

it.each(["fails", "times out"] as const)(
  "keeps the environment and says so when removal cannot read alert settings (%s)",
  async (outcome) => {
    const id = EnvironmentId.make(`read-${outcome}`);
    store.preferences = { [id]: enabled };
    store.read = outcome === "fails" ? "fail" : "hang";
    appAtomRegistry.set(directIosPushStatusAtom(id), "registered");
    if (outcome === "times out") vi.useFakeTimers();

    const removal = stopDirectIosPushForDisconnect([id], { discardCredentials: true });
    if (outcome === "times out") await vi.advanceTimersByTimeAsync(10_000);

    expect(await removal).toBe(false);
    expect(alerts).toEqual(["Environment kept"]);
    expect(appAtomRegistry.get(directIosPushStatusAtom(id))).toBe("registered");
    expect(store.preferences[id]).toEqual(enabled);
  },
);

it("keeps a LAN-confirmed enrollment when an unconfirmed relay owner signs out", async () => {
  const id = EnvironmentId.make("hybrid-unconfirmed-relay");
  const relay = { accountId: "a", sessionId: AuthSessionId.make("session-relay") };
  const hybrid = { ...enabled, owners: [owner, relay], tentativeOwners: [relay] };
  store.preferences = { [id]: hybrid };

  await stopOutgoingDirectIosPush("a");

  expect(alerts).toEqual([]);
  expect(store.preferences[id]).toEqual(hybrid);
});

it("drops a removed environment from the published preferences", async () => {
  const kept = EnvironmentId.make("snapshot-kept");
  const removed = EnvironmentId.make("snapshot-removed");
  store.preferences = { [kept]: enabled, [removed]: defaultIosPushPreference };
  using _mounted = {
    [Symbol.dispose]: appAtomRegistry.subscribe(iosPushPreferencesAtom, () => {}),
  };

  expect(await directIosPush.disable(removed)).toBe("off");

  expect(appAtomRegistry.get(iosPushPreferencesAtom)).toStrictEqual({ [kept]: enabled });
});

it("forgets an intent-only preference once its environment leaves the catalog", async () => {
  const intent = EnvironmentId.make("intent-only");
  const registered = EnvironmentId.make("intent-registered");
  store.preferences = { [intent]: defaultIosPushPreference, [registered]: enabled };
  const entry = { enabled: true, target: { label: "Host" } };
  appAtomRegistry.set(catalogAtom, {
    entries: new Map([
      [intent, entry],
      [registered, entry],
    ]),
  });
  using _mounted = {
    [Symbol.dispose]: appAtomRegistry.subscribe(iosPushPreferencesAtom, () => {}),
  };
  await directIosPush.update(intent, (current) => current);
  using _installed = { [Symbol.dispose]: installDirectIosPush() };

  const forgotten = committed();
  appAtomRegistry.set(catalogAtom, { entries: new Map() });
  await forgotten;

  expect(store.preferences).toStrictEqual({ [registered]: enabled });
});
