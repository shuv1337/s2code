import {
  NodeId,
  OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
  type ToolOutputStorageCapBytes,
} from "@t3tools/contracts";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { capToolOutputForStorage } from "./toolOutputStorageCap.ts";
import { projectTurnItemForDetail, projectTurnItemForWire } from "./WireProjection.ts";

const CAP = 8_192;
const now = DateTime.makeUnsafe("2026-12-14T00:00:00.000Z");
const isTurnItem = Schema.is(OrchestrationV2TurnItem);

const itemBase = {
  id: TurnItemId.make("turn-item:tool"),
  threadId: ThreadId.make("thread:tool"),
  runId: null,
  nodeId: NodeId.make("node:tool"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;

const command = (output: string): OrchestrationV2TurnItem => ({
  ...itemBase,
  type: "command_execution",
  input: "cat build.log",
  output,
});

const tool = (
  output: unknown,
  toolName = "read",
  extra: { readonly viewedImagePath?: string } = {},
): OrchestrationV2TurnItem => ({
  ...itemBase,
  ...extra,
  type: "dynamic_tool",
  toolName,
  input: { path: "/repo/build.log" },
  output,
});

const storedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const outputOf = (item: OrchestrationV2TurnItem) =>
  item.type === "command_execution" || item.type === "dynamic_tool" ? item.output : undefined;
const cap = (item: OrchestrationV2TurnItem, bytes: ToolOutputStorageCapBytes = CAP) =>
  capToolOutputForStorage(item, bytes);

const logLine = (index: number) => `line ${index}: ${"log ".repeat(20)}\n`;
const log = (lines: number) => Array.from({ length: lines }, (_, i) => logLine(i)).join("");
const MARKER = /… \[(\d+) KB of output not stored; storage cap 8 KB\] …/g;

describe("capToolOutputForStorage", () => {
  it("stores every item whole while the cap is off", () => {
    for (const item of [
      command(log(5_000)),
      tool(log(5_000)),
      tool({ content: [{ type: "text", text: log(5_000) }] }),
    ]) {
      expect(cap(item, null)).toBe(item);
    }
  });

  it("keeps whole lines from a command's head and tail around one marker", () => {
    const output = log(4_000);
    const capped = cap(command(output));
    const text = outputOf(capped) as string;
    const [head, tail] = text.split(MARKER).filter((_, index) => index !== 1) as [string, string];

    // The JSON string's quotes are not output.
    expect(storedBytes(text) - 2).toBeLessThanOrEqual(CAP);
    expect(storedBytes(text)).toBeGreaterThan(CAP - 256);
    expect(text.match(MARKER)).toHaveLength(1);
    expect(output.startsWith(head)).toBe(true);
    expect(head.endsWith("\n")).toBe(true);
    expect(tail.startsWith("\nline ")).toBe(true);
    expect(output.endsWith(tail.slice(1))).toBe(true);
    expect(head.length / tail.length).toBeGreaterThan(2.5);
    expect(head.length / tail.length).toBeLessThan(3.5);
    const removed = Number(MARKER.exec(text)?.[1]) * 1024;
    MARKER.lastIndex = 0;
    expect(Math.abs(removed - (output.length - head.length - tail.length))).toBeLessThan(1024);
    expect(isTurnItem(capped)).toBe(true);
    expect(projectTurnItemForDetail(capped)).toEqual(capped);
  });

  it("leaves capped output unchanged, so a streaming command never grows or gains a marker", () => {
    let stored = cap(command(log(200)));
    for (const lines of [1_000, 3_000, 9_000]) {
      stored = cap(command(log(lines)));
      expect(storedBytes(outputOf(stored)) - 2).toBeLessThanOrEqual(CAP);
      expect((outputOf(stored) as string).match(MARKER)).toHaveLength(1);
      expect(cap(stored)).toBe(stored);
    }
  });

  it("cuts between characters, never inside a surrogate pair or a UTF-8 sequence", () => {
    for (const unit of ["😀", "語", "é😀a", '"\\\u0001']) {
      const output = unit.repeat(20_000);
      const text = outputOf(cap(command(output))) as string;
      const [head, tail] = text.split(MARKER).filter((_, index) => index !== 1) as [string, string];

      expect(storedBytes(text) - 2).toBeLessThanOrEqual(CAP);
      expect(storedBytes(text)).toBeGreaterThan(CAP - 256);
      expect(head.isWellFormed() && tail.isWellFormed()).toBe(true);
      expect(output.startsWith(head.slice(0, -1))).toBe(true);
      expect(output.endsWith(tail.slice(1))).toBe(true);
    }
  });

  it("cuts only the long text of a structured result and leaves image data whole", () => {
    const image = Buffer.alloc(30_000, 7).toString("base64");
    const item = tool({
      content: [
        { type: "text", text: log(4_000) },
        { type: "text", text: "exit 0" },
        { type: "image", mimeType: "image/png", data: image },
      ],
      isError: false,
    });
    const capped = cap(item);
    const output = outputOf(capped) as { content: Array<{ text?: string }>; isError: boolean };

    expect(output.content[0]!.text!.match(MARKER)).toHaveLength(1);
    expect(output.content[0]!.text!.startsWith(logLine(0))).toBe(true);
    expect(output.content[0]!.text!.endsWith(logLine(3_999))).toBe(true);
    expect(output.content[1]).toEqual({ type: "text", text: "exit 0" });
    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: image }]);
    expect(output.isError).toBe(false);
    expect(cap(capped)).toBe(capped);
    expect(isTurnItem(capped)).toBe(true);
    expect(projectTurnItemForWire(capped)).toMatchObject({ outputOmitted: true });

    const texts = cap(tool({ stdout: log(4_000), stderr: log(10), notes: log(2_000) }));
    expect(storedBytes(outputOf(texts))).toBeLessThanOrEqual(CAP);
    expect(outputOf(texts)).toMatchObject({ stderr: log(10) });
  });

  it("leaves results that S2Code shows or reads back from storage whole", () => {
    const text = log(4_000);
    const json = JSON.stringify({ taskId: "task-1", summary: "s".repeat(12_000) });
    for (const item of [
      tool({ thread: { threadId: "thread-1" }, items: [text] }, "mcp__t3-code__t3_thread_read"),
      tool({ sentMessage: "Done.", log: text }, "execute"),
      tool({ [MCP_APP_OUTPUT_KEY]: { server: "s", tool: "t" }, result: { text } }, "s.t"),
      tool({ content: [{ type: "text", text }] }, "view_image", { viewedImagePath: "/tmp/a.png" }),
      tool({ content: [{ type: "text", text: json }] }, "codex_apps.tasks.status"),
      tool(json, "codex_apps.tasks.status"),
      tool(Buffer.alloc(30_000, 7).toString("base64"), "fetch_blob"),
    ]) {
      expect(cap(item)).toBe(item);
    }
    const others: ReadonlyArray<OrchestrationV2TurnItem> = [
      { ...itemBase, type: "reasoning", text, streaming: false },
      { ...itemBase, type: "file_change", fileName: "a.ts", diffStr: text },
      { ...itemBase, type: "web_search", results: [{ snippet: text }] },
    ];
    for (const item of others) expect(cap(item)).toBe(item);
  });

  it("keeps file-search results from both ends and says how many are missing", () => {
    const results = Array.from({ length: 2_000 }, (_, index) => ({
      fileName: `src/file-${index}.ts`,
      line: index + 1,
      preview: "const value = compute(input);",
    }));
    const capped = cap({ ...itemBase, type: "file_search", pattern: "compute", results });
    const kept = capped.type === "file_search" ? capped.results! : [];
    const note = kept.findIndex((result) => result.line === undefined);

    expect(storedBytes(kept)).toBeLessThanOrEqual(CAP);
    expect(kept.slice(0, note)).toEqual(results.slice(0, note));
    expect(kept.slice(note + 1)).toEqual(results.slice(note + 1 - kept.length));
    expect(kept[note]).toEqual({
      fileName: `… [results not stored: ${results.length - kept.length + 1}; storage cap 8 KB] …`,
    });
    expect(cap(capped)).toBe(capped);
    expect(isTurnItem(capped)).toBe(true);
  });
});
