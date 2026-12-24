import * as NodeUtil from "node:util";

import type { OrchestrationV2TurnItemStatus } from "@t3tools/contracts/orchestrationV2";
import {
  commandIndicatesFailure,
  compactDynamicToolOutput,
  compactT3McpToolOutput,
} from "@t3tools/shared/toolOutput";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { canonicalThreadExportPayload } from "./ThreadExportFormat.ts";
import {
  COMPACT_REASONING_PREVIEW_CHARS,
  compactReasoningPreview,
  isSettledTurnItemStatus,
  summarizeDynamicValue,
} from "./WireProjection.ts";

const MIN_EVICTABLE_BYTES = 1024;
const MAX_INPUT_BYTES = 4 * 1024;
const PREVIEW_HEAD_BYTES = 1024;
const PREVIEW_TAIL_BYTES = 1024;

/** The verified export a stub's body can be read back from. */
export interface EvictedBody {
  readonly exportSha256: string;
  readonly exportRevision: string;
  readonly evictedAt: string;
}

/** Ledger states in which stubs may be stored. Only a finished restore proves there are none. */
export const LEDGER_STATES_WITH_STUBS = [
  "evicting",
  "evicted",
  "aborted",
  "restoring",
  "restore_failed",
] as const;

// Payloads are the stored JSON, not decoded contract items: decoding would drop unknown fields.
type StoredPayload = { readonly [key: string]: unknown };

type EvictablePayload = StoredPayload &
  (
    | { readonly type: "command_execution"; readonly input: string; readonly output?: string }
    | { readonly type: "dynamic_tool"; readonly toolName: string | null }
    | { readonly type: "reasoning"; readonly text: string }
  );

const isStoredPayload = (value: unknown): value is StoredPayload =>
  Predicate.isObject(value) && !Array.isArray(value);

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

function hasEvictableShape(payload: StoredPayload): payload is EvictablePayload {
  switch (payload.type) {
    case "command_execution":
      return (
        typeof payload.input === "string" &&
        (payload.output === undefined || typeof payload.output === "string")
      );
    case "dynamic_tool":
      return payload.toolName === null || typeof payload.toolName === "string";
    case "reasoning":
      return typeof payload.text === "string";
    default:
      return false;
  }
}

/** Whether a stored turn item payload is finished work of an evictable type with a body to move. */
export const isEvictableTurnItem = (payload: unknown): payload is EvictablePayload =>
  isStoredPayload(payload) &&
  hasEvictableShape(payload) &&
  isSettledTurnItemStatus(payload.status as OrchestrationV2TurnItemStatus) &&
  payload.streaming !== true &&
  !Object.hasOwn(payload, "evicted") &&
  jsonBytes(payload) >= MIN_EVICTABLE_BYTES;

/**
 * Whether an export gives this payload back unchanged. The canonical form rewrites a lone
 * surrogate to U+FFFD and `-0` to `0`, so such a body must stay in the database.
 */
export const isLosslessCanonicalPayload = (payload: unknown): boolean =>
  Option.match(canonicalThreadExportPayload(payload), {
    onNone: () => false,
    onSome: (canonical) => NodeUtil.isDeepStrictEqual(JSON.parse(canonical), payload),
  });

/** The first `maxBytes` of UTF-8, without a split character. */
const headOf = (text: string, maxBytes: number) =>
  new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    Buffer.from(text.slice(0, maxBytes), "utf8").subarray(0, maxBytes),
    { stream: true },
  );

/** The last `maxBytes` of UTF-8, without a split character. */
function tailOf(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text.slice(-maxBytes), "utf8").subarray(-maxBytes);
  let start = 0;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return bytes.toString("utf8", start);
}

function previewOf(text: string, headBytes: number, tailBytes: number): string {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= headBytes + tailBytes) return text;
  const head = headOf(text, headBytes);
  const tail = tailBytes === 0 ? "" : tailOf(text, tailBytes);
  const removed = totalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
  return `${head}\n… [${Math.ceil(removed / 1024)} KB archived] …${tail === "" ? "" : `\n${tail}`}`;
}

const bodyPreview = (text: string) => previewOf(text, PREVIEW_HEAD_BYTES, PREVIEW_TAIL_BYTES);

function stubCommand(payload: Extract<EvictablePayload, { type: "command_execution" }>) {
  const stub = {
    ...payload,
    input: previewOf(payload.input, MAX_INPUT_BYTES, 0),
    ...(payload.output === undefined ? {} : { output: bodyPreview(payload.output) }),
  };
  const failed = commandIndicatesFailure(payload);
  // Without an exit code the output text decides, and the preview may not hold the part that did.
  const marked =
    failed && payload.exitCode === undefined ? { ...stub, outputIndicatesFailure: true } : stub;
  return commandIndicatesFailure(marked) === failed ? marked : undefined;
}

function stubDynamicTool(payload: Extract<EvictablePayload, { type: "dynamic_tool" }>) {
  const { toolName, input, output } = payload;
  const read = (value: unknown) => compactDynamicToolOutput(value, toolName);
  // Cards and links read these fields without opening the item, so they outlive the body.
  const metadata = compactT3McpToolOutput(toolName, output) ?? read(output);
  const text = typeof output === "string" ? output : JSON.stringify(output);
  const stub = {
    ...payload,
    ...(input === undefined ? {} : { input: summarizeDynamicValue(input, MAX_INPUT_BYTES) }),
    ...(text === undefined ? {} : { output: metadata ?? bodyPreview(text) }),
  };
  return NodeUtil.isDeepStrictEqual(read(stub.output), read(output)) ? stub : undefined;
}

function stubBody(payload: EvictablePayload): StoredPayload | undefined {
  switch (payload.type) {
    case "command_execution":
      return stubCommand(payload);
    case "dynamic_tool":
      return stubDynamicTool(payload);
    case "reasoning":
      return {
        ...payload,
        text: compactReasoningPreview(payload.text, COMPACT_REASONING_PREVIEW_CHARS),
      };
  }
}

/**
 * The payload that stands in for an archived one: every field but the body, a preview, and where
 * the body went. None when the item must keep its body: not evictable, not exactly restorable,
 * reading differently as a stub, or no smaller for it.
 */
export function makeEvictedTurnItemStub(
  rawPayload: unknown,
  { exportSha256, exportRevision, evictedAt }: EvictedBody,
): Option.Option<StoredPayload & { readonly evicted: EvictedBody }> {
  if (!isEvictableTurnItem(rawPayload) || !isLosslessCanonicalPayload(rawPayload)) {
    return Option.none();
  }
  const body = stubBody(rawPayload);
  if (body === undefined) return Option.none();
  const stub = { ...body, evicted: { exportSha256, exportRevision, evictedAt } };
  return jsonBytes(stub) < jsonBytes(rawPayload) ? Option.some(stub) : Option.none();
}

const isEvictedBody = Schema.is(
  Schema.Struct({
    exportSha256: Schema.String,
    exportRevision: Schema.String,
    evictedAt: Schema.String,
  }),
);

/** Where a stub's body went. Undefined for a payload that does not fully say, or is no stub. */
export const evictedBodyOf = (payload: unknown): EvictedBody | undefined =>
  isStoredPayload(payload) && isEvictedBody(payload.evicted) ? payload.evicted : undefined;

/** What a stub previews or derives from the body, so the only fields it may hold differently. */
function withoutBody(payload: StoredPayload): StoredPayload {
  const {
    input: _input,
    output: _output,
    text: _text,
    outputIndicatesFailure: _outputIndicatesFailure,
    evicted: _evicted,
    ...envelope
  } = payload;
  return envelope;
}

/**
 * The payload to store again in place of a stub: the archived one, whole. None unless every other
 * field is unchanged, since matching IDs alone could overwrite what the row has since become, and
 * the stub names the export the body was read from.
 * The previews are not compared, so stubs from before a change to their format still restore.
 */
export function restoreEvictedTurnItem(
  stub: unknown,
  archivedPayload: unknown,
  source: Pick<EvictedBody, "exportSha256" | "exportRevision">,
): Option.Option<StoredPayload> {
  const evicted = evictedBodyOf(stub);
  return isStoredPayload(stub) &&
    evicted?.exportSha256 === source.exportSha256 &&
    evicted.exportRevision === source.exportRevision &&
    isStoredPayload(archivedPayload) &&
    hasEvictableShape(archivedPayload) &&
    !Object.hasOwn(archivedPayload, "evicted") &&
    NodeUtil.isDeepStrictEqual(withoutBody(stub), withoutBody(archivedPayload))
    ? Option.some(archivedPayload)
    : Option.none();
}
