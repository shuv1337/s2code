// oxlint-disable effecttsgo/node-builtin-import -- Evaluates the installed SDK bundle in an isolated VM without starting a provider.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";
import { withCursorRetryDiagnostics, type CursorRetryDiagnostic } from "./cursorRetry.ts";

const checkpointError =
  "Cursor could not confirm that this answer was saved. Automatic replay was stopped; the next message will recover in a fresh Cursor session.";

interface CheckpointHandler {
  handleCheckpoint: (
    context: unknown,
    state: unknown,
    metadata?: { resumeEligibility: string },
  ) => Promise<void>;
  getLatestCheckpoint: () => unknown;
}

interface Attempt {
  attempt: number;
  action: { action: { case: string } };
  checkpointHandler: CheckpointHandler;
  notifyApplicationProgress: () => void;
}

// The SDK bundles this private loop; execute the installed implementation with inert transport dependencies.
function loadRetryLoop(format: "cjs" | "esm") {
  const require = NodeModule.createRequire(import.meta.url);
  const directory = NodePath.dirname(require.resolve("@cursor/sdk"));
  const source = NodeFS.readFileSync(NodePath.join(directory, "..", format, "858.js"), "utf8");
  const marker = source.indexOf(
    "checkpointHandler:r,runOptions:n,requestId:o,hooks:s,cancellation:",
  );
  const start = source.lastIndexOf("async function ", marker);
  let depth = 0;
  let end = -1;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    const ch = source[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if ((inSingle || inDouble || inTemplate) && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inTemplate && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === "`") inTemplate = !inTemplate;
    else if (!inSingle && !inDouble && !inTemplate) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
  }
  const loop = source.slice(start, end);
  const name = /^async function ([\w$]+)/.exec(loop)![1]!;
  const callSite = `(()=>${name}({`;
  const callStart = source.indexOf(callSite);
  const callArgsStart = callStart + callSite.length;
  const sdkArgsStart = source.indexOf("ctx:e,state:t,action:r,checkpointHandler:c,", callArgsStart);
  if (callStart < 0 || sdkArgsStart < 0) throw new Error(`Cannot find the ${format} retry call`);
  const guardArgs = source.slice(callArgsStart, sdkArgsStart);
  // Minified names shift between SDK releases: the guard must receive the object the SDK sends updates through.
  const interaction = /([\w$]+)=\([^()]*?\{[\w$]+\.observe\([\w$]+\.id\)\},\{sendUpdate:/.exec(
    source,
  )![1]!;
  if (!guardArgs.startsWith(`interaction:${interaction},`)) {
    throw new Error(`The ${format} retry guard is not wired to the SDK interaction`);
  }
  const [nonRetriableError, baseError] =
    /class [\w$]+ extends ([\w$]+)\{get kind\(\)\{return"NonRetriableError"\}\}/.exec(source)!;
  const [sdkError] = new RegExp(
    `class ${baseError} extends Error\\{[^\\n]+?get name\\(\\)\\{return this\\.kind\\}\\}`,
  ).exec(source)!;
  const initialDelay = /let \w+=([\w$]+);/.exec(loop)![1]!;
  const uuid = /=\(0,([\w$]+)\.C\)\(\)/.exec(loop)![1]!;
  const proto = /new ([\w$]+)\.QFf/.exec(loop)![1]!;
  const sameState = /([\w$]+)\(\w+,\w+\)\|\|\(\w+=\w+\),\w+=\w+,\w+=new /.exec(loop)![1]!;
  const errorClass = /error:new ([\w$]+)\("Agent turn stopped/.exec(loop)![1]!;
  // Stub SDK-only diagnostics; the patched guard and the retry loop still run.
  const progressTracker = /new ([\w$]+)\(\{path:"retry"/.exec(loop)![1]!;
  const ownerAbortError = /\.error instanceof ([\w$]+)&&"owner"===/.exec(loop)![1]!;
  const stopReasonMetric = /if\("throw"===[\w$]+\.action\)\{const \w+=([\w$]+)\(\w+\);/.exec(
    loop,
  )![1]!;
  const [, retryReason, retryCounter, attemptBucket] =
    /const \w+=([\w$]+)\([\w$]+\);try\{([\w$]+)\.increment\(\w+,1,\{attempt:([\w$]+)\(/.exec(loop)!;
  const dropTrigger = /\}catch\{\}const \w+=([\w$]+)\(\w+,\w+\);void 0!==\w+&&\w+\.noteDrop/.exec(
    loop,
  )![1]!;
  // No fixture state carries a finished run, so the SDK's finished-run check stays false.
  const finishedRun = /let \w+=([\w$]+)\(\w+,\w+\)\?\w+\.lastRun:void 0/.exec(loop)![1]!;
  const guardPath = NodePath.join(directory, "..", "s2code-retry.cjs");
  const globals = {
    [initialDelay]: 0,
    [uuid]: { C: () => "retry-request" },
    [proto]: {
      QFf: function ConversationAction(input: object) {
        return input;
      },
      qKo: Object,
    },
    [sameState]: () => true,
    [errorClass]: Error,
    s2codeRetryGuard: NodeFS.existsSync(guardPath) ? require(guardPath) : undefined,
    [progressTracker]: class RetryProgress {
      noteModelOutput() {}
      noteDrop() {}
    },
    [ownerAbortError]: class OwnerAbortError extends Error {},
    [stopReasonMetric]: () => undefined,
    [retryReason!]: () => "retry",
    [retryCounter!]: { increment() {} },
    [attemptBucket!]: () => "0",
    [dropTrigger]: () => undefined,
    [finishedRun]: () => false,
  };
  // Keep the installed call-site arguments; only replace the SDK transport inputs with fixtures.
  return NodeVM.runInNewContext(
    `${sdkError}; ${nonRetriableError}; ${loop}; (input, ${interaction}) => ${name}({${guardArgs}...input})`,
    globals,
  ) as (input: object, interaction: object) => Promise<void>;
}

describe("Cursor SDK retry guard after the turn ended", () => {
  it.each([
    { action: "retry", kind: undefined, blocked: true },
    { action: "throw", kind: "AuthenticationError", blocked: false },
    { action: "throw", kind: "CancelledError", blocked: false },
    { action: "throw", kind: "NonRetriableError", blocked: false },
  ])("turns only retries into checkpoint failures ($action $kind)", async (fixture) => {
    const require = NodeModule.createRequire(import.meta.url);
    const directory = NodePath.dirname(require.resolve("@cursor/sdk"));
    const { guard } = require(NodePath.join(directory, "..", "s2code-retry.cjs"));
    const cause = new Error("ECONNRESET after the answer");
    const decision =
      fixture.action === "retry"
        ? { action: "retry", immediate: true }
        : { action: "throw", error: Object.assign(new Error("original"), { kind: fixture.kind }) };
    const guarded = guard({
      interaction: { sendUpdate: async () => {} },
      checkpointError: (error: unknown) => ({ kind: "NonRetriableError", cause: error }),
      hooks: { classify: () => decision, runAttempt: async () => {} },
    });
    await guarded.interaction.sendUpdate({}, { message: { case: "turnEnded" } });
    const result = guarded.hooks.classify(cause, {
      attemptRequestId: "attempt",
      originalRequestId: "original-request",
      attempt: 0,
    });
    if (fixture.blocked) {
      expect(result).toEqual({ action: "throw", error: { kind: "NonRetriableError", cause } });
    } else {
      expect(result).toBe(decision);
    }
  });
});

describe.each(["cjs", "esm"] as const)("Cursor SDK %s retry boundary", (format) => {
  it.each([
    {
      scenario: "original action",
      checkpoint: false,
      continuation: false,
      terminal: false,
      expectedAttempts: 1,
      failure: true,
    },
    {
      scenario: "older resumable checkpoint",
      checkpoint: true,
      continuation: false,
      terminal: false,
      expectedAttempts: 1,
      failure: true,
    },
    {
      scenario: "failed continuation after an answer",
      checkpoint: true,
      continuation: true,
      terminal: false,
      expectedAttempts: 1,
      failure: true,
    },
    {
      scenario: "persisted terminal checkpoint",
      checkpoint: true,
      continuation: false,
      terminal: true,
      expectedAttempts: 1,
      failure: false,
    },
    {
      scenario: "mid-turn reconnect",
      checkpoint: true,
      continuation: false,
      terminal: false,
      expectedAttempts: 2,
      failure: false,
      midTurn: true,
    },
    {
      scenario: "terminal checkpoint write failure",
      checkpoint: true,
      continuation: false,
      terminal: true,
      writeFailure: true,
      expectedAttempts: 1,
      failure: true,
    },
    {
      scenario: "user interruption after an answer",
      checkpoint: false,
      continuation: false,
      terminal: false,
      thrown: { message: "Request cancelled", kind: "CancelledError" },
      expectedAttempts: 1,
      failure: true,
    },
    {
      scenario: "authentication failure after an answer",
      checkpoint: true,
      continuation: false,
      terminal: false,
      thrown: { message: "Sign in to Cursor again", kind: "AuthenticationError" },
      expectedAttempts: 1,
      failure: true,
    },
  ])("handles $scenario without repeating completed work", async (fixture) => {
    const run = loadRetryLoop(format);
    const actions: string[] = [];
    const answers: string[] = [];
    const diagnostics: CursorRetryDiagnostic[] = [];
    let toolExecutions = 0;
    const state = { turns: [], rootPromptMessagesJson: [], pendingToolCalls: [] };
    const interaction = {
      sendUpdate: async (_context: unknown, update: { message: { case: string } }) => {
        if (update.message.case === "turnEnded") answers.push("answer");
      },
    };
    const input = {
      ctx: { canceled: false, signal: new AbortController().signal },
      state,
      action: { action: { case: "userMessageAction" } },
      requestId: "original-request",
      runOptions: { enableAgentRetries: true },
      checkpointHandler: {
        handleCheckpoint: async (
          _context: unknown,
          _state: unknown,
          metadata: { resumeEligibility: string },
        ) => {
          if (
            "writeFailure" in fixture &&
            fixture.writeFailure &&
            metadata.resumeEligibility === "ineligible_terminal_turn"
          ) {
            throw Object.assign(new Error("Checkpoint persistence failed"), {
              code: "SQLITE_FULL",
            });
          }
        },
        getLatestCheckpoint: () => state,
      },
      cancellation: { toCancelledError: () => new Error("cancelled") },
      hooks: {
        classify: (error: unknown, info: { attempt: number }) =>
          "thrown" in fixture
            ? {
                action: "throw",
                error: Object.assign(new Error(fixture.thrown.message, { cause: error }), {
                  kind: fixture.thrown.kind,
                }),
              }
            : info.attempt < 1
              ? {
                  action: "retry",
                  immediate: true,
                  countAsTransportError: true,
                  countAsServerError: false,
                }
              : { action: "throw", error },
        runAttempt: async (attempt: Attempt) => {
          actions.push(attempt.action.action.case);
          if (fixture.checkpoint) {
            await attempt.checkpointHandler.handleCheckpoint({}, state, {
              resumeEligibility: "eligible",
            });
          }
          attempt.notifyApplicationProgress();
          if ("midTurn" in fixture && fixture.midTurn && attempt.attempt === 0) {
            throw new Error("ECONNRESET before the answer");
          }
          toolExecutions++;
          await interaction.sendUpdate({}, { message: { case: "turnEnded" } });
          if (fixture.terminal) {
            await attempt.checkpointHandler.handleCheckpoint({}, state, {
              resumeEligibility: "ineligible_terminal_turn",
            });
          }
          if (fixture.continuation)
            await interaction.sendUpdate({}, { message: { case: "textDelta" } });
          if (attempt.attempt === 0) throw new Error("ECONNRESET after the answer");
        },
      },
    };
    const result = withCursorRetryDiagnostics(
      (event) => diagnostics.push(event),
      () => run(input, interaction),
    );
    if (fixture.failure)
      await expect(result).rejects.toThrow(
        "thrown" in fixture ? fixture.thrown.message : checkpointError,
      );
    else await result;
    expect(actions).toHaveLength(fixture.expectedAttempts);
    expect(toolExecutions).toBe(1);
    expect(answers).toEqual(["answer"]);
    if (fixture.expectedAttempts === 2)
      expect(actions).toEqual(["userMessageAction", "resumeAction"]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.originalRequestId).toBe("original-request");
    expect(diagnostics[0]?.decision).toBe(
      "thrown" in fixture
        ? "throw"
        : fixture.failure
          ? "blocked_after_turn_ended"
          : fixture.terminal
            ? "completed_from_checkpoint"
            : "retry",
    );
    if ("thrown" in fixture) {
      await expect(result).rejects.toMatchObject({ kind: fixture.thrown.kind });
      expect(diagnostics[0]?.cause).toMatchObject({ message: "ECONNRESET after the answer" });
    } else if (fixture.failure) {
      await expect(result).rejects.toMatchObject({
        kind: "NonRetriableError",
        requestId: "original-request",
        displayInfo: {
          title: "Cursor conversation was not saved",
          detail: checkpointError,
          isRetryable: false,
        },
      });
    }
    if ("writeFailure" in fixture) {
      expect(diagnostics[0]?.checkpoint).toBe("eligible");
      expect(diagnostics[0]?.cause).toMatchObject({ code: "SQLITE_FULL" });
    }
  });

  it("allows stop-hook continuations on the original connection", async () => {
    const run = loadRetryLoop(format);
    const updates: string[] = [];
    const interaction = {
      sendUpdate: async (_context: unknown, update: { message: { case: string } }) => {
        updates.push(update.message.case);
      },
    };
    await run(
      {
        ctx: { canceled: false },
        state: { turns: [], rootPromptMessagesJson: [], pendingToolCalls: [] },
        requestId: "continuation",
        runOptions: {},
        checkpointHandler: {},
        cancellation: {},
        hooks: {
          runAttempt: async () => {
            for (const type of ["turnEnded", "toolCallStarted", "textDelta", "turnEnded"]) {
              await interaction.sendUpdate({}, { message: { case: type } });
            }
          },
        },
      },
      interaction,
    );
    expect(updates).toEqual(["turnEnded", "toolCallStarted", "textDelta", "turnEnded"]);
  });
});
