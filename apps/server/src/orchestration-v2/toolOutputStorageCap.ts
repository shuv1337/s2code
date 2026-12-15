import type { OrchestrationV2TurnItem, ToolOutputStorageCapBytes } from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Effect from "effect/Effect";

import type * as ServerSettings from "../serverSettings.ts";
import { isInlineWorkOutput } from "./ProjectionStore.ts";

/**
 * Trims tool output before its turn item becomes an event, so the event log, the projection
 * and every replay hold the same bytes. Sizes are the UTF-8 bytes `JSON.stringify` writes,
 * which is what SQLite stores. An output at or under the cap is returned as is, so capping
 * capped output changes nothing and a streaming command's later snapshots cannot grow past it.
 */

/** Of the bytes left after the marker, the head keeps three in four. */
const HEAD_SHARE = 0.75;
/** A cut may move this far to land on a line boundary. */
const LINE_SNAP_CHARS = 512;
/** Strings this small in structured output are never cut; the ids readers parse are shorter. */
const LEAF_FLOOR_BYTES = 1_024;
/** `compactDynamicToolOutput` parses JSON text up to this size for the ids clients link. */
const PARSED_JSON_TEXT_BYTES = 16_384;
const MAX_DEPTH = 32;
const BASE64_TEXT = /^[A-Za-z0-9+/_-]{64,}={0,2}$/;
const BASE64_DATA_URL = /^data:[^,]{0,256};base64,/i;

/** Bytes `JSON.stringify` writes for the UTF-16 unit at `index`; a pair counts on its first half. */
function unitBytes(text: string, index: number): number {
  const code = text.charCodeAt(index);
  if (code < 0x80) {
    if (code >= 0x20) return code === 0x22 || code === 0x5c ? 2 : 1;
    return code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d
      ? 2
      : 6;
  }
  if (code < 0x800) return 2;
  if (code < 0xd800 || code > 0xdfff) return 3;
  if (code <= 0xdbff) {
    const next = text.charCodeAt(index + 1);
    return next >= 0xdc00 && next <= 0xdfff ? 4 : 6;
  }
  const previous = index === 0 ? 0 : text.charCodeAt(index - 1);
  return previous >= 0xd800 && previous <= 0xdbff ? 0 : 6;
}

/** Stored bytes of `text` without its quotes, or `limit + 1` once it is known to exceed `limit`. */
function storedTextBytes(text: string, limit = Number.POSITIVE_INFINITY): number {
  if (text.length > limit) return limit + 1;
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    bytes += unitBytes(text, index);
    if (bytes > limit) return limit + 1;
  }
  return bytes;
}

function isBinaryText(text: string): boolean {
  return BASE64_DATA_URL.test(text) || BASE64_TEXT.test(text);
}

function isParsedJsonText(text: string): boolean {
  if (!/^\s*[{[]/.test(text) || Buffer.byteLength(text, "utf8") > PARSED_JSON_TEXT_BYTES) {
    return false;
  }
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function marker(removedBytes: number, capBytes: number): string {
  return `… [${Math.ceil(removedBytes / 1024)} KB of output not stored; storage cap ${capBytes / 1024} KB] …`;
}

/** Keeps a head and a tail of `text` within `limit` stored bytes, cut between characters. */
function capText(text: string, limit: number, capBytes: number): string {
  if (storedTextBytes(text, limit) <= limit || isBinaryText(text)) return text;
  const totalBytes = Buffer.byteLength(text, "utf8");
  // Two escaped newlines join the marker to its neighbours.
  const budget = limit - storedTextBytes(marker(totalBytes, capBytes)) - 4;
  if (budget <= 0) return text;
  const headBudget = Math.floor(budget * HEAD_SHARE);

  let headEnd = 0;
  for (let bytes = 0; headEnd < text.length;) {
    const unit = unitBytes(text, headEnd);
    if (bytes + unit > headBudget) break;
    bytes += unit;
    headEnd += unit === 4 ? 2 : 1;
  }
  let tailStart = text.length;
  for (let bytes = 0; tailStart > headEnd;) {
    const paired = unitBytes(text, tailStart - 1) === 0;
    const unit = unitBytes(text, tailStart - (paired ? 2 : 1));
    if (bytes + unit > budget - headBudget) break;
    bytes += unit;
    tailStart -= paired ? 2 : 1;
  }

  const lineEnd = headEnd === 0 ? -1 : text.lastIndexOf("\n", headEnd - 1);
  if (lineEnd !== -1 && headEnd - lineEnd <= LINE_SNAP_CHARS) headEnd = lineEnd + 1;
  const lineStart = text[tailStart - 1] === "\n" ? -1 : text.indexOf("\n", tailStart);
  if (lineStart !== -1 && lineStart + 1 < text.length && lineStart - tailStart < LINE_SNAP_CHARS) {
    tailStart = lineStart + 1;
  }

  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const removedBytes =
    totalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
  return `${head}${head === "" || head.endsWith("\n") ? "" : "\n"}${marker(removedBytes, capBytes)}${tail === "" ? "" : "\n"}${tail}`;
}

interface Leaf {
  readonly text: string;
  readonly bytes: number;
}

function collectLeaves(value: unknown, leaves: Array<Leaf>, depth: number): void {
  if (typeof value === "string") {
    if (value.length * 6 <= LEAF_FLOOR_BYTES) return;
    const bytes = storedTextBytes(value);
    if (bytes > LEAF_FLOOR_BYTES && !isBinaryText(value) && !isParsedJsonText(value)) {
      leaves.push({ text: value, bytes });
    }
    return;
  }
  if (depth >= MAX_DEPTH || typeof value !== "object" || value === null) return;
  for (const entry of Array.isArray(value) ? value : Object.values(value)) {
    collectLeaves(entry, leaves, depth + 1);
  }
}

/** The largest size every leaf can be cut to so the leaves fit `available` bytes together. */
function leafLimit(leaves: ReadonlyArray<Leaf>, available: number): number {
  const sizes = leaves.map((leaf) => leaf.bytes).sort((left, right) => left - right);
  let remaining = available;
  for (const [index, size] of sizes.entries()) {
    const share = Math.floor(remaining / (sizes.length - index));
    if (size > share) return Math.max(LEAF_FLOOR_BYTES, share);
    remaining -= size;
  }
  return Number.POSITIVE_INFINITY;
}

function replaceLeaves(
  value: unknown,
  replacements: ReadonlyMap<string, string>,
  depth: number,
): unknown {
  if (typeof value === "string") return replacements.get(value) ?? value;
  if (depth >= MAX_DEPTH || typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    let next: Array<unknown> | undefined;
    for (const [index, entry] of value.entries()) {
      const replaced = replaceLeaves(entry, replacements, depth + 1);
      if (replaced === entry) continue;
      next ??= value.slice();
      next[index] = replaced;
    }
    return next ?? value;
  }
  let next: Record<string, unknown> | undefined;
  for (const [key, entry] of Object.entries(value)) {
    const replaced = replaceLeaves(entry, replacements, depth + 1);
    if (replaced === entry) continue;
    next ??= { ...value };
    next[key] = replaced;
  }
  return next ?? value;
}

/** Structure, numbers, short strings and binary bodies stay; only long text is cut. */
function capStructuredOutput(output: object, capBytes: number): unknown {
  let totalBytes: number;
  try {
    totalBytes = Buffer.byteLength(JSON.stringify(output), "utf8");
  } catch {
    return output;
  }
  if (totalBytes <= capBytes) return output;
  const leaves: Array<Leaf> = [];
  collectLeaves(output, leaves, 0);
  if (leaves.length === 0) return output;
  const leafBytes = leaves.reduce((sum, leaf) => sum + leaf.bytes, 0);
  const limit = leafLimit(leaves, capBytes - (totalBytes - leafBytes));
  const replacements = new Map<string, string>();
  for (const leaf of leaves) {
    if (leaf.bytes > limit) replacements.set(leaf.text, capText(leaf.text, limit, capBytes));
  }
  return replaceLeaves(output, replacements, 0);
}

type FileSearchItem = Extract<OrchestrationV2TurnItem, { readonly type: "file_search" }>;
type FileSearchResults = NonNullable<FileSearchItem["results"]>;

/** Whole results from each end; the list has no text to carry a marker, so one result does. */
function capFileSearchResults(results: FileSearchResults, capBytes: number): FileSearchResults {
  const sizes = results.map((result) => Buffer.byteLength(JSON.stringify(result), "utf8") + 1);
  const totalBytes = sizes.reduce((sum, size) => sum + size, 2);
  if (totalBytes <= capBytes) return results;
  const note = (count: number) => ({
    fileName: `… [results not stored: ${count}; storage cap ${capBytes / 1024} KB] …`,
  });
  const budget = capBytes - 3 - Buffer.byteLength(JSON.stringify(note(results.length)), "utf8");
  const headBudget = Math.floor(budget * HEAD_SHARE);
  let headEnd = 0;
  for (let bytes = 0; headEnd < results.length; headEnd += 1) {
    bytes += sizes[headEnd]!;
    if (bytes > headBudget) break;
  }
  let tailStart = results.length;
  for (let bytes = 0; tailStart > headEnd; tailStart -= 1) {
    bytes += sizes[tailStart - 1]!;
    if (bytes > budget - headBudget) break;
  }
  return [...results.slice(0, headEnd), note(tailStart - headEnd), ...results.slice(tailStart)];
}

type DynamicToolItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

// A sent message, rendered page, MCP app or viewed image is shown from its stored output.
function isInlineDynamicTool(item: DynamicToolItem): boolean {
  const { toolName, viewedImagePath, input, output, ...rest } = item;
  try {
    // The stored payload's key order, which the inline check depends on.
    return isInlineWorkOutput(
      JSON.stringify({ ...rest, toolName, viewedImagePath, input, output }),
    );
  } catch {
    return true;
  }
}

function capDynamicToolOutput(item: DynamicToolItem, capBytes: number): unknown {
  const { output } = item;
  if (typeof output === "string") {
    return storedTextBytes(output, capBytes) <= capBytes || isParsedJsonText(output)
      ? output
      : capText(output, capBytes, capBytes);
  }
  return typeof output === "object" && output !== null
    ? capStructuredOutput(output, capBytes)
    : output;
}

/**
 * Caps the output of command, tool and file-search items; `null` stores it whole. File changes
 * keep their own bound: a head and a tail of two hunks is not a diff.
 */
export function capToolOutputForStorage(
  item: OrchestrationV2TurnItem,
  capBytes: ToolOutputStorageCapBytes,
): OrchestrationV2TurnItem {
  if (capBytes === null) return item;
  switch (item.type) {
    case "command_execution": {
      if (item.output === undefined) return item;
      const output = capText(item.output, capBytes, capBytes);
      return output === item.output ? item : { ...item, output };
    }
    case "dynamic_tool": {
      // S2Code reads its own tools' results back for links, cards and attachment retention.
      if (resolveT3McpToolId(item.toolName) !== null) return item;
      const output = capDynamicToolOutput(item, capBytes);
      return output === item.output || isInlineDynamicTool(item) ? item : { ...item, output };
    }
    case "file_search": {
      if (item.results === undefined) return item;
      const results = capFileSearchResults(item.results, capBytes);
      return results === item.results ? item : { ...item, results };
    }
    default:
      return item;
  }
}

/** Read for each item, so a change applies to the next write. A failed read stores output whole. */
export const toolOutputStorageCapSetting = (
  settings: ServerSettings.ServerSettingsService["Service"],
): Effect.Effect<ToolOutputStorageCapBytes> =>
  settings.getSettings.pipe(
    Effect.map((current) => current.toolOutputStorageCapBytes),
    Effect.orElseSucceed(() => null),
  );
