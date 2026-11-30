import { AuthOrchestrationReadScope, type EnvironmentId } from "@t3tools/contracts";
import { IosPushRegistration, IosPushTopic } from "@t3tools/contracts/iosPush";
import { removedWithRelay } from "@t3tools/client-runtime/connection";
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
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react-native";
import { AppState, Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import {
  loadAgentAwarenessDeviceId,
  loadOrCreateAgentAwarenessDeviceId,
  loadPreferences,
} from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import { supportsAgentAwarenessPush } from "./capabilities";
import { supportsDirectIosPush } from "./directIosPush";
import {
  createDirectIosPushRegistration,
  defaultIosPushPreference,
  type DirectIosPushStatus,
} from "./directIosPushRegistration";
import { resolveIosPushIdentity } from "./iosPushIdentity";
import { reconcileIosAgentNotifications } from "./notificationBadge";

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
let signedIdentity: ReturnType<typeof resolveIosPushIdentity> | undefined;
let observedToken: string | undefined;

function pushIdentity() {
  signedIdentity ??= resolveIosPushIdentity().then((identity) =>
    identity && isTopic(identity.bundleId) ? identity : undefined,
  );
  return signedIdentity;
}

async function removeDevice(
  environmentId: EnvironmentId,
  canDispatch: () => boolean,
  prepared?: Parameters<typeof removePreparedIosPushDevice>[1],
) {
  // If creation is still in flight, opt-out invalidates its PUT before it can dispatch.
  const installationId = await loadAgentAwarenessDeviceId();
  if (!installationId) return 204;
  const result = prepared
    ? await runAtomCommand(
        appAtomRegistry,
        unregisterPrepared,
        [installationId, prepared, canDispatch],
        commandOptions,
      )
    : await runAtomCommand(
        appAtomRegistry,
        unregister,
        { environmentId, input: [installationId, canDispatch] },
        commandOptions,
      );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  if (result.value === 204) reconcileIosAgentNotifications({ environmentId, transport: "direct" });
  return result.value;
}

const registration = createDirectIosPushRegistration({
  load: async (id) => (await loadPreferences()).iosPushByEnvironment?.[id],
  save: async (id, change) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      saveMobilePreferences,
      {
        transform: (current) => {
          const previous = current.iosPushByEnvironment?.[id];
          const preference = change(previous);
          if (previous === preference) return {};
          const next = { ...current.iosPushByEnvironment };
          if (preference) next[id] = preference;
          else delete next[id];
          return { iosPushByEnvironment: next };
        },
      },
      commandOptions,
    );
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value.iosPushByEnvironment?.[id];
  },
  connection: (id) => {
    const environment = appAtomRegistry.get(environmentPresentations.presentationAtom(id));
    if (environment?.connection.phase !== "connected") return "offline";
    return supportsDirectIosPush(environment.serverConfig?.environment) ? "ready" : "unsupported";
  },
  readNativeRegistration: async () => {
    if (!supportsAgentAwarenessPush()) return "unavailable";
    const identity = await pushIdentity();
    if (!identity) return "unavailable";
    if (!(await Notifications.getPermissionsAsync()).granted) return "permission";
    const lookedUp = observedToken
      ? null
      : await Effect.runPromise(
          Effect.promise(() => Notifications.getDevicePushTokenAsync().catch(() => null)).pipe(
            Effect.timeoutOption("10 seconds"),
            Effect.map(Option.getOrNull),
          ),
        );
    const token = observedToken ?? (lookedUp?.type === "ios" ? lookedUp.data : undefined);
    const payload = { token, topic: identity.bundleId, apsEnvironment: identity.apsEnvironment };
    return typeof token === "string" && isRegistration({ ...defaultIosPushPreference, ...payload })
      ? { ...payload, token }
      : "unavailable";
  },
  register: async (environmentId, payload, canDispatch) => {
    const installationId = await loadOrCreateAgentAwarenessDeviceId();
    const refreshed = { ...payload, token: observedToken ?? payload.token };
    const result = await runAtomCommand(
      appAtomRegistry,
      register,
      {
        environmentId,
        input: [installationId, isRegistration(refreshed) ? refreshed : payload, canDispatch],
      },
      commandOptions,
    );
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  },
  unregister: removeDevice,
  report: (id, status) => appAtomRegistry.set(directIosPushStatusAtom(id), status),
});

export const directIosPush = {
  update: registration.update,
  disable: (...args: Parameters<typeof registration.disable>) =>
    Effect.runPromise(registration.disable(...args)),
  confirmRevoked: registration.confirmRevoked,
};

const directIosPushInputsAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const preferences = AsyncResult.getOrElse(get(mobilePreferencesAtom), () => null);
  return new Map(
    [...catalog.entries.keys()].flatMap((id) => {
      const preference = preferences?.iosPushByEnvironment?.[id];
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
  if (supportsPush) {
    void pushIdentity().then((identity) => {
      if (active)
        appAtomRegistry.set(
          directIosPushBuildAvailableAtom,
          AsyncResult.success(Boolean(identity)),
        );
    });
  } else {
    appAtomRegistry.set(directIosPushBuildAvailableAtom, AsyncResult.success(false));
  }
  let previous = appAtomRegistry.get(directIosPushInputsAtom);
  if (AppState.currentState !== "background") refreshDirectIosPush();
  const unsubscribe = appAtomRegistry.subscribe(directIosPushInputsAtom, (inputs) => {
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
    if (state === "active") refreshDirectIosPush();
  });
  return () => {
    active = false;
    unsubscribe();
    tokens?.remove();
    appState.remove();
  };
}

export const pendingIosPushUnregisterMessage = msg(
  "Alerts may still arrive until this device reconnects. To stop them now, revoke this device under Sharing & access on the host.",
);
export const revokeIosPushSessionMessage = msg(
  "Revoke the original device session in Sharing & access on the host. Pairing again does not remove it.",
);

export function stopOutgoingDirectIosPush(accountId: string): Promise<void> {
  if (Platform.OS !== "ios") return Promise.resolve();
  const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const ids = [...entries]
    .filter(([id, entry]) => {
      if (removedWithRelay(entry)) return true;
      const prepared = Option.getOrUndefined(
        appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(id)),
      );
      const auth = prepared?.httpAuthorization;
      return auth?._tag === "Dpop" && auth.relayAccountId === accountId;
    })
    .map(([id]) => id);
  return stopDirectIosPushForDisconnect(ids, {
    discardCredentials: true,
    usePreparedAuthorization: true,
    outgoingAccountId: accountId,
  });
}

export async function stopDirectIosPushForDisconnect(
  environmentIds: Iterable<EnvironmentId>,
  options: {
    readonly discardCredentials?: boolean;
    readonly usePreparedAuthorization?: boolean;
    readonly outgoingAccountId?: string;
    readonly skipHostRequest?: boolean;
  } = {},
): Promise<void> {
  if (Platform.OS !== "ios") return;
  const results = await Effect.runPromise(
    registration.disableMany(
      [...environmentIds].map((id) => {
        reconcileIosAgentNotifications({ environmentId: id });
        const environment = appAtomRegistry.get(environmentPresentations.presentationAtom(id));
        const prepared = options.usePreparedAuthorization
          ? Option.getOrUndefined(
              appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(id)),
            )
          : undefined;
        const auth = prepared?.httpAuthorization;
        const pinned =
          prepared &&
          (options.outgoingAccountId === undefined ||
            (auth?._tag === "Dpop" && auth.relayAccountId === options.outgoingAccountId))
            ? prepared
            : undefined;
        const remove = pinned
          ? (canDispatch: () => boolean) => removeDevice(id, canDispatch, pinned)
          : options.skipHostRequest || options.usePreparedAuthorization
            ? null
            : undefined;
        return [
          id,
          {
            discardCredentials: options.discardCredentials ?? false,
            ...(remove === undefined ? {} : { remove }),
            label: environment?.entry.target.label,
          },
        ] as const;
      }),
    ),
  );
  if (!options.skipHostRequest) {
    if (results.some((result) => Exit.isSuccess(result) && result.value === "revoke-needed")) {
      Dialog.alert(m(msg("Alert removal pending")), m(revokeIosPushSessionMessage));
    } else if (
      results.some((result) => Exit.isSuccess(result) && result.value === "pending-unregister")
    ) {
      Dialog.alert(m(msg("Alert removal pending")), m(pendingIosPushUnregisterMessage));
    }
  }
  const failed = results.find(Exit.isFailure);
  if (failed) throw Cause.squash(failed.cause);
}
