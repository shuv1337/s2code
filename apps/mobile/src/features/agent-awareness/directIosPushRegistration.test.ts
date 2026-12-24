import { expect, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import type { IosPushOwner, IosPushPreference } from "../../persistence/ios-push-preferences";
import { supportsDirectIosPush } from "./directIosPush";
import {
  canDiscardIosPushCredentials,
  createDirectIosPushRegistration,
  defaultIosPushPreference,
  readNativeIosPushRegistration,
  removeAfterIosPushCleanup,
  type DirectIosPushStatus,
} from "./directIosPushRegistration";

const home = EnvironmentId.make("home");
const work = EnvironmentId.make("work");
const native = {
  token: "ab".repeat(32),
  topic: "dev.s2code.mobile",
  apsEnvironment: "sandbox",
} as const;
const owner = { accountId: "a", sessionId: AuthSessionId.make("session-a") };
const lanOwner = { accountId: null, sessionId: AuthSessionId.make("lan-session") };
const hybrid = {
  ...defaultIosPushPreference,
  registration: "registered",
  installationId: "phone",
  owners: [lanOwner, owner],
  tentativeOwners: [owner],
} satisfies IosPushPreference;

function setup(
  options: {
    readonly oldHost?: boolean;
    readonly connection?: "offline";
    readonly nativeGate?: Promise<void>;
    readonly signingGate?: Promise<void>;
    readonly applyPut?: () => Promise<void>;
    readonly afterPut?: () => void;
    readonly applyDelete?: (id: EnvironmentId) => Promise<void>;
    readonly write?: (next: IosPushPreference | undefined) => Promise<void>;
    readonly keychainId?: () => string;
    readonly read?: () => Promise<IosPushPreference | undefined>;
    readonly deleteStatus?: number;
    readonly putReply?: () => { readonly status: number; readonly owner: IosPushOwner };
    readonly abandonedPutGrace?: Promise<void>;
    readonly onNativeRead?: (reads: number) => void;
  } = {},
) {
  const preference = new Map<EnvironmentId, IosPushPreference>();
  const rows = new Map<string, unknown>();
  const requests: string[] = [];
  const reports = new Map<EnvironmentId, DirectIosPushStatus>();
  const recoveries = new Map<EnvironmentId, IosPushPreference>();
  const putInstallations: string[] = [];
  const nativeStarted = Promise.withResolvers<void>();
  const signingStarted = Promise.withResolvers<void>();
  const putStarted = Promise.withResolvers<void>();
  const firstDelete = new Map([home, work].map((id) => [id, Promise.withResolvers<void>()]));
  const cleared = Promise.withResolvers<void>();
  const loads: Promise<IosPushPreference | undefined>[] = [];
  let nativeReads = 0;
  const controller = createDirectIosPushRegistration({
    load: (id) => {
      const load = options.read ? options.read() : Promise.resolve(preference.get(id));
      loads.push(load);
      return load;
    },
    save: async (id, change) => {
      const next = change(preference.get(id));
      await options.write?.(next);
      if (next) preference.set(id, next);
      else preference.delete(id);
      return next;
    },
    connection: () =>
      supportsDirectIosPush({
        capabilities: {
          repositoryIdentity: false,
          iosPushV1: true,
          ...(!options.oldHost && { iosPushClaimsV1: true }),
        },
      })
        ? (options.connection ?? "ready")
        : "unsupported",
    readNativeRegistration: async () => {
      nativeStarted.resolve();
      options.onNativeRead?.(++nativeReads);
      await options.nativeGate;
      return native;
    },
    loadOrCreateInstallationId: async () => options.keychainId?.() ?? "phone",
    register: async (id, installationId, payload, begin, prepare) => {
      signingStarted.resolve();
      await options.signingGate;
      const reply = options.putReply?.() ?? { status: 204, owner };
      if (!(await prepare(reply.owner)) || !begin()) return 0;
      putInstallations.push(installationId);
      requests.push(`PUT ${id}/${installationId}`);
      putStarted.resolve();
      await options.applyPut?.();
      if (reply.status === 204) rows.set(`${id}/${installationId}`, payload);
      options.afterPut?.();
      return reply;
    },
    unregister: async (id, installationId, canDispatch) => {
      if (!canDispatch()) return 0;
      requests.push(`DELETE ${id}/${installationId}`);
      firstDelete.get(id)?.resolve();
      await options.applyDelete?.(id);
      rows.delete(`${id}/${installationId}`);
      return options.deleteStatus ?? 204;
    },
    recover: (id, notice) => {
      if (notice) recoveries.set(id, notice);
      else recoveries.delete(id);
    },
    report: (id, status) => {
      reports.set(id, status);
      if (id === home && status === "off") cleared.resolve();
    },
    sleep: () => options.abandonedPutGrace ?? Promise.resolve(),
  });
  return {
    controller,
    preference,
    rows,
    requests,
    reports,
    recoveries,
    putInstallations,
    nativeStarted: nativeStarted.promise,
    signingStarted: signingStarted.promise,
    putStarted: putStarted.promise,
    firstDelete,
    cleared: cleared.promise,
    loads,
    enable: (id: EnvironmentId) => controller.update(id, () => defaultIosPushPreference),
  };
}

it("retries a lost 204 using the same installation and records one registration", async () => {
  let first = true;
  const fixture = setup({
    afterPut: () => {
      if (first) {
        first = false;
        throw new Error("Reply lost after applying PUT");
      }
    },
  });
  await fixture.enable(home);
  expect(fixture.preference.get(home)).toMatchObject({ registration: "new" });
  expect(fixture.rows.size).toBe(1);
  await fixture.controller.sync(home);
  expect(fixture.requests).toEqual(["PUT home/phone", "PUT home/phone"]);
  expect(fixture.putInstallations).toEqual(["phone", "phone"]);
  expect(fixture.rows.size).toBe(1);
  expect(fixture.preference.get(home)).toMatchObject({ registration: "registered" });
});

it.effect.each(["PUT", "DELETE"] as const)("finishes with DELETE when %s applies first", (first) =>
  Effect.gen(function* () {
    const put = Promise.withResolvers<void>();
    const remove = Promise.withResolvers<void>();
    const deleteApplied = Promise.withResolvers<void>();
    const fixture = setup({
      applyPut: () => put.promise,
      applyDelete: async () => {
        await remove.promise;
        deleteApplied.resolve();
      },
    });
    const enabling = fixture.enable(home);
    yield* Effect.promise(() => fixture.putStarted);
    const disabling = yield* fixture.controller.disable(home).pipe(Effect.forkChild);
    yield* Effect.promise(() => fixture.firstDelete.get(home)!.promise);
    if (first === "PUT") {
      put.resolve();
      yield* Effect.promise(() => enabling);
      remove.resolve();
    } else {
      remove.resolve();
      yield* Effect.promise(() => deleteApplied.promise);
      put.resolve();
      yield* Effect.promise(() => enabling);
    }
    expect(yield* Fiber.join(disabling)).toBe("off");
    expect(fixture.requests).toEqual(["PUT home/phone", "DELETE home/phone", "DELETE home/phone"]);
    expect(fixture.rows.size).toBe(0);
    expect(fixture.preference.has(home)).toBe(false);
    expect(fixture.reports.get(home)).toBe("off");
  }),
);

it.effect("waits out an abandoned PUT before the DELETE that confirms removal", () =>
  Effect.gen(function* () {
    const grace = Promise.withResolvers<void>();
    let abandon = false;
    const fixture = setup({
      abandonedPutGrace: grace.promise,
      applyPut: async () => {
        if (abandon) throw new Error("PUT timed out");
      },
    });
    yield* Effect.promise(() => fixture.enable(home));
    abandon = true;
    yield* Effect.promise(() => fixture.controller.sync(home));
    expect(fixture.reports.get(home)).toBe("waiting");

    const disabling = yield* fixture.controller.disable(home).pipe(Effect.forkChild);
    yield* Effect.promise(() => fixture.firstDelete.get(home)!.promise);
    yield* TestClock.adjust("10 seconds");
    expect(yield* Fiber.join(disabling)).toBe("pending-unregister");
    expect(fixture.requests).toEqual(["PUT home/phone", "PUT home/phone", "DELETE home/phone"]);

    grace.resolve();
    yield* Effect.promise(() => fixture.cleared);
    expect(fixture.requests).toEqual([
      "PUT home/phone",
      "PUT home/phone",
      "DELETE home/phone",
      "DELETE home/phone",
    ]);
    expect(fixture.preference.has(home)).toBe(false);
  }),
);

// The re-enable PUT is a plain promise chain, so asserting it has not dispatched can only give
// that chain a fixed number of turns.
const flushMicrotasks = function* () {
  for (let turn = 0; turn < 30; turn++) yield* Effect.promise(() => Promise.resolve());
};

// Disables after an abandoned PUT and holds the confirming DELETE that follows its grace.
const holdConfirmingDelete = (onNativeRead?: (reads: number) => void) =>
  Effect.gen(function* () {
    const grace = Promise.withResolvers<void>();
    const confirmingStarted = Promise.withResolvers<void>();
    const confirmingLands = Promise.withResolvers<void>();
    let abandon = false;
    let deletes = 0;
    const fixture = setup({
      abandonedPutGrace: grace.promise,
      ...(onNativeRead && { onNativeRead }),
      applyPut: async () => {
        if (abandon) throw new Error("PUT timed out");
      },
      applyDelete: async () => {
        if (++deletes !== 2) return;
        confirmingStarted.resolve();
        await confirmingLands.promise;
      },
    });
    yield* Effect.promise(() => fixture.enable(home));
    abandon = true;
    yield* Effect.promise(() => fixture.controller.sync(home));
    abandon = false;

    const disabling = yield* fixture.controller.disable(home).pipe(Effect.forkChild);
    yield* Effect.promise(() => fixture.firstDelete.get(home)!.promise);
    yield* TestClock.adjust("10 seconds");
    expect(yield* Fiber.join(disabling)).toBe("pending-unregister");
    grace.resolve();
    yield* Effect.promise(() => confirmingStarted.promise);
    return { fixture, land: confirmingLands.resolve };
  });

it.effect("joins the removal in flight instead of racing its confirming DELETE", () =>
  Effect.gen(function* () {
    const { fixture, land } = yield* holdConfirmingDelete();
    const retry = fixture.controller.sync(home);
    land();
    yield* Effect.promise(() => retry);
    yield* Effect.promise(() => fixture.cleared);
    expect(fixture.requests).toEqual([
      "PUT home/phone",
      "PUT home/phone",
      "DELETE home/phone",
      "DELETE home/phone",
    ]);
    expect(fixture.preference.has(home)).toBe(false);
  }),
);

it.effect("holds a re-enable's PUT until the confirming DELETE lands", () =>
  Effect.gen(function* () {
    const reenableRead = Promise.withResolvers<void>();
    const { fixture, land } = yield* holdConfirmingDelete((reads) => {
      if (reads === 3) reenableRead.resolve();
    });
    const enabling = fixture.enable(home);
    yield* Effect.promise(() => reenableRead.promise);
    yield* flushMicrotasks();
    expect(fixture.requests).toEqual([
      "PUT home/phone",
      "PUT home/phone",
      "DELETE home/phone",
      "DELETE home/phone",
    ]);
    land();
    yield* Effect.promise(() => enabling);
    expect(fixture.requests).toEqual([
      "PUT home/phone",
      "PUT home/phone",
      "DELETE home/phone",
      "DELETE home/phone",
      "PUT home/phone",
    ]);
    expect(fixture.rows.size).toBe(1);
    expect(fixture.preference.get(home)).toMatchObject({
      state: "enabled",
      registration: "registered",
    });
  }),
);

it("records an owner added before an abandoned PUT as tentative", async () => {
  let reply: { status: number; owner: IosPushOwner } = { status: 204, owner: lanOwner };
  let abandon = false;
  const fixture = setup({
    putReply: () => reply,
    applyPut: async () => {
      if (abandon) throw new Error("PUT timed out");
    },
  });
  await fixture.enable(home);
  reply = { status: 204, owner };
  abandon = true;
  await fixture.controller.sync(home);
  expect(fixture.preference.get(home)).toEqual(hybrid);
});

it.effect.each([
  [
    204,
    {
      ...defaultIosPushPreference,
      registration: "registered",
      installationId: "phone",
      owners: [lanOwner],
    },
  ],
  [
    404,
    {
      ...defaultIosPushPreference,
      registration: "registered",
      installationId: "phone",
      owners: [lanOwner],
    },
  ],
  [403, hybrid],
  [0, hybrid],
] as const)(
  "keeps the LAN enrollment when the departing owner's DELETE returns %s",
  ([status, expected]) =>
    Effect.gen(function* () {
      const fixture = setup();
      fixture.preference.set(home, hybrid);
      const removedAs: (readonly IosPushOwner[])[] = [];
      yield* fixture.controller.forgetOwners(home, [owner], {
        installationId: "phone",
        remove: async (_installationId, _canDispatch, owners) => {
          removedAs.push(owners);
          return status;
        },
      });
      expect(removedAs).toEqual([[owner]]);
      expect(fixture.preference.get(home)).toEqual(expected);
      expect(fixture.recoveries.size).toBe(0);
    }),
);

it.effect("keeps the unresolved departing owner when no credential can send its DELETE", () =>
  Effect.gen(function* () {
    const fixture = setup();
    fixture.preference.set(home, hybrid);
    yield* fixture.controller.forgetOwners(home, [owner], {
      installationId: "phone",
      remove: null,
    });
    expect(fixture.preference.get(home)).toEqual(hybrid);
  }),
);

it.effect("sends the departing DELETE and returns at the deadline while the write stalls", () =>
  Effect.gen(function* () {
    const fixture = setup({ write: () => new Promise(() => {}) });
    fixture.preference.set(home, hybrid);
    const removedAs: (readonly IosPushOwner[])[] = [];
    const forgetting = yield* fixture.controller
      .forgetOwners(home, [owner], {
        installationId: "phone",
        remove: async (_installationId, _canDispatch, owners) => {
          removedAs.push(owners);
          return 204;
        },
      })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(forgetting);
    expect(removedAs).toEqual([[owner]]);
  }),
);

it.effect.each([204, 403])(
  "keeps the LAN enrollment when a relay PUT held across forgetOwners returns %s",
  (status) =>
    Effect.gen(function* () {
      const relayPutStarted = Promise.withResolvers<void>();
      const releaseRelayPut = Promise.withResolvers<void>();
      let reply: { status: number; owner: IosPushOwner } = { status: 204, owner: lanOwner };
      let hold = false;
      let relayHolds = false;
      const fixture = setup({
        putReply: () => reply,
        applyPut: async () => {
          if (!hold) return;
          relayPutStarted.resolve();
          await releaseRelayPut.promise;
          relayHolds = status === 204;
        },
      });
      yield* Effect.promise(() => fixture.enable(home));
      reply = { status, owner };
      hold = true;
      const syncing = fixture.controller.sync(home);
      yield* Effect.promise(() => relayPutStarted.promise);

      const deletes: boolean[] = [];
      const firstDelete = Promise.withResolvers<void>();
      const forgetting = yield* fixture.controller
        .forgetOwners(home, [owner], {
          installationId: "phone",
          remove: async (_installationId, canDispatch) => {
            if (!canDispatch()) return 0;
            deletes.push(relayHolds);
            firstDelete.resolve();
            return relayHolds ? 204 : 403;
          },
        })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => firstDelete.promise);
      releaseRelayPut.resolve();
      yield* Fiber.join(forgetting);
      yield* Effect.promise(() => syncing);

      expect(deletes).toEqual([false, status === 204]);
      expect(fixture.preference.get(home)).toEqual(
        status === 204
          ? {
              ...defaultIosPushPreference,
              registration: "registered",
              installationId: "phone",
              owners: [lanOwner],
            }
          : hybrid,
      );
    }),
);

it.effect("waits out the grace of a PUT that times out after its DELETE starts", () =>
  Effect.gen(function* () {
    const grace = Promise.withResolvers<void>();
    const putSent = Promise.withResolvers<void>();
    const timeout = Promise.withResolvers<void>();
    let hold = false;
    const fixture = setup({
      abandonedPutGrace: grace.promise,
      applyPut: async () => {
        if (!hold) return;
        putSent.resolve();
        await timeout.promise;
        throw new Error("PUT timed out");
      },
    });
    yield* Effect.promise(() => fixture.enable(home));
    hold = true;
    const syncing = fixture.controller.sync(home);
    yield* Effect.promise(() => putSent.promise);
    const disabling = yield* fixture.controller.disable(home).pipe(Effect.forkChild);
    yield* Effect.promise(() => fixture.firstDelete.get(home)!.promise);
    timeout.resolve();
    yield* Effect.promise(() => syncing);
    yield* flushMicrotasks();
    expect(fixture.requests).toEqual(["PUT home/phone", "PUT home/phone", "DELETE home/phone"]);
    grace.resolve();
    expect(yield* Fiber.join(disabling)).toBe("off");
    expect(fixture.requests).toHaveLength(4);
  }),
);

it.effect("holds a PUT until a superseded removal's DELETE lands", () =>
  Effect.gen(function* () {
    const firstLands = Promise.withResolvers<void>();
    const reenableRead = Promise.withResolvers<void>();
    let deletes = 0;
    const fixture = setup({
      applyDelete: async () => {
        if (++deletes === 1) await firstLands.promise;
      },
      onNativeRead: (reads) => {
        if (reads === 2) reenableRead.resolve();
      },
    });
    yield* Effect.promise(() => fixture.enable(home));
    const first = yield* fixture.controller.disable(home).pipe(Effect.forkChild);
    yield* Effect.promise(() => fixture.firstDelete.get(home)!.promise);
    expect(yield* fixture.controller.disable(home)).toBe("off");
    const enabling = fixture.enable(home);
    yield* Effect.promise(() => reenableRead.promise);
    yield* flushMicrotasks();
    expect(fixture.requests).toEqual(["PUT home/phone", "DELETE home/phone", "DELETE home/phone"]);
    firstLands.resolve();
    yield* Effect.promise(() => enabling);
    yield* Fiber.join(first);
    expect(fixture.requests.at(-1)).toBe("PUT home/phone");
    expect(fixture.rows.size).toBe(1);
  }),
);

it.effect("does not register a departing owner from a sync that outlives forgetOwners", () =>
  Effect.gen(function* () {
    const sent = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<number>();
    const signing = Promise.withResolvers<void>();
    const fixture = setup({ signingGate: signing.promise });
    fixture.preference.set(home, hybrid);
    const remove = () => {
      sent.resolve();
      return answer.promise;
    };
    const forgetting = yield* fixture.controller
      .forgetOwners(home, [owner], { installationId: "phone", remove })
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => sent.promise);
    const syncing = fixture.controller.sync(home);
    yield* Effect.promise(() => fixture.signingStarted);
    answer.resolve(403);
    yield* Fiber.join(forgetting);
    signing.resolve();
    yield* Effect.promise(() => syncing);
    expect(fixture.requests).toEqual([]);
    expect(fixture.preference.get(home)).toEqual(hybrid);
  }),
);

it("keeps a legacy record's tentative owners when appending another", async () => {
  const third = { accountId: "b", sessionId: AuthSessionId.make("session-b") };
  const fixture = setup({
    putReply: () => ({ status: 204, owner: third }),
    applyPut: () => Promise.reject(new Error("PUT timed out")),
  });
  const { tentativeOwners: _legacy, ...legacy } = hybrid;
  fixture.preference.set(home, { ...legacy, owners: [owner, lanOwner] });
  await fixture.controller.sync(home);
  expect(fixture.preference.get(home)).toMatchObject({ tentativeOwners: [lanOwner, third] });
});

it("keeps an iosPushV1-only host on the relay path", async () => {
  const fixture = setup({ oldHost: true });
  await fixture.enable(home);
  expect(fixture.requests).toEqual([]);
  expect(fixture.reports.get(home)).toBe("unavailable");
});

it.effect(
  "starts outgoing DELETEs in parallel, caps waiting at ten seconds and clears on a late 204",
  () =>
    Effect.gen(function* () {
      const slow = Promise.withResolvers<void>();
      const fixture = setup({
        applyDelete: (id) => (id === home ? slow.promise : Promise.resolve()),
      });
      yield* Effect.promise(() => Promise.all([fixture.enable(home), fixture.enable(work)]));
      const teardown = yield* fixture.controller
        .disableMany([home, work].map((id) => [id, { discardCredentials: true, label: id }]))
        .pipe(Effect.forkChild);
      yield* Effect.forEach(
        fixture.firstDelete.values(),
        ({ promise }) => Effect.promise(() => promise),
        { concurrency: 2 },
      );
      yield* TestClock.adjust("9999 millis");
      expect(fixture.preference.get(home)).toMatchObject({ state: "pending-unregister" });
      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(teardown)).toEqual([
        Exit.succeed("revoke-needed"),
        Exit.succeed("off"),
      ]);
      expect(fixture.recoveries.get(home)).toEqual({
        state: "revoke-needed",
        label: "home",
        owners: [owner],
        installationId: "phone",
      });
      expect(fixture.preference.has(work)).toBe(false);
      slow.resolve();
      yield* Effect.promise(() => fixture.cleared);
      expect(fixture.preference.has(home)).toBe(false);
    }),
);

it.effect.each(["native token", "native proof"] as const)(
  "does not wait for a stuck %s read before teardown",
  (phase) =>
    Effect.gen(function* () {
      const gate = Promise.withResolvers<void>();
      const fixture = setup(
        phase === "native token" ? { nativeGate: gate.promise } : { signingGate: gate.promise },
      );
      const homeEnable = fixture.enable(home);
      const workEnable = fixture.enable(work);
      yield* Effect.promise(() =>
        phase === "native token" ? fixture.nativeStarted : fixture.signingStarted,
      );
      const teardown = yield* Effect.all(
        [
          fixture.controller.disable(home),
          fixture.controller.disable(work, { discardCredentials: true }),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.timeoutOption("1 second"), Effect.forkChild);
      yield* TestClock.adjust("1 second");
      const disabled = yield* Fiber.join(teardown);
      gate.resolve();
      yield* Effect.promise(() => Promise.all([homeEnable, workEnable]));
      expect(disabled.valueOrUndefined).toEqual(["off", "off"]);
      expect(fixture.requests).toEqual([]);
      expect(fixture.preference.size).toBe(0);
    }),
);

it.effect(
  "dispatches DELETE and publishes recovery at ten seconds even while the intent write is stuck",
  () =>
    Effect.gen(function* () {
      const writing = Promise.withResolvers<void>();
      const fixture = setup({
        write: (next) => {
          if (next?.state !== "pending-unregister") return Promise.resolve();
          writing.resolve();
          return new Promise(() => {});
        },
      });
      yield* Effect.promise(() => fixture.enable(home));
      const teardown = yield* fixture.controller
        .disable(home, { discardCredentials: true })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => writing.promise);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(teardown)).toBe("revoke-needed");
      expect(fixture.requests).toEqual(["PUT home/phone", "DELETE home/phone"]);
      expect(fixture.recoveries.get(home)?.state).toBe("revoke-needed");
    }),
);

it.effect("keeps a recovery notice and the original owner when teardown persistence fails", () =>
  Effect.gen(function* () {
    const fixture = setup({
      write: async (next) => {
        if (next?.state === "pending-unregister" || next?.state === "revoke-needed")
          throw new Error("disk busy");
      },
    });
    yield* Effect.promise(() => fixture.enable(home));
    expect(
      yield* fixture.controller.disable(home, { discardCredentials: true, remove: null }),
    ).toBe("revoke-needed");
    expect(fixture.recoveries.get(home)).toMatchObject({ state: "revoke-needed", owners: [owner] });
    expect(fixture.preference.get(home)).toMatchObject({ state: "enabled", owners: [owner] });
  }),
);

it.effect.each([false, true])("removes an offline host unless reading fails (%s)", (fails) =>
  Effect.gen(function* () {
    const read = () => Promise.reject(new Error("read failed"));
    const fixture = setup({ connection: "offline", ...(fails && { read }) });
    const known = { installationId: "phone", owners: [owner] };
    fixture.preference.set(home, { ...defaultIosPushPreference, ...known });
    const results = yield* fixture.controller.disableMany([[home, { discardCredentials: true }]]);
    expect(results).toEqual([Exit.succeed(fails ? "read-failed" : "revoke-needed")]);
    const paired = new Map([[home, "credential"]]);
    const ready = Promise.resolve(canDiscardIosPushCredentials(results));
    yield* Effect.promise(() => removeAfterIosPushCleanup(ready, () => paired.delete(home)));
    expect(paired.has(home)).toBe(fails);
    if (!fails) expect(fixture.preference.get(home)).toEqual({ ...known, state: "revoke-needed" });
  }),
);

it.effect("keeps the host's PUT and DELETE on the persisted ID after Keychain changes", () =>
  Effect.gen(function* () {
    let keychainId = "phone-x";
    const fixture = setup({ keychainId: () => keychainId });
    yield* Effect.promise(() => fixture.enable(home));
    keychainId = "phone-y";
    yield* Effect.promise(() => fixture.controller.sync(home));
    expect(yield* fixture.controller.disable(home)).toBe("off");
    expect(fixture.requests).toEqual([
      "PUT home/phone-x",
      "PUT home/phone-x",
      "DELETE home/phone-x",
    ]);
    expect(fixture.rows.size).toBe(0);
  }),
);

it.effect.each(["opt-out", "account switch"] as const)(
  "ignores an iOS permission granted after %s",
  (departure) =>
    Effect.gen(function* () {
      const fixture = setup();
      const permission = Promise.withResolvers<boolean>();
      let ownerIsCurrent = true;
      const enabling = fixture.controller.enable(
        home,
        () => permission.promise,
        () => ownerIsCurrent,
      );
      if (departure === "opt-out") yield* fixture.controller.disable(home);
      else ownerIsCurrent = false;
      permission.resolve(true);
      yield* Effect.promise(() => enabling);
      expect(fixture.preference.has(home)).toBe(false);
      expect(fixture.requests).toEqual([]);
    }),
);

it("does not dispatch an enabled tap under a replacement session while signing", async () => {
  const signing = Promise.withResolvers<void>();
  const fixture = setup({ signingGate: signing.promise });
  let ownerIsCurrent = true;
  const enabling = fixture.controller.enable(
    home,
    async () => true,
    () => ownerIsCurrent,
    "Home",
    "a",
  );
  await fixture.signingStarted;
  ownerIsCurrent = false;
  signing.resolve();
  await enabling;
  expect(fixture.requests).toEqual([]);
  expect(fixture.preference.get(home)).toMatchObject({ intentAccountId: "a" });
});

it.effect("times out the entire native registration read and retries it on the next sync", () =>
  Effect.gen(function* () {
    const entered = Promise.withResolvers<void>();
    let calls = 0;
    const read = readNativeIosPushRegistration(async () => {
      if (++calls === 1) {
        entered.resolve();
        return new Promise(() => {});
      }
      return native;
    });
    const first = yield* read.pipe(Effect.forkChild);
    yield* Effect.promise(() => entered.promise);
    yield* TestClock.adjust("10 seconds");
    expect(first.pollUnsafe()).toEqual(Exit.succeed("unavailable"));
    expect(yield* read).toEqual(native);
  }),
);

it("retains the independent LAN owner when a relay registration is rejected", async () => {
  const lan = { accountId: null, sessionId: AuthSessionId.make("lan-session") };
  let reply: { status: number; owner: IosPushOwner } = { status: 204, owner: lan };
  const fixture = setup({ putReply: () => reply });
  await fixture.enable(home);
  reply = { status: 403, owner };
  await fixture.controller.sync(home);
  expect(fixture.preference.get(home)).toMatchObject({
    state: "enabled",
    registration: "rejected",
    owners: [lan],
  });
});

it.effect("clears a host registration after a DELETE 404 from a downgraded host", () =>
  Effect.gen(function* () {
    const fixture = setup({ deleteStatus: 404 });
    yield* Effect.promise(() => fixture.enable(home));
    expect(yield* fixture.controller.disable(home)).toBe("off");
    expect(fixture.requests).toEqual(["PUT home/phone", "DELETE home/phone"]);
    expect(fixture.preference.has(home)).toBe(false);
  }),
);

it("forgets only preferences no host can still hold once the host is removed", async () => {
  const fixture = setup();
  const revoke = EnvironmentId.make("revoke");
  const intent = { ...defaultIosPushPreference, intentAccountId: "a" };
  fixture.preference.set(home, intent);
  fixture.preference.set(work, {
    ...defaultIosPushPreference,
    installationId: "phone",
    owners: [owner],
  });
  fixture.preference.set(revoke, { state: "revoke-needed", label: "Old host" });
  await Promise.all([home, work, revoke].map((id) => fixture.controller.forgetRemoved(id)));
  expect([...fixture.preference.keys()]).toEqual([work, revoke]);
});

it.effect("abandons a removal whose preference read resolves after the timeout", () =>
  Effect.gen(function* () {
    const read = Promise.withResolvers<IosPushPreference | undefined>();
    const fixture = setup({ read: () => read.promise });
    const known = { ...defaultIosPushPreference, installationId: "phone", owners: [owner] };
    fixture.preference.set(home, known);
    const removal = yield* fixture.controller
      .disable(home, { discardCredentials: true })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("10 seconds");
    expect(yield* Fiber.join(removal)).toBe("read-failed");

    read.resolve(known);
    // Removal awaited this read first, so its continuation has run once ours resumes.
    yield* Effect.promise(() => fixture.loads[0]!);
    expect(fixture.reports.has(home)).toBe(false);
    expect(fixture.requests).toEqual([]);
    expect(fixture.preference.get(home)).toEqual(known);

    expect(yield* fixture.controller.disable(home, { discardCredentials: true })).toBe("off");
    expect(fixture.requests).toEqual(["DELETE home/phone"]);
  }),
);

it.effect("finishes a disable whose preference read resolves after the timeout", () =>
  Effect.gen(function* () {
    const read = Promise.withResolvers<IosPushPreference | undefined>();
    const fixture = setup({ read: () => read.promise });
    const known = { ...defaultIosPushPreference, installationId: "phone", owners: [owner] };
    fixture.preference.set(home, known);
    const disabling = yield* fixture.controller.disable(home).pipe(Effect.forkChild);
    yield* TestClock.adjust("10 seconds");
    expect(yield* Fiber.join(disabling)).toBe("read-failed");

    read.resolve(known);
    yield* Effect.promise(() => fixture.cleared);
    expect(fixture.requests).toEqual(["DELETE home/phone"]);
    expect(fixture.preference.has(home)).toBe(false);
  }),
);
