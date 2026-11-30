import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Linking } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import type { Preferences } from "../../persistence/mobile-preferences";
import { runtime } from "../../lib/runtime";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { mobilePreferencesAtom } from "../../state/preferences";
import {
  directIosPush,
  directIosPushBuildAvailableAtom,
  directIosPushStatusAtom,
  pendingIosPushUnregisterMessage,
} from "../agent-awareness/directIosPush";
import { defaultIosPushPreference } from "../agent-awareness/directIosPushRegistration";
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
  const preferences = useAtomValue(mobilePreferencesAtom);
  if (!isReady || !AsyncResult.isSuccess(build) || !AsyncResult.isSuccess(preferences)) return null;
  if (!build.value) {
    return (
      <SettingsSection
        title={gt("Direct iOS alerts")}
        footer={gt("This iOS build cannot receive push notifications.")}
        children={null}
      />
    );
  }
  if (environments.length === 0) {
    return (
      <SettingsSection
        title={gt("Direct iOS alerts")}
        footer={gt("Pair with an environment to set up direct alerts.")}
        children={null}
      />
    );
  }
  return environments.map((environment) => (
    <EnvironmentIosPushSettings
      key={environment.environmentId}
      environment={environment}
      preference={preferences.value.iosPushByEnvironment?.[environment.environmentId]}
    />
  ));
}

function EnvironmentIosPushSettings(props: {
  readonly environment: EnvironmentPresentation;
  readonly preference: NonNullable<Preferences["iosPushByEnvironment"]>[string] | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment, preference } = props;
  const id = environment.environmentId;
  const status = useAtomValue(directIosPushStatusAtom(id));
  const [saving, setSaving] = useState(false);
  const enabled = preference?.state === "enabled";
  const pending = preference?.state === "pending-unregister";
  const capability = environment.serverConfig?.environment.capabilities.iosPushV1 === true;
  const connected = environment.connection.phase === "connected";
  const subtitle = (() => {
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
    setSaving(true);
    try {
      await write();
    } catch {
      Dialog.alert(gt("Notifications unavailable"), gt("Could not save notification settings."));
    }
    setSaving(false);
  };
  const setEnabled = (next: boolean) =>
    save(async () => {
      if (!next) {
        await directIosPush.disable(id);
        reconcileIosAgentNotifications({ environmentId: id, transport: "direct" });
        return;
      }
      const permission = await runtime.runPromise(requestAgentNotificationPermission);
      if (permission.type !== "granted") {
        Dialog.alert(
          gt("Notification permission needed"),
          gt("Notifications were denied for this app. Open Settings to enable them."),
          [
            { text: gt("Cancel"), style: "cancel" },
            { text: gt("Open Settings"), onPress: openNotificationSettings },
          ],
        );
        return;
      }
      await directIosPush.update(id, () => defaultIosPushPreference);
    });

  return (
    <SettingsSection
      title={environment.label}
      footer={pending ? m(pendingIosPushUnregisterMessage) : undefined}
    >
      <SettingsSwitchRow
        icon="bell.badge"
        label={gt("Direct iOS alerts")}
        subtitle={subtitle}
        value={enabled}
        disabled={saving || pending || (!enabled && !capability)}
        onValueChange={(enabled) => void setEnabled(enabled)}
      />
      {enabled ? (
        <>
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
              disabled={saving}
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
            disabled={saving}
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
