import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { Linking } from "react-native";
import { EnvironmentId } from "@t3tools/contracts";

import * as Dialog from "../../components/ui/Dialog";
import type { IosPushPreference } from "../../persistence/ios-push-preferences";
import { runtime } from "../../lib/runtime";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import {
  directIosPush,
  directIosPushBuildAvailableAtom,
  directIosPushStatusAtom,
  iosPushPreferencesAtom,
} from "../agent-awareness/directIosPushRuntime";
import {
  iosPushSettingsFooter,
  revokeIosPushSessionMessage,
} from "../agent-awareness/directIosPushSettingsCopy";
import { supportsDirectIosPush } from "../agent-awareness/directIosPush";
import { reconcileIosAgentNotifications } from "../agent-awareness/notificationBadge";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const triggers = [
  ["approval", msg("Approval requested")],
  ["input", msg("Input requested")],
  ["completion", msg("Run completed")],
  ["failure", msg("Run failed")],
] as const;

export function DirectIosPushSettings() {
  const gt = useGT();
  const { environments, isReady } = useEnvironments();
  const build = useAtomValue(directIosPushBuildAvailableAtom);
  const byEnvironment = useAtomValue(iosPushPreferencesAtom);
  if (!isReady) return null;
  const buildAvailable = AsyncResult.isSuccess(build) && build.value;
  const savedIds = new Set<string>(environments.map((environment) => environment.environmentId));
  const removals = Object.entries(byEnvironment).flatMap(([environmentId, preference]) =>
    (preference.state === "revoke-needed" && (!savedIds.has(environmentId) || !buildAvailable)) ||
    (!savedIds.has(environmentId) && Boolean(preference.owners?.length))
      ? [
          <RevokeIosPushSession
            key={environmentId}
            id={EnvironmentId.make(environmentId)}
            label={preference.label ?? environmentId}
            orphaned={!savedIds.has(environmentId)}
          />,
        ]
      : [],
  );
  if (!AsyncResult.isSuccess(build)) return <>{removals}</>;
  if (!buildAvailable) {
    return (
      <>
        <SettingsSection
          title={gt("Direct iOS alerts")}
          footer={gt("This iOS build cannot receive push notifications.")}
        >
          {null}
        </SettingsSection>
        {removals}
      </>
    );
  }
  if (environments.length === 0) {
    return (
      <>
        <SettingsSection
          title={gt("Direct iOS alerts")}
          footer={gt("Pair with an environment to set up direct alerts.")}
        >
          {null}
        </SettingsSection>
        {removals}
      </>
    );
  }
  return (
    <>
      {environments.map((environment) => {
        const preference = byEnvironment[environment.environmentId];
        return preference?.state === "revoke-needed" ? (
          <RevokeIosPushSession
            key={environment.environmentId}
            id={environment.environmentId}
            label={environment.label}
          />
        ) : (
          <EnvironmentIosPushSettings
            key={environment.environmentId}
            environment={environment}
            preference={preference}
          />
        );
      })}
      {removals}
    </>
  );
}

function RevokeIosPushSession(props: {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly orphaned?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const confirm = () => {
    Dialog.alert(gt("Clear alert removal notice?"), m(revokeIosPushSessionMessage), [
      { text: gt("Cancel"), style: "cancel" },
      {
        text: gt("I revoked the session"),
        onPress: () => {
          void directIosPush
            .confirmRevoked(props.id, props.orphaned)
            .catch(() =>
              Dialog.alert(
                gt("Notifications unavailable"),
                gt("Could not save notification settings."),
              ),
            );
        },
      },
    ]);
  };
  return (
    <SettingsSection title={props.label} footer={m(revokeIosPushSessionMessage)}>
      <SettingsRow icon="bell.badge" label={gt("Clear alert removal notice")} onPress={confirm} />
    </SettingsSection>
  );
}

function EnvironmentIosPushSettings(props: {
  readonly environment: EnvironmentPresentation;
  readonly preference: IosPushPreference | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment, preference } = props;
  const id = environment.environmentId;
  const status = useAtomValue(directIosPushStatusAtom(id));
  const enabled = preference?.state === "enabled";
  const pending = preference?.state === "pending-unregister";
  const rejected = enabled && (preference.registration === "rejected" || status === "rejected");
  const capability = supportsDirectIosPush(environment.serverConfig?.environment);
  const connected = environment.connection.phase === "connected";
  const subtitle = (() => {
    if (rejected) {
      return gt("The host rejected direct alerts. Check its APNs setup and try again.");
    }
    if (!capability && environment.serverConfig) {
      return gt("This host has not enabled direct iOS alerts.");
    }
    if (!environment.serverConfig) return gt("Connect to check for direct iOS alerts.");
    if (!enabled) return gt("Delivered by this host through Apple Push Notifications.");
    if (status === "permission") return gt("Notification permission needed");
    if (status === "unavailable") return gt("This device could not get an Apple push token.");
    if (status !== "registered" || !connected) return gt("Waiting to sync with the host.");
    return gt("Delivered by this host through Apple Push Notifications.");
  })();

  const openNotificationSettings = () => {
    void Linking.openSettings();
  };
  const save = async (write: () => Promise<unknown>) => {
    try {
      await write();
    } catch {
      Dialog.alert(gt("Notifications unavailable"), gt("Could not save notification settings."));
    }
  };
  const setEnabled = (next: boolean) =>
    save(async () => {
      if (!next) {
        reconcileIosAgentNotifications({ environmentId: id, transport: "direct" });
        await directIosPush.disable(id, { label: environment.label });
        return;
      }
      await directIosPush.enable(id, async () => {
        const permission = await runtime.runPromise(requestAgentNotificationPermission);
        if (permission.type === "granted") return true;
        Dialog.alert(
          gt("Notification permission needed"),
          gt("Notifications were denied for this app. Open Settings to enable them."),
          [
            { text: gt("Cancel"), style: "cancel" },
            { text: gt("Open Settings"), onPress: openNotificationSettings },
          ],
        );
        return false;
      });
    });

  return (
    <SettingsSection
      title={environment.label}
      footer={iosPushSettingsFooter(
        m,
        pending ? "pending-unregister" : rejected ? "rejected" : null,
      )}
    >
      <SettingsSwitchRow
        icon="bell.badge"
        label={gt("Direct iOS alerts")}
        subtitle={subtitle}
        value={enabled}
        disabled={pending || (!enabled && !capability)}
        onValueChange={(enabled) => void setEnabled(enabled)}
      />
      {enabled ? (
        <>
          {connected && rejected ? (
            <SettingsRow
              icon="arrow.clockwise"
              label={gt("Try again")}
              onPress={() =>
                void save(() =>
                  directIosPush.update(id, (current) =>
                    current?.state === "enabled" && current.registration === "rejected"
                      ? { ...current, registration: "new" }
                      : current,
                  ),
                )
              }
            />
          ) : null}
          {status === "permission" ? (
            <SettingsRow
              icon="gearshape"
              label={gt("Open Settings")}
              onPress={openNotificationSettings}
            />
          ) : null}
          {triggers.map(([trigger, label]) => (
            <SettingsSwitchRow
              key={trigger}
              label={m(label)}
              value={preference.triggers[trigger]}
              onValueChange={(value) =>
                void save(() =>
                  directIosPush.update(id, (current) =>
                    current?.state === "enabled"
                      ? { ...current, triggers: { ...current.triggers, [trigger]: value } }
                      : current,
                  ),
                )
              }
            />
          ))}
          <SettingsSwitchRow
            label={gt("Show thread titles")}
            subtitle={gt("Show thread titles in alerts, including on the Lock Screen.")}
            value={preference.preview === "title"}
            onValueChange={(value) =>
              void save(() =>
                directIosPush.update(id, (current) =>
                  current?.state === "enabled"
                    ? { ...current, preview: value ? "title" : "generic" }
                    : current,
                ),
              )
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
