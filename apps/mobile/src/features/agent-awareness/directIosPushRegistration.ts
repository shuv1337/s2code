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
  readonly skipHostRequest?: boolean;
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
  ) => Promise<{ readonly sessionExpiresAt?: string } | "rejected">;
  readonly unregister: (
    id: EnvironmentId,
    usePreparedAuthorization: boolean,
  ) => Promise<"removed" | "forbidden">;
  readonly syncRelay: (requiredExclusion?: {
    readonly id: EnvironmentId;
    readonly nativeToken: string;
  }) => Promise<void>;
  readonly now: () => number;
  readonly report: (id: EnvironmentId, status: DirectIosPushStatus) => void;
}

export function excludesRelayAlerts(preference: IosPushPreference | undefined): boolean {
  if (!preference) return false;
  if (preference.state !== "enabled") return preference.relayExcluded !== false;
  return preference.registration !== "new" && preference.registration !== "rejected";
}

export function relayAlertExclusionExpiry(preference: IosPushPreference): string | undefined {
  return excludesRelayAlerts(preference)
    ? (preference.handoffExpiresAt ?? preference.sessionExpiresAt)
    : undefined;
}

const HANDOFF_MS = 5 * 60_000;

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
        if (!options.skipHostRequest && deps.connection(id) !== "offline") {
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
    extend = true,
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
      const expiry = relayAlertExclusionExpiry(prepared);
      const now = deps.now();
      const needsHandoff =
        prepared.registration === "new" ||
        (prepared.registration !== "rejected" && (!expiry || Date.parse(expiry) <= now));
      if (needsHandoff) {
        prepared = await deps.save(id, (current) =>
          optOuts.get(id) === optOut &&
          current?.state === "enabled" &&
          current.registration !== "rejected"
            ? {
                ...current,
                ...(current.registration === "new" ? { registration: "handoff" as const } : {}),
                handoffExpiresAt: new Date(now + HANDOFF_MS).toISOString(),
              }
            : current,
        );
      }
      if (prepared?.state !== "enabled") return savedStatus(prepared);
      const relayExpiry = relayAlertExclusionExpiry(prepared);
      if (prepared.handoffExpiresAt || prepared.registration === "attempting") {
        const existing = relayHandoffs.get(id);
        if (existing && existing.optOut === optOut) {
          await existing.run;
        } else {
          const run = deps.syncRelay({ id, nativeToken: native.token }).finally(() => {
            if (relayHandoffs.get(id)?.run === run) relayHandoffs.delete(id);
          });
          relayHandoffs.set(id, { optOut, run });
          await run;
        }
      }

      let retry = false;
      const status = await onHost(id, async () => {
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
        if (
          relayAlertExclusionExpiry(current) !== relayExpiry ||
          !relayExpiry ||
          Date.parse(relayExpiry) <= deps.now()
        )
          return "waiting";
        const answer = await deps.register(id, {
          ...native,
          triggers: current.triggers,
          preview: current.preview,
          deliveryExpiresAt: relayExpiry,
        });
        if (answer === "rejected" && !firstPut) return "rejected";
        const sessionExpiresAt =
          answer === "rejected"
            ? undefined
            : (answer.sessionExpiresAt ?? current.handoffExpiresAt ?? current.sessionExpiresAt);
        retry = answer !== "rejected" && sessionExpiresAt !== relayExpiry;
        const registration =
          answer === "rejected" ? "rejected" : retry ? "attempting" : "registered";
        if (
          current.registration !== registration ||
          current.handoffExpiresAt ||
          current.sessionExpiresAt !== sessionExpiresAt
        ) {
          await deps.save(id, (latest) => {
            if (latest?.state === "enabled")
              return {
                state: "enabled",
                triggers: latest.triggers,
                preview: latest.preview,
                registration,
                ...(sessionExpiresAt === undefined ? {} : { sessionExpiresAt }),
              };
            return latest;
          });
          if (registration === "rejected") syncRelayInBackground();
        }
        return registration === "attempting" ? "waiting" : registration;
      });
      return retry && extend ? await register(id, preference, false) : status;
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
        if (
          current.state === "enabled" &&
          (current.registration === "handoff" || !excludesRelayAlerts(current))
        )
          return undefined;
        const label =
          options.label ?? (current.state === "pending-unregister" ? current.label : undefined);
        return {
          state: "pending-unregister",
          relayExcluded: excludesRelayAlerts(current),
          ...(current.sessionExpiresAt === undefined
            ? {}
            : { sessionExpiresAt: current.sessionExpiresAt }),
          ...(current.handoffExpiresAt === undefined
            ? {}
            : { handoffExpiresAt: current.handoffExpiresAt }),
          ...(label === undefined ? {} : { label }),
        };
      });
      report(id, savedStatus(saved));
      if (saved?.state !== "pending-unregister") {
        if (existing.state === "enabled" && existing.registration === "handoff")
          syncRelayInBackground();
        return savedStatus(saved);
      }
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
