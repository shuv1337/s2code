import { useAtomValue } from "@effect/atom-react";
import {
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
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { seedUserInputDraftAnswers } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { T, useGT, Var } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { McpSignInSheet } from "./McpSignInSheet";
import { PendingApprovalCard } from "./PendingApprovalCard";
import { SecretRequestCard } from "./SecretRequestCard";

type OpenRequestingThread = (card: ScopedLeadPendingCard) => void;

/**
 * Names the thread that asked, and opens it. A request from another machine also names that
 * machine, by this app's own name for it: the answer is sent there.
 */
function CardTitle(props: {
  readonly host: string | null;
  readonly onOpen: () => void;
  readonly children: ReactNode;
}) {
  return (
    <View className="gap-0.5 self-start">
      <Pressable
        accessibilityRole="link"
        hitSlop={8}
        onPress={props.onOpen}
        className="flex-row items-center gap-1 self-start"
      >
        <AppText className="shrink font-t3-bold text-sm text-foreground">{props.children}</AppText>
        <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-subtle" />
      </Pressable>
      {props.host !== null ? (
        <AppText className="text-xs text-foreground-muted">{props.host}</AppText>
      ) : null}
    </View>
  );
}

function ScopedApprovalCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "approval" }>;
  readonly host: string | null;
  readonly onInteract: () => void;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const { card, onInteract } = props;
  const { target, approval } = card;
  const gt = useGT();
  const canRespond = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <View className="mx-3.5 my-2 gap-2" onTouchStart={onInteract}>
      <CardTitle host={props.host} onOpen={() => props.onOpenThread(card)}>
        <T>
          Approval from <Var>{card.title}</Var>
        </T>
      </CardTitle>
      <PendingApprovalCard
        environmentId={target.environmentId}
        canOperateThread={canRespond}
        approval={approval}
        respondingApprovalId={responding ? approval.requestId : null}
        onRespond={async (requestId, decision) => {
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
              failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
            );
          }
          setResponding(false);
          return result;
        }}
      />
      {error !== null ? (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </AppText>
      ) : null}
    </View>
  );
}

function ScopedQuestionCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "question" }>;
  readonly host: string | null;
  readonly onInteract: () => void;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const { card, onInteract } = props;
  const { target, question } = card;
  const gt = useGT();
  const canRespond = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const [rawDrafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers(question.questions, {}),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const drafts = seedUserInputDraftAnswers(question.questions, rawDrafts);
  const canAnswer = canRespond && question.responseCapability !== "not_resumable";
  const answers = buildPendingUserInputAnswers(question.questions, drafts);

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
    <View
      className="mx-3.5 my-2 gap-2.5 rounded-2xl border border-border bg-card p-3.5"
      onTouchStart={onInteract}
    >
      <CardTitle host={props.host} onOpen={() => props.onOpenThread(card)}>
        <T>
          Question from <Var>{card.title}</Var>
        </T>
      </CardTitle>
      {question.questions.map((entry) => {
        const draft = drafts[entry.id];
        return (
          <View key={entry.id} className="gap-2">
            <AppText className="text-sm text-foreground">{entry.question}</AppText>
            {entry.options.length > 0 ? (
              <View className="flex-row flex-wrap gap-1.5">
                {entry.options.map((option) => {
                  const optionValue = option.value ?? option.label;
                  const selected = isPendingUserInputOptionSelected(entry, draft, optionValue);
                  return (
                    <Chip
                      key={optionValue}
                      label={option.label}
                      selected={selected}
                      disabled={!canAnswer || submitting}
                      onPress={() => {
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
                    />
                  );
                })}
              </View>
            ) : null}
            {entry.allowCustomAnswer !== false ? (
              <AppTextInput
                value={draft?.customAnswer ?? ""}
                editable={canAnswer && !submitting}
                placeholder={gt`Write an answer…`}
                onFocus={onInteract}
                onChangeText={(customAnswer) => {
                  onInteract();
                  setDrafts((current) => ({
                    ...current,
                    [entry.id]: setPendingUserInputCustomAnswer(
                      entry,
                      current[entry.id],
                      customAnswer,
                    ),
                  }));
                }}
                className="rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground"
              />
            ) : null}
          </View>
        );
      })}
      {question.responseCapability === "not_resumable" ? (
        <AppText className="text-xs text-warning-foreground">
          <T>Provider process is gone. Open the worker thread to continue.</T>
        </AppText>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="primary"
          label={gt`Submit answer`}
          disabled={!canAnswer || submitting || answers === null}
          onPress={() => void handleSubmit()}
        />
        {question.dismissible ? (
          <Button
            size="compact"
            tone="text"
            label={gt`Dismiss`}
            disabled={!canRespond || submitting}
            onPress={() => void handleDismiss()}
          />
        ) : null}
      </View>
      {error !== null ? (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </AppText>
      ) : null}
    </View>
  );
}

function ScopedSecretCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "secret" }>;
  readonly iconColor: ColorValue;
  readonly host: string | null;
  readonly onInteract: () => void;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const { card, iconColor, onInteract } = props;
  const projectedItem: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    sourceThreadId: card.target.threadId,
    sourceItemId: card.item.id,
    item: card.item,
    visibility: card.visibility,
  };
  return (
    <View className="mx-3.5 my-2 gap-1.5" onTouchStart={onInteract}>
      <CardTitle host={props.host} onOpen={() => props.onOpenThread(card)}>
        <T>
          Secret requested by <Var>{card.title}</Var>
        </T>
      </CardTitle>
      <SecretRequestCard
        environmentId={card.target.environmentId}
        projectedItem={projectedItem}
        iconColor={iconColor}
      />
    </View>
  );
}

function ScopedSignInCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "sign-in" }>;
  readonly host: string | null;
  readonly onInteract: () => void;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const { card, onInteract } = props;
  const gt = useGT();
  const canSignIn = useAtomValue(
    threadEnvironment.mcpSignInStart.permissionAtom(card.target.environmentId),
  );
  const [sheetOpen, setSheetOpen] = useState(false);

  return (
    <View
      className="mx-3.5 my-2 gap-2 rounded-2xl border border-border bg-card p-3.5"
      onTouchStart={onInteract}
    >
      <CardTitle host={props.host} onOpen={() => props.onOpenThread(card)}>
        <T>
          Sign-in needed by <Var>{card.title}</Var>
        </T>
      </CardTitle>
      <AppText className="text-xs text-foreground-muted">
        {canSignIn
          ? gt`Sign in to ${{ server: card.server }} to let the worker continue.`
          : gt`${{ server: card.server }} needs a sign-in in S2Code`}
      </AppText>
      {canSignIn ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            onInteract();
            setSheetOpen(true);
          }}
          className="self-start rounded-lg bg-primary px-3 py-1.5"
        >
          <AppText className="font-t3-medium text-xs text-primary-foreground">
            <T>Sign in</T>
          </AppText>
        </Pressable>
      ) : null}
      {canSignIn && sheetOpen ? (
        <McpSignInSheet
          environmentId={card.target.environmentId}
          target={{
            threadId: card.target.threadId,
            providerThreadId: card.providerThreadId,
            server: card.server,
          }}
          onClose={() => setSheetOpen(false)}
        />
      ) : null}
    </View>
  );
}

export function LeadPendingRequests(props: {
  readonly cards: ReadonlyArray<ScopedLeadPendingCard>;
  readonly iconColor?: ColorValue | undefined;
  /** The machine a card's request belongs to, when it is not the viewed thread's own. */
  readonly hostLabel: (card: ScopedLeadPendingCard) => string | null;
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
  const iconColor = props.iconColor ?? "#8e8e93";

  return (
    <>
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
        const host = props.hostLabel(card);
        switch (card.kind) {
          case "approval":
            return (
              <ScopedApprovalCard
                key={card.key}
                card={card}
                host={host}
                onInteract={interact}
                onOpenThread={props.onOpenThread}
              />
            );
          case "question":
            return (
              <ScopedQuestionCard
                key={card.key}
                card={card}
                host={host}
                onInteract={interact}
                onOpenThread={props.onOpenThread}
              />
            );
          case "secret":
            return (
              <ScopedSecretCard
                key={card.key}
                card={card}
                host={host}
                iconColor={iconColor}
                onInteract={interact}
                onOpenThread={props.onOpenThread}
              />
            );
          case "sign-in":
            return (
              <ScopedSignInCard
                key={card.key}
                card={card}
                host={host}
                onInteract={interact}
                onOpenThread={props.onOpenThread}
              />
            );
        }
      })}
    </>
  );
}
