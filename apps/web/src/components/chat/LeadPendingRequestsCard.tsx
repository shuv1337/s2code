import {
  pendingCardHostEnvironmentId,
  reconcileStickyPendingCards,
  type ScopedLeadPendingCard,
} from "@t3tools/client-runtime/state/lead-presentation";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  seedUserInputDraftAnswers,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useEnvironmentLabel } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { ApprovalText } from "./ApprovalText";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { McpSignInCard } from "./McpSignInCard";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { SecretRequestCard } from "./SecretRequestCard";

type OpenRequestingThread = (threadId: ThreadId, environmentId?: EnvironmentId) => void;

/**
 * Opens the thread that asked. A request from another machine also names that machine, by this
 * client's own name for it: the answer is sent there, and the thread title is the sender's word.
 */
function RequestingThread(props: {
  readonly card: ScopedLeadPendingCard;
  readonly hostEnvironmentId: EnvironmentId | null;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const { card, hostEnvironmentId } = props;
  const hostLabel = useEnvironmentLabel(hostEnvironmentId);
  return (
    <>
      <InlineButton
        onClick={() => props.onOpenThread(card.target.threadId, card.target.environmentId)}
      >
        {card.title}
      </InlineButton>
      {hostEnvironmentId !== null ? (
        <span className="ms-1.5 inline-flex align-middle">
          <Badge variant="outline" size="sm">
            {hostLabel ?? hostEnvironmentId}
          </Badge>
        </span>
      ) : null}
    </>
  );
}

function ScopedApprovalCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "approval" }>;
  readonly hostEnvironmentId: EnvironmentId | null;
  readonly onInteract: () => void;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const { card, onInteract } = props;
  const { target, approval } = card;
  const canRespond = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const workerLink = (
    <RequestingThread
      card={card}
      hostEnvironmentId={props.hostEnvironmentId}
      onOpenThread={props.onOpenThread}
    />
  );

  return (
    <section
      aria-label={gt`Approval from ${{ title: card.title }}`}
      onPointerDown={onInteract}
      onFocusCapture={onInteract}
      className="rounded-lg border border-border bg-background p-3 text-xs"
    >
      <p className="mb-2 font-medium">
        <T>
          Approval needed from <Var>{workerLink}</Var>
        </T>
      </p>
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={target.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={async (requestId, decision) => {
            if (!canRespond || responding) return;
            onInteract();
            setResponding(true);
            setError(null);
            const result = await respond({
              environmentId: target.environmentId,
              input: { threadId: target.threadId, requestId, decision },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setError(
                failure instanceof Error
                  ? failure.message
                  : gt`Failed to submit approval decision.`,
              );
            }
            setResponding(false);
            return result;
          }}
        />
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function ScopedQuestionCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "question" }>;
  readonly hostEnvironmentId: EnvironmentId | null;
  readonly onInteract: () => void;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const { card, onInteract } = props;
  const { target, question } = card;
  const canRespond = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const gt = useGT();
  const [rawDrafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers(question.questions, {}),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const drafts = seedUserInputDraftAnswers(question.questions, rawDrafts);
  const canAnswer = canRespond && question.responseCapability !== "not_resumable";
  const answers = buildPendingUserInputAnswers(question.questions, drafts);

  const workerLink = (
    <RequestingThread
      card={card}
      hostEnvironmentId={props.hostEnvironmentId}
      onOpenThread={props.onOpenThread}
    />
  );

  const handleSubmit = async () => {
    if (!canAnswer || submitting || answers === null) return;
    onInteract();
    setSubmitting(true);
    setError(null);
    const result = await respond({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, requestId: question.requestId, answers },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`Failed to submit answer.`);
    }
    setSubmitting(false);
  };

  const handleDismiss = async () => {
    if (!canRespond || submitting) return;
    onInteract();
    setSubmitting(true);
    setError(null);
    const result = await dismiss({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, requestId: question.requestId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`Failed to dismiss question.`);
    }
    setSubmitting(false);
  };

  return (
    <section
      aria-label={gt`Question from ${{ title: card.title }}`}
      onPointerDown={onInteract}
      onFocusCapture={onInteract}
      className="rounded-lg border border-border bg-background p-3 text-xs"
    >
      <p className="mb-2 font-medium">
        <T>
          Question from <Var>{workerLink}</Var>
        </T>
      </p>
      <div className="flex flex-col gap-2.5">
        {question.questions.map((entry) => {
          const draft = drafts[entry.id];
          return (
            <div key={entry.id} className="flex flex-col gap-1.5">
              <p className="text-foreground">{entry.question}</p>
              {entry.options.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {entry.options.map((option) => {
                    const optionValue = option.value ?? option.label;
                    const selected = isPendingUserInputOptionSelected(entry, draft, optionValue);
                    return (
                      <Button
                        key={optionValue}
                        size="xs"
                        variant={selected ? "default" : "outline"}
                        disabled={!canAnswer || submitting}
                        onClick={() => {
                          onInteract();
                          setDrafts((current) => ({
                            ...current,
                            [entry.id]: togglePendingUserInputOptionSelection(
                              entry,
                              current[entry.id],
                              optionValue,
                            ),
                          }));
                        }}
                      >
                        {option.label}
                      </Button>
                    );
                  })}
                </div>
              ) : null}
              {entry.allowCustomAnswer !== false ? (
                <Input
                  size="sm"
                  value={draft?.customAnswer ?? ""}
                  disabled={!canAnswer || submitting}
                  placeholder={gt`Write an answer…`}
                  onChange={(event) => {
                    onInteract();
                    const customAnswer = event.target.value;
                    setDrafts((current) => ({
                      ...current,
                      [entry.id]: setPendingUserInputCustomAnswer(
                        entry,
                        current[entry.id],
                        customAnswer,
                      ),
                    }));
                  }}
                />
              ) : null}
            </div>
          );
        })}
      </div>
      {question.responseCapability === "not_resumable" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Open the worker thread to continue.</T>
        </p>
      ) : null}
      <div className="mt-2.5 flex flex-wrap gap-2">
        <Button
          size="xs"
          disabled={!canAnswer || submitting || answers === null}
          onClick={() => void handleSubmit()}
        >
          <T>Submit answer</T>
        </Button>
        {question.dismissible ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={!canRespond || submitting}
            onClick={() => void handleDismiss()}
          >
            <T>Dismiss</T>
          </Button>
        ) : null}
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function ScopedSecretCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "secret" }>;
  readonly hostEnvironmentId: EnvironmentId | null;
  readonly onInteract: () => void;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const { card, onInteract } = props;
  const gt = useGT();
  const workerLink = (
    <RequestingThread
      card={card}
      hostEnvironmentId={props.hostEnvironmentId}
      onOpenThread={props.onOpenThread}
    />
  );
  return (
    <section
      aria-label={gt`Secret request from ${{ title: card.title }}`}
      onPointerDown={onInteract}
      onFocusCapture={onInteract}
      className="flex flex-col gap-1.5 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <p className="font-medium">
        <T>
          Secret requested by <Var>{workerLink}</Var>
        </T>
      </p>
      <SecretRequestCard
        environmentId={card.target.environmentId}
        item={card.item}
        visibility={card.visibility}
      />
    </section>
  );
}

function ScopedSignInCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "sign-in" }>;
  readonly hostEnvironmentId: EnvironmentId | null;
  readonly onInteract: () => void;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const { card, onInteract } = props;
  const gt = useGT();
  const workerLink = (
    <RequestingThread
      card={card}
      hostEnvironmentId={props.hostEnvironmentId}
      onOpenThread={props.onOpenThread}
    />
  );
  return (
    <section
      aria-label={gt`Sign-in needed by ${{ title: card.title }}`}
      onPointerDown={onInteract}
      onFocusCapture={onInteract}
      className="flex flex-col gap-1.5 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <p className="font-medium">
        <T>
          Sign-in needed by <Var>{workerLink}</Var>
        </T>
      </p>
      <McpSignInCard
        environmentId={card.target.environmentId}
        threadId={card.target.threadId}
        providerThreadId={card.providerThreadId}
        server={card.server}
        noticeAt={card.noticeAt}
      />
    </section>
  );
}

export function LeadPendingRequestsCard(props: {
  readonly cards: ReadonlyArray<ScopedLeadPendingCard>;
  /** The environment of the thread showing the cards. */
  readonly environmentId: EnvironmentId | null;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const [stickyOrder, setStickyOrder] = useState<{
    readonly interactedKey: string | null;
    readonly keys: ReadonlyArray<string>;
  }>({ interactedKey: null, keys: [] });
  if (props.cards.length === 0) return null;

  const activeInteractedKey =
    stickyOrder.interactedKey !== null &&
    props.cards.some((card) => card.key === stickyOrder.interactedKey)
      ? stickyOrder.interactedKey
      : null;
  const ordered = reconcileStickyPendingCards(props.cards, stickyOrder.keys, activeInteractedKey);

  return (
    <div
      data-testid="lead-pending-requests"
      className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto"
    >
      {ordered.map((card) => {
        const interact = () => {
          const currentKeys = ordered.map((item) => item.key);
          setStickyOrder((current) =>
            current.interactedKey === card.key &&
            current.keys.length === currentKeys.length &&
            current.keys.every((key, index) => key === currentKeys[index])
              ? current
              : { interactedKey: card.key, keys: currentKeys },
          );
        };
        const hostEnvironmentId = pendingCardHostEnvironmentId(card, props.environmentId);
        switch (card.kind) {
          case "approval":
            return (
              <ScopedApprovalCard
                key={card.key}
                card={card}
                hostEnvironmentId={hostEnvironmentId}
                onInteract={interact}
                onOpenThread={props.onOpenThread}
              />
            );
          case "question":
            return (
              <ScopedQuestionCard
                key={card.key}
                card={card}
                hostEnvironmentId={hostEnvironmentId}
                onInteract={interact}
                onOpenThread={props.onOpenThread}
              />
            );
          case "secret":
            return (
              <ScopedSecretCard
                key={card.key}
                card={card}
                hostEnvironmentId={hostEnvironmentId}
                onInteract={interact}
                onOpenThread={props.onOpenThread}
              />
            );
          case "sign-in":
            return (
              <ScopedSignInCard
                key={card.key}
                card={card}
                hostEnvironmentId={hostEnvironmentId}
                onInteract={interact}
                onOpenThread={props.onOpenThread}
              />
            );
        }
      })}
    </div>
  );
}
