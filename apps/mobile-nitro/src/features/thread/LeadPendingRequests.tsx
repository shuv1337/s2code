import { useAtomValue } from "@effect/atom-react";
import {
  reconcileStickyPendingCards,
  type ScopedLeadPendingCard,
} from "@t3tools/client-runtime/state/lead-presentation";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { AgentRequestCard } from "./AgentRequestCards.tsx";
import { openMcpSignInSheet } from "./McpSignInSheet.tsx";
import { Card, PendingApprovalCard, PendingUserInputCard } from "./RequestCards.tsx";

type OpenRequestingThread = (card: ScopedLeadPendingCard) => void;

/**
 * Names the thread that asked, and opens it. A request from another machine also names that
 * machine, by this app's own name for it: the answer is sent there.
 */
function CardTitle(props: {
  readonly title: string;
  readonly host: string | null;
  readonly fontSize?: number;
  readonly inset?: boolean;
  readonly onOpen: () => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ alignSelf: "flex-start", gap: 2, paddingLeft: props.inset === false ? 0 : 4 }}>
      <Pressable
        onPress={props.onOpen}
        layout={{ flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 4 }}
      >
        <Text
          fontSize={props.fontSize ?? 13}
          fontWeight="bold"
          color={theme.foreground}
          layout={{ flexShrink: 1 }}
        >
          {props.title}
        </Text>
        <Icon name="chevron.right" size={10} color={theme.iconSubtle} />
      </Pressable>
      {props.host !== null ? (
        <Text fontSize={12} color={theme.muted}>
          {props.host}
        </Text>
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
  const m = useMessages();
  const { card, onInteract } = props;
  const targetRef = { environmentId: card.target.environmentId, threadId: card.target.threadId };
  const canOperate = useEnvironmentScope(targetRef.environmentId, AuthOrchestrationOperateScope);
  return (
    <View layout={{ gap: 6 }}>
      <CardTitle
        title={m(msg`Approval from ${{ title: card.title }}`)}
        host={props.host}
        onOpen={() => props.onOpenThread(card)}
      />
      <PendingApprovalCard
        threadRef={targetRef}
        approval={card.approval}
        canOperate={canOperate}
        onInteract={onInteract}
      />
    </View>
  );
}

function ScopedQuestionCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "question" }>;
  readonly host: string | null;
  readonly onInteract: () => void;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const m = useMessages();
  const { card, onInteract } = props;
  const targetRef = { environmentId: card.target.environmentId, threadId: card.target.threadId };
  const canOperate = useEnvironmentScope(targetRef.environmentId, AuthOrchestrationOperateScope);
  return (
    <View layout={{ gap: 6 }}>
      <CardTitle
        title={m(msg`Question from ${{ title: card.title }}`)}
        host={props.host}
        onOpen={() => props.onOpenThread(card)}
      />
      <PendingUserInputCard
        threadRef={targetRef}
        request={card.question}
        canOperate={canOperate}
        onStop={null}
        composerShowsStop={false}
        onInteract={onInteract}
      />
    </View>
  );
}

function ScopedSecretCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "secret" }>;
  readonly host: string | null;
  readonly onInteract: () => void;
  readonly onOpenThread: OpenRequestingThread;
}) {
  const m = useMessages();
  const { card, onInteract } = props;
  const projectedItem: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    sourceThreadId: card.target.threadId,
    sourceItemId: card.item.id,
    item: card.item,
    visibility: card.visibility,
  };
  return (
    <View layout={{ gap: 6 }}>
      <CardTitle
        title={m(msg`Secret requested by ${{ title: card.title }}`)}
        host={props.host}
        onOpen={() => props.onOpenThread(card)}
      />
      <AgentRequestCard
        environmentId={card.target.environmentId}
        projectedItem={projectedItem}
        onInteract={onInteract}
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
  const theme = useTheme();
  const m = useMessages();
  const { card, onInteract } = props;
  const canSignIn = useAtomValue(
    threadEnvironment.mcpSignInStart.permissionAtom(card.target.environmentId),
  );
  return (
    <Card>
      <CardTitle
        title={m(msg`Sign-in needed by ${{ title: card.title }}`)}
        host={props.host}
        fontSize={14}
        inset={false}
        onOpen={() => props.onOpenThread(card)}
      />
      <Text fontSize={13} color={theme.muted}>
        {canSignIn
          ? m(msg`Sign in to ${{ server: card.server }} to let the worker continue.`)
          : m(msg`${{ server: card.server }} needs a sign-in in S2Code`)}
      </Text>
      {canSignIn ? (
        <Button
          label={m(msg("Sign in"))}
          onPress={() => {
            onInteract();
            openMcpSignInSheet({
              environmentId: card.target.environmentId,
              target: {
                threadId: card.target.threadId,
                providerThreadId: card.providerThreadId,
                server: card.server,
              },
            });
          }}
        />
      ) : null}
    </Card>
  );
}

export function LeadPendingRequests(props: {
  readonly cards: ReadonlyArray<ScopedLeadPendingCard>;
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
