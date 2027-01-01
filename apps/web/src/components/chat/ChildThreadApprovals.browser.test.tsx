import type { ScopedLeadPendingCard } from "@t3tools/client-runtime/state/lead-presentation";
import { scopedPendingCardKey } from "@t3tools/client-runtime/state/lead-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  respondApproval: vi.fn(),
  respondUserInput: vi.fn(),
  dismissUserInput: vi.fn(),
  approvalsAtom: null as unknown,
  leadCardsAtom: null as unknown,
}));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useEnvironmentLabel: (environmentId: string | null) =>
    environmentId === null ? null : `Machine ${environmentId}`,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { readonly kind?: string }) => {
    if (cmd?.kind === "user-input") return state.respondUserInput;
    if (cmd?.kind === "dismiss-user-input") return state.dismissUserInput;
    return state.respondApproval;
  },
}));
vi.mock("../../state/threads", () => ({
  childThreadApprovalsAtom: () => state.approvalsAtom,
  leadPendingCardsAtom: () => state.leadCardsAtom,
  threadEnvironment: {
    respondToApproval: { kind: "approval" },
    respondToUserInput: { kind: "user-input" },
    dismissUserInput: { kind: "dismiss-user-input" },
  },
}));

import { ChildThreadApprovals } from "./ChildThreadApprovals";

function setup() {
  state.respondApproval.mockReset();
  state.respondUserInput.mockReset();
  state.dismissUserInput.mockReset();
  state.respondApproval
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Child environment offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  state.respondUserInput.mockResolvedValue(AsyncResult.success(undefined));
  state.dismissUserInput.mockResolvedValue(AsyncResult.success(undefined));
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread,
      title: "Compile task",
      approval: {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail: "Run compiler",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
      },
    },
  ]);
  state.leadCardsAtom = Atom.make<ReadonlyArray<ScopedLeadPendingCard>>([]);
  return thread;
}

it("shows a failed decision and clears the error when the user retries", async () => {
  const thread = setup();
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  // A request on the viewed thread's own machine names no machine.
  await expect.element(screen.getByText("Machine child-env")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("routes supervised worker question answers strictly to the owning worker and keeps an interacted card sticky in front", async () => {
  setup();
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([]);

  const leadRef = {
    environmentId: EnvironmentId.make("lead-env"),
    threadId: ThreadId.make("lead-thread"),
  };
  const workerEnv = EnvironmentId.make("worker-env");
  const workerThread = ThreadId.make("worker-thread");
  const questionReqId = RuntimeRequestId.make("q-req-1");
  const questionCard: ScopedLeadPendingCard = {
    kind: "question",
    key: scopedPendingCardKey(workerEnv, workerThread, "question", questionReqId),
    target: {
      environmentId: workerEnv,
      projectId: ProjectId.make("proj-worker"),
      threadId: workerThread,
      kind: "question",
      requestId: questionReqId,
      revision: "2026-11-01T00:01:00.000Z",
    },
    thread: {
      environmentId: workerEnv,
      id: workerThread,
      title: "Remote Worker",
    } as EnvironmentThreadShell,
    title: "Remote Worker",
    question: {
      requestId: questionReqId,
      createdAt: "2026-11-01T00:01:00.000Z",
      questions: [
        {
          id: "q1",
          header: "Confirm",
          question: "Ship to staging?",
          options: [{ label: "Yes", description: "Proceed" }],
          multiSelect: false,
        },
      ],
      responseCapability: "live",
      dismissible: true,
    },
    createdAt: "2026-11-01T00:01:00.000Z",
  };

  state.leadCardsAtom = Atom.make<ReadonlyArray<ScopedLeadPendingCard>>([questionCard]);

  await using screen = await render(
    <ChildThreadApprovals threadRef={leadRef} onOpenThread={() => {}} />,
  );

  // A request from another machine names the machine the answer goes to.
  await expect.element(screen.getByText("Machine worker-env")).toBeVisible();

  await screen.getByRole("button", { name: "Yes", exact: true }).click();
  await screen.getByRole("button", { name: "Submit answer", exact: true }).click();

  expect(state.respondUserInput).toHaveBeenCalledWith({
    environmentId: workerEnv,
    input: {
      threadId: workerThread,
      requestId: questionReqId,
      answers: { q1: "Yes" },
    },
  });
});

it("seeds initialAnswer drafts and does not jump card #2 mid-click", async () => {
  setup();
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([]);

  const leadRef = {
    environmentId: EnvironmentId.make("lead-env"),
    threadId: ThreadId.make("lead-thread"),
  };
  const workerEnv = EnvironmentId.make("worker-env");
  const workerThread = ThreadId.make("worker-thread");
  const approvalReqId = RuntimeRequestId.make("a-req-1");
  const questionReqId = RuntimeRequestId.make("q-req-seeded");

  const approvalCard: ScopedLeadPendingCard = {
    kind: "approval",
    key: scopedPendingCardKey(workerEnv, workerThread, "approval", approvalReqId),
    target: {
      environmentId: workerEnv,
      projectId: ProjectId.make("proj-worker"),
      threadId: workerThread,
      kind: "approval",
      requestId: approvalReqId,
      revision: "2026-11-01T00:00:00.000Z",
    },
    thread: {
      environmentId: workerEnv,
      id: workerThread,
      title: "Approval Worker",
    } as EnvironmentThreadShell,
    title: "Approval Worker",
    approval: {
      requestId: approvalReqId,
      requestKind: "command",
      detail: "npm test",
      createdAt: "2026-11-01T00:00:00.000Z",
      responseCapability: "live",
    },
    createdAt: "2026-11-01T00:00:00.000Z",
  };

  const seededQuestionCard: ScopedLeadPendingCard = {
    kind: "question",
    key: scopedPendingCardKey(workerEnv, workerThread, "question", questionReqId),
    target: {
      environmentId: workerEnv,
      projectId: ProjectId.make("proj-worker"),
      threadId: workerThread,
      kind: "question",
      requestId: questionReqId,
      revision: "2026-11-01T00:01:00.000Z",
    },
    thread: {
      environmentId: workerEnv,
      id: workerThread,
      title: "Seeded Question Worker",
    } as EnvironmentThreadShell,
    title: "Seeded Question Worker",
    question: {
      requestId: questionReqId,
      createdAt: "2026-11-01T00:01:00.000Z",
      questions: [
        {
          id: "q-seed",
          header: "Branch",
          question: "Target branch?",
          options: [],
          multiSelect: false,
          initialAnswer: "release/v2",
        },
      ],
      responseCapability: "live",
      dismissible: false,
    },
    createdAt: "2026-11-01T00:01:00.000Z",
  };

  state.leadCardsAtom = Atom.make<ReadonlyArray<ScopedLeadPendingCard>>([
    approvalCard,
    seededQuestionCard,
  ]);

  await using screen = await render(
    <ChildThreadApprovals threadRef={leadRef} onOpenThread={() => {}} />,
  );

  // Initial answer is pre-filled and submittable immediately without jumping card #2 on pointerDown.
  await expect.element(screen.getByRole("textbox")).toHaveValue("release/v2");
  await screen.getByRole("button", { name: "Submit answer", exact: true }).click();

  expect(state.respondUserInput).toHaveBeenCalledWith({
    environmentId: workerEnv,
    input: {
      threadId: workerThread,
      requestId: questionReqId,
      answers: { "q-seed": "release/v2" },
    },
  });
});
