import { EnvironmentRegistry, removedWithRelay } from "@t3tools/client-runtime/connection";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import { archiveCloudComposerDrafts } from "../../state/use-composer-drafts";
import { stopDirectIosPushForDisconnect } from "../agent-awareness/directIosPushRuntime";

class CloudIosPushCleanupError extends Schema.TaggedError<CloudIosPushCleanupError>()(
  "CloudIosPushCleanupError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return m(msg("Could not stop direct iOS alerts for outgoing cloud environments."));
  }
}

export class CloudDraftArchiveError extends Schema.TaggedError<CloudDraftArchiveError>()(
  "CloudDraftArchiveError",
  {
    environmentCount: Schema.Number,
    hasAccountId: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return m(
      msg(
        "{count, plural, other {Could not preserve local drafts for {count} cloud environments before sign-out.}}",
        { count: this.environmentCount },
      ),
    );
  }
}

export const removeCloudEnvironments = createRuntimeCommand(connectionAtomRuntime, {
  label: "cloud:preserve-drafts-and-remove-environments",
  execute: Effect.fn("removeCloudEnvironments")(function* ({
    accountId,
    wasActive,
  }: {
    readonly accountId: string | null;
    readonly wasActive: boolean;
  }) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const entries = yield* SubscriptionRef.get(registry.entries);
    const environmentIds = new Set(
      [...entries.values()].filter(removedWithRelay).map((entry) => entry.target.environmentId),
    );
    // Backup failure must retain local file owners so a later sign-in can retry.
    yield* Effect.tryPromise({
      // Resolve draft owners against every environment, not just the removed ones.
      try: () =>
        archiveCloudComposerDrafts(
          accountId,
          environmentIds,
          [...entries.values()].map((entry) => entry.target.environmentId),
        ),
      catch: (cause) =>
        new CloudDraftArchiveError({
          environmentCount: environmentIds.size,
          hasAccountId: accountId !== null,
          cause,
        }),
    });
    if (!wasActive) {
      // A cold account transition can remove a saved host without a prepared session.
      yield* Effect.tryPromise({
        try: () =>
          stopDirectIosPushForDisconnect(environmentIds, {
            discardCredentials: true,
            skipHostRequest: true,
          }),
        catch: (cause) => new CloudIosPushCleanupError({ cause }),
      });
    }
    yield* registry.removeRelayEnvironments();
  }),
});
