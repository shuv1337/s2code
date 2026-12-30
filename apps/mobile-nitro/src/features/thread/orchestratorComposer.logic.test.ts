import { describe, expect, it } from "vite-plus/test";

import {
  comparisonDraftAllowed,
  orchestratorComposerSendTarget,
  resolveComposerSubmission,
} from "./orchestratorComposer.logic.ts";

const message = { orchestratorThread: true, target: "message", sendBlocked: false } as const;

describe("orchestrator composer commands", () => {
  it("keeps local status commands available when a provider send is blocked", () => {
    const blocked = { ...message, sendBlocked: true };
    for (const command of ["weights", "confidence", "orchestrator"]) {
      expect(resolveComposerSubmission({ ...blocked, text: `  /${command}  ` })).toEqual({
        kind: "status",
        command,
      });
    }
    expect(resolveComposerSubmission({ ...blocked, text: "/weights tune" }).kind).toBe("blocked");
    expect(resolveComposerSubmission({ ...blocked, text: "send this" }).kind).toBe("blocked");
    expect(
      resolveComposerSubmission({ ...blocked, orchestratorThread: false, text: "/weights" }).kind,
    ).toBe("blocked");
    expect(
      resolveComposerSubmission({ ...message, orchestratorThread: false, text: "/weights" }).kind,
    ).toBe("send");
  });

  it("intercepts commands while the question card collects an answer in its own draft", () => {
    for (const approvalFeedback of [false, true]) {
      const target = orchestratorComposerSendTarget({
        queuedEdit: false,
        approvalFeedback,
        questionCardOpen: true,
      });
      expect(resolveComposerSubmission({ ...message, target, text: "/weights" })).toEqual({
        kind: "status",
        command: "weights",
      });
    }
    expect(resolveComposerSubmission({ ...message, text: "/weights tune" }).kind).toBe("send");
  });

  it("leaves answers, approval feedback, and queued edits as typed", () => {
    const feedback = orchestratorComposerSendTarget({
      queuedEdit: false,
      approvalFeedback: true,
      questionCardOpen: false,
    });
    expect(feedback).toBe("approval-feedback");
    const queued = orchestratorComposerSendTarget({
      queuedEdit: true,
      approvalFeedback: true,
      questionCardOpen: true,
    });
    expect(queued).toBe("queued-edit");
    for (const target of ["answer", feedback, queued] as const) {
      const input = { ...message, text: "/confidence", target };
      expect(resolveComposerSubmission(input).kind).toBe("send");
      expect(resolveComposerSubmission({ ...input, sendBlocked: true }).kind).toBe("blocked");
    }
  });

  it("never adds a comparison to a queued voice send or another composer's draft", () => {
    expect(comparisonDraftAllowed("message", true, false)).toBe(true);
    expect(comparisonDraftAllowed("message", true, true)).toBe(false);
    expect(comparisonDraftAllowed("message", false, false)).toBe(false);
    expect(comparisonDraftAllowed("answer", true, false)).toBe(false);
    expect(comparisonDraftAllowed("approval-feedback", true, false)).toBe(false);
    expect(comparisonDraftAllowed("queued-edit", true, false)).toBe(false);
  });
});
