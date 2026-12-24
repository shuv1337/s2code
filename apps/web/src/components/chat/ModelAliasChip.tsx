import type { ServerSettings } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";
import { ListOrderedIcon } from "lucide-react";

import {
  composerTargetKey,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { cancelHeldComposerSend } from "./preparingComposerImages";

export function ModelAliasChip({
  aliases,
  selected,
  target,
  size,
  disabled,
  clearMultipleModels,
}: {
  aliases: ServerSettings["modelAliases"];
  selected: string | undefined;
  target: ComposerThreadTarget;
  size: ComposerControlSize;
  disabled: boolean;
  clearMultipleModels: (selection: null) => void;
}) {
  const gt = useGT();
  return (
    <Menu>
      <MenuTrigger
        aria-label={
          selected === undefined ? gt`Model aliases` : gt`Model alias: ${{ alias: selected }}`
        }
        aria-pressed={selected !== undefined}
        disabled={disabled}
        render={<ComposerControl size={size} />}
      >
        <ComposerControlIcon icon={ListOrderedIcon} size={size} />
        <span className="max-w-28 truncate" data-composer-control-label>
          {selected ?? gt`Alias`}
        </span>
      </MenuTrigger>
      <MenuPopup side="top" align="start">
        <MenuRadioGroup
          value={selected ?? ""}
          onValueChange={(value) => {
            cancelHeldComposerSend(composerTargetKey(target));
            if (value) clearMultipleModels(null);
            useComposerDraftStore.getState().setModelAlias(target, value || null);
          }}
        >
          <MenuRadioItem value="" closeOnClick>
            <T>Use selected model</T>
          </MenuRadioItem>
          {aliases.map((alias) => (
            <MenuRadioItem key={alias.name} value={alias.name} closeOnClick>
              <div className="max-w-64 break-words">{alias.name}</div>
              {alias.description ? (
                <div className="max-w-64 break-words text-xs text-muted-foreground">
                  {alias.description}
                </div>
              ) : null}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
