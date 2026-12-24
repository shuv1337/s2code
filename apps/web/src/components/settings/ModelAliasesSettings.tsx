import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, Trash2Icon } from "lucide-react";
import { useId, useState } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor, type ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import {
  MAX_ALIAS_CANDIDATES,
  MAX_ALIAS_DESCRIPTION,
  MAX_MODEL_ALIASES,
  type ModelAlias,
  validateModelAlias,
} from "./modelAliasesSettings.logic";

export function ModelAliasesSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { scope, targets, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const writeAllowed = useScopedSettingsWriteAllowed();
  const providersByEnvironment = useEnvironmentProviders();
  if (scope.kind === "project" || scope.kind === "checkout") return null;
  const target = targets.length === 1 ? targets[0] : undefined;
  const policy = connectedEnvironments.find(
    ({ environmentId }) => environmentId === target?.environmentId,
  )?.serverConfig?.managedPolicy;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("model-aliases")}
      settingKeys={["modelAliasesEnabled"]}
      description={gt`Choose a named list of models in the composer. The server picks an available model when you send.`}
      control={
        <ScopedSwitch
          settingKeys={["modelAliasesEnabled"]}
          checked={settings.modelAliasesEnabled}
          onCheckedChange={(checked) => updateSettings({ modelAliasesEnabled: checked })}
          aria-label={gt`Model aliases`}
        />
      }
    >
      {target ? (
        <ModelAliasesEditor
          key={target.environmentId}
          environmentId={target.environmentId}
          settings={settings}
          providers={providersByEnvironment.get(target.environmentId) ?? EMPTY_SERVER_PROVIDERS}
          writeAllowed={writeAllowed && !isManagedSettingPath(policy, "modelAliases")}
          updateSettings={updateSettings}
        />
      ) : targets.length > 1 ? (
        <p className="mt-3 text-sm text-muted-foreground">
          <T>Select one environment to edit its aliases.</T>
        </p>
      ) : null}
    </SettingsRow>
  );
}

function editModelAlias(alias: ModelAlias | null) {
  const candidates = alias?.candidates.map((selection, id) => ({ id, selection })) ?? [];
  return {
    originalName: alias?.name ?? null,
    name: alias?.name ?? "",
    description: alias?.description ?? "",
    candidates,
    nextCandidateId: candidates.length,
  };
}

function ModelAliasesEditor({
  environmentId,
  settings,
  providers,
  writeAllowed,
  updateSettings,
}: {
  environmentId: EnvironmentId;
  settings: UnifiedSettings;
  providers: readonly ServerProvider[];
  writeAllowed: boolean;
  updateSettings: ReturnType<typeof useUpdateScopedSettings>;
}) {
  const gt = useGT();
  const aliases = settings.modelAliases;
  const [edit, setEdit] = useState<ReturnType<typeof editModelAlias> | null>(null);
  const errorId = useId();
  const entries = providerInstanceEntriesFor(providers, settings, null).map((entry) => ({
    ...entry,
    usageLimitPool: null,
  }));
  const result = edit
    ? validateModelAlias(aliases, edit.originalName, {
        name: edit.name,
        description: edit.description,
        candidates: edit.candidates.map(({ selection }) => selection),
      })
    : null;
  const error = edit?.name === "" && result?.error === "name" ? undefined : result?.error;
  const errorText = {
    name: gt`Use 1–32 lowercase letters, digits, hyphens, or underscores. Start with a letter or digit.`,
    duplicate: gt`This alias name is already in use.`,
    missing: gt`This alias was removed. Cancel to return to the list.`,
    limit: gt`This environment already has 16 aliases.`,
    candidates: gt`Choose between 1 and 8 model candidates.`,
    description: gt`Enter a single line of plain text, up to 120 characters.`,
  };
  function addCandidate(selection: ModelSelection) {
    setEdit(
      (current) =>
        current && {
          ...current,
          candidates: [...current.candidates, { id: current.nextCandidateId, selection }],
          nextCandidateId: current.nextCandidateId + 1,
        },
    );
  }
  function changeCandidate(id: number, selection: ModelSelection | null) {
    setEdit((current) => {
      if (!current) return current;
      const candidates = selection
        ? current.candidates.map((candidate) =>
            candidate.id === id ? { id, selection } : candidate,
          )
        : current.candidates.filter((candidate) => candidate.id !== id);
      return { ...current, candidates };
    });
  }
  function moveCandidate(index: number, offset: number) {
    setEdit((current) => {
      if (!current) return current;
      const candidates = [...current.candidates];
      const candidate = candidates[index];
      const neighbor = candidates[index + offset];
      if (!candidate || !neighbor) return current;
      candidates[index] = neighbor;
      candidates[index + offset] = candidate;
      return { ...current, candidates };
    });
  }
  const pickerProps = { environmentId, settings, providers, entries, disabled: !writeAllowed };
  return (
    <div className="mt-3 space-y-3 border-t border-border pt-3">
      {aliases.length > 0 ? (
        <ul className="divide-y divide-border">
          {aliases.map((alias) => (
            <li key={alias.name} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <div className="break-words text-sm font-medium">{alias.name}</div>
                {alias.description ? (
                  <div className="break-words text-sm text-muted-foreground">
                    {alias.description}
                  </div>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={edit !== null || !writeAllowed}
                  aria-label={gt`Edit ${{ alias: alias.name }}`}
                  onClick={() => setEdit(editModelAlias(alias))}
                >
                  <T>Edit</T>
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={edit !== null || !writeAllowed}
                  aria-label={gt`Remove alias ${{ alias: alias.name }}`}
                  onClick={() =>
                    updateSettings({
                      modelAliases: aliases.filter(({ name }) => name !== alias.name),
                    })
                  }
                >
                  <Trash2Icon />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : !edit ? (
        <p className="text-sm text-muted-foreground">
          <T>No model aliases yet.</T>
        </p>
      ) : null}
      {edit ? (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${errorId}-name`}>
                <T>Alias name</T>
              </Label>
              <Input
                id={`${errorId}-name`}
                value={edit.name}
                maxLength={32}
                disabled={!writeAllowed}
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={error === "name" || error === "duplicate"}
                aria-describedby={error === "name" || error === "duplicate" ? errorId : undefined}
                onChange={(event) => setEdit({ ...edit, name: event.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${errorId}-description`}>
                <T>Description (optional)</T>
              </Label>
              <Input
                id={`${errorId}-description`}
                value={edit.description}
                disabled={!writeAllowed}
                maxLength={MAX_ALIAS_DESCRIPTION}
                aria-invalid={error === "description"}
                aria-describedby={error === "description" ? errorId : undefined}
                onChange={(event) => setEdit({ ...edit, description: event.target.value })}
              />
            </div>
          </div>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">
              <T>Model candidates</T>
            </legend>
            <p className="text-sm text-muted-foreground">
              <T>
                In order of preference. Follow-ups keep the current model when it is an available
                candidate.
              </T>
            </p>
            <ol className="space-y-1">
              {edit.candidates.map((candidate, index) => (
                <li
                  key={candidate.id}
                  className="flex flex-wrap items-center justify-between gap-1.5"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="w-5 text-center text-xs tabular-nums text-muted-foreground">
                      {index + 1}
                    </span>
                    <CandidatePicker
                      {...pickerProps}
                      selection={candidate.selection}
                      label={gt`Model candidate ${{ position: index + 1 }}`}
                      onChange={(selection) => changeCandidate(candidate.id, selection)}
                    />
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={gt`Move candidate ${{ position: index + 1 }} up`}
                      disabled={!writeAllowed || index === 0}
                      onClick={() => moveCandidate(index, -1)}
                    >
                      <ArrowUpIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={gt`Move candidate ${{ position: index + 1 }} down`}
                      disabled={!writeAllowed || index === edit.candidates.length - 1}
                      onClick={() => moveCandidate(index, 1)}
                    >
                      <ArrowDownIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={gt`Remove candidate ${{ position: index + 1 }}`}
                      disabled={!writeAllowed}
                      onClick={() => changeCandidate(candidate.id, null)}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                </li>
              ))}
            </ol>
            {edit.candidates.length < MAX_ALIAS_CANDIDATES ? (
              <CandidatePicker
                {...pickerProps}
                selection={null}
                label={gt`Add model candidate`}
                onChange={addCandidate}
              />
            ) : null}
          </fieldset>
          {error ? (
            <p id={errorId} className="text-sm text-destructive-foreground" role="status">
              {errorText[error]}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={!writeAllowed || !result?.aliases}
              onClick={() => {
                if (!result?.aliases) return;
                updateSettings(
                  { modelAliases: result.aliases },
                  {
                    onFailed: () => setEdit((current) => current ?? edit),
                  },
                );
                setEdit(null);
              }}
            >
              <T>Save alias</T>
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEdit(null)}>
              <T>Cancel</T>
            </Button>
          </div>
        </div>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={!writeAllowed || aliases.length >= MAX_MODEL_ALIASES}
          onClick={() => setEdit(editModelAlias(null))}
        >
          <T>Add alias</T>
        </Button>
      )}
    </div>
  );
}

function CandidatePicker({
  environmentId,
  settings,
  providers,
  entries,
  selection,
  label,
  disabled,
  onChange,
}: {
  environmentId: EnvironmentId;
  settings: UnifiedSettings;
  providers: readonly ServerProvider[];
  entries: readonly ProviderInstanceEntry[];
  selection: ModelSelection | null;
  label: string;
  disabled: boolean;
  onChange: (selection: ModelSelection) => void;
}) {
  const gt = useGT();
  const firstEntry = entries.find((entry) => entry.enabled && entry.models.length > 0);
  const entry = entries.find(({ instanceId }) => instanceId === selection?.instanceId);
  const instanceId = selection?.instanceId ?? firstEntry?.instanceId;
  const model = selection?.model ?? "";
  const options = getCustomModelOptionsByInstance(settings, providers, instanceId, model);
  const available =
    instanceId !== undefined &&
    options.get(instanceId)?.some((option) => option.slug === model && !option.isUnavailable);
  return (
    <>
      {instanceId && firstEntry ? (
        <ProviderModelPicker
          environmentId={environmentId}
          activeInstanceId={instanceId}
          model={model}
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={options}
          isComposerOwned={false}
          disabled={disabled}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          triggerAriaLabel={label}
          {...(!selection ? { triggerLabel: label } : !entry ? { triggerLabel: model } : {})}
          onInstanceModelChange={(nextInstanceId, nextModel) =>
            onChange(pickModelSelection(selection, nextInstanceId, nextModel))
          }
        />
      ) : selection ? (
        <span className="min-w-0 break-words text-sm">{selection.model}</span>
      ) : (
        <p className="text-sm text-muted-foreground">
          <T>Add a provider with models to choose a candidate.</T>
        </p>
      )}
      {selection && (!entry?.enabled || !available) ? (
        <span className="text-xs text-muted-foreground">
          {gt`Unavailable on ${{ instance: selection.instanceId }}`}
        </span>
      ) : entry && selection ? (
        <TraitsPicker
          provider={entry.driverKind}
          models={entry.models}
          model={model}
          modelOptions={selection.options ?? []}
          allowPromptInjectedEffort={false}
          disabled={disabled}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(next) =>
            onChange(createModelSelection(selection.instanceId, model, next))
          }
        />
      ) : null}
    </>
  );
}
