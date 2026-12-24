import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ToolOutputStorageCapBytes } from "@t3tools/contracts/toolOutputStorage";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { commandIndicatesFailure, compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";

import type * as ServerSettings from "../serverSettings.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { isInlineWorkOutput } from "./ProjectionStore.ts";
import { isSettledTurnItemStatus } from "./WireProjection.ts";

const HEAD_SHARE = 0.75;
const LINE_SNAP_CHARS = 512;
const NEVER_CUT_TEXT_BYTES = 1_024;
const JSON_QUOTES_BYTES = 2;
const JSON_ARRAY_BRACKETS_BYTES = 2;
const MARKER_NEWLINES_BYTES = 4;
const MAX_DEPTH = 32;
const LINE_SNAP_SHARE = 1 / 8;
const WARN_EVERY_FAILURES = 100;
const BASE64_MIN_CHARS = 64;
const BASE64_DATA_URL_PREFIX = /^data:[^,]{0,256};base64,/i;
const BASE64_DATA_URL_PREFIX_MAX_CHARS = 280;
const BASE64_SAMPLE_CHARS = 512;
const BASE64_MIN_DISTINCT_CHARS = 16;
const MIME_TYPE_KEYS = ["mimeType", "mime_type", "media_type"] as const;
const BINARY_BODY_KEYS: ReadonlySet<string> = new Set(["data", "blob", "base64"]);
const OWN_MCP_SERVER = "(?:t3-code(?:-direct)?|t3-code-[0-9a-f]{16})";
const OWN_MCP_SERVER_TOOL = new RegExp(
  `^(?:mcp__${OWN_MCP_SERVER}__|${OWN_MCP_SERVER}[.:/]|t3-code-[0-9a-f]{16}_)\\S`,
  "i",
);
const OPENCODE_SERVER_PREFIX = /^t3-code-/i;

type CommandItem = Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>;
type DynamicToolItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;
type FileSearchItem = Extract<OrchestrationV2TurnItem, { readonly type: "file_search" }>;
type FileSearchResults = NonNullable<FileSearchItem["results"]>;

function jsonBytesOfUnit(text: string, index: number): number {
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

function unquotedJsonBytes(text: string, stopAbove = Number.POSITIVE_INFINITY): number {
  if (text.length > stopAbove) return stopAbove + 1;
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    bytes += jsonBytesOfUnit(text, index);
    if (bytes > stopAbove) return stopAbove + 1;
  }
  return bytes;
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

function isBase64Char(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x2b ||
    code === 0x2f ||
    code === 0x5f ||
    code === 0x2d
  );
}

function isBase64From(text: string, start: number): boolean {
  let end = text.length;
  while (end > start && text.length - end < 2 && text.charCodeAt(end - 1) === 0x3d) end -= 1;
  for (let index = start; index < end; index += 1) {
    if (!isBase64Char(text.charCodeAt(index))) return false;
  }
  return end > start;
}

function isUnwrappedBase64(text: string): boolean {
  if (text.length < BASE64_MIN_CHARS || !isBase64From(text, 0)) return false;
  const padded = text.charCodeAt(text.length - 1) === 0x3d;
  const validLength = padded ? text.length % 4 === 0 : text.length % 4 !== 1;
  return (
    validLength && new Set(text.slice(0, BASE64_SAMPLE_CHARS)).size >= BASE64_MIN_DISTINCT_CHARS
  );
}

function isBase64DataUrl(text: string): boolean {
  const prefix = BASE64_DATA_URL_PREFIX.exec(text.slice(0, BASE64_DATA_URL_PREFIX_MAX_CHARS));
  return prefix !== null && isBase64From(text, prefix[0].length);
}

const isBinaryText = (text: string) => isBase64DataUrl(text) || isUnwrappedBase64(text);

const storageMarker = (removedBytes: number, capBytes: number) =>
  `… [${Math.ceil(removedBytes / 1024)} KB of output not stored; storage cap ${capBytes / 1024} KB] …`;

function mayGiveUp(partialLine: string, shareBytes: number): boolean {
  const allowedBytes = Math.floor(shareBytes * LINE_SNAP_SHARE);
  return (
    partialLine.length <= LINE_SNAP_CHARS &&
    unquotedJsonBytes(partialLine, allowedBytes) <= allowedBytes
  );
}

function headAndTailWithin(text: string, limit: number, capBytes: number): string {
  if (unquotedJsonBytes(text, limit) <= limit) return text;
  const totalBytes = Buffer.byteLength(text, "utf8");
  const budget =
    limit - unquotedJsonBytes(storageMarker(totalBytes, capBytes)) - MARKER_NEWLINES_BYTES;
  if (budget <= 0) return storageMarker(totalBytes, capBytes);
  const headBudget = Math.floor(budget * HEAD_SHARE);

  let headEnd = 0;
  for (let bytes = 0; headEnd < text.length;) {
    const unit = jsonBytesOfUnit(text, headEnd);
    if (bytes + unit > headBudget) break;
    bytes += unit;
    headEnd += unit === 4 ? 2 : 1;
  }
  let tailStart = text.length;
  for (let bytes = 0; tailStart > headEnd;) {
    const secondHalfOfPair = jsonBytesOfUnit(text, tailStart - 1) === 0;
    const unit = jsonBytesOfUnit(text, tailStart - (secondHalfOfPair ? 2 : 1));
    if (bytes + unit > budget - headBudget) break;
    bytes += unit;
    tailStart -= secondHalfOfPair ? 2 : 1;
  }

  const lineEnd = headEnd === 0 ? -1 : text.lastIndexOf("\n", headEnd - 1);
  if (lineEnd !== -1 && mayGiveUp(text.slice(lineEnd + 1, headEnd), headBudget)) {
    headEnd = lineEnd + 1;
  }
  const lineStart = text[tailStart - 1] === "\n" ? -1 : text.indexOf("\n", tailStart);
  if (
    lineStart !== -1 &&
    lineStart + 1 < text.length &&
    mayGiveUp(text.slice(tailStart, lineStart + 1), budget - headBudget)
  ) {
    tailStart = lineStart + 1;
  }

  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const removedBytes =
    totalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
  return `${head}${head === "" || head.endsWith("\n") ? "" : "\n"}${storageMarker(removedBytes, capBytes)}${tail === "" ? "" : "\n"}${tail}`;
}

type JsonRecord = { readonly [key: string]: unknown };

const isJsonRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function holdsBinaryBodies(record: JsonRecord): boolean {
  return MIME_TYPE_KEYS.some((key) => {
    const mimeType = record[key];
    return typeof mimeType === "string" && !mimeType.toLowerCase().startsWith("text/");
  });
}

interface LongTextVisitor {
  readonly text: (text: string) => string;
  readonly binaryBytes?: (bytes: number) => void;
}

function mapLongText(value: unknown, depth: number, visitor: LongTextVisitor): unknown {
  if (typeof value === "string") {
    if (value.length * 6 <= NEVER_CUT_TEXT_BYTES) return value;
    if (!isBinaryText(value)) return visitor.text(value);
    visitor.binaryBytes?.(unquotedJsonBytes(value));
    return value;
  }
  if (depth >= MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    let next: Array<unknown> | undefined;
    for (const [index, entry] of value.entries()) {
      const mapped = mapLongText(entry, depth + 1, visitor);
      if (mapped === entry) continue;
      next ??= value.slice();
      next[index] = mapped;
    }
    return next ?? value;
  }
  if (!isJsonRecord(value)) return value;
  const binaryBodies = holdsBinaryBodies(value);
  let next: Record<string, unknown> | undefined;
  for (const [key, entry] of Object.entries(value)) {
    if (binaryBodies && BINARY_BODY_KEYS.has(key) && typeof entry === "string") {
      visitor.binaryBytes?.(unquotedJsonBytes(entry));
      continue;
    }
    const mapped = mapLongText(entry, depth + 1, visitor);
    if (mapped === entry) continue;
    next ??= { ...value };
    next[key] = mapped;
  }
  return next ?? value;
}

function sharedLimit(sizes: ReadonlyArray<number>, available: number): number {
  let remaining = available;
  for (const [index, size] of [...sizes].sort((left, right) => left - right).entries()) {
    const share = Math.floor(remaining / (sizes.length - index));
    if (size > share) return share;
    remaining -= size;
  }
  return Number.POSITIVE_INFINITY;
}

const isLongText = (text: string) =>
  unquotedJsonBytes(text, NEVER_CUT_TEXT_BYTES) > NEVER_CUT_TEXT_BYTES;

function withLongTextLevelled(
  value: object,
  capBytes: number,
  readsTheSame: (output: unknown) => boolean,
): unknown {
  const totalBytes = jsonBytes(value);
  if (totalBytes <= capBytes) return value;
  const longTextBytes: Array<number> = [];
  let binaryBytes = 0;
  mapLongText(value, 0, {
    text: (text) => {
      if (isLongText(text)) longTextBytes.push(unquotedJsonBytes(text));
      return text;
    },
    binaryBytes: (bytes) => {
      binaryBytes += bytes;
    },
  });
  if (longTextBytes.length === 0) return value;
  const textBytes = longTextBytes.reduce((sum, bytes) => sum + bytes, 0);
  if (totalBytes - binaryBytes <= capBytes) return value;
  const limit = sharedLimit(longTextBytes, capBytes - (totalBytes - binaryBytes - textBytes));
  const levelled = mapLongText(value, 0, {
    text: (text) => (isLongText(text) ? headAndTailWithin(text, limit, capBytes) : text),
  });
  if (binaryBytes > 0 || jsonBytes(levelled) <= capBytes) return levelled;
  // Each cut field keeps a marker, so many fields (or their keys and brackets alone) can outgrow the cap.
  const collapsed = headAndTailWithin(
    JSON.stringify(value, null, 2),
    capBytes - JSON_QUOTES_BYTES,
    capBytes,
  );
  return readsTheSame(collapsed) ? collapsed : levelled;
}

const opensChangeRequest = (input: string) =>
  sourceControlDefinitions.definitions.some(
    ({ changeRequestCreateCommand }) => changeRequestCreateCommand?.test(input) === true,
  );

function capCommand(item: CommandItem, capBytes: number): CommandItem {
  if (item.output === undefined || isBinaryText(item.output) || opensChangeRequest(item.input)) {
    return item;
  }
  const output = headAndTailWithin(item.output, capBytes - JSON_QUOTES_BYTES, capBytes);
  if (output === item.output) return item;
  if (item.exitCode !== undefined) return { ...item, output };
  const failed = commandIndicatesFailure(item);
  const capped = failed ? { ...item, output, outputIndicatesFailure: true } : { ...item, output };
  return commandIndicatesFailure(capped) === failed ? capped : item;
}

const isOwnMcpTool = (toolName: string | null) =>
  toolName !== null &&
  (OWN_MCP_SERVER_TOOL.test(toolName) ||
    (!OPENCODE_SERVER_PREFIX.test(toolName) && resolveT3McpToolId(toolName) !== null));

function isShownInline(item: DynamicToolItem): boolean {
  const { toolName, viewedImagePath, input, output, ...storedFirst } = item;
  return isInlineWorkOutput(
    JSON.stringify({ ...storedFirst, toolName, viewedImagePath, input, output }),
  );
}

const clientsReadTheSame = (item: DynamicToolItem, output: unknown) =>
  JSON.stringify(compactDynamicToolOutput(item.output, item.toolName)) ===
  JSON.stringify(compactDynamicToolOutput(output, item.toolName));

function capDynamicTool(item: DynamicToolItem, capBytes: number): DynamicToolItem {
  if (isOwnMcpTool(item.toolName)) return item;
  const output =
    typeof item.output === "string"
      ? isBinaryText(item.output)
        ? item.output
        : headAndTailWithin(item.output, capBytes - JSON_QUOTES_BYTES, capBytes)
      : typeof item.output === "object" && item.output !== null
        ? withLongTextLevelled(item.output, capBytes, (output) => clientsReadTheSame(item, output))
        : item.output;
  return output === item.output || isShownInline(item) || !clientsReadTheSame(item, output)
    ? item
    : { ...item, output };
}

const missingResults = (count: number, capBytes: number) => ({
  fileName: `… [results not stored: ${count}; storage cap ${capBytes / 1024} KB] …`,
});

function withOversizedPreviewsCut(
  results: FileSearchResults,
  resultLimit: number,
  capBytes: number,
): FileSearchResults {
  let next: Array<FileSearchResults[number]> | undefined;
  for (const [index, result] of results.entries()) {
    const excess = jsonBytes(result) - resultLimit;
    if (result.preview === undefined || excess <= 0) continue;
    const preview = headAndTailWithin(
      result.preview,
      unquotedJsonBytes(result.preview) - excess,
      capBytes,
    );
    next ??= results.slice();
    next[index] = { ...result, preview };
  }
  return next ?? results;
}

function capFileSearchResults(results: FileSearchResults, capBytes: number): FileSearchResults {
  if (jsonBytes(results) <= capBytes) return results;
  const commaBytes = 1;
  const noteBytes = jsonBytes(missingResults(results.length, capBytes)) + commaBytes;
  const budget = capBytes - (JSON_ARRAY_BRACKETS_BYTES - commaBytes) - noteBytes;
  const headBudget = Math.floor(budget * HEAD_SHARE);
  const fitting = withOversizedPreviewsCut(
    results,
    results.length === 1 ? capBytes - JSON_ARRAY_BRACKETS_BYTES : budget - headBudget - commaBytes,
    capBytes,
  );
  if (jsonBytes(fitting) <= capBytes) return fitting;
  const sizes = fitting.map((result) => jsonBytes(result) + commaBytes);
  let headEnd = 0;
  for (let bytes = 0; headEnd < fitting.length; headEnd += 1) {
    bytes += sizes[headEnd] ?? 0;
    if (bytes > headBudget) break;
  }
  let tailStart = fitting.length;
  for (let bytes = 0; tailStart > headEnd; tailStart -= 1) {
    bytes += sizes[tailStart - 1] ?? 0;
    if (bytes > budget - headBudget) break;
  }
  return [
    ...fitting.slice(0, headEnd),
    missingResults(tailStart - headEnd, capBytes),
    ...fitting.slice(tailStart),
  ];
}

function capSettledToolOutput(
  item: OrchestrationV2TurnItem,
  capBytes: number,
): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution":
      return capCommand(item, capBytes);
    case "dynamic_tool":
      return capDynamicTool(item, capBytes);
    case "file_search": {
      if (item.results === undefined) return item;
      const results = capFileSearchResults(item.results, capBytes);
      return results === item.results ? item : { ...item, results };
    }
    default:
      return item;
  }
}

const isSettledToolItem = (item: OrchestrationV2TurnItem) =>
  (item.type === "command_execution" ||
    item.type === "dynamic_tool" ||
    item.type === "file_search") &&
  isSettledTurnItemStatus(item.status);

export function capToolOutputForStorage(
  item: OrchestrationV2TurnItem,
  capBytes: ToolOutputStorageCapBytes,
  onFailure?: (cause: unknown) => void,
): OrchestrationV2TurnItem {
  if (capBytes === null || !isSettledToolItem(item)) return item;
  try {
    return capSettledToolOutput(item, capBytes);
  } catch (cause) {
    onFailure?.(cause);
    return item;
  }
}

export const toolOutputStorageCap = (settings: ServerSettings.ServerSettingsService["Service"]) => {
  const capBytes = settings.getSettings.pipe(
    Effect.map((current) => current.toolOutputStorageCapBytes),
    Effect.orElseSucceed(() => null),
  );
  let failures = 0;
  const capSettled = (item: OrchestrationV2TurnItem, current: ToolOutputStorageCapBytes) =>
    Effect.suspend(() => {
      const failed: Array<unknown> = [];
      const stored = capToolOutputForStorage(item, current, (cause) => failed.push(cause));
      if (failed.length === 0) return Effect.succeed(stored);
      failures += 1;
      return failures === 1 || failures % WARN_EVERY_FAILURES === 0
        ? Effect.logWarning("Stored a tool result whole because trimming it failed.", {
            turnItemId: item.id,
            failures,
            cause: failed[0],
          }).pipe(Effect.as(stored))
        : Effect.succeed(stored);
    });
  return (item: OrchestrationV2TurnItem): Effect.Effect<OrchestrationV2TurnItem> =>
    isSettledToolItem(item)
      ? Effect.flatMap(capBytes, (current) => capSettled(item, current))
      : Effect.succeed(item);
};
