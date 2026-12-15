import {
  TOOL_OUTPUT_STORAGE_CAP_PRESETS,
  type ToolOutputStorageCapBytes,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const OFF = "off";

/** Hidden unless every selected machine can cap what it stores. */
export function ToolOutputStorageCapSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const capBytes = useScopedSettings((settings) => settings.toolOutputStorageCapBytes);
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["toolOutputStorageCapBytes"]);
  if (
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.toolOutputStorageCap !== true,
    )
  ) {
    return null;
  }
  const label = (value: ToolOutputStorageCapBytes) =>
    value === null ? gt`Off` : gt`${{ size: value / 1024 }} KB`;

  return (
    <SettingsSection id="storage-history" title={gt`Thread history`}>
      <SettingsRow
        {...setting("storage-tool-output")}
        serverScoped
        settingKeys={["toolOutputStorageCapBytes"]}
        description={gt`Store only the start and end of a command or tool result larger than this, so the database grows more slowly. Older output isn't changed, and trimmed output can't be recovered.`}
        resetAction={
          mixed || capBytes !== null ? (
            <SettingResetButton
              ariaLabel={gt`Reset stored tool output limit to default`}
              onClick={() => updateSettings({ toolOutputStorageCapBytes: null })}
            />
          ) : null
        }
        control={
          <Select
            value={mixed ? null : String(capBytes ?? OFF)}
            onValueChange={(next) => {
              const preset = TOOL_OUTPUT_STORAGE_CAP_PRESETS.find(
                (candidate) => String(candidate) === next,
              );
              if (preset !== undefined || next === OFF) {
                updateSettings({ toolOutputStorageCapBytes: preset ?? null });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-32"
              aria-label={setting("storage-tool-output").title}
            >
              <SelectValue>{mixed ? gt`Mixed` : label(capBytes)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem hideIndicator value={OFF}>
                {label(null)}
              </SelectItem>
              {TOOL_OUTPUT_STORAGE_CAP_PRESETS.map((preset) => (
                <SelectItem hideIndicator key={preset} value={String(preset)}>
                  {label(preset)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}
