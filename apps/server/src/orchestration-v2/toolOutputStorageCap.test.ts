import { NodeId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ToolOutputStorageCapBytes } from "@t3tools/contracts/toolOutputStorage";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import {
  commandIndicatesFailure,
  compactDynamicToolOutput,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import { changeRequestsCreatedBy } from "./PullRequestSyncReactor.ts";
import { capToolOutputForStorage, toolOutputStorageCap } from "./toolOutputStorageCap.ts";
import { projectTurnItemForDetail, projectTurnItemForWire } from "./WireProjection.ts";

const CAP = 8_192;
const now = DateTime.makeUnsafe("2026-12-14T00:00:00.000Z");
const isTurnItem = Schema.is(OrchestrationV2TurnItem);
const decodeTextBlocks = Schema.decodeUnknownSync(
  Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) })) }),
);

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

const command = (output: string, input = "cat build.log"): OrchestrationV2TurnItem => ({
  ...itemBase,
  type: "command_execution",
  input,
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

const fileSearch = (
  results: ReadonlyArray<{ fileName: string; line?: number; preview?: string }>,
): OrchestrationV2TurnItem => ({ ...itemBase, type: "file_search", pattern: "compute", results });

const storedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const cap = (item: OrchestrationV2TurnItem, bytes: ToolOutputStorageCapBytes = CAP) =>
  capToolOutputForStorage(item, bytes);

function toolOutput(item: OrchestrationV2TurnItem): unknown {
  if (item.type !== "dynamic_tool") throw new Error(`Expected a tool item, got ${item.type}.`);
  return item.output;
}

function commandItem(item: OrchestrationV2TurnItem) {
  if (item.type !== "command_execution") throw new Error(`Expected a command, got ${item.type}.`);
  return item;
}

function commandOutput(item: OrchestrationV2TurnItem): string {
  const { output } = commandItem(item);
  if (output === undefined) throw new Error("Expected command output.");
  return output;
}

function searchResults(item: OrchestrationV2TurnItem) {
  if (item.type !== "file_search" || item.results === undefined) {
    throw new Error(`Expected search results, got ${item.type}.`);
  }
  return item.results;
}

const logLine = (index: number) => `line ${index}: ${"log ".repeat(20)}\n`;
const log = (lines: number) => Array.from({ length: lines }, (_, i) => logLine(i)).join("");
const MARKER = /… \[(\d+) KB of output not stored; storage cap 8 KB\] …/;

function aroundMarker(text: string) {
  const match = MARKER.exec(text);
  if (match === null) throw new Error("Expected one storage marker.");
  return {
    head: text.slice(0, match.index),
    tail: text.slice(match.index + match[0].length),
    removedBytes: Number(match[1]) * 1024,
  };
}

function pseudoRandomBytes(length: number): Buffer {
  let state = 0x9e3779b9;
  return Buffer.from(
    Array.from({ length }, () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state >>> 24;
    }),
  );
}

describe("capToolOutputForStorage", () => {
  it("stores every item whole while the cap is off", () => {
    for (const item of [
      command(log(5_000)),
      tool(log(5_000)),
      tool({ content: [{ type: "text", text: log(5_000) }] }),
      fileSearch(Array.from({ length: 2_000 }, (_, line) => ({ fileName: "a.ts", line }))),
    ]) {
      expect(cap(item, null)).toBe(item);
    }
  });

  it("stores a running snapshot whole and caps the item once it settles", () => {
    const running: OrchestrationV2TurnItem = {
      ...command(log(4_000)),
      status: "running",
      completedAt: null,
    };
    const settled = cap({ ...running, status: "interrupted", completedAt: now });

    expect(cap(running)).toBe(running);
    expect(storedBytes(commandOutput(settled))).toBeLessThanOrEqual(CAP);
    expect(cap(settled)).toBe(settled);
    for (const item of [
      { ...tool(log(4_000)), status: "running" as const },
      { ...fileSearch([{ fileName: "/repo", preview: log(400) }]), status: "pending" as const },
    ]) {
      expect(cap(item)).toBe(item);
    }
  });

  it("keeps whole lines from a command's head and tail around one marker", () => {
    const output = log(4_000);
    const capped = cap(command(output));
    const text = commandOutput(capped);
    const { head, tail, removedBytes } = aroundMarker(text);

    expect(storedBytes(text)).toBeLessThanOrEqual(CAP);
    expect(storedBytes(text)).toBeGreaterThan(CAP - 256);
    expect(output.startsWith(head)).toBe(true);
    expect(head.endsWith("\n")).toBe(true);
    expect(tail.startsWith("\nline ")).toBe(true);
    expect(output.endsWith(tail.slice(1))).toBe(true);
    expect(head.length / tail.length).toBeGreaterThan(2.5);
    expect(head.length / tail.length).toBeLessThan(3.5);
    expect(Math.abs(removedBytes - (output.length - head.length - tail.length))).toBeLessThan(1024);
    expect(cap(capped)).toBe(capped);
    expect(isTurnItem(capped)).toBe(true);
    expect(projectTurnItemForDetail(capped)).toEqual(capped);
  });

  it("counts the stored quotes and cuts between characters", () => {
    for (const unit of ["a", "😀", "語", "é😀a", '"\\\u0001']) {
      const output = unit.repeat(20_000);
      const capped = cap(command(output));
      const text = commandOutput(capped);
      const { head, tail } = aroundMarker(text);

      expect(storedBytes(text)).toBeLessThanOrEqual(CAP);
      expect(storedBytes(text)).toBeGreaterThan(CAP - 16);
      expect(head.isWellFormed() && tail.isWellFormed()).toBe(true);
      expect(output.startsWith(head.slice(0, -1))).toBe(true);
      expect(output.endsWith(tail.slice(1))).toBe(true);
      expect(cap(capped)).toBe(capped);
    }
  });

  it("gives up bytes, not characters, to reach a line boundary", () => {
    const wideLines = `${"字".repeat(1_530)}\n${"語".repeat(3_000)}\n${"尾".repeat(510)}`;
    const text = commandOutput(cap(command(wideLines)));
    expect(storedBytes(text)).toBeLessThanOrEqual(CAP);
    expect(storedBytes(text)).toBeGreaterThan(CAP - 16);

    const wideBlock = `${"字".repeat(100)}\n${"語".repeat(1_200)}\n${"尾".repeat(30)}`;
    const twelve = toolOutput(cap(tool({ content: Array.from({ length: 12 }, () => wideBlock) })));
    expect(storedBytes(twelve)).toBeLessThanOrEqual(CAP);
    expect(storedBytes(twelve)).toBeGreaterThan(CAP * 0.9);
  });

  it("keeps a failure the trimmed middle of a command's output showed", () => {
    const item = command(`${log(80)}cat: missing.txt: No such file or directory\n${log(80)}`);
    const capped = cap(item);

    expect(commandIndicatesFailure(commandItem(item))).toBe(true);
    expect(commandOutput(capped)).not.toContain("No such file");
    expect(commandIndicatesFailure(commandItem(capped))).toBe(true);
    expect(projectTurnItemForWire(capped)).toMatchObject({ outputIndicatesFailure: true });
    expect(cap(command(log(4_000)))).not.toHaveProperty("outputIndicatesFailure");

    const cutAfterTheCode = Array.from({ length: 64 }, (_, pad) =>
      command(`${"z".repeat(6_040 + pad)} exit code 1a ${"w ".repeat(10_000)}`),
    );
    expect(cutAfterTheCode.some((whole) => cap(whole) === whole)).toBe(true);
    for (const success of cutAfterTheCode) {
      expect(commandIndicatesFailure(commandItem(success))).toBe(false);
      expect(commandIndicatesFailure(commandItem(cap(success)))).toBe(false);
    }
  });

  it("stores a command that opens a pull request whole, so the link it earns cannot change", () => {
    const input = "gh pr create --fill && cat release-notes.md";
    const output = `https://github.com/acme/app/pull/12\n${log(120)}https://github.com/acme/app/pull/7\n${log(40)}`;
    const item = command(output, input);

    expect(changeRequestsCreatedBy(input, output)).toEqual([]);
    expect(cap(item)).toBe(item);
  });

  it("cuts only the long text of a structured result and fits the cap", () => {
    const item = tool({
      content: [
        { type: "text", text: log(4_000) },
        { type: "text", text: "exit 0" },
      ],
      isError: false,
    });
    const capped = cap(item);
    const [long, short] = decodeTextBlocks(toolOutput(capped)).content;
    const { head, tail } = aroundMarker(long?.text ?? "");

    expect(storedBytes(toolOutput(capped))).toBeLessThanOrEqual(CAP);
    expect(head.startsWith(logLine(0))).toBe(true);
    expect(tail.endsWith(logLine(3_999))).toBe(true);
    expect(short).toEqual({ text: "exit 0" });
    expect(toolOutput(capped)).toMatchObject({ isError: false });
    expect(cap(capped)).toBe(capped);
    expect(isTurnItem(capped)).toBe(true);
    expect(projectTurnItemForWire(capped)).toMatchObject({ outputOmitted: true });

    const tenBlocks = cap(
      tool({ content: Array.from({ length: 10 }, () => ({ type: "text", text: log(40) })) }),
    );
    expect(storedBytes(toolOutput(tenBlocks))).toBeLessThanOrEqual(CAP);
    expect(cap(tenBlocks)).toBe(tenBlocks);

    const levelled = cap(tool({ stdout: log(4_000), stderr: log(10), notes: log(2_000) }));
    expect(storedBytes(toolOutput(levelled))).toBeLessThanOrEqual(CAP);
    expect(toolOutput(levelled)).toMatchObject({ stderr: log(10) });

    const oneLongLine = `ab\n${"long line ".repeat(360)}\ncd`;
    const twelve = cap(tool({ content: Array.from({ length: 12 }, () => oneLongLine) }));
    expect(storedBytes(toolOutput(twelve))).toBeLessThanOrEqual(CAP);
    expect(storedBytes(toolOutput(twelve))).toBeGreaterThan(CAP * 0.9);

    const tooDeep = Array.from({ length: 33 }, () => 0).reduce<unknown>(
      (inner) => [inner],
      log(4_000),
    );
    expect(cap(tool({ nested: tooDeep }))).toMatchObject({ output: { nested: tooDeep } });
  });

  it("collapses a result whose cut fields' markers alone would outgrow the cap", () => {
    const manyLogs = Array.from({ length: 150 }, () => log(40));
    const roomy = toolOutput(cap(tool(manyLogs), 65_536));
    expect(Array.isArray(roomy)).toBe(true);
    expect(storedBytes(roomy)).toBeLessThanOrEqual(65_536);

    const blocks = (count: number) =>
      Array.from({ length: count }, () => ({ type: "text", text: "語".repeat(400) }));
    for (const bytes of [8_192, 16_384, 65_536] as const) {
      for (const output of [manyLogs, { content: blocks(150) }, { content: blocks(3_000) }]) {
        const capped = cap(tool(output), bytes);
        const stored = toolOutput(capped);

        expect(storedBytes(stored)).toBeLessThanOrEqual(bytes);
        expect(cap(capped, bytes)).toBe(capped);
        if (typeof stored !== "string") continue;
        expect(stored).toMatch(/… \[\d+ KB of output not stored; storage cap \d+ KB\] …/);
        expect(JSON.stringify(output, null, 2).startsWith(stored.slice(0, 64))).toBe(true);
      }
    }
  });

  it("never cuts image or other binary data, wrapped or not", () => {
    const wrapped =
      pseudoRandomBytes(15_000)
        .toString("base64")
        .match(/.{1,76}/g)
        ?.join("\n") ?? "";
    const capped = cap(
      tool({
        content: [
          { type: "text", text: log(4_000) },
          { type: "image", mimeType: "image/png", data: wrapped },
          { type: "audio", mimeType: "audio/wav", data: wrapped },
          { type: "resource", resource: { uri: "file:///a.bin", blob: wrapped, mimeType: "a/b" } },
        ],
      }),
    );

    expect(decodeTextBlocks(toolOutput(capped)).content[0]?.text).toMatch(MARKER);
    expect(toolOutputImages(toolOutput(capped))).toEqual([
      { mimeType: "image/png", data: wrapped },
    ]);
    expect(toolOutput(capped)).toMatchObject({
      content: [{}, {}, { data: wrapped }, { resource: { blob: wrapped } }],
    });

    const image = { type: "image", mimeType: "image/png", data: wrapped };
    const besideAnImage = toolOutput(
      cap(tool({ content: [{ type: "text", text: "word ".repeat(8_000) }, image] })),
    );
    const withoutImageData = storedBytes(besideAnImage) - storedBytes(wrapped) + 2;
    expect(withoutImageData).toBeLessThanOrEqual(CAP);
    expect(withoutImageData).toBeGreaterThan(CAP - 16);
    expect(toolOutputImages(besideAnImage)).toEqual([{ mimeType: "image/png", data: wrapped }]);

    const described = toolOutput(
      cap(
        tool({
          content: [
            { type: "text", text: "word ".repeat(8_000) },
            { ...image, _meta: { description: "note ".repeat(3_000) } },
          ],
        }),
      ),
    );
    expect(storedBytes(described) - storedBytes(wrapped) + 2).toBeLessThanOrEqual(CAP);
    expect(toolOutputImages(described)).toEqual([{ mimeType: "image/png", data: wrapped }]);
    expect(described).toMatchObject({
      content: [{}, { _meta: { description: expect.stringMatching(MARKER) } }],
    });

    const fourMegabyteImage = tool(pseudoRandomBytes(4_194_306).toString("base64"));
    expect(cap(fourMegabyteImage)).toBe(fourMegabyteImage);
    const unreadable = tool(
      Object.defineProperty({ text: log(4_000) }, "boom", {
        enumerable: true,
        get: () => {
          throw new Error("unreadable");
        },
      }),
    );
    expect(cap(unreadable)).toBe(unreadable);

    const blob = pseudoRandomBytes(30_000).toString("base64");
    for (const whole of [tool(blob), tool({ file: `data:image/png;base64,${blob}` })]) {
      expect(cap(whole)).toBe(whole);
    }
    for (const text of [
      "x".repeat(100_001),
      "x".repeat(100_000),
      `data:a/b;base64,QUJD ${log(4_000)}`,
    ]) {
      expect(storedBytes(toolOutput(cap(tool(text))))).toBeLessThanOrEqual(CAP);
    }
  });

  it("leaves results that S2Code shows or reads back from storage whole", () => {
    const text = log(4_000);
    const taskJson = JSON.stringify({
      isError: true,
      taskId: "task-1",
      detail: "s".repeat(12_000),
    });
    for (const item of [
      tool({ thread: { threadId: "thread-1" }, items: [text] }, "mcp__t3-code__t3_thread_read"),
      tool({ content: [{ type: "text", text }] }, "mcp__t3-code__t3_feedback"),
      tool({ content: [{ type: "text", text }] }, "t3-code.t3_thread_force_stop"),
      tool({ content: [{ type: "text", text }] }, "t3-code-direct.tool_call"),
      tool({ content: [{ type: "text", text }] }, "t3-code-0123456789abcdef_tool_search"),
      tool({ sentMessage: "Done.", log: text }, "execute"),
      tool({ [MCP_APP_OUTPUT_KEY]: { server: "s", tool: "t" }, result: { text } }, "s.t"),
      tool({ content: [{ type: "text", text }] }, "view_image", { viewedImagePath: "/tmp/a.png" }),
      tool({ content: [{ type: "text", text: taskJson }] }, "codex_apps.tasks.status"),
      tool(taskJson, "codex_apps.tasks.status"),
      tool({ output: `Exit code: 1\nCommand output:\n${taskJson}` }, "run_command"),
    ]) {
      expect(cap(item)).toBe(item);
    }
    expect(compactDynamicToolOutput(taskJson)).toEqual({ isError: true, taskId: "task-1" });

    for (const otherServer of [
      "t3-code-something_t3_thread_read",
      "mcp__t3-code_other__whatever",
      "t3-code_foo.read",
    ]) {
      expect(storedBytes(toolOutput(cap(tool(text, otherServer))))).toBeLessThanOrEqual(CAP);
    }

    const packageJson = JSON.stringify({ name: "demo", files: text });
    expect(storedBytes(toolOutput(cap(tool(packageJson))))).toBeLessThanOrEqual(CAP);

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
    const capped = cap(fileSearch(results));
    const kept = searchResults(capped);
    const note = kept.findIndex((result) => result.line === undefined);

    expect(storedBytes(kept)).toBeLessThanOrEqual(CAP);
    expect(storedBytes(kept)).toBeGreaterThan(CAP - 256);
    expect(kept.slice(0, note)).toEqual(results.slice(0, note));
    expect(kept.slice(note + 1)).toEqual(results.slice(note + 1 - kept.length));
    expect(kept[note]).toEqual({
      fileName: `… [results not stored: ${results.length - kept.length + 1}; storage cap 8 KB] …`,
    });
    expect(cap(capped)).toBe(capped);
    expect(isTurnItem(capped)).toBe(true);

    const last = (preview: string) => [
      ...results.slice(0, 59),
      { fileName: "src/last.ts", preview },
    ];
    const atTheCap = fileSearch(last("p".repeat(CAP - storedBytes(last("")))));
    expect(storedBytes(searchResults(atTheCap))).toBe(CAP);
    expect(cap(atTheCap)).toBe(atTheCap);
  });

  it("trims one oversized search result instead of dropping it", () => {
    const failure = `rg: regex parse error:\n${log(400)}error: unclosed group`;
    const capped = cap({
      ...fileSearch([{ fileName: "/repo", preview: failure }]),
      status: "failed",
    });
    const [only, ...rest] = searchResults(capped);
    const { head, tail } = aroundMarker(only?.preview ?? "");

    expect(rest).toEqual([]);
    expect(only?.fileName).toBe("/repo");
    expect(head.startsWith("rg: regex parse error:")).toBe(true);
    expect(tail.endsWith("error: unclosed group")).toBe(true);
    expect(storedBytes(searchResults(capped))).toBeLessThanOrEqual(CAP);
    expect(cap(capped)).toBe(capped);

    const hexDump = cap(
      fileSearch([{ fileName: "/repo/a.bin", preview: "0123456789abcdef".repeat(600) }]),
    );
    expect(searchResults(hexDump)).toHaveLength(1);
    expect(searchResults(hexDump)[0]?.fileName).toBe("/repo/a.bin");
    expect(searchResults(hexDump)[0]?.preview).toMatch(MARKER);
    expect(storedBytes(searchResults(hexDump))).toBeLessThanOrEqual(CAP);
  });

  it.effect("stores an item it cannot trim whole and warns without flooding the log", () => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ message }) => warnings.push(message));
    const unreadable = <A extends object>(value: A) =>
      Object.defineProperty(value, "boom", {
        enumerable: true,
        get: () => {
          throw new Error("unreadable");
        },
      });
    const unserializable = (_: unknown, index: number) =>
      index % 2 === 0
        ? tool(unreadable({ text: log(4_000) }))
        : fileSearch([unreadable({ fileName: "/repo", preview: log(400) })]);
    return Effect.gen(function* () {
      const capForStorage = toolOutputStorageCap(yield* ServerSettings.ServerSettingsService);
      const items = Array.from({ length: 100 }, unserializable);
      const stored = yield* Effect.forEach(items, capForStorage);

      expect(stored.every((item, index) => item === items[index])).toBe(true);
      expect(warnings).toHaveLength(2);
      expect(JSON.stringify(warnings)).toContain('"failures":100');
      expect(yield* capForStorage(command(log(4_000)))).toMatchObject({
        output: expect.stringMatching(MARKER),
      });
    }).pipe(
      Effect.provide(
        Layer.merge(
          ServerSettings.layerTest({ toolOutputStorageCapBytes: CAP }),
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });
});
