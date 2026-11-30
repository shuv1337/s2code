import type { EnvironmentId } from "@t3tools/contracts";
import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import type { IosPushPreference } from "../../persistence/mobile-preferences";

type EnabledPreference = Extract<IosPushPreference, { state: "enabled" }>;
type RemovalPreference = Exclude<IosPushPreference, EnabledPreference>;

export const defaultIosPushPreference: EnabledPreference = {
  state: "enabled",
  registration: "new",
  triggers: { approval: true, input: true, completion: true, failure: true },
  preview: "generic",
};

export type DirectIosPushStatus =
  | "off"
  | "waiting"
  | "registered"
  | "permission"
  | "unavailable"
  | "rejected"
  | RemovalPreference["state"];

type NativeRegistration =
  | Pick<IosPushRegistration, "token" | "topic" | "apsEnvironment">
  | "permission"
  | "unavailable";

interface DisableOptions {
  readonly discardCredentials?: boolean;
  readonly usePreparedAuthorization?: boolean;
  readonly label?: string | undefined;
}

interface RegistrationDependencies {
  readonly load: (id: EnvironmentId) => Promise<IosPushPreference | undefined>;
  readonly save: (
    id: EnvironmentId,
    change: (current: IosPushPreference | undefined) => IosPushPreference | undefined,
  ) => Promise<IosPushPreference | undefined>;
  readonly readNativeRegistration: () => Promise<NativeRegistration>;
  readonly connection: (id: EnvironmentId) => "ready" | "offline" | "unsupported";
  readonly register: (
    id: EnvironmentId,
    payload: IosPushRegistration,
  ) => Promise<"accepted" | "rejected">;
  readonly unregister: (
    id: EnvironmentId,
    usePreparedAuthorization: boolean,
  ) => Promise<"removed" | "forbidden">;
  readonly syncRelay: (nativeToken?: string) => Promise<void>;
  readonly report: (id: EnvironmentId, status: DirectIosPushStatus) => void;
}

export function excludesRelayAlerts(preference: IosPushPreference | undefined): boolean {
  if (!preference) return false;
  if (preference.state !== "enabled") return preference.relayExcluded !== false;
  return preference.registration !== "new" && preference.registration !== "rejected";
}

function savedStatus(preference: IosPushPreference | undefined): DirectIosPushStatus {
  if (!preference) return "off";
  if (preference.state !== "enabled") return preference.state;
  return preference.registration === "rejected" ? "rejected" : "waiting";
}

export function createDirectIosPushRegistration(deps: RegistrationDependencies) {
  const hostJobs = new Map<EnvironmentId, Promise<DirectIosPushStatus>>();
  const backgroundSyncs = new Map<EnvironmentId, Promise<DirectIosPushStatus>>();
  const resync = new Set<EnvironmentId>();
  const optOuts = new Map<EnvironmentId, symbol>();
  const relayHandoffs = new Map<
    EnvironmentId,
    { optOut: symbol | undefined; run: Promise<void> }
  >();

  // Only host mutations share a lane. Native token lookup and relay handoff must never hold up DELETE.
  const onHost = (id: EnvironmentId, work: () => Promise<DirectIosPushStatus>) => {
    const job = (hostJobs.get(id) ?? Promise.resolve()).then(work, work).finally(() => {
      if (hostJobs.get(id) === job) hostJobs.delete(id);
    });
    hostJobs.set(id, job);
    return job;
  };
  const report = (id: EnvironmentId, status: DirectIosPushStatus) => {
    deps.report(id, status);
    return status;
  };
  const syncRelayInBackground = () => {
    void deps.syncRelay().catch(() => {});
  };
  const clearRemoval = async (id: EnvironmentId, removal: RemovalPreference) => {
    await deps.save(id, (current) => (current?.state === removal.state ? undefined : current));
    if (excludesRelayAlerts(removal)) syncRelayInBackground();
    return "off" as const;
  };

  const remove = (id: EnvironmentId, options: DisableOptions = {}) =>
    onHost(id, async () => {
      const current = await deps.load(id);
      if (current?.state !== "pending-unregister") return savedStatus(current);
      let forbidden = false;
      try {
        if (deps.connection(id) !== "offline") {
          const result = await deps.unregister(id, options.usePreparedAuthorization === true);
          if (result === "removed") return await clearRemoval(id, current);
          forbidden = true;
        }
      } catch {
        // Keep the marker when connectivity or saving the successful deletion failed.
      }
      if (!forbidden && !options.discardCredentials) return current.state;
      await deps.save(id, (preference) =>
        preference?.state === "pending-unregister"
          ? { ...preference, state: "revoke-needed" }
          : preference,
      );
      return "revoke-needed";
    });

  const register = async (
    id: EnvironmentId,
    preference: EnabledPreference,
  ): Promise<DirectIosPushStatus> => {
    if (preference.registration === "rejected") return "rejected";
    const connection = deps.connection(id);
    if (connection === "offline") return "waiting";
    if (connection === "unsupported") return "unavailable";

    const optOut = optOuts.get(id);
    try {
      const native = await deps.readNativeRegistration();
      if (typeof native === "string") return native;
      let prepared = await deps.load(id);
      if (optOuts.get(id) !== optOut || prepared?.state !== "enabled") return savedStatus(prepared);
      if (prepared.registration === "new") {
        prepared = await deps.save(id, (current) =>
          optOuts.get(id) === optOut &&
          current?.state === "enabled" &&
          current.registration === "new"
            ? { ...current, registration: "handoff" }
            : current,
        );
      }
      if (prepared?.state === "enabled" && prepared.registration === "handoff") {
        const existing = relayHandoffs.get(id);
        if (existing && existing.optOut === optOut) {
          await existing.run;
        } else {
          const run = deps.syncRelay(native.token).finally(() => {
            if (relayHandoffs.get(id)?.run === run) relayHandoffs.delete(id);
          });
          relayHandoffs.set(id, { optOut, run });
          await run;
        }
      }

      return await onHost(id, async () => {
        let current = await deps.load(id);
        if (
          current?.state !== "enabled" ||
          optOuts.get(id) !== optOut ||
          current.registration === "new" ||
          current.registration === "rejected"
        )
          return savedStatus(current);
        const firstPut = current.registration === "handoff";
        if (firstPut) {
          // A timeout or restart after this write may leave a real registration on the host.
          current = await deps.save(id, (latest) =>
            latest?.state === "enabled" && latest.registration === "handoff"
              ? { ...latest, registration: "attempting" }
              : latest,
          );
          if (current?.state !== "enabled") return savedStatus(current);
        }
        const answer = await deps.register(id, {
          ...native,
          triggers: current.triggers,
          preview: current.preview,
        });
        if (answer === "rejected" && !firstPut) return "rejected";
        const registration = answer === "accepted" ? "registered" : "rejected";
        if (current.registration !== registration) {
          await deps.save(id, (latest) =>
            latest?.state === "enabled" ? { ...latest, registration } : latest,
          );
        }
        if (registration === "rejected") syncRelayInBackground();
        return registration;
      });
    } catch {
      return "waiting";
    }
  };

  const reconcile = async (id: EnvironmentId, preference: IosPushPreference | undefined) =>
    report(
      id,
      preference?.state === "enabled"
        ? await register(id, preference)
        : preference?.state === "pending-unregister"
          ? await remove(id)
          : savedStatus(preference),
    );

  return {
    sync(id: EnvironmentId) {
      const existing = backgroundSyncs.get(id);
      if (existing) {
        resync.add(id);
        return existing;
      }
      const job = (async () => {
        let status: DirectIosPushStatus;
        do {
          status = await reconcile(id, await deps.load(id));
        } while (resync.delete(id));
        return status;
      })().finally(() => {
        resync.delete(id);
        backgroundSyncs.delete(id);
      });
      backgroundSyncs.set(id, job);
      return job;
    },
    async update(
      id: EnvironmentId,
      change: (current: IosPushPreference | undefined) => IosPushPreference | undefined,
    ) {
      return reconcile(id, await deps.save(id, change));
    },
    async disable(id: EnvironmentId, options: DisableOptions = {}) {
      optOuts.set(id, Symbol());
      const existing = await deps.load(id);
      if (!existing || existing.state === "revoke-needed") return report(id, savedStatus(existing));
      const saved = await deps.save(id, (current) => {
        if (!current || current.state === "revoke-needed") return current;
        if (current.state === "enabled" && !excludesRelayAlerts(current)) return undefined;
        const label =
          options.label ?? (current.state === "pending-unregister" ? current.label : undefined);
        return {
          state: "pending-unregister",
          relayExcluded: excludesRelayAlerts(current),
          ...(label === undefined ? {} : { label }),
        };
      });
      report(id, savedStatus(saved));
      if (saved?.state !== "pending-unregister") return savedStatus(saved);
      return report(id, await remove(id, options));
    },
    confirmRevoked: (id: EnvironmentId) =>
      onHost(id, async () => {
        const current = await deps.load(id);
        return report(
          id,
          current?.state === "revoke-needed"
            ? await clearRemoval(id, current)
            : savedStatus(current),
        );
      }),
  };
}
