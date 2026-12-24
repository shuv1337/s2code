import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";

import { makeTraceSpanSummary } from "./trace.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import { traceCommand } from "./trace.ts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as TestConsole from "effect/testing/TestConsole";
import * as NodeServices from "@effect/platform-node/NodeServices";

const MINUTE_MS = 60_000;

function span(name: string, durationMs: number, endMs: number, exitTag = "Success") {
  return JSON.stringify({
    type: "effect-span",
    name,
    traceId: "trace",
    spanId: "span",
    durationMs,
    endTimeUnixNano: String(BigInt(endMs) * 1_000_000n),
    exit: { _tag: exitTag, cause: "cause" },
  });
}

const traceSummaryFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  const traceFilePath = path.join(baseDir, "trace.ndjson");
  const rotatedPath = `${traceFilePath}.1`;
  yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "s2code\n");
  yield* fs.makeDirectory(rotatedPath);

  const run = Command.runWith(traceCommand, { version: "0.0.0" })([
    "summary",
    "--base-dir",
    baseDir,
  ]).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { T3CODE_TRACE_FILE: traceFilePath, T3CODE_TRACE_MAX_FILES: "2" },
        }),
      ),
    ),
  );
  return { fs, traceFilePath, rotatedPath, run };
});

it.effect("summarizes the current trace when a rotated file cannot be read", () =>
  Effect.gen(function* () {
    const { fs, traceFilePath, rotatedPath, run } = yield* traceSummaryFixture;
    yield* fs.writeFileString(traceFilePath, `${span("sample.span", 5, MINUTE_MS)}\n`);

    yield* run;

    assert.include((yield* TestConsole.logLines).join("\n"), "sample.span");
    assert.deepStrictEqual(yield* TestConsole.errorLines, [
      `Failed to read local trace file '${rotatedPath}'.`,
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reports a read error when no trace files can be read", () =>
  Effect.gen(function* () {
    const { rotatedPath, run } = yield* traceSummaryFixture;

    const error = yield* Effect.flip(run);

    assert.propertyVal(error, "message", `Failed to read local trace file '${rotatedPath}'.`);
    assert.isEmpty(yield* TestConsole.logLines);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("drops spans that ended outside the window and counts unreadable lines", () => {
  const nowMs = Date.UTC(2026, 10, 24);
  const cutoff = BigInt(nowMs) * 1_000_000n - 1n;
  const nextMs = BigInt(nowMs + 1) * 1_000_000n;
  const summarizer = makeTraceSpanSummary({ nowMs, duration: Duration.nanos(1n) });
  [
    span("old", 1, 0),
    JSON.stringify({
      name: "just-before",
      durationMs: 1,
      endTimeUnixNano: String(cutoff - 1n),
    }),
    "",
    "{not json",
    JSON.stringify({ name: "no-duration" }),
    JSON.stringify({ name: "far-future", durationMs: 1, endTimeUnixNano: "9".repeat(22) }),
    JSON.stringify({ name: "blank-end", durationMs: 1, endTimeUnixNano: "" }),
    JSON.stringify({ name: "space-end", durationMs: 1, endTimeUnixNano: "   " }),
    JSON.stringify({ name: "at-cutoff", durationMs: 4, endTimeUnixNano: String(cutoff) }),
    JSON.stringify({ name: "now", durationMs: 2, endTimeUnixNano: String(nextMs - 1n) }),
    JSON.stringify({ name: "next-ms", durationMs: 1, endTimeUnixNano: String(nextMs) }),
  ].forEach(summarizer.addLine);
  const summary = summarizer.finish();

  assert.strictEqual(summary.skippedLineCount, 5);
  assert.deepStrictEqual(
    summary.spans.map((entry) => [entry.name, entry.count]),
    [
      ["at-cutoff", 1],
      ["now", 1],
    ],
  );
});

it("counts interrupted and failed spans from exit, attributes, and status", () => {
  const summarizer = makeTraceSpanSummary();
  const endTimeUnixNano = "1000000";
  [
    span("work", 1, 1, "Interrupted"),
    span("work", 1, 1, "Failure"),
    JSON.stringify({
      name: "work",
      durationMs: 1,
      endTimeUnixNano,
      attributes: { "effect.fiber.interrupted": true },
    }),
    JSON.stringify({
      name: "work",
      durationMs: 1,
      endTimeUnixNano,
      status: { code: "1", message: "Interrupted" },
    }),
    JSON.stringify({ name: "work", durationMs: 1, endTimeUnixNano, status: { code: "2" } }),
    JSON.stringify({ name: "work", durationMs: 1, endTimeUnixNano: "1500000.5" }),
    JSON.stringify({ name: "work", durationMs: 1, endTimeUnixNano, status: { code: 2 } }),
    JSON.stringify({ name: "work", durationMs: 1, endTimeUnixNano, exit: "Failure" }),
  ].forEach(summarizer.addLine);
  const summary = summarizer.finish();

  assert.strictEqual(summary.skippedLineCount, 2);
  assert.deepStrictEqual(
    summary.spans.map(({ name, count, interrupted, failures }) => ({
      name,
      count,
      interrupted,
      failures,
    })),
    [{ name: "work", count: 6, interrupted: 3, failures: 2 }],
  );
});
