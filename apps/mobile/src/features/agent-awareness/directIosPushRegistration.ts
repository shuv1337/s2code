import type { EnvironmentId } from "@t3tools/contracts";
import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import type { IosPushPreference } from "../../persistence/mobile-preferences";

type EnabledPreference = Extract<IosPushPreference, { state: "enabled" }>;

export const defaultIosPushPreference: EnabledPreference = {
  state: "enabled",
  triggers: { approval: true, input: true, completion: true, failure: true },
  preview: "generic",
};

export type DirectIosPushStatus =
  | "off"
  | "waiting"
  | "registered"
  | "permission"
  | "unavailable"
  | "pending-unregister";

type NativeRegistration =
  | Pick<IosPushRegistration, "token" | "topic" | "apsEnvironment">
  | "permission"
  | "unavailable";

interface RegistrationDependencies {
  readonly load: (id: EnvironmentId) => Promise<IosPushPreference | undefined>;
  readonly save: (
    id: EnvironmentId,
    change: (current: IosPushPreference | undefined) => IosPushPreference | undefined,
  ) => Promise<IosPushPreference | undefined>;
  readonly readNativeRegistration: () => Promise<NativeRegistration>;
  readonly connection: (id: EnvironmentId) => "ready" | "offline" | "unsupported";
  readonly register: (id: EnvironmentId, payload: IosPushRegistration) => Promise<void>;
  readonly unregister: (id: EnvironmentId) => Promise<void>;
  readonly syncRelay: () => Promise<void>;
  readonly report: (id: EnvironmentId, status: DirectIosPushStatus) => void;
}

export function createDirectIosPushRegistration(deps: RegistrationDependencies) {
  const jobs = new Map<EnvironmentId, Promise<DirectIosPushStatus>>();

  const reconcile = async (
    id: EnvironmentId,
    preference: IosPushPreference | undefined,
  ): Promise<DirectIosPushStatus> => {
    if (!preference) return "off";
    if (preference.state === "pending-unregister") {
      try {
        if (deps.connection(id) === "offline") return "pending-unregister";
        await deps.unregister(id);
        await deps.save(id, () => undefined);
      } catch {
        return "pending-unregister";
      }
      // A relay failure can be retried on its own lifecycle; DELETE already succeeded.
      await deps.syncRelay().catch(() => {});
      return "off";
    }
    const connection = deps.connection(id);
    if (connection === "offline") return "waiting";
    if (connection === "unsupported") return "unavailable";
    try {
      const native = await deps.readNativeRegistration();
      if (typeof native === "string") return native;
      await deps.syncRelay();
      await deps.register(id, {
        ...native,
        triggers: preference.triggers,
        preview: preference.preview,
      });
      return "registered";
    } catch {
      return "waiting";
    }
  };

  const run = (
    id: EnvironmentId,
    read: () => Promise<IosPushPreference | undefined>,
  ): Promise<DirectIosPushStatus> => {
    const job = (jobs.get(id) ?? Promise.resolve())
      .catch(() => {})
      .then(read)
      .then((preference) => reconcile(id, preference))
      .then((status) => {
        deps.report(id, status);
        return status;
      })
      .finally(() => {
        if (jobs.get(id) === job) jobs.delete(id);
      });
    jobs.set(id, job);
    return job;
  };

  return {
    sync: (id: EnvironmentId) => run(id, () => deps.load(id)),
    update: (
      id: EnvironmentId,
      change: (current: IosPushPreference | undefined) => IosPushPreference | undefined,
    ) => run(id, () => deps.save(id, change)),
    disable: (id: EnvironmentId) =>
      run(id, async () => {
        const current = await deps.load(id);
        if (!current || current.state === "pending-unregister") return current;
        return deps.save(id, () => ({ state: "pending-unregister" }));
      }),
  };
}
