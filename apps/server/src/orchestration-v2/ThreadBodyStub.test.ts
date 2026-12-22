import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  isEvictableTurnItem,
  isLosslessCanonicalPayload,
  makeEvictedTurnItemStub,
  restoreEvictedTurnItem,
} from "./ThreadBodyStub.ts";

const evicted = {
  exportSha256: "a".repeat(64),
  exportRevision: "b".repeat(64),
  evictedAt: "2026-02-05T00:00:00.000Z",
};
const long = "é😀 the tide table has no entry for this berth\n".repeat(400);

const base = {
  id: "turn-item:1",
  threadId: "thread:1",
  runId: "run:1",
  ordinal: 4,
  status: "completed",
  title: null,
  startedAt: "2026-01-05T10:00:00.000Z",
  completedAt: "2026-01-05T10:01:00.000Z",
  updatedAt: "2026-01-05T10:01:00.000Z",
};
const command = { ...base, type: "command_execution", input: "pnpm test", output: long };
const tool = { ...base, type: "dynamic_tool", toolName: "read_log", input: {}, output: long };
const reasoning = { ...base, type: "reasoning", text: `**Plan**\n${long}`, streaming: false };

const stubOf = (payload: unknown): Record<string, unknown> =>
  Option.getOrThrow(makeEvictedTurnItemStub(payload, evicted));

describe("ThreadBodyStub", () => {
  it("round-trips each evictable shape and keeps what clients read without the body", () => {
    const threadStart = { structuredContent: { threadId: "thread:child", notes: long } };
    const cases: ReadonlyArray<
      readonly [name: string, payload: Record<string, unknown>, kept: Record<string, unknown>]
    > = [
      ["command", { ...command, exitCode: 0 }, { input: "pnpm test", exitCode: 0 }],
      // The line that says it failed is cut from the preview.
      [
        "failed command without an exit code",
        { ...command, output: `${long}exited with code 2\n${long}` },
        { outputIndicatesFailure: true },
      ],
      ["tool text", tool, { toolName: "read_log", input: {} }],
      [
        "tool result clients link from",
        { ...tool, output: threadStart },
        {
          output: { threadId: "thread:child" },
        },
      ],
      ["reasoning", reasoning, { streaming: false }],
    ];
    for (const [name, payload, kept] of cases) {
      const stub = stubOf(payload);
      const { output: _output, input: _input, text: _text, ...envelope } = payload;
      assert.deepInclude(stub, { ...envelope, ...kept, evicted }, name);
      assert.isBelow(JSON.stringify(stub).length, 4_096, name);
      assert.isTrue(isLosslessCanonicalPayload(stub), name);
      assert.isFalse(isEvictableTurnItem(stub), name);
      assert.deepStrictEqual(
        Option.getOrThrow(restoreEvictedTurnItem(stub, structuredClone(payload), evicted)),
        payload,
        name,
      );
    }
    assert.match(String(stubOf(reasoning).text), /^\*\*Plan\*\*\n/);
    const output = String(stubOf(command).output);
    assert.isTrue(output.startsWith("é😀 the tide") && output.endsWith("this berth\n"));
    assert.include(output, "KB archived]");
  });

  it("bounds a long input", () => {
    const shell = stubOf({ ...command, input: `Preparing workspace ${long}` });
    assert.isTrue(String(shell.input).startsWith("Preparing workspace"));
    assert.isBelow(Buffer.byteLength(String(shell.input)), 4_200);
    assert.deepInclude(stubOf({ ...tool, input: { body: long } }).input, { truncated: true });
  });

  it("keeps the body of anything unfinished, small, already evicted or of another type", () => {
    for (const payload of [
      { ...command, status: "running" },
      { ...reasoning, streaming: true },
      { ...command, output: "12: one request per second" },
      { ...command, evicted },
      { ...command, type: "file_change" },
      { ...reasoning, text: null },
      null,
      [command],
    ]) {
      assert.isFalse(isEvictableTurnItem(payload));
      assert.isTrue(Option.isNone(makeEvictedTurnItemStub(payload, evicted)));
    }
    // Evictable, but its preview is the whole body.
    const short = { ...command, output: "x".repeat(1_500) };
    assert.isTrue(isEvictableTurnItem(short));
    assert.isTrue(Option.isNone(makeEvictedTurnItemStub(short, evicted)));
  });

  it("keeps a body the export would not give back exactly", () => {
    assert.isTrue(isLosslessCanonicalPayload(JSON.parse('{"b":1e21,"a":[0.1,null,"😀"]}')));
    for (const stored of [
      '"cut \\ud83d"',
      '{"\\udc00":1}',
      "[-0]",
      "1e999",
      '{"\\ud800":1,"\\udc00":2}',
    ]) {
      const payload = { ...tool, input: JSON.parse(stored) };
      assert.isFalse(isLosslessCanonicalPayload(payload), stored);
      assert.isTrue(Option.isNone(makeEvictedTurnItemStub(payload, evicted)), stored);
    }
  });

  it("restores a stub only from the same item's body", () => {
    const stub = stubOf(command);
    for (const [from, archived] of [
      [command, command],
      [stub, undefined],
      [stub, stub],
      [stub, { ...command, id: "turn-item:2" }],
      [stub, { ...command, threadId: "thread:2" }],
      [stub, { ...tool }],
      // The same IDs, but another version of the item.
      [stub, { ...command, status: "failed" }],
      [{ ...stub, title: "Renamed since" }, command],
      [{ ...stub, evicted: null }, command],
      // Its body is in another export, or the marker does not say which.
      [{ ...stub, evicted: { ...evicted, exportSha256: "c".repeat(64) } }, command],
      [{ ...stub, evicted: { ...evicted, exportRevision: "c".repeat(64) } }, command],
      [{ ...stub, evicted: { evictedAt: evicted.evictedAt } }, command],
    ]) {
      assert.isTrue(Option.isNone(restoreEvictedTurnItem(from, archived, evicted)));
    }
    // A stub from before its preview format changed.
    const older = { ...stub, input: "pnpm…", output: "[archived]", outputIndicatesFailure: true };
    assert.deepStrictEqual(
      Option.getOrThrow(restoreEvictedTurnItem(older, command, evicted)),
      command,
    );
  });
});
