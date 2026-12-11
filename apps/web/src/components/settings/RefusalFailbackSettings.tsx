import { type ModelSelection } from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "./settingsLayout";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/** Opt-in single-attempt failback to one alternate provider after a detected safety refusal. */
export function RefusalFailbackSettings() {
  const gt = useGT();
  const { target: scopeTarget, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const mixed = useScopedSettingsMixed(["refusalFailback"]);
  const updateSettings = useUpdateScopedSettings();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();

  const representative = scopeTarget
    ? environments.find((environment) => environment.environmentId === scopeTarget.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, scopeTarget?.projectId ?? null);
  const modelDisabledReason = useScopedModelDisabledReason(settings, entries);

  const { enabled, target: failbackTarget } = settings.refusalFailback;
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    failbackTarget?.instanceId,
    failbackTarget?.model,
  );
  const activeEntry = failbackTarget
    ? entries.find((entry) => entry.instanceId === failbackTarget.instanceId)
    : undefined;
  const fallbackEntry = entries.find((entry) => entry.enabled && entry.isAvailable) ?? entries[0];
  const pickerInstanceId = failbackTarget?.instanceId ?? fallbackEntry?.instanceId;
  const pickerModel =
    failbackTarget?.model ??
    (pickerInstanceId ? (modelOptions.get(pickerInstanceId)?.[0]?.slug ?? "") : "");
  const effortDisabledReason = failbackTarget
    ? modelDisabledReason(failbackTarget.instanceId, failbackTarget.model)
    : null;
  const triggerLabel = mixed
    ? gt({ context: "values differ across targets" })`Mixed`
    : failbackTarget === null
      ? gt`Choose model`
      : undefined;

  const setTarget = (value: ModelSelection | null) => {
    const reason = value ? modelDisabledReason(value.instanceId, value.model) : null;
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt`Failback target not saved`,
        description: reason,
      });
      return;
    }
    updateSettings({ refusalFailback: { enabled, target: value } });
  };

  return (
    <SettingsRow
      serverScoped
      settingKeys={["refusalFailback"]}
      mixed={mixed}
      id="refusal-failback"
      title={gt`Refusal failback`}
      description={gt`After a provider safety refusal on a turn with no file or command changes, resend the unmodified prompt once to another provider. The failback model applies its own safety policy.`}
      control={
        <ScopedSwitch
          settingKeys={["refusalFailback"]}
          checked={enabled}
          onCheckedChange={(checked) =>
            updateSettings({
              refusalFailback: { enabled: Boolean(checked), target: failbackTarget },
            })
          }
          aria-label={gt`Refusal failback`}
        />
      }
    >
      {enabled || failbackTarget !== null || mixed ? (
        <div className="mt-2 mb-2 border-l-2 border-border/60 ps-3">
          <SettingsRow
            serverScoped
            settingKeys={["refusalFailback"]}
            mixed={mixed}
            className="px-0 py-2 sm:px-0"
            title={gt`Failback target`}
            description={gt`Must use a different provider instance and upstream vendor than the one that refused. Runs at most once per refused turn.`}
            resetAction={
              failbackTarget !== null && !mixed ? (
                <SettingResetButton
                  ariaLabel={gt`Clear failback target`}
                  onClick={() => setTarget(null)}
                />
              ) : null
            }
            control={
              connectedEnvironments.length === 0 ? (
                <span className="text-sm text-muted-foreground">
                  <T>Connect an environment to choose a failback target.</T>
                </span>
              ) : pickerInstanceId === undefined ? (
                <span className="text-sm text-muted-foreground">
                  <T>No providers available</T>
                </span>
              ) : (
                <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
                  <ProviderModelPicker
                    environmentId={representative?.environmentId ?? null}
                    activeInstanceId={pickerInstanceId}
                    model={pickerModel}
                    lockedProvider={null}
                    instanceEntries={entries}
                    modelOptionsByInstance={modelOptions}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    triggerAriaLabel={gt`Failback target model`}
                    {...(triggerLabel === undefined ? {} : { triggerLabel })}
                    getModelDisabledReason={modelDisabledReason}
                    onOpenProviderSetup={(instanceId) => {
                      if (representative) {
                        void navigate({
                          to: "/settings/providers",
                          search: { environmentId: representative.environmentId, instanceId },
                        });
                      }
                    }}
                    onInstanceModelChange={(instanceId, model) =>
                      setTarget(
                        pickModelSelection(mixed ? null : failbackTarget, instanceId, model),
                      )
                    }
                  />
                  {!mixed && failbackTarget !== null && !effortDisabledReason && activeEntry ? (
                    <TraitsPicker
                      provider={activeEntry.driverKind}
                      models={activeEntry.models}
                      model={failbackTarget.model}
                      modelOptions={failbackTarget.options ?? []}
                      allowPromptInjectedEffort={false}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      onModelOptionsChange={(options) =>
                        setTarget(
                          createModelSelection(
                            failbackTarget.instanceId,
                            failbackTarget.model,
                            options,
                          ),
                        )
                      }
                    />
                  ) : null}
                </div>
              )
            }
          />
        </div>
      ) : null}
    </SettingsRow>
  );
}
