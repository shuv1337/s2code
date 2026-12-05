import {
  MessageId,
  NodeId,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeProviderFailure, makeProviderFailureTurnItem } from "./failure.ts";
import { subagentResultForRun, subagentThreadTitle } from "./subagentProjection.ts";

describe("subagentThreadTitle", () => {
  it("clips a long prompt without splitting a surrogate pair", () => {
    const title = (prompt: string) =>
      subagentThreadTitle({ parentTitle: "Parent", prompt, ordinal: 1 });

    expect(title(`${"a".repeat(68)}😀 and more work.`)).toBe(`${"a".repeat(68)}...`);
    expect(title(`${"a".repeat(67)}😀 and more work.`)).toBe(`${"a".repeat(67)}😀...`);
  });
});

describe("subagentResultForRun", () => {
  it.each([
    {
      name: "a stream drop with a settled provider turn",
      message: "The provider event stream closed unexpectedly. Retry the turn.",
      turnRunning: false,
      warns: true,
    },
    {
      name: "a failure with a still-running provider turn",
      message: "Provider turn failed.",
      turnRunning: true,
      warns: true,
    },
    {
      name: "an ordinary failure",
      message: "Provider turn failed.",
      turnRunning: false,
      warns: false,
    },
  ])("reports $name", ({ message, turnRunning, warns }) => {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
    const instanceId = ProviderInstanceId.make("codex");
    const run: OrchestrationV2Run = {
      id: RunId.make("run:child"),
      threadId: ThreadId.make("thread:child"),
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "test-model" },
      providerThreadId: ProviderThreadId.make("provider-thread:child"),
      userMessageId: MessageId.make("message:child"),
      rootNodeId: NodeId.make("node:child"),
      activeAttemptId: RunAttemptId.make("attempt:child"),
      status: "failed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    };
    const providerTurn: OrchestrationV2ProviderTurn = {
      id: ProviderTurnId.make("provider-turn:child"),
      providerThreadId: run.providerThreadId!,
      nodeId: run.rootNodeId!,
      runAttemptId: run.activeAttemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: turnRunning ? "running" : "failed",
      startedAt: now,
      completedAt: turnRunning ? null : now,
    };
    const failure = makeProviderFailureTurnItem({
      driver: ProviderDriverKind.make("codex"),
      threadId: run.threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: providerTurn.providerThreadId,
      providerTurnId: providerTurn.id,
      itemOrdinal: 1,
      failure: makeProviderFailure({ message }),
      occurredAt: now,
    });
    const result = subagentResultForRun(
      { messages: [], turnItems: [failure], providerTurns: [providerTurn] },
      run,
    );
    expect(result).toMatchObject({ messageId: null, turnItemId: failure.id });
    if (warns) {
      expect(result.text).toMatch(
        /^.+\n\nWarning: .*may still be running.*Confirm it stopped or call task_cancel before replacing it.*isolation: "worktree".*edits or builds/s,
      );
      expect(result.text.startsWith(message)).toBe(true);
    } else {
      expect(result.text).toBe(message);
    }
  });
});
