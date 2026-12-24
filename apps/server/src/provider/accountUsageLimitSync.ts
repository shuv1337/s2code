import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CanonicalIsoDateTime,
  type ProviderAccountUsageLimitRecord,
} from "@t3tools/contracts/orchestratorMcp";
import type {
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceConfigMap,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { providerAccountKey } from "@t3tools/shared/providerAccount";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const DEFAULT_SPENT_MESSAGE = "Usage limit reached.";

/** How far ahead of this clock a state may be stamped; a later one is refused or clamped. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;

const isCanonicalTime = Schema.is(CanonicalIsoDateTime);

/** `text` as a peer will read it, or undefined when it names no time one could. */
const canonicalTime = (text: string | undefined): string | undefined => {
  const time = text === undefined ? undefined : Option.getOrUndefined(DateTime.make(text));
  const iso = time === undefined ? undefined : DateTime.formatIso(time);
  return iso !== undefined && isCanonicalTime(iso) ? iso : undefined;
};

/** A spent state whose quota has reset since; it is neither stored nor applied. */
export const isExpired = (record: ProviderAccountUsageLimitRecord, nowMs: number): boolean =>
  record.spent && record.resetAt !== undefined && Date.parse(record.resetAt) <= nowMs;

/** Whether this environment takes `record`: readable, not from too far ahead, and not expired. */
export const isAcceptable = (record: ProviderAccountUsageLimitRecord, nowMs: number): boolean =>
  isCanonicalTime(record.changedAt) &&
  (record.resetAt === undefined || isCanonicalTime(record.resetAt)) &&
  Date.parse(record.changedAt) <= nowMs + MAX_CLOCK_SKEW_MS &&
  !isExpired(record, nowMs);

/** Whether `next` replaces `current` as an account's state: newer wins, then the larger origin id. */
export const supersedes = (
  next: ProviderAccountUsageLimitRecord,
  current: ProviderAccountUsageLimitRecord | undefined,
): boolean => {
  // An unreadable time compares false against everything, so stored it could never be replaced.
  const nextMs = Date.parse(next.changedAt);
  if (!Number.isFinite(nextMs)) return false;
  const currentMs = current === undefined ? Number.NaN : Date.parse(current.changedAt);
  if (current === undefined || !Number.isFinite(currentMs)) return true;
  return nextMs !== currentMs
    ? nextMs > currentMs
    : next.origin.environmentId > current.origin.environmentId;
};

/**
 * When a change made here at `atMs` takes effect: then, but always after the state it replaces,
 * so a user acting on a state another environment reported wins over it whatever the two clocks
 * say. Never beyond what a peer accepts from this clock.
 */
export const localChangeTime = (
  nowMs: number,
  current: ProviderAccountUsageLimitRecord | undefined,
  atMs = nowMs,
): string => {
  const at = Number.isFinite(atMs) ? atMs : nowMs;
  const after = current === undefined ? Number.NaN : Date.parse(current.changedAt) + 1;
  const ms = Number.isFinite(after) ? Math.max(at, after) : at;
  return DateTime.formatIso(DateTime.makeUnsafe(Math.min(ms, nowMs + MAX_CLOCK_SKEW_MS)));
};

export interface LocalTransition {
  readonly instanceId: ProviderInstanceId;
  readonly account: string;
  readonly driver: ProviderDriverKind;
  readonly spent: boolean;
  /** When the quota note this transition wrote, or for a re-enable cleared, was stamped. */
  readonly at: string;
  readonly message?: string;
  readonly resetAt?: string;
}

/** A note this environment wrote itself, for a quota it saw run out. */
const localNote = (instance: ProviderInstanceConfig) => {
  const note = instance.usageLimitDisabled;
  return note?.account !== undefined && note.reportedBy === undefined && instance.enabled === false
    ? { ...note, account: note.account, resetAt: canonicalTime(note.resetAt) }
    : undefined;
};

/**
 * Quota notes this environment wrote itself. At startup they cover a change that landed before
 * the previous run recorded it; the caller records one only when nothing newer is known.
 */
export const localSpentNotes = (instances: ProviderInstanceConfigMap): LocalTransition[] =>
  Object.entries(instances).flatMap(([instanceId, instance]) => {
    const note = localNote(instance);
    return note === undefined
      ? []
      : [
          {
            instanceId: instanceId as ProviderInstanceId,
            account: note.account,
            driver: instance.driver,
            spent: true,
            at: note.at,
            message: note.message,
            ...(note.resetAt === undefined ? {} : { resetAt: note.resetAt }),
          },
        ];
  });

/**
 * What changed here between two settings snapshots: a quota this environment saw run out, or an
 * instance the user turned back on after one ran out, here or elsewhere. Turning an instance off
 * by hand says nothing about its quota, so it is not a transition.
 */
export const localTransitions = (
  previous: ProviderInstanceConfigMap,
  next: ProviderInstanceConfigMap,
): LocalTransition[] =>
  Object.entries(next).flatMap(([key, instance]): LocalTransition[] => {
    const instanceId = key as ProviderInstanceId;
    const before = previous[instanceId]?.usageLimitDisabled;
    const note = localNote(instance);
    if (note !== undefined && (before?.at !== note.at || before.account !== note.account)) {
      return [
        {
          instanceId,
          account: note.account,
          driver: instance.driver,
          spent: true,
          at: note.at,
          message: note.message,
          ...(note.resetAt === undefined ? {} : { resetAt: note.resetAt }),
        },
      ];
    }
    if (
      before?.account !== undefined &&
      instance.usageLimitDisabled === undefined &&
      instance.enabled !== false
    ) {
      return [
        {
          instanceId,
          account: before.account,
          driver: instance.driver,
          spent: false,
          at: before.at,
        },
      ];
    }
    return [];
  });

export type RecordChange = "disable" | "enable";

/**
 * `instance` as `record` leaves it, or undefined when the record does not change it. Run again on
 * the instance as it is when written, so an edit the user made meanwhile is kept, and only the
 * enabled flag and quota note ever change.
 */
export const applyToInstance = (
  record: ProviderAccountUsageLimitRecord,
  change: RecordChange,
  instance: ProviderInstanceConfig | undefined,
): ProviderInstanceConfig | undefined => {
  if (instance === undefined || instance.driver !== record.driver) return undefined;
  const note = instance.usageLimitDisabled;
  if (change === "enable") {
    if (
      instance.enabled !== false ||
      note?.account !== record.account ||
      Date.parse(note.at) > Date.parse(record.changedAt)
    ) {
      return undefined;
    }
    const { usageLimitDisabled: _note, ...rest } = instance;
    return { ...rest, enabled: true };
  }
  if (instance.disableOnUsageLimit !== true || instance.enabled === false || note !== undefined) {
    return undefined;
  }
  return {
    ...instance,
    enabled: false,
    usageLimitDisabled: {
      at: record.changedAt,
      message: record.message ?? DEFAULT_SPENT_MESSAGE,
      account: record.account,
      reportedBy: record.origin.label,
      ...(record.resetAt === undefined ? {} : { resetAt: record.resetAt }),
    },
  };
};

/** The account each pool member was last checked against a spent record as, or `TURNED_OFF`. */
export type CheckedAccounts = Readonly<Record<string, string>>;
const TURNED_OFF = "off";

export interface RecordApplication {
  readonly changes: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly change: RecordChange;
  }>;
  readonly checked: CheckedAccounts;
}

/**
 * A reset turns back on what a quota note for it turned off. A spent account turns off each
 * enabled pool member newly signed in to it, as a local quota failure would; a member that was
 * off for this account and is on again was turned on by the user, and stays on.
 */
export const applyRecord = (input: {
  readonly record: ProviderAccountUsageLimitRecord;
  readonly self: EnvironmentId;
  readonly instances: ProviderInstanceConfigMap;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly checked: CheckedAccounts;
}): RecordApplication => {
  const { record } = input;
  const changes: Array<RecordApplication["changes"][number]> = [];
  if (record.origin.environmentId === input.self) return { changes, checked: input.checked };
  // Rebuilt from current members only, so an id reused after a removal starts unchecked.
  const checked: Record<string, string> = {};
  for (const [key, instance] of Object.entries(input.instances)) {
    const instanceId = key as ProviderInstanceId;
    if (!record.spent) {
      if (applyToInstance(record, "enable", instance) !== undefined) {
        changes.push({ instanceId, change: "enable" });
      }
      continue;
    }
    if (instance.driver !== record.driver || instance.disableOnUsageLimit !== true) continue;
    const previous = input.checked[instanceId];
    const provider = input.providers.find((entry) => entry.instanceId === instanceId);
    // A disabled member's probe reports no account, and an unfinished probe none yet.
    const account =
      instance.enabled === false || provider === undefined || provider.auth.status === "unknown"
        ? undefined
        : providerAccountKey(provider);
    // Off only by its note, so turning it back on also stamps the reset that supersedes this.
    const kept =
      instance.enabled !== false
        ? (account ?? previous)
        : instance.usageLimitDisabled?.account === record.account
          ? TURNED_OFF
          : previous === TURNED_OFF
            ? undefined
            : previous;
    if (kept !== undefined) checked[instanceId] = kept;
    if (account === undefined) continue;
    if (previous === TURNED_OFF || previous === account || account !== record.account) continue;
    if (applyToInstance(record, "disable", instance) !== undefined) {
      changes.push({ instanceId, change: "disable" });
    }
  }
  return { changes, checked };
};
