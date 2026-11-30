import type { getClerkInstance } from "@clerk/expo";
import {
  createCloudAccountService,
  ManagedRelay,
  managedRelaySessionAtom,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { Platform } from "react-native";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { saveMobilePreferences } from "../../state/preferences";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  releaseAgentAwarenessRelayTokenProvider,
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { removeCloudEnvironments, stopCloudEnvironmentAlerts } from "./cloud-drafts";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { resolveRelayClerkTokenOptions } from "./publicConfig";
import { refreshDirectIosPush } from "../agent-awareness/directIosPush";
import { reconcileIosAgentNotifications } from "../agent-awareness/notificationBadge";

type ClerkInstance = ReturnType<typeof getClerkInstance>;
type ClerkTokenReader = () => Promise<string | null>;
let activeRelayAuthorization: {
  readonly accountId: string;
  readonly readForTeardown: ClerkTokenReader;
} | null = null;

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
  refreshDirectIosPush();
}

function pinClerkSession(clerk: ClerkInstance, accountId: string) {
  const session = clerk.session;
  const sessionId = session?.id;
  let lastToken: string | null = null;
  const read = async (skipCache = false) => {
    if (!session || session.user?.id !== accountId || session.id !== sessionId) return null;
    const token = await session.getToken({ ...resolveRelayClerkTokenOptions(), skipCache });
    if (!token) return null;
    // This only prevents mixing account/session credentials locally; the relay verifies the JWT.
    const claims = Effect.runSync(decodeRelayJwt(token).pipe(Effect.orElseSucceed(() => null)));
    if (claims?.sub !== accountId || (claims.sid !== undefined && claims.sid !== sessionId))
      return null;
    lastToken = token;
    return token;
  };
  return {
    read,
    // Even after Clerk ends the session, a previously read subject token can locate the
    // outgoing account's cached relay DPoP credential. The relay still checks the credential.
    readForTeardown: async () =>
      (await Effect.runPromise(
        Effect.promise(() => read(true).catch(() => null)).pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.map((result) => result.valueOrUndefined),
        ),
      )) ?? lastToken,
  };
}

const cleanUpCloudAccount = async (accountId: string | null) => {
  const outgoing = activeRelayAuthorization;
  const outgoingToken =
    outgoing && (accountId === null || outgoing.accountId === accountId)
      ? outgoing.readForTeardown
      : undefined;
  if (outgoingToken) activeRelayAuthorization = null;
  const removal = await runAtomCommand(appAtomRegistry, removeCloudEnvironments, accountId, {
    reportFailure: false,
    reportDefect: false,
  });
  if (outgoingToken || accountId !== null) {
    const result = await settleAsyncResult(() =>
      runtime.runPromiseExit(
        unregisterAgentAwarenessDeviceForCurrentUser(outgoingToken ?? (async () => null)),
      ),
    );
    if (result._tag === "Failure")
      await runAtomCommand(appAtomRegistry, saveMobilePreferences, {
        relayAlertCleanupPending: true,
      });
  }
  const reset = await settleAsyncResult(() =>
    runtime.runPromiseExit(
      ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
    ),
  );
  reportAtomCommandResult(reset, { label: "cloud account cleanup" });
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
};

export const cloudAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateCloudRelayAccount,
  ...(Platform.OS === "ios"
    ? {
        beforeDeactivate: async (accountId) => {
          if (
            accountId !== null &&
            appAtomRegistry.get(managedRelaySessionAtom)?.accountId === accountId
          ) {
            await runAtomCommand(appAtomRegistry, stopCloudEnvironmentAlerts, undefined);
          }
        },
      }
    : {}),
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => {
    releaseAgentAwarenessRelayTokenProvider();
    setManagedRelaySession(appAtomRegistry, null);
  },
  // A not-yet-presented onboarding request belongs to the account that left.
  onSignOutTransition: clearConnectOnboardingRequest,
  cleanUp: ({ accountId }) => cleanUpCloudAccount(accountId),
  prepare: async ({ accountId, isCurrent }) => {
    const storedAccount = await getComposerCloudAccountId();
    if (storedAccount !== null && storedAccount !== accountId) {
      await cleanUpCloudAccount(storedAccount);
    }
    if (!isCurrent()) return;
    await restoreCloudComposerDrafts(accountId);
  },
  activate: ({ source, accountId, isAccountTransition }) => {
    const pinned = pinClerkSession(source, accountId);
    activeRelayAuthorization = { accountId, readForTeardown: pinned.readForTeardown };
    activateCloudRelayAccount(accountId, pinned.read);
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});
