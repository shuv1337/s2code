import type { getClerkInstance } from "@clerk/expo";
import {
  createCloudAccountService,
  managedRelaySessionAtom,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  releaseAgentAwarenessRelayTokenProvider,
  requestAgentAwarenessRegistrationRepair,
  setAgentAwarenessRelayTokenProvider,
} from "../agent-awareness/remoteRegistration";
import {
  observeRelayRegistrationAccount,
  retryRelayRegistrationCleanup,
  type RelayRegistrationAccount,
} from "../agent-awareness/relayRegistrationCleanup";
import { removeCloudEnvironments } from "./cloud-drafts";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { resolveCloudPublicConfig, resolveRelayClerkTokenOptions } from "./publicConfig";
import { stopOutgoingDirectIosPush } from "../agent-awareness/directIosPushRuntime";
import { reconcileIosAgentNotifications } from "../agent-awareness/notificationBadge";

type ClerkInstance = ReturnType<typeof getClerkInstance>;
let observedAccount: ReturnType<typeof pinClerkAccount> | null = null;

export function deactivateCloudRelayAccount(): void {
  setAgentAwarenessRelayTokenProvider(null);
  setManagedRelaySession(appAtomRegistry, null);
  reconcileIosAgentNotifications({ transport: "relay" });
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
): void {
  setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
  });
}

function pinClerkAccount(source: ClerkInstance, accountId: string) {
  let outgoingSession = source.session;
  const read = async (session: ClerkInstance["session"]) => {
    if (session?.user?.id !== accountId) return null;
    const token = await session.getToken(resolveRelayClerkTokenOptions());
    if (!token) return null;
    const claims = Effect.runSync(decodeRelayJwt(token).pipe(Effect.orElseSucceed(() => null)));
    return claims?.sub === accountId && (claims.sid === undefined || claims.sid === session.id)
      ? token
      : null;
  };
  const account = {
    accountId,
    relayUrl: normalizeSecureRelayUrl(resolveCloudPublicConfig().relay.url ?? "") ?? undefined,
    readClerkToken: () => read(outgoingSession),
    repairRegistration: () => requestAgentAwarenessRegistrationRepair(accountId),
    readActiveToken: () => {
      const current = source.session;
      if (current?.user?.id === accountId) outgoingSession = current;
      return read(current);
    },
  } satisfies RelayRegistrationAccount & { readonly readActiveToken: () => Promise<string | null> };
  return account;
}

export function observeMobileCloudAccount(account: typeof observedAccount) {
  observedAccount = account;
  runRelayRegistrationReconciliation(observeRelayRegistrationAccount(account));
}

export function retryMobileRelayRegistrationCleanup() {
  runRelayRegistrationReconciliation(retryRelayRegistrationCleanup);
}

function runRelayRegistrationReconciliation(reconciliation: typeof retryRelayRegistrationCleanup) {
  void settleAsyncResult(() => runtime.runPromiseExit(reconciliation)).then((result) => {
    if (result._tag === "Failure" && __DEV__) {
      console.warn("[agent-awareness] could not reconcile relay device registration");
    }
  });
}

const cleanUpCloudAccount = async (accountId: string | null, wasActive = false) => {
  const removal = await runAtomCommand(
    appAtomRegistry,
    removeCloudEnvironments,
    { accountId, wasActive },
    {
      reportFailure: false,
      reportDefect: false,
    },
  );
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
};

export const cloudAccountService = createCloudAccountService<ClerkInstance>({
  onAccountObserved: ({ source, accountId }) =>
    observeMobileCloudAccount(accountId === null ? null : pinClerkAccount(source, accountId)),
  deactivate: deactivateCloudRelayAccount,
  beforeDeactivate: async () => {
    const accountId = appAtomRegistry.get(managedRelaySessionAtom)?.accountId;
    if (accountId) await stopOutgoingDirectIosPush(accountId);
  },
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => {
    releaseAgentAwarenessRelayTokenProvider();
    setManagedRelaySession(appAtomRegistry, null);
  },
  // A not-yet-presented onboarding request belongs to the account that left.
  onSignOutTransition: clearConnectOnboardingRequest,
  cleanUp: ({ accountId, wasActive }) => cleanUpCloudAccount(accountId, wasActive),
  prepare: async ({ accountId, isCurrent }) => {
    const storedAccount = await getComposerCloudAccountId();
    if (storedAccount !== null && storedAccount !== accountId) {
      await cleanUpCloudAccount(storedAccount);
    }
    if (!isCurrent()) return;
    await restoreCloudComposerDrafts(accountId);
  },
  activate: ({ accountId, isAccountTransition }) => {
    if (observedAccount?.accountId !== accountId) return;
    activateCloudRelayAccount(accountId, observedAccount.readActiveToken);
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});
