import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import type {
  IosPushOwner,
  IosPushPreference,
  IosPushPreferenceChange,
} from "../../persistence/ios-push-preferences";
import { sameIosPushOwner, tentativeIosPushOwners } from "./directIosPushOwner";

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

// The host can still apply a PUT the phone abandoned at its timeout.
const UNCERTAIN_PUT_GRACE_MS = 30_000;

type Change = IosPushPreferenceChange;
type EnabledIosPushPreference = Extract<IosPushPreference, { readonly state: "enabled" }>;
type Remove = (
  installationId: string,
  canDispatch: () => boolean,
  owners: readonly IosPushOwner[],
) => Promise<number>;
interface DisableOptions {
  readonly discardCredentials?: boolean;
  readonly remove?: Remove | null;
  readonly label?: string | undefined;
  readonly known?: IosPushPreference;
  readonly timeoutMs?: number;
}

interface Dependencies {
  readonly load: (id: EnvironmentId) => Promise<IosPushPreference | undefined>;
  readonly save: (id: EnvironmentId, change: Change) => Promise<IosPushPreference | undefined>;
  readonly connection: (id: EnvironmentId) => "ready" | "offline" | "unsupported";
  readonly readNativeRegistration: () => Promise<
    Pick<IosPushRegistration, "token" | "topic" | "apsEnvironment"> | "permission" | "unavailable"
  >;
  readonly loadOrCreateInstallationId: () => Promise<string>;
  readonly register: (
    id: EnvironmentId,
    installationId: string,
    payload: IosPushRegistration,
    begin: () => boolean,
    prepare: (owner: IosPushOwner) => Promise<boolean>,
  ) => Promise<number | { readonly status: number; readonly owner: IosPushOwner }>;
  readonly unregister: (
    id: EnvironmentId,
    installationId: string,
    canDispatch: () => boolean,
    owners: readonly IosPushOwner[],
  ) => Promise<number>;
  readonly report: (id: EnvironmentId, status: DirectIosPushStatus) => void;
  readonly recover: (id: EnvironmentId, notice: IosPushPreference | undefined) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

function withoutOwners(
  preference: EnabledIosPushPreference,
  removed: readonly IosPushOwner[],
): EnabledIosPushPreference {
  const keep = (owner: IosPushOwner) => !removed.some((other) => sameIosPushOwner(other, owner));
  const { owners, tentativeOwners, ...rest } = preference;
  const tentative = tentativeOwners?.filter(keep) ?? [];
  return {
    ...rest,
    ...(owners && { owners: owners.filter(keep) }),
    ...(tentative.length > 0 && { tentativeOwners: tentative }),
  };
}

export const readNativeIosPushRegistration = (read: Dependencies["readNativeRegistration"]) =>
  Effect.promise(() => read().catch(() => "unavailable" as const)).pipe(
    Effect.timeoutOption("10 seconds"),
    Effect.map((result) => result.valueOrUndefined ?? "unavailable"),
  );

type RemovalStatus = DirectIosPushStatus | "read-failed";
export const canDiscardIosPushCredentials = (results: readonly Exit.Exit<RemovalStatus>[]) =>
  results.every((result) => result._tag === "Success" && result.value !== "read-failed");
export const removeAfterIosPushCleanup = <A>(ready: Promise<boolean>, remove: () => A) =>
  ready.then((canRemove) => (canRemove ? remove() : undefined));

export function createDirectIosPushRegistration(deps: Dependencies) {
  const generations = new Map<EnvironmentId, symbol>();
  const puts = new Map<EnvironmentId, Promise<void>>();
  const abandonedPuts = new Map<EnvironmentId, Promise<void>>();
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const syncs = new Map<EnvironmentId, { generation: symbol | undefined; job: Promise<void> }>();
  const removals = new Map<
    EnvironmentId,
    { readonly generation: symbol | undefined; readonly job: Promise<RemovalStatus> }
  >();
  const pendingDeletes = new Map<EnvironmentId, Promise<unknown>>();
  const forgetting = new Map<EnvironmentId, readonly IosPushOwner[]>();
  const superseded = new Map<EnvironmentId, PromiseWithResolvers<void>>();
  const recoveries = new Map<EnvironmentId, IosPushPreference>();
  const nextGeneration = (id: EnvironmentId) => {
    superseded.get(id)?.resolve();
    superseded.delete(id);
    const generation = Symbol();
    generations.set(id, generation);
    return generation;
  };
  const whenSuperseded = (id: EnvironmentId) => {
    const existing = superseded.get(id);
    if (existing) return existing.promise;
    const next = Promise.withResolvers<void>();
    superseded.set(id, next);
    return next.promise;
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
  const recover = (id: EnvironmentId, notice: IosPushPreference | undefined) => {
    if (notice) recoveries.set(id, notice);
    else recoveries.delete(id);
    deps.recover(id, notice);
  };
  const deleteAfterPuts = async (
    id: EnvironmentId,
    canDispatch: () => boolean,
    request: () => Promise<number>,
  ) => {
    const raced = puts.has(id) || abandonedPuts.has(id);
    let status = canDispatch() ? await request() : 0;
    // A DELETE that raced a dispatched or abandoned PUT cannot confirm removal until it settles.
    // A superseded removal sends nothing more, so it stops waiting rather than delay the next PUT.
    if (raced && canDispatch()) {
      const settled = Promise.resolve(puts.get(id)).then(() => abandonedPuts.get(id));
      await Promise.race([settled, whenSuperseded(id)]);
      if (canDispatch()) status = await request();
    }
    return status;
  };

  const remove = Effect.fn("DirectIosPushRegistration.remove")(function* (
    id: EnvironmentId,
    generation: symbol | undefined,
    options: DisableOptions,
  ) {
    const canDispatch = () => isCurrent(id, generation);
    let prior: IosPushPreference | null | undefined = options.known ?? null;
    const marker = (state: "pending-unregister" | "revoke-needed", preference = prior) => {
      const label = options.label ?? preference?.label;
      return {
        state,
        ...(label === undefined ? {} : { label }),
        ...(preference?.owners === undefined ? {} : { owners: preference.owners }),
        ...(preference?.installationId === undefined
          ? {}
          : { installationId: preference.installationId }),
      } satisfies IosPushPreference;
    };
    const showRecovery = () => {
      if (!prior) return prior === null ? ("read-failed" as const) : ("off" as const);
      if (canDispatch()) {
        recover(id, marker("revoke-needed"));
        deps.report(id, "revoke-needed");
      }
      return "revoke-needed" as const;
    };
    const attempt = async (owners: readonly IosPushOwner[]) => {
      if (owners.length === 0) return "off";
      const installationId = prior?.installationId;
      if (!installationId) return "revoke-needed";
      const remove =
        options.remove === undefined
          ? deps.connection(id) === "offline"
            ? null
            : deps.unregister.bind(undefined, id)
          : options.remove;
      if (!remove || !canDispatch())
        return options.discardCredentials ? "revoke-needed" : "pending-unregister";
      const status = await deleteAfterPuts(id, canDispatch, () =>
        remove(installationId, canDispatch, owners).catch(() => 0),
      );
      return status === 204 || status === 404
        ? "off"
        : status === 403 || options.discardCredentials
          ? "revoke-needed"
          : "pending-unregister";
    };
    const deleted = Promise.withResolvers<void>();
    const work = async (): Promise<RemovalStatus> => {
      try {
        if (prior === null) {
          const loaded = await deps.load(id);
          // A read that outlived the timeout was abandoned; the caller already kept the environment.
          if (!canDispatch()) return "read-failed";
          prior = loaded;
        }
        if (prior?.state === "revoke-needed") return "revoke-needed";
        // Mark removal only once it can start, so a failed read leaves nothing pending behind.
        report(id, generation, "pending-unregister");
        // Start the DELETE and the intent write independently. A failed commit must not prevent cleanup.
        const intent = save(id, generation, (current) =>
          !current || current.state !== "enabled" ? current : marker("pending-unregister", current),
        ).catch(() => undefined);
        const next = await attempt(prior?.owners ?? []);
        deleted.resolve();
        await intent;
        await save(id, generation, (current) =>
          next === "off" ? undefined : marker(next, current ?? prior),
        );
        if (canDispatch()) {
          if (next === "off") nextGeneration(id);
          recover(id, undefined);
          deps.report(id, next);
        }
        return next;
      } catch {
        return showRecovery();
      } finally {
        deleted.resolve();
      }
    };
    // A retry joins the removal in flight, including its confirming DELETE, instead of racing it.
    const running = removals.get(id);
    const removal =
      running && running.generation === generation ? running : { generation, job: work() };
    if (removal !== running) {
      removals.set(id, removal);
      void removal.job.finally(() => {
        if (removals.get(id) === removal) removals.delete(id);
      });
      const barrier = Promise.all([pendingDeletes.get(id), deleted.promise]);
      pendingDeletes.set(id, barrier);
      void barrier.finally(() => {
        if (pendingDeletes.get(id) === barrier) pendingDeletes.delete(id);
      });
    }
    const result = yield* Effect.promise(() => removal.job).pipe(
      Effect.timeoutOption(options.timeoutMs ?? 10_000),
    );
    if (result.valueOrUndefined !== undefined) return result.valueOrUndefined;
    // Only Remove keeps the environment and says so; a late read still finishes a disable.
    if (prior === null && options.discardCredentials && canDispatch()) nextGeneration(id);
    return options.discardCredentials || prior === null ? showRecovery() : "pending-unregister";
  });

  const reconcile = async (
    id: EnvironmentId,
    generation: symbol | undefined,
    preference: IosPushPreference | undefined,
    ownerIsCurrent?: () => boolean,
    departing?: readonly IosPushOwner[],
  ): Promise<void> => {
    if (!isCurrent(id, generation) || recoveries.has(id) || ownerIsCurrent?.() === false) return;
    if (preference?.state === "pending-unregister") {
      await Effect.runPromise(remove(id, generation, { known: preference }));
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
    // A DELETE still in flight would remove the row this PUT installs.
    await pendingDeletes.get(id);
    await puts.get(id);
    const canDispatch = () =>
      isCurrent(id, generation) && deps.connection(id) === "ready" && ownerIsCurrent?.() !== false;
    if (!canDispatch()) return;
    if (!preference.installationId && preference.owners?.length) return;
    const installationId =
      preference.installationId ?? (await deps.loadOrCreateInstallationId().catch(() => null));
    if (!installationId || !canDispatch()) return;
    const put = Promise.withResolvers<void>();
    const newOwners: IosPushOwner[] = [];
    let dispatched = false;
    const reply = await deps
      .register(
        id,
        installationId,
        payload,
        () => {
          if (!canDispatch()) return false;
          dispatched = true;
          puts.set(id, put.promise);
          return true;
        },
        async (owner) => {
          const gone = [...(departing ?? []), ...(forgetting.get(id) ?? [])];
          if (!canDispatch() || gone.some((other) => sameIosPushOwner(other, owner))) return false;
          const saved = await save(id, generation, (current) => {
            if (
              current?.state !== "enabled" ||
              current.owners?.some((prior) => sameIosPushOwner(prior, owner))
            )
              return current;
            newOwners.push(owner);
            return {
              ...current,
              installationId,
              owners: [...(current.owners ?? []), owner],
              tentativeOwners: [...tentativeIosPushOwners(current), owner],
            };
          });
          if (saved?.installationId !== installationId) return false;
          return canDispatch() && saved?.state === "enabled";
        },
      )
      .catch(() => 0);
    const status = typeof reply === "number" ? reply : reply.status;
    if (dispatched && status === 0) {
      const grace: Promise<void> = sleep(UNCERTAIN_PUT_GRACE_MS).then(() => {
        if (abandonedPuts.get(id) === grace) abandonedPuts.delete(id);
      });
      abandonedPuts.set(id, grace);
    }
    if (puts.get(id) === put.promise) puts.delete(id);
    put.resolve();
    const registration =
      status === 204
        ? "registered"
        : [400, 403, 422, 503].includes(status)
          ? "rejected"
          : undefined;
    if (registration) {
      await save(id, generation, (current) => {
        if (current?.state !== "enabled") return current;
        if (status === 204 && typeof reply !== "number") {
          const { tentativeOwners: _confirmed, ...rest } = current;
          return { ...rest, registration, owners: [reply.owner] };
        }
        return { ...withoutOwners(current, newOwners), registration };
      });
    }
    report(id, generation, registration ?? "waiting");
  };

  const startSync = (
    id: EnvironmentId,
    generation: symbol | undefined,
    preference: ReturnType<Dependencies["load"]>,
    ownerIsCurrent?: () => boolean,
  ) => {
    // A sync that outlives forgetOwners must still refuse the owners it was removing.
    const departing = forgetting.get(id);
    const job = preference
      .then((saved) => reconcile(id, generation, saved, ownerIsCurrent, departing))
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
    return yield* remove(id, nextGeneration(id), options);
  });
  // Departing owners that never confirmed the registration must not disable the owner that did.
  const forgetOwners = Effect.fn("DirectIosPushRegistration.forgetOwners")(function* (
    id: EnvironmentId,
    owners: readonly IosPushOwner[],
    options: {
      readonly installationId: string | undefined;
      readonly remove: Remove | null;
      readonly timeoutMs?: number;
    },
  ) {
    const generation = nextGeneration(id);
    const canDispatch = () => isCurrent(id, generation);
    const { installationId, remove } = options;
    const work = async () => {
      if (!remove || !installationId) return;
      const status = await deleteAfterPuts(id, canDispatch, () =>
        remove(installationId, canDispatch, owners).catch(() => 0),
      );
      // Until the host confirms the row is gone, the departing owners stay recorded as possible
      // holders so a later sync or sign-out can still resolve them.
      if (status !== 204 && status !== 404) return;
      await save(id, generation, (current) =>
        current?.state === "enabled" ? withoutOwners(current, owners) : current,
      ).catch(() => undefined);
    };
    forgetting.set(id, owners);
    const job = work().finally(() => {
      if (forgetting.get(id) === owners) forgetting.delete(id);
    });
    yield* Effect.promise(() => job).pipe(Effect.timeoutOption(options.timeoutMs ?? 10_000));
  });

  return {
    sync,
    update: (id: EnvironmentId, change: Change) =>
      startSync(id, nextGeneration(id), deps.save(id, change)),
    async enable(
      id: EnvironmentId,
      requestPermission: () => Promise<boolean>,
      ownerIsCurrent: () => boolean,
      label?: string,
      intentAccountId?: string,
    ) {
      const generation = generations.get(id);
      if (!(await requestPermission()) || !isCurrent(id, generation) || !ownerIsCurrent()) return;
      const next = nextGeneration(id);
      await startSync(
        id,
        next,
        save(id, next, (current) =>
          !current && ownerIsCurrent()
            ? {
                ...defaultIosPushPreference,
                ...(label === undefined ? {} : { label }),
                ...(intentAccountId === undefined ? {} : { intentAccountId }),
              }
            : current,
        ),
        ownerIsCurrent,
      );
    },
    disable,
    forgetOwners,
    disableMany: (targets: Iterable<readonly [EnvironmentId, DisableOptions]>) =>
      Effect.forEach(targets, ([id, options]) => Effect.exit(disable(id, options)), {
        concurrency: "unbounded",
      }),
    forgetRemoved: (id: EnvironmentId) =>
      save(id, generations.get(id), (current) =>
        current?.owners?.length || current?.state === "revoke-needed" ? current : undefined,
      ),
    async confirmRevoked(id: EnvironmentId, orphaned = false) {
      const generation = nextGeneration(id);
      const saved = await save(id, generation, (current) =>
        current?.state === "revoke-needed" || recoveries.has(id) || orphaned ? undefined : current,
      );
      if (!saved && isCurrent(id, generation)) {
        recover(id, undefined);
        deps.report(id, "off");
      }
    },
  };
}
