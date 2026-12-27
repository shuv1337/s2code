import { describe, expect, it } from "vite-plus/test";

import {
  comparisonDraftAllowed,
  orchestratorCommandForSend,
  orchestratorComposerSendTarget,
} from "./orchestratorComposer.logic.ts";

describe("orchestrator composer commands", () => {
  it("intercepts an exact command on a normal send, including while a question card is open", () => {
    const duringQuestion = orchestratorComposerSendTarget({
      queuedEdit: false,
      approvalFeedback: false,
      questionCardOpen: true,
    });
    expect(duringQuestion).toBe("message");
    expect(orchestratorCommandForSend("/weights", duringQuestion)).toBe("weights");
    expect(orchestratorCommandForSend("  /confidence  ", "message")).toBe("confidence");
    expect(orchestratorCommandForSend("/orchestrator", "message")).toBe("orchestrator");
    expect(orchestratorCommandForSend("/weights tune", "message")).toBeNull();

    // The question card wins over approval chrome, so this composer is still a normal send.
    const questionBesideApproval = orchestratorComposerSendTarget({
      queuedEdit: false,
      approvalFeedback: true,
      questionCardOpen: true,
    });
    expect(orchestratorCommandForSend("/weights", questionBesideApproval)).toBe("weights");
  });

  it("leaves answers, approval feedback, and queued edits as typed", () => {
    expect(orchestratorCommandForSend("/weights", "answer")).toBeNull();
    expect(orchestratorCommandForSend("/confidence", "approval-feedback")).toBeNull();
    expect(orchestratorCommandForSend("/orchestrator", "queued-edit")).toBeNull();

    const feedback = orchestratorComposerSendTarget({
      queuedEdit: false,
      approvalFeedback: true,
      questionCardOpen: false,
    });
    expect(feedback).toBe("approval-feedback");
    expect(orchestratorCommandForSend("/weights", feedback)).toBeNull();

    const queued = orchestratorComposerSendTarget({
      queuedEdit: true,
      approvalFeedback: true,
      questionCardOpen: true,
    });
    expect(queued).toBe("queued-edit");
    expect(orchestratorCommandForSend("/weights", queued)).toBeNull();
  });

  it("adds a comparison draft only to a normal composer after saved drafts have loaded", () => {
    expect(comparisonDraftAllowed("message", true)).toBe(true);
    expect(comparisonDraftAllowed("message", false)).toBe(false);
    expect(comparisonDraftAllowed("answer", true)).toBe(false);
    expect(comparisonDraftAllowed("approval-feedback", true)).toBe(false);
    expect(comparisonDraftAllowed("queued-edit", true)).toBe(false);
  });
});
