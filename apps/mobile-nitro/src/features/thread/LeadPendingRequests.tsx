import {
  orderStickyPendingCards,
  type ScopedLeadPendingCard,
} from "@t3tools/client-runtime/state/lead-presentation";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { AgentRequestCard } from "./AgentRequestCards.tsx";
import { openMcpSignInSheet } from "./McpSignInSheet.tsx";
import { Card, PendingApprovalCard, PendingUserInputCard } from "./RequestCards.tsx";

function ScopedApprovalCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "approval" }>;
  readonly onInteract: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { card } = props;
  const targetRef = { environmentId: card.target.environmentId, threadId: card.target.threadId };
  const canOperate = useEnvironmentScope(targetRef.environmentId, AuthOrchestrationOperateScope);
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} fontWeight="bold" color={theme.foreground} layout={{ paddingLeft: 4 }}>
        {m(msg`Approval from ${{ title: card.title }}`)}
      </Text>
      <PendingApprovalCard threadRef={targetRef} approval={card.approval} canOperate={canOperate} />
    </View>
  );
}

function ScopedQuestionCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "question" }>;
  readonly onInteract: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { card } = props;
  const targetRef = { environmentId: card.target.environmentId, threadId: card.target.threadId };
  const canOperate = useEnvironmentScope(targetRef.environmentId, AuthOrchestrationOperateScope);
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} fontWeight="bold" color={theme.foreground} layout={{ paddingLeft: 4 }}>
        {m(msg`Question from ${{ title: card.title }}`)}
      </Text>
      <PendingUserInputCard
        threadRef={targetRef}
        request={card.question}
        canOperate={canOperate}
        onStop={null}
        composerShowsStop={false}
      />
    </View>
  );
}

function ScopedSecretCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "secret" }>;
  readonly onInteract: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { card } = props;
  const projectedItem: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    sourceThreadId: card.target.threadId,
    sourceItemId: card.item.id,
    item: card.item,
    visibility: card.visibility,
  };
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} fontWeight="bold" color={theme.foreground} layout={{ paddingLeft: 4 }}>
        {m(msg`Secret requested by ${{ title: card.title }}`)}
      </Text>
      <AgentRequestCard environmentId={card.target.environmentId} projectedItem={projectedItem} />
    </View>
  );
}

function ScopedSignInCard(props: {
  readonly card: Extract<ScopedLeadPendingCard, { readonly kind: "sign-in" }>;
  readonly onInteract: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { card, onInteract } = props;
  const canOperate = useEnvironmentScope(card.target.environmentId, AuthOrchestrationOperateScope);
  return (
    <Card>
      <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
        {m(msg`Sign-in needed by ${{ title: card.title }}`)}
      </Text>
      <Text fontSize={13} color={theme.muted}>
        {m(msg`Sign in to ${{ server: card.server }} to let the worker continue.`)}
      </Text>
      <Button
        label={m(msg("Sign in"))}
        disabled={!canOperate}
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
    </Card>
  );
}

export function LeadPendingRequests(props: {
  readonly cards: ReadonlyArray<ScopedLeadPendingCard>;
}) {
  const [stickyKey, setStickyKey] = useState<string | null>(null);
  if (props.cards.length === 0) return null;

  const activeStickyKey =
    stickyKey !== null && props.cards.some((card) => card.key === stickyKey) ? stickyKey : null;
  const ordered = orderStickyPendingCards(props.cards, activeStickyKey);

  return (
    <>
      {ordered.map((card) => {
        const interact = () => setStickyKey(card.key);
        switch (card.kind) {
          case "approval":
            return <ScopedApprovalCard key={card.key} card={card} onInteract={interact} />;
          case "question":
            return <ScopedQuestionCard key={card.key} card={card} onInteract={interact} />;
          case "secret":
            return <ScopedSecretCard key={card.key} card={card} onInteract={interact} />;
          case "sign-in":
            return <ScopedSignInCard key={card.key} card={card} onInteract={interact} />;
        }
      })}
    </>
  );
}
