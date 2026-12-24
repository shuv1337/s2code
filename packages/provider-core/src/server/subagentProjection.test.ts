import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
  PROVIDER_EVENT_STREAM_CLOSED_CODE,
} from "./failure.ts";
import {
  delegatedRunMayStillBeRunning,
  delegatedTaskRecoveryWarning,
  subagentResultForRun,
  subagentThreadTitle,
} from "./subagentProjection.ts";

it("distinguishes local cross-project recovery from linked environments", () => {
  const remoteChild = {
    environmentId: EnvironmentId.make("peer"),
    threadId: ThreadId.make("child"),
    label: "Box",
  };
  const task = { status: "failed", mayStillBeRunning: true, remoteChild } as const;
  expect(delegatedTaskRecoveryWarning(task, undefined, false)).toContain('isolation: "worktree"');
  expect(delegatedTaskRecoveryWarning(task, undefined, true)).toContain("t3_thread_launch");
});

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
      name: "a wrapped stream drop without a recorded provider turn",
      code: PROVIDER_EVENT_STREAM_CLOSED_CODE,
      turnStatus: null,
      warns: true,
    },
    {
      name: "a stream drop after a confirmed interrupt",
      code: PROVIDER_EVENT_STREAM_CLOSED_CODE,
      turnStatus: "interrupted",
      warns: false,
    },
    {
      name: "a failure with a still-running provider turn",
      code: null,
      turnStatus: "running",
      warns: true,
    },
    {
      name: "an ordinary failure",
      code: null,
      turnStatus: "failed",
      warns: false,
    },
  ] as const)("keeps the result clean and classifies $name", ({ code, turnStatus, warns }) => {
    const message = "Provider turn failed.";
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
      status: turnStatus ?? "failed",
      startedAt: now,
      completedAt: turnStatus === "running" ? null : now,
    };
    const failure = makeProviderFailureTurnItem({
      driver: ProviderDriverKind.make("codex"),
      threadId: run.threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: providerTurn.providerThreadId,
      providerTurnId: providerTurn.id,
      itemOrdinal: 1,
      failure: makeProviderFailure({ message, code }),
      occurredAt: now,
    });
    const projection = {
      messages: [],
      turnItems: [failure],
      providerTurns: turnStatus === null ? [] : [providerTurn],
    };
    expect(subagentResultForRun(projection, run)).toEqual({
      messageId: null,
      turnItemId: failure.id,
      text: message,
    });
    expect(delegatedRunMayStillBeRunning(projection, run)).toBe(warns);
  });
});
