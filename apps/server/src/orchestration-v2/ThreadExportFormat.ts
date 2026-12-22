import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** Where exports live, under the server's state folder. */
export const THREAD_EXPORT_DIRECTORY = "transcripts";
export const THREAD_EXPORT_SCHEMA_VERSION = "s2code-thread-export.v1";
const THREAD_EXPORT_FILE_SUFFIX = ".jsonl.zst";

const ZERO_REVISION = "0".repeat(64);
const REVISION_SLOT = `"exportRevision":"`;
const FILE_NAME_PREFIX_BYTES = 64;
const FILE_NAME_HASH_CHARS = 32;
// Stored instants are already in this form; anything looser would be date guessing.
// What `threadExportFileName` can produce, and so the only names the writer accepts.
const FILE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}__([0-9a-f]{32})\.jsonl\.zst$/;
const RFC_3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const ThreadExportRecordType = Schema.Literals(["header", "run", "message", "turn_item"]);
type ThreadExportRecordType = typeof ThreadExportRecordType.Type;

const ThreadExportFailureCategory = Schema.Literals([
  "non_finite_number",
  "invalid_timestamp",
  "invalid_field",
  "colliding_keys",
  "unsupported_value",
]);
type ThreadExportFailureCategory = typeof ThreadExportFailureCategory.Type;

/** Exports are unredacted, so this names the thread by hash and never carries a body, title or ID. */
export class ThreadExportFormatError extends Schema.TaggedError<ThreadExportFormatError>()(
  "ThreadExportFormatError",
  {
    threadIdHash: Schema.String,
    recordType: ThreadExportRecordType,
    category: ThreadExportFailureCategory,
  },
) {
  override get message(): string {
    return `Cannot export thread ${this.threadIdHash}: ${this.category} in a ${this.recordType} record.`;
  }
}

/** One thread's stored rows, payloads parsed with `JSON.parse` and otherwise untouched. */
export interface ThreadExportSnapshot {
  readonly thread: {
    readonly threadId: string;
    readonly projectId: string;
    readonly title: string;
    readonly providerInstanceId: string;
    readonly createdAt: string;
    readonly archivedAt: string | null;
    readonly deletedAt: string | null;
    readonly payload: unknown;
  };
  readonly project: { readonly path: string; readonly name: string } | null;
  readonly providerThreads: ReadonlyArray<{
    readonly providerThreadId: string;
    readonly driver: string | null;
    readonly providerInstanceId: string | null;
    readonly payload: unknown;
  }>;
  readonly runs: ReadonlyArray<{
    readonly runId: string;
    readonly ordinal: number;
    readonly providerInstanceId: string;
    readonly providerThreadId: string | null;
    readonly status: string;
    readonly requestedAt: string;
    readonly completedAt: string | null;
    readonly payload: unknown;
  }>;
  readonly messages: ReadonlyArray<{
    readonly messageId: string;
    readonly runId: string | null;
    readonly role: string;
    readonly streaming: boolean;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly payload: unknown;
  }>;
  readonly turnItems: ReadonlyArray<{
    readonly turnItemId: string;
    readonly runId: string | null;
    readonly ordinal: number;
    readonly type: string;
    readonly status: string;
    readonly updatedAt: string;
    readonly payload: unknown;
    /** The stored text `payload` came from, when the reader was asked for it. Never exported. */
    readonly payloadJson?: string;
  }>;
}

export type ThreadExportEligibility = "exportable" | "evicted_stub" | "purged_tombstone";

export type ThreadExportResult =
  | {
      readonly _tag: "Skipped";
      readonly reason: Exclude<ThreadExportEligibility, "exportable">;
    }
  | {
      readonly _tag: "Serialized";
      readonly fileName: string;
      /** The uncompressed canonical stream. */
      readonly bytes: Uint8Array;
      readonly exportRevision: string;
      readonly counts: {
        readonly runs: number;
        readonly messages: number;
        readonly turnItems: number;
      };
    };

type JsonRecord = { readonly [key: string]: unknown };

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const field = (value: unknown, key: string): unknown =>
  isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;

const stringOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

const compareCodeUnits = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const encoder = new TextEncoder();

function fileNameOf(threadIdBytes: Uint8Array, threadIdHash: string): string {
  let prefix = "";
  for (const [index, byte] of threadIdBytes.subarray(0, FILE_NAME_PREFIX_BYTES).entries()) {
    const kept =
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2d ||
      byte === 0x5f ||
      (byte === 0x2e && index > 0);
    prefix += kept ? String.fromCharCode(byte) : "_";
  }
  return `${prefix}__${threadIdHash}${THREAD_EXPORT_FILE_SUFFIX}`;
}

const hashThreadId = Effect.fnUntraced(function* (threadId: string) {
  const digest = yield* Digest.Digest;
  const bytes = encoder.encode(threadId);
  const hash = (yield* digest.digestHex(Digest.sha256, bytes)).slice(0, FILE_NAME_HASH_CHARS);
  return { bytes, hash };
});

/** The one file name for a thread. Readers take the ID from the header, never from this name. */
export const threadExportFileName = Effect.fn("ThreadExportFormat.fileName")(function* (
  threadId: string,
) {
  const { bytes, hash } = yield* hashThreadId(threadId);
  return fileNameOf(bytes, hash);
});

/** The thread ID hash a valid export file name carries, or undefined for any other name. */
export const threadIdHashOfExportFileName = (fileName: string): string | undefined =>
  FILE_NAME.exec(fileName)?.[1];

/**
 * Whether a snapshot may replace the thread's export. A stubbed row holds a preview, not the
 * body, and a purged tombstone holds nothing: either would overwrite the only full copy.
 */
export function threadExportEligibility(snapshot: ThreadExportSnapshot): ThreadExportEligibility {
  const evicted = (row: { readonly payload: unknown }) =>
    isRecord(row.payload) && Object.hasOwn(row.payload, "evicted");
  if (snapshot.turnItems.some(evicted) || snapshot.messages.some(evicted)) return "evicted_stub";
  return snapshot.thread.deletedAt !== null &&
    snapshot.runs.length === 0 &&
    snapshot.messages.length === 0 &&
    snapshot.turnItems.length === 0
    ? "purged_tombstone"
    : "exportable";
}

interface Failure {
  readonly recordType: ThreadExportRecordType;
  readonly category: ThreadExportFailureCategory;
}

interface CanonicalState {
  category: ThreadExportFailureCategory | undefined;
}

// Keys go out in UTF-16 code unit order (the default sort), written pair by pair: rebuilding an
// object would let the engine move integer-like keys to the front.
function writeCanonical(value: unknown, out: Array<string>, state: CanonicalState): void {
  if (state.category !== undefined) return;
  if (value === null) {
    out.push("null");
  } else if (typeof value === "string") {
    out.push(JSON.stringify(value.toWellFormed()));
  } else if (typeof value === "number") {
    if (Number.isFinite(value)) out.push(JSON.stringify(value));
    else state.category = "non_finite_number";
  } else if (typeof value === "boolean") {
    out.push(value ? "true" : "false");
  } else if (Array.isArray(value)) {
    out.push("[");
    for (const [index, entry] of value.entries()) {
      if (index > 0) out.push(",");
      writeCanonical(entry, out, state);
      if (state.category !== undefined) return;
    }
    out.push("]");
  } else if (isRecord(value)) {
    const keys = Object.keys(value)
      .map((key) => ({ key, written: key.toWellFormed() }))
      .toSorted((left, right) => compareCodeUnits(left.written, right.written));
    out.push("{");
    for (const [index, { key, written }] of keys.entries()) {
      // Two keys that differ only in a lone surrogate would become one name.
      if (index > 0 && keys[index - 1]?.written === written) {
        state.category = "colliding_keys";
        return;
      }
      if (index > 0) out.push(",");
      out.push(JSON.stringify(written), ":");
      writeCanonical(value[key], out, state);
      if (state.category !== undefined) return;
    }
    out.push("}");
  } else {
    state.category = "unsupported_value";
  }
}

function canonicalLine(
  recordType: ThreadExportRecordType,
  record: unknown,
): Result.Result<string, Failure> {
  const out: Array<string> = [];
  const state: CanonicalState = { category: undefined };
  writeCanonical(record, out, state);
  return state.category === undefined
    ? Result.succeed(out.join(""))
    : Result.fail({ recordType, category: state.category });
}

/** A turn item payload as an export writes it, or none when an export cannot hold it. */
export const canonicalThreadExportPayload = (payload: unknown): Option.Option<string> =>
  Result.getSuccess(canonicalLine("turn_item", payload));

/** The header line `exportRevision` was hashed over: the same line with that value zeroed. */
export const zeroThreadExportRevision = (headerLine: string, exportRevision: string): string =>
  headerLine.replace(`${REVISION_SLOT}${exportRevision}"`, `${REVISION_SLOT}${ZERO_REVISION}"`);

const epochMillisOf = (value: string): number | undefined =>
  RFC_3339.test(value)
    ? Option.getOrUndefined(Option.map(DateTime.make(value), DateTime.toEpochMillis))
    : undefined;

const formatInstant = (epochMillis: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(epochMillis));

interface EncodedThreadExport {
  readonly stream: string;
  readonly revisionOffset: number;
}

function encodeThreadExport(
  snapshot: ThreadExportSnapshot,
): Result.Result<EncodedThreadExport, Failure> {
  const { thread } = snapshot;
  const state: { failure: Failure | undefined; latest: number } = {
    failure: undefined,
    latest: Number.NEGATIVE_INFINITY,
  };
  const fail = (recordType: ThreadExportRecordType, category: ThreadExportFailureCategory) => {
    state.failure ??= { recordType, category };
  };
  // Every envelope instant also feeds `header.updatedAt`, which is therefore content-derived.
  const instant = (recordType: ThreadExportRecordType, value: unknown): number => {
    const epochMillis = typeof value === "string" ? epochMillisOf(value) : undefined;
    if (epochMillis === undefined) {
      fail(recordType, "invalid_timestamp");
      return 0;
    }
    state.latest = Math.max(state.latest, epochMillis);
    return epochMillis;
  };
  const time = (recordType: ThreadExportRecordType, value: unknown): string =>
    formatInstant(instant(recordType, value));
  const optionalTime = (recordType: ThreadExportRecordType, value: unknown): string | null =>
    value === null || value === undefined ? null : time(recordType, value);

  const providerThreads = snapshot.providerThreads
    .map((row) => ({
      providerThreadId: row.providerThreadId,
      driver: row.driver ?? stringOrNull(field(row.payload, "driver")),
      providerInstanceId:
        row.providerInstanceId ?? stringOrNull(field(row.payload, "providerInstanceId")),
      nativeId: stringOrNull(field(field(row.payload, "nativeThreadRef"), "nativeId")),
    }))
    .toSorted((left, right) => compareCodeUnits(left.providerThreadId, right.providerThreadId));
  // A thread row has no driver and an instance ID does not spell one, so it is known only when
  // the thread's own provider threads agree on it.
  const driverOfInstance = (providerInstanceId: string): string | null => {
    const drivers = new Set(
      providerThreads
        .filter((row) => row.providerInstanceId === providerInstanceId && row.driver !== null)
        .map((row) => row.driver),
    );
    return drivers.size === 1 ? (drivers.values().next().value ?? null) : null;
  };

  const runs = snapshot.runs
    .toSorted(
      (left, right) => left.ordinal - right.ordinal || compareCodeUnits(left.runId, right.runId),
    )
    .map((row) => ({
      recordType: "run",
      runId: row.runId,
      ordinal: row.ordinal,
      providerInstanceId: row.providerInstanceId,
      providerThreadId: row.providerThreadId,
      driver:
        providerThreads.find((owned) => owned.providerThreadId === row.providerThreadId)?.driver ??
        driverOfInstance(row.providerInstanceId),
      model: stringOrNull(field(field(row.payload, "modelSelection"), "model")),
      status: row.status,
      requestedAt: time("run", row.requestedAt),
      startedAt: optionalTime("run", field(row.payload, "startedAt")),
      completedAt: optionalTime("run", row.completedAt),
    }));
  const runOrdinals = new Map(snapshot.runs.map((row) => [row.runId, row.ordinal]));

  const messages = snapshot.messages
    .map((row) => ({ row, createdAt: instant("message", row.createdAt) }))
    .toSorted(
      (left, right) =>
        left.createdAt - right.createdAt ||
        compareCodeUnits(left.row.messageId, right.row.messageId),
    )
    .map(({ row, createdAt }) => {
      const text = field(row.payload, "text");
      if (typeof text !== "string") fail("message", "invalid_field");
      return {
        recordType: "message",
        messageId: row.messageId,
        runId: row.runId,
        role: row.role,
        text,
        createdBy: stringOrNull(field(row.payload, "createdBy")),
        scheduledTaskId: stringOrNull(field(row.payload, "scheduledTaskId")),
        streaming: row.streaming,
        createdAt: formatInstant(createdAt),
        updatedAt: time("message", row.updatedAt),
      };
    });

  const turnItems = snapshot.turnItems
    .map((row) => ({
      row,
      runOrdinal: row.runId === null ? null : (runOrdinals.get(row.runId) ?? null),
    }))
    .toSorted(
      (left, right) =>
        (left.runOrdinal ?? Number.POSITIVE_INFINITY) -
          (right.runOrdinal ?? Number.POSITIVE_INFINITY) ||
        left.row.ordinal - right.row.ordinal ||
        compareCodeUnits(left.row.turnItemId, right.row.turnItemId),
    )
    .map(({ row, runOrdinal }) => ({
      recordType: "turn_item",
      turnItemId: row.turnItemId,
      runId: row.runId,
      runOrdinal,
      ordinal: row.ordinal,
      type: row.type,
      status: row.status,
      updatedAt: time("turn_item", row.updatedAt),
      payload: row.payload,
    }));

  const lineage = field(thread.payload, "lineage");
  const delegatedFrom = field(thread.payload, "delegatedFrom");
  const delegation = {
    environmentId: field(delegatedFrom, "environmentId"),
    threadId: field(delegatedFrom, "threadId"),
    title: field(delegatedFrom, "title"),
  };
  const workflowStep = field(lineage, "workflowStep");
  const createdAt = time("header", thread.createdAt);
  const settledAt = optionalTime("header", field(thread.payload, "settledAt"));
  const archivedAt = optionalTime("header", thread.archivedAt);
  const deletedAt = optionalTime("header", thread.deletedAt);
  if (state.failure !== undefined) return Result.fail(state.failure);

  const header = {
    recordType: "header",
    schemaVersion: THREAD_EXPORT_SCHEMA_VERSION,
    exportRevision: ZERO_REVISION,
    threadId: thread.threadId,
    projectId: thread.projectId,
    projectPath: snapshot.project?.path ?? null,
    projectName: snapshot.project?.name ?? null,
    title: thread.title,
    createdAt,
    updatedAt: formatInstant(state.latest),
    settledAt,
    settledOverride: stringOrNull(field(thread.payload, "settledOverride")),
    archivedAt,
    deletedAt,
    providerInstanceId: thread.providerInstanceId,
    driver: driverOfInstance(thread.providerInstanceId),
    worktreePath: stringOrNull(field(thread.payload, "worktreePath")),
    lineage: {
      relationshipToParent: stringOrNull(field(lineage, "relationshipToParent")),
      parentThreadId: stringOrNull(field(lineage, "parentThreadId")),
      rootThreadId: stringOrNull(field(lineage, "rootThreadId")) ?? thread.threadId,
      sideChat: field(lineage, "sideChat") === true,
      workflowStep: typeof workflowStep === "boolean" ? workflowStep : null,
    },
    delegatedFrom:
      typeof delegation.environmentId === "string" &&
      typeof delegation.threadId === "string" &&
      typeof delegation.title === "string"
        ? delegation
        : null,
    providerThreads: providerThreads.map(({ providerThreadId, driver, nativeId }) => ({
      providerThreadId,
      driver,
      nativeId,
    })),
  };

  const lines: Array<string> = [];
  for (const [recordType, records] of [
    ["header", [header]],
    ["run", runs],
    ["message", messages],
    ["turn_item", turnItems],
  ] as const) {
    for (const record of records) {
      const line = canonicalLine(recordType, record);
      if (Result.isFailure(line)) return Result.fail(line.failure);
      lines.push(line.success, "\n");
    }
  }
  // A string value cannot hold an unescaped quote, so the first match is the header's own slot.
  const slot = (lines[0] ?? "").indexOf(`${REVISION_SLOT}${ZERO_REVISION}`) + REVISION_SLOT.length;
  return Result.succeed({
    stream: lines.join(""),
    revisionOffset: encoder.encode((lines[0] ?? "").slice(0, slot)).length,
  });
}

/**
 * The canonical JSON Lines stream for one thread. `exportRevision` is the SHA-256 of that stream
 * with its own value zeroed, so no change to an exported body can leave it unchanged.
 */
export const serializeThreadExport = Effect.fn("ThreadExportFormat.serialize")(function* (
  snapshot: ThreadExportSnapshot,
): Effect.fn.Return<ThreadExportResult, ThreadExportFormatError, Digest.Digest> {
  const digest = yield* Digest.Digest;
  const threadId = yield* hashThreadId(snapshot.thread.threadId);
  const eligibility = threadExportEligibility(snapshot);
  if (eligibility !== "exportable") return { _tag: "Skipped", reason: eligibility };

  const encoded = encodeThreadExport(snapshot);
  if (Result.isFailure(encoded)) {
    return yield* new ThreadExportFormatError({ threadIdHash: threadId.hash, ...encoded.failure });
  }
  const bytes = encoder.encode(encoded.success.stream);
  const exportRevision = yield* digest.digestHex(Digest.sha256, bytes);
  bytes.set(encoder.encode(exportRevision), encoded.success.revisionOffset);
  return {
    _tag: "Serialized",
    fileName: fileNameOf(threadId.bytes, threadId.hash),
    bytes,
    exportRevision,
    counts: {
      runs: snapshot.runs.length,
      messages: snapshot.messages.length,
      turnItems: snapshot.turnItems.length,
    },
  };
});
