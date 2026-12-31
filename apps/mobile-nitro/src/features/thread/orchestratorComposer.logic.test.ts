import { describe, expect, it } from "vite-plus/test";

import {
  orchestratorComposerSendTarget,
  resolveComposerSubmission,
} from "./orchestratorComposer.logic.ts";

const message = { orchestratorThread: true, target: "message", sendBlocked: false } as const;

describe("orchestrator composer commands", () => {
  it("keeps local status commands available when a provider send is blocked", () => {
    const blocked = { ...message, sendBlocked: true };
    expect(resolveComposerSubmission({ ...blocked, text: "  /orchestrator  " }).kind).toBe(
      "status",
    );
    expect(resolveComposerSubmission({ ...blocked, text: "/orchestrator tune" }).kind).toBe(
      "blocked",
    );
    expect(resolveComposerSubmission({ ...blocked, text: "send this" }).kind).toBe("blocked");
    expect(
      resolveComposerSubmission({ ...blocked, orchestratorThread: false, text: "/orchestrator" })
        .kind,
    ).toBe("blocked");
    expect(
      resolveComposerSubmission({ ...message, orchestratorThread: false, text: "/orchestrator" })
        .kind,
    ).toBe("send");
  });

  it("intercepts commands while the question card collects an answer in its own draft", () => {
    for (const approvalFeedback of [false, true]) {
      const target = orchestratorComposerSendTarget({
        queuedEdit: false,
        approvalFeedback,
        questionCardOpen: true,
      });
      expect(resolveComposerSubmission({ ...message, target, text: "/orchestrator" })).toEqual({
        kind: "status",
      });
    }
    expect(resolveComposerSubmission({ ...message, text: "/orchestrator tune" }).kind).toBe("send");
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
      const input = { ...message, text: "/orchestrator", target };
      expect(resolveComposerSubmission(input).kind).toBe("send");
      expect(resolveComposerSubmission({ ...input, sendBlocked: true }).kind).toBe("blocked");
    }
  });
});
