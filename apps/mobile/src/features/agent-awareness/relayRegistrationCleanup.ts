import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ExpoCrypto from "expo-crypto";

import { MobileStorage } from "../../persistence/mobile-storage";

const storageKey = "t3code.agent-awareness.relay-registration";
// Mobile-only grace for writes we can't confirm. Strict ordering requires relay support.
const UNCERTAIN_RELAY_WRITE_GRACE_MS = 120_000;
const registrationTarget = Schema.Struct({
  accountId: Schema.NonEmptyString,
  deviceId: Schema.NonEmptyString,
  relayUrl: Schema.NonEmptyString,
});
const persistedOwner = Schema.Struct({
  ...registrationTarget.fields,
  signatureHash: Schema.optionalKey(Schema.String),
  repairAt: Schema.optional(Schema.Number),
});
const uncertainWrite = Schema.Struct({
  owner: registrationTarget,
  registerAt: Schema.optionalKey(Schema.Number),
  deleteAt: Schema.optionalKey(Schema.Number),
});
const persistedState = Schema.Struct({
  owner: Schema.NullOr(persistedOwner),
  pendingCleanup: Schema.Array(
    Schema.Struct({
      owner: registrationTarget,
      attempted: Schema.Boolean,
      dismissed: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  uncertainWrites: Schema.optionalKey(Schema.Array(uncertainWrite)),
});
type Owner = typeof registrationTarget.Type;
type State = typeof persistedState.Type;
const stateJson = Schema.fromJsonString(persistedState);
const emptyState: State = { owner: null, pendingCleanup: [] };

export type RelayRegistrationAccount = {
  readonly accountId: string;
  readonly readClerkToken: () => Promise<string | null>;
  readonly relayUrl?: string | undefined;
  readonly repairRegistration?: () => void;
};

export class RelayRegistrationStorageError extends Schema.TaggedError<
  RelayRegistrationStorageError,
  { readonly brand: unique symbol }
>()("RelayRegistrationStorageError", {}) {}

const loadState = Effect.tryPromise({
  try: async () => (await import("expo-sqlite/kv-store")).default.getItemAsync(storageKey),
  catch: () => new RelayRegistrationStorageError(),
}).pipe(
  Effect.flatMap(
    Effect.fnUntraced(function* (json) {
      if (json === null) return null;
      const decoded = yield* Effect.result(Schema.decodeEffect(stateJson)(json));
      if (decoded._tag === "Success") return decoded.success;
      reportStorageError(new RelayRegistrationStorageError());
      return emptyState;
    }),
  ),
);

const localCommit = Semaphore.makeUnsafe(1);
const cleanupSlots = Semaphore.makeUnsafe(2);
let state: State | null = null;
let dirty = false;
let currentAccount: RelayRegistrationAccount | null | undefined;
let activeTarget: Owner | null = null;
let accountGeneration = 0;
let scheduledRepairs = new WeakMap<RelayRegistrationAccount, number>();
const outgoingReaders = new Map<string, RelayRegistrationAccount["readClerkToken"]>();
const registering = new Map<string, number>();
const deleting = new Map<string, { readonly done: Promise<void>; repeat: boolean }>();
const listeners = new Set<() => void>();
let shownNotice = false;

// The signed-in account keeps its own retired tuple for a later sign-out; it is not pending removal.
export const hasPendingRelayRegistrationCleanup = () =>
  state?.pendingCleanup.some(
    ({ owner, attempted, dismissed }) => attempted && !dismissed && !heldByCurrentAccount(owner),
  ) ?? false;

export function subscribeToRelayRegistrationCleanup(listener: () => void) {
  listeners.add(listener);
  void Effect.runPromise(hydrate.pipe(Effect.ignore));
  return () => {
    listeners.delete(listener);
  };
}

function reportStorageError(error: RelayRegistrationStorageError) {
  if (__DEV__) console.warn("[agent-awareness]", error.name);
}

function refreshNotice() {
  if (shownNotice === hasPendingRelayRegistrationCleanup()) return;
  shownNotice = !shownNotice;
  for (const listener of listeners) listener();
}

function publish(next: State) {
  state = next;
  refreshNotice();
}

const hydrate = Effect.gen(function* () {
  if (state) return;
  const stored = yield* loadState.pipe(
    Effect.tapError((error) => Effect.sync(() => reportStorageError(error))),
  );
  if (stored && !state) publish(stored);
});

const persist = Effect.fn("RelayRegistrationCleanup.persist")(function* (next: State) {
  const encoded = yield* Schema.encodeEffect(stateJson)(next).pipe(
    // oxlint-disable-next-line t3code/require-error-cause -- Schema issues can embed the stored registration signature.
    Effect.mapError(() => new RelayRegistrationStorageError()),
  );
  yield* Effect.tryPromise({
    try: async () =>
      (await import("expo-sqlite/kv-store")).default.setItemAsync(storageKey, encoded),
    catch: () => new RelayRegistrationStorageError(),
  });
});

const initialize = Effect.fn("RelayRegistrationCleanup.initialize")(function* () {
  yield* hydrate;
  if (state) return;

  // Upgrade the old keychain record before using the new store. These reads
  // run outside the commit semaphore, so they cannot block a known owner.
  const storage = yield* MobileStorage;
  const legacy = yield* storage.loadAgentAwarenessRegistrationRecord;
  const relayUrl = legacy && normalizeSecureRelayUrl(legacy.signature.split("|")[0] ?? "");
  const deviceId = legacy?.identity && relayUrl ? yield* storage.loadAgentAwarenessDeviceId : null;
  yield* commit((current) =>
    current === emptyState && legacy?.identity && deviceId && relayUrl
      ? { ...current, owner: { accountId: legacy.identity, relayUrl, deviceId } }
      : current,
  );
  if (legacy && !dirty) {
    yield* Effect.forkDetach(storage.clearAgentAwarenessRegistrationRecord.pipe(Effect.ignore));
  }
});

const commit = (change: (current: State) => State) =>
  localCommit.withPermit(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const current = state ?? emptyState;
      let next = change(current);
      const writes = next.uncertainWrites?.filter(
        ({ registerAt, deleteAt }) =>
          !hasPassedGrace(Math.max(registerAt ?? 0, deleteAt ?? 0), now),
      );
      if (writes && writes.length !== next.uncertainWrites?.length)
        next = { ...next, uncertainWrites: writes };
      if (next !== state) {
        dirty = true;
        publish(next);
      }
      // A DELETE mark can be recorded during the save; keep saving until the newest state is on disk.
      for (let target = state ?? next; dirty; target = state ?? target) {
        const saved = yield* Effect.result(persist(target));
        if (saved._tag === "Failure") return reportStorageError(saved.failure);
        if (state === target) dirty = false;
      }
    }).pipe(Effect.uninterruptible),
  );

function ownerKey(owner: Owner): string {
  return JSON.stringify([owner.accountId, owner.deviceId, owner.relayUrl]);
}

function heldByCurrentAccount(owner: Owner): boolean {
  return (
    currentAccount?.accountId === owner.accountId &&
    (activeTarget
      ? ownsRegistration(activeTarget, owner)
      : !currentAccount.relayUrl || currentAccount.relayUrl === owner.relayUrl)
  );
}

function canClean(owner: Owner): boolean {
  return (
    currentAccount !== undefined &&
    !heldByCurrentAccount(owner) &&
    (state?.pendingCleanup.some((entry) => ownsRegistration(entry.owner, owner)) ?? false)
  );
}

function findUncertain(current: State | null, owner: Owner) {
  return current?.uncertainWrites?.find((entry) => ownsRegistration(entry.owner, owner));
}

function markUncertain(
  current: State,
  owner: Owner,
  field: "registerAt" | "deleteAt",
  at: number | undefined,
): State {
  const mark = findUncertain(current, owner);
  const next = { ...mark, owner };
  if (at === undefined) delete next[field];
  else next[field] = at;
  const entries = current.uncertainWrites ?? [];
  return {
    ...current,
    uncertainWrites: [
      ...entries.filter((entry) => entry !== mark),
      ...(next.registerAt !== undefined || next.deleteAt !== undefined ? [next] : []),
    ],
  };
}

function hasPassedGrace(start: number | undefined, at: number) {
  return start === undefined || at >= start + UNCERTAIN_RELAY_WRITE_GRACE_MS;
}

const attemptCleanup = Effect.fn("RelayRegistrationCleanup.delete")(function* (owner: Owner) {
  if (!canClean(owner)) return;
  const { accountId } = owner;
  const key = ownerKey(owner);
  yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const previousDelete = findUncertain(state, owner)?.deleteAt;
      let safeToClear = false;
      let marked = false;
      let unsent = false;
      const result = yield* Effect.exit(
        restore(
          Effect.gen(function* () {
            const read =
              currentAccount?.accountId === accountId && currentAccount.relayUrl === owner.relayUrl
                ? currentAccount.readClerkToken
                : outgoingReaders.get(accountId);
            const clerkToken = read
              ? yield* Effect.tryPromise({ try: read, catch: () => null }).pipe(
                  Effect.timeoutOption("5 seconds"),
                  Effect.map(Option.getOrNull),
                  Effect.orElseSucceed(() => null),
                )
              : null;
            const client = yield* ManagedRelay.ManagedRelayClient;
            return yield* client
              .unregisterDevice({
                accountId,
                clerkToken,
                deviceId: owner.deviceId,
                relayUrl: owner.relayUrl,
                canDispatch: () => {
                  // The last guard can still skip the DELETE after its mark was recorded.
                  const allowed = canClean(owner);
                  unsent = marked && !allowed;
                  return allowed;
                },
                // Outgoing credentials expire, so local storage never holds back the DELETE: the mark
                // is recorded in memory and persisted on its own fiber.
                onDispatch: Effect.fn("RelayRegistrationCleanup.markDelete")(function* (
                  at: number,
                ) {
                  if (!canClean(owner)) return false;
                  safeToClear =
                    !registering.has(key) &&
                    hasPassedGrace(findUncertain(state, owner)?.registerAt, at);
                  publish(markUncertain(state ?? emptyState, owner, "deleteAt", at));
                  dirty = true;
                  marked = true;
                  yield* Effect.forkDetach(commit((current) => current));
                  return true;
                }),
              })
              .pipe(Effect.timeout("10 seconds"));
          }),
        ),
      );
      const confirmed = Exit.isSuccess(result) && result.value;
      const clear = confirmed && safeToClear;
      yield* commit((current) => {
        const next =
          confirmed || unsent ? markUncertain(current, owner, "deleteAt", previousDelete) : current;
        const entry = next.pendingCleanup.find((candidate) =>
          ownsRegistration(candidate.owner, owner),
        );
        if (!entry) return next;
        if (clear)
          return {
            ...next,
            pendingCleanup: next.pendingCleanup.filter((candidate) => candidate !== entry),
            ...(next.uncertainWrites && {
              uncertainWrites: next.uncertainWrites.flatMap((write) =>
                !ownsRegistration(write.owner, owner)
                  ? [write]
                  : write.deleteAt === undefined
                    ? []
                    : [{ owner, deleteAt: write.deleteAt }],
              ),
            }),
          };
        if (entry.attempted) return next;
        return {
          ...next,
          pendingCleanup: next.pendingCleanup.map((candidate) =>
            candidate === entry ? { ...entry, attempted: true } : candidate,
          ),
        };
      });
      if (clear && !state?.pendingCleanup.some((entry) => entry.owner.accountId === accountId))
        outgoingReaders.delete(accountId);
    }),
  );
});

const requestCleanup = Effect.fn("RelayRegistrationCleanup.queue")(function* (
  owner: Owner,
  repeatAfterRunning = false,
) {
  if (!canClean(owner)) return;
  const key = ownerKey(owner);
  const existing = deleting.get(key);
  if (existing) {
    existing.repeat ||= repeatAfterRunning;
    return;
  }
  const done = Promise.withResolvers<void>();
  const attempt = { done: done.promise, repeat: false };
  deleting.set(key, attempt);
  yield* Effect.gen(function* () {
    do {
      attempt.repeat = false;
      yield* cleanupSlots.withPermit(attemptCleanup(owner));
    } while (attempt.repeat);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        deleting.delete(key);
        done.resolve();
      }),
    ),
  );
});

export const dismissRelayRegistrationCleanupNotice = commit((current) => ({
  ...current,
  pendingCleanup: current.pendingCleanup.map((entry) =>
    entry.attempted && !heldByCurrentAccount(entry.owner) ? { ...entry, dismissed: true } : entry,
  ),
}));

function retire(current: State, owner: Owner) {
  if (current.pendingCleanup.some((entry) => ownsRegistration(entry.owner, owner))) {
    return current.pendingCleanup;
  }
  const { accountId, deviceId, relayUrl } = owner;
  return [
    ...current.pendingCleanup,
    { owner: { accountId, deviceId, relayUrl }, attempted: false },
  ];
}

const prepareAccount = Effect.fn("RelayRegistrationCleanup.accountChanged")(function* (
  accountId: string | undefined,
  generation: number,
) {
  yield* initialize();
  yield* commit((current) => {
    if (accountGeneration !== generation) return current;
    const owner = current.owner;
    if (
      owner &&
      (owner.accountId !== accountId ||
        (currentAccount?.relayUrl && owner.relayUrl !== currentAccount.relayUrl))
    ) {
      return { ...current, owner: null, pendingCleanup: retire(current, owner) };
    }
    return current;
  });
});

const clearReturningTarget = Effect.fn("RelayRegistrationCleanup.clearReturningTarget")(function* (
  accountId: string | undefined,
  generation: number,
) {
  if (!state?.pendingCleanup.some(({ owner }) => owner.accountId === accountId)) return;
  const storage = yield* MobileStorage;
  const deviceId = yield* storage.loadAgentAwarenessDeviceId.pipe(
    Effect.orElseSucceed(() => null),
    Effect.timeoutOption("5 seconds"),
    Effect.map(Option.getOrNull),
  );
  if (accountGeneration !== generation || !deviceId || !accountId) return;
  activeTarget ??=
    state.pendingCleanup.find(
      ({ owner }) =>
        owner.accountId === accountId &&
        owner.deviceId === deviceId &&
        (!currentAccount?.relayUrl || owner.relayUrl === currentAccount.relayUrl),
    )?.owner ?? null;
  refreshNotice();
});

const reconcileAccount = Effect.fn("RelayRegistrationCleanup.reconcile")(function* (
  accountId: string | undefined,
  generation: number,
) {
  yield* prepareAccount(accountId, generation);
  if (accountGeneration !== generation) return;
  yield* repairIncomingRegistration();
  yield* Effect.all(
    [
      clearReturningTarget(accountId, generation),
      Effect.forEach(state?.pendingCleanup ?? [], ({ owner }) => requestCleanup(owner), {
        concurrency: "unbounded",
      }),
    ],
    { concurrency: "unbounded", discard: true },
  );
});

function rememberAccount(next: RelayRegistrationAccount | null) {
  const outgoing = currentAccount;
  currentAccount = next;
  if (outgoing && outgoing.accountId !== next?.accountId) {
    outgoingReaders.set(outgoing.accountId, outgoing.readClerkToken);
  }
  if (next) outgoingReaders.delete(next.accountId);
  for (const accountId of outgoingReaders.keys()) {
    if (
      state &&
      state.owner?.accountId !== accountId &&
      !state.pendingCleanup.some(({ owner }) => owner.accountId === accountId)
    ) {
      outgoingReaders.delete(accountId);
    }
  }
  activeTarget = null;
  refreshNotice();

  return ++accountGeneration;
}

export const observeRelayRegistrationAccount = (next: RelayRegistrationAccount | null) =>
  reconcileAccount(next?.accountId, rememberAccount(next));

export const retryRelayRegistrationCleanup = Effect.suspend(() =>
  currentAccount === undefined
    ? hydrate
    : reconcileAccount(currentAccount?.accountId, accountGeneration),
);

export const hashRelayRegistrationSignature = (signature: string) =>
  Effect.tryPromise({
    try: () => ExpoCrypto.digestStringAsync(ExpoCrypto.CryptoDigestAlgorithm.SHA256, signature),
    catch: () => new RelayRegistrationStorageError(),
  });

function ownsRegistration(current: Owner | null | undefined, owner: Owner) {
  return (
    current?.accountId === owner.accountId &&
    current.deviceId === owner.deviceId &&
    current.relayUrl === owner.relayUrl
  );
}

export const registerForRelayAccount = Effect.fn("RelayRegistrationCleanup.register")(function* <E>(
  owner: Owner,
  isCurrent: () => boolean,
  request: (
    onDispatch: (at: number) => Effect.Effect<boolean>,
  ) => Effect.Effect<{ readonly ok: boolean } | undefined, E>,
  signature?: { readonly hash: string; readonly force: boolean },
) {
  if (currentAccount?.accountId === owner.accountId) {
    yield* prepareAccount(owner.accountId, accountGeneration);
  } else {
    yield* initialize();
  }
  if (!isCurrent()) return false;
  const key = ownerKey(owner);
  if (currentAccount?.accountId === owner.accountId) {
    activeTarget = owner;
    refreshNotice();
  }
  const outstandingDelete = deleting.get(key);
  if (outstandingDelete) yield* Effect.promise(() => outstandingDelete.done);
  const uncertainDelete = findUncertain(state, owner)?.deleteAt;
  if (uncertainDelete !== undefined) {
    const now = yield* Clock.currentTimeMillis;
    const remaining = uncertainDelete + UNCERTAIN_RELAY_WRITE_GRACE_MS - now;
    // Wait out a DELETE that may still reach the relay before re-registering its tuple.
    if (remaining > 0) yield* Effect.sleep(remaining);
  }
  let ready = false;
  let unchanged = false;
  let retired: Owner | null = null;
  const startedAt = yield* Clock.currentTimeMillis;
  yield* commit((current) => {
    if (!isCurrent()) return current;
    ready = true;
    const sameOwner = ownsRegistration(current.owner, owner);
    unchanged = Boolean(
      sameOwner &&
      (current.owner?.repairAt ?? Infinity) > startedAt &&
      uncertainDelete === undefined &&
      !signature?.force &&
      signature &&
      current.owner?.signatureHash === signature.hash,
    );
    if (sameOwner) return current;
    retired = current.owner;
    const entries = retired ? retire(current, retired) : current.pendingCleanup;
    let repairAt = startedAt;
    for (const { owner: other, registerAt } of current.uncertainWrites ?? []) {
      if (other.deviceId !== owner.deviceId || other.accountId === owner.accountId) continue;
      repairAt = Math.max(repairAt, (registerAt ?? -Infinity) + UNCERTAIN_RELAY_WRITE_GRACE_MS);
    }
    return {
      ...current,
      owner: repairAt > startedAt ? { ...owner, repairAt } : owner,
      pendingCleanup: entries.filter((entry) => !ownsRegistration(entry.owner, owner)),
    };
  });
  if (retired) yield* Effect.forkDetach(requestCleanup(retired));
  if (!ready || !isCurrent()) return false;
  if (dirty) return yield* new RelayRegistrationStorageError();
  if (unchanged) return "unchanged" as const;

  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      let dispatchedAt: number | undefined;
      let previousRegister: number | undefined;
      const result = yield* Effect.exit(
        restore(
          request((at) => {
            if (dispatchedAt === undefined) registering.set(key, (registering.get(key) ?? 0) + 1);
            if (dispatchedAt === undefined)
              previousRegister = findUncertain(state, owner)?.registerAt;
            dispatchedAt = Math.max(at, (previousRegister ?? -Infinity) + 1);
            return commit((current) =>
              markUncertain(current, owner, "registerAt", dispatchedAt),
            ).pipe(Effect.map(() => !dirty));
          }),
        ),
      );
      if (dispatchedAt !== undefined) {
        if (Exit.isSuccess(result))
          yield* commit((current) =>
            dispatchedAt === findUncertain(current, owner)?.registerAt
              ? markUncertain(current, owner, "registerAt", previousRegister)
              : current,
          );
        const count = registering.get(key) ?? 1;
        if (count === 1) registering.delete(key);
        else registering.set(key, count - 1);
      }
      if (signature && dispatchedAt !== undefined && Exit.isSuccess(result))
        yield* repairIncomingRegistration(owner);
      if (canClean(owner)) {
        const cleanup = requestCleanup(owner, true);
        if (Exit.isFailure(result)) yield* Effect.forkDetach(Effect.interruptible(cleanup));
        else yield* restore(cleanup);
      }
      const response = yield* result;
      if (!response?.ok || !isCurrent()) return false;
      if (signature) {
        const deadline = state?.owner?.repairAt;
        const repairAt = (deadline ?? 0) > startedAt ? deadline : undefined;
        yield* commit((current) =>
          isCurrent() && ownsRegistration(current.owner, owner)
            ? {
                ...current,
                owner: { ...owner, signatureHash: signature.hash, repairAt },
                ...(current.uncertainWrites && {
                  uncertainWrites: current.uncertainWrites.flatMap((entry) =>
                    !ownsRegistration(entry.owner, owner) ||
                    entry.deleteAt === undefined ||
                    entry.deleteAt !== uncertainDelete
                      ? [entry]
                      : entry.registerAt === undefined
                        ? []
                        : [{ owner, registerAt: entry.registerAt }],
                  ),
                }),
              }
            : current,
        );
        yield* repairIncomingRegistration();
      }
      return isCurrent() ? ("registered" as const) : false;
    }),
  );
});

const repairIncomingRegistration = Effect.fnUntraced(function* (owner?: Owner) {
  const incoming = currentAccount;
  if (!incoming?.repairRegistration || incoming.accountId === owner?.accountId) return;
  const uncertainAt = state?.owner?.repairAt;
  const repair = Effect.sync(() => {
    if (currentAccount === incoming && (owner || state?.owner?.repairAt === uncertainAt))
      incoming.repairRegistration?.();
  });
  if (owner) {
    yield* repair;
    return;
  }
  if (uncertainAt === undefined || scheduledRepairs.get(incoming) === uncertainAt) return;
  scheduledRepairs.set(incoming, uncertainAt);
  const now = yield* Clock.currentTimeMillis;
  const remaining = Math.max(0, uncertainAt - now);
  yield* Effect.forkDetach(
    Effect.sleep(remaining).pipe(
      Effect.andThen(repair),
      // A failed repair keeps repairAt, so the next reconcile must be free to schedule another.
      Effect.ensuring(
        Effect.sync(() => {
          if (scheduledRepairs.get(incoming) === uncertainAt) scheduledRepairs.delete(incoming);
        }),
      ),
      Effect.interruptible,
    ),
  );
});

export function resetRelayRegistrationCleanupForTest() {
  state = null;
  dirty = false;
  currentAccount = undefined;
  activeTarget = null;
  accountGeneration++;
  outgoingReaders.clear();
  registering.clear();
  deleting.clear();
  listeners.clear();
  shownNotice = false;
  scheduledRepairs = new WeakMap();
}
