import type { EnvironmentId } from "@t3tools/contracts";
import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import * as Effect from "effect/Effect";
import type { IosPushPreference } from "../../persistence/mobile-preferences";

export const defaultIosPushPreference = {
  state: "enabled",
  registration: "new",
  triggers: { approval: true, input: true, completion: true, failure: true },
  preview: "generic",
} satisfies IosPushPreference;

export type DirectIosPushStatus =
  | "off"
  | "waiting"
  | "registered"
  | "rejected"
  | "permission"
  | "unavailable"
  | "pending-unregister"
  | "revoke-needed";

type Change = (current: IosPushPreference | undefined) => IosPushPreference | undefined;
type Remove = (canDispatch: () => boolean) => Promise<number>;
interface DisableOptions {
  readonly discardCredentials?: boolean;
  readonly remove?: Remove | null;
  readonly label?: string | undefined;
}

interface Dependencies {
  readonly load: (id: EnvironmentId) => Promise<IosPushPreference | undefined>;
  readonly save: (id: EnvironmentId, change: Change) => Promise<IosPushPreference | undefined>;
  readonly connection: (id: EnvironmentId) => "ready" | "offline" | "unsupported";
  readonly readNativeRegistration: () => Promise<
    Pick<IosPushRegistration, "token" | "topic" | "apsEnvironment"> | "permission" | "unavailable"
  >;
  readonly register: (
    id: EnvironmentId,
    payload: IosPushRegistration,
    begin: () => boolean,
  ) => Promise<number>;
  readonly unregister: (id: EnvironmentId, canDispatch: () => boolean) => Promise<number>;
  readonly report: (id: EnvironmentId, status: DirectIosPushStatus) => void;
}

export function createDirectIosPushRegistration(deps: Dependencies) {
  const generations = new Map<EnvironmentId, symbol>();
  const puts = new Map<EnvironmentId, Promise<void>>();
  const syncs = new Map<EnvironmentId, { generation: symbol | undefined; job: Promise<void> }>();
  const nextGeneration = (id: EnvironmentId) => {
    const generation = Symbol();
    generations.set(id, generation);
    return generation;
  };
  const isCurrent = (id: EnvironmentId, generation: symbol | undefined) =>
    generations.get(id) === generation;
  const save = (id: EnvironmentId, generation: symbol | undefined, change: Change) =>
    deps.save(id, (current) => (isCurrent(id, generation) ? change(current) : current));
  const report = (
    id: EnvironmentId,
    generation: symbol | undefined,
    status: DirectIosPushStatus,
  ) => {
    if (isCurrent(id, generation)) deps.report(id, status);
  };

  const remove = Effect.fn("DirectIosPushRegistration.remove")(function* (
    id: EnvironmentId,
    generation: symbol | undefined,
    options: DisableOptions,
  ) {
    const request =
      options.remove === undefined
        ? (canDispatch: () => boolean) =>
            deps.connection(id) === "offline"
              ? Promise.resolve(0)
              : deps.unregister(id, canDispatch)
        : options.remove;
    const canDispatch = () => isCurrent(id, generation);
    const finish = async (next: "off" | "pending-unregister" | "revoke-needed") => {
      const saved = await save(id, generation, (current) => {
        if (
          current?.state === "pending-unregister" ||
          (current?.state === "revoke-needed" && next === "off")
        ) {
          return next === "off" ? undefined : { ...current, state: next };
        }
        return current;
      });
      if (saved === undefined && canDispatch()) {
        nextGeneration(id);
        deps.report(id, "off");
      } else if (saved?.state !== "enabled") {
        report(id, generation, saved?.state ?? "off");
      }
      return saved?.state === "revoke-needed" ? "revoke-needed" : next;
    };
    const attempt = async () => {
      if (!request || !isCurrent(id, generation)) return 0;
      const put = puts.get(id);
      let status = await request(canDispatch).catch(() => 0);
      // A DELETE that raced a dispatched PUT cannot confirm removal until after that PUT settles.
      if (put) {
        await put;
        if (!canDispatch()) return 0;
        status = await request(canDispatch).catch(() => 0);
      }
      if (status === 204) await finish("off");
      return status;
    };
    const result = yield* Effect.promise(attempt).pipe(Effect.timeoutOption("10 seconds"));
    const status = result.valueOrUndefined;
    if (status === 204) return "off";
    return yield* Effect.promise(() =>
      finish(status === 403 || options.discardCredentials ? "revoke-needed" : "pending-unregister"),
    );
  });

  const reconcile = async (
    id: EnvironmentId,
    generation: symbol | undefined,
    preference: IosPushPreference | undefined,
  ): Promise<void> => {
    if (!isCurrent(id, generation)) return;
    if (preference?.state === "pending-unregister") {
      await Effect.runPromise(remove(id, generation, {}));
      return;
    }
    if (preference?.state !== "enabled") return report(id, generation, preference?.state ?? "off");
    if (preference.registration === "rejected") return report(id, generation, "rejected");
    const connection = deps.connection(id);
    if (connection !== "ready") {
      return report(id, generation, connection === "offline" ? "waiting" : "unavailable");
    }
    const native = await deps.readNativeRegistration().catch(() => "unavailable" as const);
    if (typeof native === "string") return report(id, generation, native);
    const payload = { ...native, triggers: preference.triggers, preview: preference.preview };
    await puts.get(id);
    const canDispatch = () => isCurrent(id, generation) && deps.connection(id) === "ready";
    if (!canDispatch()) return;
    const put = Promise.withResolvers<void>();
    const status = await deps
      .register(id, payload, () => {
        if (!canDispatch()) return false;
        puts.set(id, put.promise);
        return true;
      })
      .catch(() => 0);
    if (puts.get(id) === put.promise) puts.delete(id);
    put.resolve();
    const registration =
      status === 204
        ? "registered"
        : [400, 403, 422, 503].includes(status)
          ? "rejected"
          : undefined;
    if (registration && registration !== preference.registration) {
      await save(id, generation, (current) =>
        current?.state === "enabled" ? { ...current, registration } : current,
      );
    }
    report(id, generation, registration ?? "waiting");
  };

  const startSync = (
    id: EnvironmentId,
    generation: symbol | undefined,
    preference: ReturnType<Dependencies["load"]>,
  ) => {
    const job = preference
      .then((saved) => reconcile(id, generation, saved))
      .finally(() => {
        if (syncs.get(id)?.job === job) syncs.delete(id);
      });
    syncs.set(id, { generation, job });
    return job;
  };
  const sync = (id: EnvironmentId, again = false): Promise<void> => {
    const generation = generations.get(id);
    const existing = syncs.get(id);
    if (existing && existing.generation === generation) {
      return again
        ? existing.job.then(() => (isCurrent(id, generation) ? sync(id) : undefined))
        : existing.job;
    }
    return startSync(id, generation, deps.load(id));
  };
  const disable = Effect.fn("DirectIosPushRegistration.disable")(function* (
    id: EnvironmentId,
    options: DisableOptions = {},
  ) {
    const generation = nextGeneration(id);
    const saved = yield* Effect.promise(() =>
      deps.save(id, (latest) => {
        if (!latest || latest.state === "revoke-needed") return latest;
        const label =
          options.label ?? (latest.state === "pending-unregister" ? latest.label : undefined);
        return { state: "pending-unregister", ...(label === undefined ? {} : { label }) };
      }),
    );
    if (saved?.state !== "pending-unregister") return saved?.state ?? "off";
    report(id, generation, saved.state);
    return yield* remove(id, generation, options);
  });

  return {
    sync,
    update: (id: EnvironmentId, change: Change) =>
      startSync(id, nextGeneration(id), deps.save(id, change)),
    disable,
    disableMany: (targets: Iterable<readonly [EnvironmentId, DisableOptions]>) =>
      Effect.forEach(targets, ([id, options]) => Effect.exit(disable(id, options)), {
        concurrency: "unbounded",
      }),
    async confirmRevoked(id: EnvironmentId) {
      const generation = nextGeneration(id);
      const saved = await save(id, generation, (current) =>
        current?.state === "revoke-needed" ? undefined : current,
      );
      if (!saved) report(id, generation, "off");
    },
  };
}
