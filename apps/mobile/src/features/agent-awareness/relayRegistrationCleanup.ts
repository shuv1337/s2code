import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ExpoCrypto from "expo-crypto";

import { MobileStorage } from "../../persistence/mobile-storage";

const storageKey = "t3code.agent-awareness.relay-registration";
const persistedOwner = Schema.Struct({
  accountId: Schema.NonEmptyString,
  deviceId: Schema.NonEmptyString,
  relayUrl: Schema.NonEmptyString,
  signatureHash: Schema.optionalKey(Schema.String),
});
const persistedState = Schema.Struct({
  owner: Schema.NullOr(persistedOwner),
  pendingCleanup: Schema.Array(Schema.Struct({ owner: persistedOwner, attempted: Schema.Boolean })),
});
type Owner = typeof persistedOwner.Type;
type State = typeof persistedState.Type;
type PendingCleanup = State["pendingCleanup"][number];
const stateJson = Schema.fromJsonString(persistedState);

export type RelayRegistrationAccount = {
  readonly accountId: string;
  readonly readClerkToken: () => Promise<string | null>;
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
      return yield* Schema.decodeEffect(stateJson)(json).pipe(
        Effect.mapError(() => new RelayRegistrationStorageError()),
      );
    }),
  ),
);

const localCommit = Semaphore.makeUnsafe(1);
let state: State | null = null;
let currentAccount: RelayRegistrationAccount | null = null;
let accountGeneration = 0;
const outgoingReaders = new Map<string, RelayRegistrationAccount["readClerkToken"]>();
const registering = new Map<string, number>();
const deleting = new Map<string, Set<Promise<void>>>();
const listeners = new Set<() => void>();

export const hasPendingRelayRegistrationCleanup = () =>
  state?.pendingCleanup.some(({ attempted }) => attempted) ?? false;

export function subscribeToRelayRegistrationCleanup(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function publish(next: State) {
  const previousNotice = hasPendingRelayRegistrationCleanup();
  state = next;
  if (previousNotice !== hasPendingRelayRegistrationCleanup()) {
    for (const listener of listeners) listener();
  }
}

const persist = Effect.fn("RelayRegistrationCleanup.persist")(function* (next: State) {
  const encoded = yield* Schema.encodeEffect(stateJson)(next).pipe(
    Effect.mapError(() => new RelayRegistrationStorageError()),
  );
  yield* Effect.tryPromise({
    try: async () =>
      (await import("expo-sqlite/kv-store")).default.setItemAsync(storageKey, encoded),
    catch: () => new RelayRegistrationStorageError(),
  });
  publish(next);
});

const initialize = Effect.fn("RelayRegistrationCleanup.initialize")(function* () {
  if (state) return;
  const stored = yield* loadState;
  if (state) return;
  if (stored) {
    publish(stored);
    return;
  }

  // Upgrade the old keychain record before using the new store. These reads
  // run outside the commit semaphore, so they cannot block a known owner.
  const storage = yield* MobileStorage;
  const legacy = yield* storage.loadAgentAwarenessRegistrationRecord;
  const relayUrl = legacy && normalizeSecureRelayUrl(legacy.signature.split("|")[0] ?? "");
  const deviceId = legacy?.identity && relayUrl ? yield* storage.loadAgentAwarenessDeviceId : null;
  yield* localCommit.withPermit(
    Effect.suspend(() =>
      state
        ? Effect.void
        : persist({
            owner:
              legacy?.identity && deviceId && relayUrl
                ? { accountId: legacy.identity, relayUrl, deviceId }
                : null,
            pendingCleanup: [],
          }),
    ).pipe(Effect.uninterruptible),
  );
  if (legacy) {
    yield* Effect.forkDetach(storage.clearAgentAwarenessRegistrationRecord.pipe(Effect.ignore));
  }
});

const commit = (change: (current: State) => State) =>
  localCommit.withPermit(
    Effect.suspend(() => {
      const current = state;
      if (!current) return Effect.die("Relay registration state was not loaded.");
      const next = change(current);
      return next === current ? Effect.void : persist(next).pipe(Effect.uninterruptible);
    }),
  );

const cleanup = Effect.fn("RelayRegistrationCleanup.delete")(function* (entry: PendingCleanup) {
  const { owner } = entry;
  const { accountId } = owner;
  const isPending = () =>
    currentAccount?.accountId !== accountId &&
    state?.pendingCleanup.some((candidate) => candidate.owner === owner);
  if (!isPending()) return;

  const done = Promise.withResolvers<void>();
  const requests = deleting.get(accountId) ?? new Set<Promise<void>>();
  requests.add(done.promise);
  deleting.set(accountId, requests);
  yield* Effect.gen(function* () {
    const read = outgoingReaders.get(accountId);
    const clerkToken = read
      ? yield* Effect.tryPromise({ try: read, catch: () => null }).pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.map(Option.getOrNull),
          Effect.orElseSucceed(() => null),
        )
      : null;
    const client = yield* ManagedRelay.ManagedRelayClient;
    let noRegistrationInFlight = false;
    const confirmed = yield* client
      .unregisterDevice({
        accountId,
        clerkToken,
        deviceId: owner.deviceId,
        relayUrl: owner.relayUrl,
        canDispatch: () => {
          noRegistrationInFlight = !registering.has(accountId);
          return Boolean(isPending());
        },
      })
      .pipe(
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => false),
      );
    const clear = confirmed && noRegistrationInFlight;
    yield* commit((current) => {
      if (!isPending()) return current;
      const pendingCleanup = clear
        ? current.pendingCleanup.filter((candidate) => candidate.owner !== owner)
        : current.pendingCleanup.map((candidate) =>
            candidate.owner === owner ? { owner, attempted: true } : candidate,
          );
      return { ...current, pendingCleanup };
    });
    if (clear && !isPending()) outgoingReaders.delete(accountId);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        requests.delete(done.promise);
        if (requests.size === 0) deleting.delete(accountId);
        done.resolve();
      }),
    ),
  );
});

const prepareAccount = Effect.fn("RelayRegistrationCleanup.accountChanged")(function* (
  accountId: string | undefined,
  generation: number,
) {
  yield* initialize();
  yield* commit((current) => {
    if (accountGeneration !== generation) return current;
    const owner = current.owner;
    const pendingCleanup = current.pendingCleanup.filter(
      (entry) => entry.owner.accountId !== accountId,
    );
    if (owner && owner.accountId !== accountId) {
      return { owner: null, pendingCleanup: [...pendingCleanup, { owner, attempted: false }] };
    }
    return pendingCleanup.length < current.pendingCleanup.length
      ? { owner, pendingCleanup }
      : current;
  });
});

const reconcileAccount = Effect.fn("RelayRegistrationCleanup.reconcile")(function* (
  accountId: string | undefined,
  generation: number,
) {
  yield* prepareAccount(accountId, generation);
  if (accountGeneration !== generation) return;
  yield* Effect.forEach(state?.pendingCleanup ?? [], cleanup, { concurrency: "unbounded" });
});

export function observeRelayRegistrationAccount(next: RelayRegistrationAccount | null) {
  const outgoing = currentAccount;
  currentAccount = next;
  if (outgoing && outgoing.accountId !== next?.accountId) {
    outgoingReaders.set(outgoing.accountId, outgoing.readClerkToken);
  }
  if (next) outgoingReaders.delete(next.accountId);

  return reconcileAccount(next?.accountId, ++accountGeneration);
}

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
  request: Effect.Effect<{ readonly ok: boolean } | undefined, E>,
  signature?: { readonly hash: string; readonly force: boolean },
) {
  if (currentAccount?.accountId === owner.accountId) {
    yield* prepareAccount(owner.accountId, accountGeneration);
  } else {
    yield* initialize();
  }
  // An already-sent DELETE for this same account must land before its next register.
  const outstandingDeletes = deleting.get(owner.accountId);
  if (outstandingDeletes) yield* Effect.promise(() => Promise.all(outstandingDeletes));
  let ready = false;
  let unchanged = false;
  yield* commit((current) => {
    if (!isCurrent() || (current.owner && !ownsRegistration(current.owner, owner))) {
      return current;
    }
    ready = true;
    unchanged = Boolean(
      !signature?.force && signature && current.owner?.signatureHash === signature.hash,
    );
    return current.owner ? current : { ...current, owner };
  });
  if (!ready || !isCurrent()) return false;
  if (unchanged) return "unchanged" as const;

  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const { accountId } = owner;
      registering.set(accountId, (registering.get(accountId) ?? 0) + 1);
      const result = yield* Effect.exit(restore(request));
      const count = registering.get(accountId) ?? 1;
      if (count === 1) registering.delete(accountId);
      else registering.set(accountId, count - 1);

      const pending = state?.pendingCleanup.find((entry) => ownsRegistration(entry.owner, owner));
      if (pending) yield* restore(cleanup(pending));
      const response = yield* result;
      if (!response?.ok || !isCurrent()) return false;
      if (signature) {
        yield* commit((current) =>
          isCurrent() &&
          ownsRegistration(current.owner, owner) &&
          current.owner?.signatureHash !== signature.hash
            ? { ...current, owner: { ...owner, signatureHash: signature.hash } }
            : current,
        );
      }
      return isCurrent() ? ("registered" as const) : false;
    }),
  );
});

export function resetRelayRegistrationCleanupForTest() {
  state = null;
  currentAccount = null;
  accountGeneration++;
  outgoingReaders.clear();
  registering.clear();
  deleting.clear();
  listeners.clear();
}
