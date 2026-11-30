import { AuthOrchestrationReadScope, type EnvironmentId } from "@t3tools/contracts";
import { IosPushRegistration, IosPushTopic } from "@t3tools/contracts/iosPush";
import {
  registerIosPushDevice,
  removeIosPushDevice as unregisterIosPushDevice,
} from "@t3tools/client-runtime/state/ios-push";
import { createEnvironmentCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Notifications from "expo-notifications";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { AppState, Platform } from "react-native";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import { loadOrCreateAgentAwarenessDeviceId, loadPreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import { supportsAgentAwarenessPush } from "./capabilities";
import {
  createDirectIosPushRegistration,
  defaultIosPushPreference,
  type DirectIosPushStatus,
} from "./directIosPushRegistration";
import { resolveIosPushIdentity } from "./iosPushIdentity";
import { syncRelayIosAlertRouting } from "./remoteRegistration";
import { reconcileIosAgentNotifications } from "./notificationBadge";

const register = createEnvironmentCommand(connectionAtomRuntime, {
  label: "iosPush.register",
  execute: (input: { installationId: string; payload: IosPushRegistration }) =>
    registerIosPushDevice(input.installationId, input.payload),
});
const unregister = createEnvironmentCommand(connectionAtomRuntime, {
  label: "iosPush.unregister",
  execute: (input: { installationId: string; usePreparedAuthorization: boolean }) =>
    unregisterIosPushDevice(input.installationId, input.usePreparedAuthorization),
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

export const directIosPush = createDirectIosPushRegistration({
  load: async (id) => (await loadPreferences()).iosPushByEnvironment?.[id],
  save: async (id, change) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      saveMobilePreferences,
      {
        transform: (current) => {
          const next = { ...current.iosPushByEnvironment };
          const preference = change(next[id]);
          if (preference) next[id] = preference;
          else delete next[id];
          return { iosPushByEnvironment: next };
        },
      },
      commandOptions,
    );
    if (result._tag === "Failure") throw Cause.squash(result.cause);
    return result.value.iosPushByEnvironment?.[id];
  },
  connection: (id) => {
    const environment = appAtomRegistry.get(environmentPresentations.presentationAtom(id));
    if (environment?.connection.phase !== "connected") return "offline";
    return environment.serverConfig?.environment.capabilities.iosPushV1 === true
      ? "ready"
      : "unsupported";
  },
  readNativeRegistration: async () => {
    if (!supportsAgentAwarenessPush()) return "unavailable";
    const identity = await pushIdentity();
    if (!identity) return "unavailable";
    if (!(await Notifications.getPermissionsAsync()).granted) {
      return "permission";
    }
    // APNs may not call back when unreachable. Keep opt-out from waiting behind token lookup.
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
    if (typeof token !== "string" || !isRegistration({ ...defaultIosPushPreference, ...payload })) {
      return "unavailable";
    }
    return { ...payload, token };
  },
  register: async (environmentId, payload) => {
    const installationId = await loadOrCreateAgentAwarenessDeviceId();
    const refreshed = { ...payload, token: observedToken ?? payload.token };
    const result = await runAtomCommand(
      appAtomRegistry,
      register,
      {
        environmentId,
        input: { installationId, payload: isRegistration(refreshed) ? refreshed : payload },
      },
      commandOptions,
    );
    if (result._tag === "Failure") throw Cause.squash(result.cause);
    const { status, sessionExpiresAt } = result.value;
    if (status === 200 && sessionExpiresAt) return { sessionExpiresAt };
    if (status === 204) {
      const expiresAt = appAtomRegistry.get(
        environmentSession.sessionStateValueAtom(environmentId),
      )?.expiresAt;
      return expiresAt ? { sessionExpiresAt: DateTime.formatIso(expiresAt) } : {};
    }
    if ([400, 403, 422, 503].includes(status)) return "rejected";
    throw new Error("The host did not confirm iOS push registration.");
  },
  unregister: async (environmentId, usePreparedAuthorization) => {
    const installationId = await loadOrCreateAgentAwarenessDeviceId();
    const result = await runAtomCommand(
      appAtomRegistry,
      unregister,
      { environmentId, input: { installationId, usePreparedAuthorization } },
      commandOptions,
    );
    if (result._tag === "Failure") throw Cause.squash(result.cause);
    if (result.value === 403) return "forbidden";
    if (result.value !== 204) throw new Error("The host did not confirm iOS push removal.");
    reconcileIosAgentNotifications({ environmentId, transport: "direct" });
    return "removed";
  },
  syncRelay: syncRelayIosAlertRouting,
  now: Date.now,
  report: (id, status) => appAtomRegistry.set(directIosPushStatusAtom(id), status),
});

const directIosPushInputsAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const preferences = AsyncResult.getOrElse(get(mobilePreferencesAtom), () => null);
  return new Map(
    [...catalog.entries.keys()].flatMap((id) => {
      const preference = preferences?.iosPushByEnvironment?.[id];
      if (!preference) return [];
      const environment = get(environmentPresentations.presentationAtom(id));
      const ready = environment?.connection.phase === "connected";
      return [
        [
          id,
          {
            ready,
            capability: environment?.serverConfig?.environment.capabilities.iosPushV1,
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

function syncInBackground(id: EnvironmentId): void {
  void directIosPush
    .sync(id)
    .catch(() => appAtomRegistry.set(directIosPushStatusAtom(id), "waiting"));
}

export function refreshDirectIosPush(): void {
  if (Platform.OS !== "ios") return;
  for (const id of appAtomRegistry.get(directIosPushInputsAtom).keys()) syncInBackground(id);
}

export function installDirectIosPush(): () => void {
  if (Platform.OS !== "ios") {
    appAtomRegistry.set(directIosPushBuildAvailableAtom, AsyncResult.success(false));
    return () => {};
  }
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
  const unsubscribe = appAtomRegistry.subscribe(
    directIosPushInputsAtom,
    (inputs) => {
      for (const [id, next] of inputs) {
        const before = previous.get(id);
        if (!next.ready) continue;
        if (
          !before?.ready ||
          next.capability !== before.capability ||
          next.session !== before.session ||
          (next.canRead && !before.canRead)
        ) {
          syncInBackground(id);
        }
      }
      previous = inputs;
    },
    { immediate: true },
  );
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
        refreshDirectIosPush();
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

export async function stopDirectIosPushForDisconnect(
  environmentIds: Iterable<EnvironmentId>,
  options: {
    readonly discardCredentials?: boolean;
    readonly usePreparedAuthorization?: boolean;
    readonly skipHostRequest?: boolean;
  } = {},
): Promise<void> {
  if (Platform.OS !== "ios") return;
  const results = await Promise.allSettled(
    [...environmentIds].map((id) => {
      reconcileIosAgentNotifications({ environmentId: id });
      const environment = appAtomRegistry.get(environmentPresentations.presentationAtom(id));
      return directIosPush.disable(id, { ...options, label: environment?.entry.target.label });
    }),
  );
  if (!options.skipHostRequest) {
    if (
      results.some((result) => result.status === "fulfilled" && result.value === "revoke-needed")
    ) {
      Dialog.alert(m(msg("Alert removal pending")), m(revokeIosPushSessionMessage));
    } else if (
      results.some(
        (result) => result.status === "fulfilled" && result.value === "pending-unregister",
      )
    ) {
      Dialog.alert(m(msg("Alert removal pending")), m(pendingIosPushUnregisterMessage));
    }
  }
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}
