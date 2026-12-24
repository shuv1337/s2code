import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { IosPushRegistration, IosPushTopic } from "@t3tools/contracts/iosPush";
import { hasRelayRoute, type PreparedConnection } from "@t3tools/client-runtime/connection";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  registerIosPushDevice,
  removeIosPushDevice,
  removePreparedIosPushDevice,
} from "@t3tools/client-runtime/state/ios-push";
import {
  createEnvironmentCommand,
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Notifications from "expo-notifications";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react-native";
import { AppState, Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import { loadOrCreateAgentAwarenessDeviceId } from "../../persistence/imperative";
import {
  IosPushPreferencesStore,
  type IosPushOwner,
  type IosPushPreferences,
} from "../../persistence/ios-push-preferences";
import { layer as mobileRuntimeLayer, runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import { supportsAgentAwarenessPush } from "./capabilities";
import { supportsDirectIosPush } from "./directIosPush";
import {
  canDiscardIosPushCredentials,
  createDirectIosPushRegistration,
  defaultIosPushPreference,
  readNativeIosPushRegistration,
  type DirectIosPushStatus,
} from "./directIosPushRegistration";
import { resolveIosPushIdentity } from "./iosPushIdentity";
import { reconcileIosAgentNotifications } from "./notificationBadge";
import {
  pendingIosPushUnregisterMessage,
  revokeIosPushSessionMessage,
} from "./directIosPushSettingsCopy";
import {
  disconnectIosPushTargets,
  iosPushAuthorizationOwner,
  outgoingIosPushAuthorization,
  outgoingIosPushPreferences,
  sameIosPushOwner,
} from "./directIosPushOwner";

const register = createEnvironmentCommand(connectionAtomRuntime, {
  label: "iosPush.register",
  execute: (input: Parameters<typeof registerIosPushDevice>) => registerIosPushDevice(...input),
});
const unregister = createEnvironmentCommand(connectionAtomRuntime, {
  label: "iosPush.unregister",
  execute: (input: Parameters<typeof removeIosPushDevice>) => removeIosPushDevice(...input),
});
const unregisterPrepared = createRuntimeCommand(connectionAtomRuntime, {
  label: "iosPush.unregisterPrepared",
  execute: (input: Parameters<typeof removePreparedIosPushDevice>) =>
    removePreparedIosPushDevice(...input),
});

export const directIosPushStatusAtom = Atom.family((id: EnvironmentId) =>
  Atom.make<DirectIosPushStatus>("off").pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:ios-push:${id}`),
  ),
);
export const directIosPushBuildAvailableAtom = Atom.make<AsyncResult.AsyncResult<boolean>>(
  AsyncResult.initial(),
).pipe(Atom.keepAlive, Atom.withLabel("mobile:ios-push:build-available"));

const isTopic = Schema.is(IosPushTopic);
const isRegistration = Schema.is(IosPushRegistration);
const commandOptions = { reportFailure: false, reportDefect: false };
let signedIdentity: Awaited<ReturnType<typeof resolveIosPushIdentity>>;
let observedToken: string | undefined;

async function pushIdentity() {
  if (signedIdentity) return signedIdentity;
  const identity = await resolveIosPushIdentity();
  if (identity && isTopic(identity.bundleId)) signedIdentity = identity;
  return identity && isTopic(identity.bundleId) ? identity : undefined;
}

async function removeDevice(
  environmentId: EnvironmentId,
  installationId: string,
  canDispatch: () => boolean,
  owners: readonly IosPushOwner[],
  prepared?: PreparedConnection,
) {
  const authorize: NonNullable<Parameters<typeof removeIosPushDevice>[1]> = (authorization) => {
    const owner = iosPushAuthorizationOwner(authorization);
    return (
      canDispatch() &&
      owner !== null &&
      owners.some((candidate) => sameIosPushOwner(candidate, owner))
    );
  };
  const result = prepared
    ? await runAtomCommand(
        appAtomRegistry,
        unregisterPrepared,
        [installationId, prepared, authorize],
        commandOptions,
      )
    : await runAtomCommand(
        appAtomRegistry,
        unregister,
        { environmentId, input: [installationId, authorize] },
        commandOptions,
      );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  if (result.value === 204 || result.value === 404) {
    reconcileIosAgentNotifications({ environmentId, transport: "direct" });
  }
  return result.value === 0 && canDispatch() ? 403 : result.value;
}

const preferencesRuntime = Atom.runtime(mobileRuntimeLayer);
const loadPreferences = IosPushPreferencesStore.use((store) => store.load);
const storedPreferences = preferencesRuntime.atom(loadPreferences).pipe(Atom.keepAlive);
const savedPreferences = Atom.make<IosPushPreferences | null>(null).pipe(Atom.keepAlive);
const recoveryPreferences = Atom.make<IosPushPreferences>({}).pipe(Atom.keepAlive);

export const iosPushPreferencesAtom = Atom.make((get) => {
  const stored = get(storedPreferences);
  const saved = get(savedPreferences);
  const recovery = get(recoveryPreferences);
  return {
    ...(saved ?? AsyncResult.getOrElse(stored, (): IosPushPreferences => ({}))),
    ...recovery,
  };
});

const registration = createDirectIosPushRegistration({
  load: (id) => runtime.runPromise(Effect.map(loadPreferences, (preferences) => preferences[id])),
  save: (id, change) =>
    runtime.runPromise(
      IosPushPreferencesStore.use((store) => store.update(id, change)).pipe(
        // Each commit returns the whole store, so removed environments drop out of the snapshot.
        Effect.tap((preferences) =>
          Effect.sync(() => appAtomRegistry.set(savedPreferences, preferences)),
        ),
        Effect.map((preferences) => preferences[id]),
      ),
    ),
  connection: (id) => {
    const environment = appAtomRegistry.get(environmentPresentations.presentationAtom(id));
    if (environment?.connection.phase !== "connected") return "offline";
    return supportsDirectIosPush(environment.serverConfig?.environment) ? "ready" : "unsupported";
  },
  readNativeRegistration: () =>
    Effect.runPromise(
      readNativeIosPushRegistration(async () => {
        if (!supportsAgentAwarenessPush()) return "unavailable";
        const identity = await pushIdentity();
        if (!identity) return "unavailable";
        if (!(await Notifications.getPermissionsAsync()).granted) return "permission";
        const lookedUp = observedToken ? null : await Notifications.getDevicePushTokenAsync();
        const token = observedToken ?? (lookedUp?.type === "ios" ? lookedUp.data : undefined);
        const payload = {
          token,
          topic: identity.bundleId,
          apsEnvironment: identity.apsEnvironment,
        };
        return typeof token === "string" &&
          isRegistration({ ...defaultIosPushPreference, ...payload })
          ? { ...payload, token }
          : "unavailable";
      }),
    ),
  loadOrCreateInstallationId: loadOrCreateAgentAwarenessDeviceId,
  register: async (environmentId, installationId, payload, canDispatch, prepare) => {
    const refreshed = { ...payload, token: observedToken ?? payload.token };
    let owner: IosPushOwner | undefined;
    const result = await runAtomCommand(
      appAtomRegistry,
      register,
      {
        environmentId,
        input: [
          installationId,
          isRegistration(refreshed) ? refreshed : payload,
          () => (owner?.accountId == null || owner.accountId === relayAccountId()) && canDispatch(),
          async (authorization) => {
            const candidate = iosPushAuthorizationOwner(authorization);
            if (
              !candidate ||
              (candidate.accountId !== null && candidate.accountId !== relayAccountId())
            )
              return false;
            owner = candidate;
            return prepare(candidate);
          },
        ],
      },
      commandOptions,
    );
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return owner ? { status: result.value, owner } : result.value;
  },
  unregister: removeDevice,
  report: (id, status) => appAtomRegistry.set(directIosPushStatusAtom(id), status),
  recover: (id, preference) => {
    const next = { ...appAtomRegistry.get(recoveryPreferences) };
    if (preference) next[id] = preference;
    else delete next[id];
    appAtomRegistry.set(recoveryPreferences, next);
  },
});

function preparedConnection(id: EnvironmentId) {
  return Option.getOrUndefined(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(id)),
  );
}

function relayAccountId() {
  return appAtomRegistry.get(managedRelaySessionAtom)?.accountId ?? null;
}

export const directIosPush = {
  update: registration.update,
  async enable(id: EnvironmentId, requestPermission: () => Promise<boolean>) {
    const catalog = () => appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(id);
    const entry = catalog();
    if (!entry?.enabled) return;
    const prepared = preparedConnection(id);
    const owner = iosPushAuthorizationOwner(prepared?.httpAuthorization ?? null);
    const tracksCloud = owner ? owner.accountId !== null : hasRelayRoute(entry);
    const cloud = relayAccountId();
    await registration.enable(
      id,
      requestPermission,
      () => {
        if (catalog() !== entry || (tracksCloud && cloud !== relayAccountId())) return false;
        const current = iosPushAuthorizationOwner(
          preparedConnection(id)?.httpAuthorization ?? null,
        );
        return owner === null || (current !== null && sameIosPushOwner(owner, current));
      },
      entry.target.label,
      tracksCloud ? (cloud ?? undefined) : undefined,
    );
  },
  disable: (...args: Parameters<typeof registration.disable>) =>
    Effect.runPromise(registration.disable(...args)),
  confirmRevoked: (id: EnvironmentId, orphaned = false) =>
    registration.confirmRevoked(
      id,
      orphaned && !appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.has(id),
    ),
};

const directIosPushInputsAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const preferences = get(iosPushPreferencesAtom);
  return new Map(
    [...catalog.entries.keys()].flatMap((id) => {
      const preference = preferences[id];
      if (!preference || preference.state === "revoke-needed") return [];
      const environment = get(environmentPresentations.presentationAtom(id));
      const ready = environment?.connection.phase === "connected";
      return [
        [
          id,
          {
            ready,
            capability: supportsDirectIosPush(environment?.serverConfig?.environment),
            session: ready
              ? Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)))
              : null,
            canRead:
              ready &&
              sessionHasScope(
                get(environmentSession.sessionStateAtom(id)),
                AuthOrchestrationReadScope,
              ),
          },
        ] as const,
      ];
    }),
  );
}).pipe(Atom.withLabel("mobile:ios-push:inputs"));

function syncInBackground(id: EnvironmentId, again = false): void {
  void registration.sync(id, again).catch(() => {});
}

function refreshDirectIosPush(again = false): void {
  for (const id of appAtomRegistry.get(directIosPushInputsAtom).keys()) syncInBackground(id, again);
}

export function installDirectIosPush(): () => void {
  if (Platform.OS !== "ios") return () => {};
  let active = true;
  const supportsPush = supportsAgentAwarenessPush();
  function refreshBuild() {
    void Effect.runPromise(
      Effect.promise(pushIdentity).pipe(Effect.timeoutOption("10 seconds")),
    ).then((identity) => {
      if (active) {
        appAtomRegistry.set(
          directIosPushBuildAvailableAtom,
          AsyncResult.success(Boolean(identity.valueOrUndefined)),
        );
      }
    });
  }
  if (supportsPush) refreshBuild();
  else {
    appAtomRegistry.set(directIosPushBuildAvailableAtom, AsyncResult.success(false));
  }
  let previous = appAtomRegistry.get(directIosPushInputsAtom);
  if (AppState.currentState !== "background") refreshDirectIosPush();
  const unsubscribe = appAtomRegistry.subscribe(directIosPushInputsAtom, (inputs) => {
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
    for (const id of previous.keys()) {
      if (!inputs.has(id) && !catalog.has(id)) {
        void registration.forgetRemoved(id).catch(() => {});
      }
    }
    for (const [id, next] of inputs) {
      const before = previous.get(id);
      if (
        next.ready &&
        (!before?.ready ||
          next.capability !== before.capability ||
          next.session !== before.session ||
          (next.canRead && !before.canRead))
      )
        syncInBackground(id);
    }
    previous = inputs;
  });
  const tokens = supportsPush
    ? Notifications.addPushTokenListener((token) => {
        if (
          token.type !== "ios" ||
          typeof token.data !== "string" ||
          !token.data ||
          token.data === observedToken
        )
          return;
        observedToken = token.data;
        refreshDirectIosPush(true);
      })
    : null;
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") {
      if (supportsPush && !signedIdentity) refreshBuild();
      refreshDirectIosPush();
    }
  });
  return () => {
    active = false;
    unsubscribe();
    tokens?.remove();
    appState.remove();
  };
}

export function stopOutgoingDirectIosPush(
  accountId: string | null,
  keepAccountId?: string,
): Promise<void> {
  if (Platform.OS !== "ios") return Promise.resolve();
  const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const prepared = new Map([...entries.keys()].map((id) => [id, preparedConnection(id)]));
  const leaves = (owner: string) =>
    owner !== keepAccountId && (accountId === null || accountId === owner);
  const deadline = Date.now() + 10_000;
  return Effect.runPromise(
    Effect.promise(() => runtime.runPromise(loadPreferences).catch(() => null)).pipe(
      Effect.timeoutOption("10 seconds"),
    ),
  ).then((loaded) => {
    const preferences = loaded.valueOrUndefined ?? appAtomRegistry.get(iosPushPreferencesAtom);
    const targets = outgoingIosPushPreferences(preferences, leaves).map((target) => {
      const pinned = prepared.get(target.id);
      return {
        ...target,
        timeoutMs: Math.max(0, deadline - Date.now()),
        remove:
          pinned && outgoingIosPushAuthorization(pinned.httpAuthorization, target.owners)
            ? (installationId: string, canDispatch: () => boolean) =>
                removeDevice(target.id, installationId, canDispatch, target.owners, pinned)
            : null,
      };
    });
    return disconnectIosPushTargets(targets, (known) => {
      const departing = known.flatMap(
        ({ id, preference, retainsConfirmedOwner, timeoutMs, remove }) => {
          if (retainsConfirmedOwner) return [];
          reconcileIosAgentNotifications({ environmentId: id, transport: "direct" });
          const label = entries.get(id)?.target.label;
          return [
            [
              id,
              { known: preference, discardCredentials: true, label, timeoutMs, remove },
            ] as const,
          ];
        },
      );
      const retained = known.filter(({ retainsConfirmedOwner }) => retainsConfirmedOwner);
      return Promise.all([
        runDisconnect(departing).then((results) => void reportDisconnect(results, false)),
        Effect.runPromise(
          Effect.forEach(
            retained,
            ({ id, owners, preference, remove, timeoutMs }) =>
              registration.forgetOwners(id, owners, {
                installationId: preference.installationId,
                remove,
                timeoutMs,
              }),
            { concurrency: "unbounded", discard: true },
          ),
        ),
      ]).then(() => undefined);
    });
  });
}

const runDisconnect = (targets: Parameters<typeof registration.disableMany>[0]) =>
  Effect.runPromise(registration.disableMany(targets));

function reportDisconnect(
  results: Awaited<ReturnType<typeof runDisconnect>>,
  removing: boolean,
): boolean {
  if (
    removing &&
    results.some((result) => Exit.isSuccess(result) && result.value === "read-failed")
  ) {
    Dialog.alert(
      m(msg("Environment kept")),
      m(
        msg(
          "Could not read this environment's alert settings, so it was not removed. Try removing it again.",
        ),
      ),
    );
  } else if (results.some((result) => Exit.isSuccess(result) && result.value === "revoke-needed")) {
    Dialog.alert(m(msg("Alert removal pending")), m(revokeIosPushSessionMessage));
  } else if (
    results.some((result) => Exit.isSuccess(result) && result.value === "pending-unregister")
  ) {
    Dialog.alert(m(msg("Alert removal pending")), m(pendingIosPushUnregisterMessage));
  }
  const failed = results.find(Exit.isFailure);
  if (failed) throw Cause.squash(failed.cause);
  return canDiscardIosPushCredentials(results);
}

export async function stopDirectIosPushForDisconnect(
  environmentIds: Iterable<EnvironmentId>,
  options: {
    readonly discardCredentials?: boolean;
  } = {},
): Promise<boolean> {
  if (Platform.OS !== "ios") return true;
  const canDiscard = reportDisconnect(
    await runDisconnect(
      [...environmentIds].map((id) => {
        reconcileIosAgentNotifications({ environmentId: id });
        const environment = appAtomRegistry.get(environmentPresentations.presentationAtom(id));
        return [
          id,
          {
            discardCredentials: options.discardCredentials ?? false,
            label: environment?.entry.target.label,
          },
        ] as const;
      }),
    ),
    options.discardCredentials ?? false,
  );
  return !options.discardCredentials || canDiscard;
}
