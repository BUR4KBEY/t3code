import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { DEFAULT_HUB_ACCOUNT, HUB_ACCOUNT_OPTION_ID, hubAliasedModel } from "@t3tools/shared/model";

import { cn } from "~/lib/utils";
import { ClaudeAI, OpenAI } from "../Icons";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { type TraitsSelectionInput, useTraitsSelection } from "./TraitsPicker";
import { useComposerMenuState } from "./useComposerMenuState";

export const findAccountDescriptor = (descriptors: ReadonlyArray<ProviderOptionDescriptor>) =>
  descriptors.find(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> =>
      descriptor.type === "select" && descriptor.id === HUB_ACCOUNT_OPTION_ID,
  );

/** The accounts as menu items, for the dropdown and for the overflow menu it moves into. */
export function ComposerAccountSection(props: { traits: TraitsSelectionInput }) {
  const { descriptors, selectValue, changeSelect } = useTraitsSelection(props.traits);
  const accountDescriptor = findAccountDescriptor(descriptors);
  if (!accountDescriptor) return null;
  const value = selectValue(accountDescriptor);
  return (
    <MenuRadioGroup
      aria-label={accountDescriptor.label}
      value={value}
      onValueChange={(next: string) => {
        if (next !== value) changeSelect(accountDescriptor, next);
      }}
    >
      <div className="px-2 pt-1.5 pb-1 font-medium text-muted-foreground text-xs">
        {accountDescriptor.label}
      </div>
      {accountDescriptor.options.map((option) => (
        <MenuRadioItem key={option.id} value={option.id} closeOnClick>
          <span className="flex items-center gap-3">
            {/* Never cut: two plans of one email differ only at the end. */}
            <span dir="auto" className="min-w-0 flex-1 wrap-anywhere">
              {option.label}
            </span>
            <MenuRadioItemIndicator />
          </span>
        </MenuRadioItem>
      ))}
    </MenuRadioGroup>
  );
}

/** Chooses the hub account that answers a thread, and names it while it is not the default. */
export function ComposerAccountControl(props: {
  traits: TraitsSelectionInput;
  size: ComposerControlSize;
  /** The resting composer has room for a picked account's name only. */
  collapsed: boolean;
  hidden: boolean;
  disabled: boolean;
}) {
  const [open, setOpen] = useComposerMenuState(props.hidden || props.disabled);
  const composerFloatingLayerProps = useComposerMenuProps();
  const { descriptors, selectValue, currentLabel } = useTraitsSelection(props.traits);
  const accountDescriptor = findAccountDescriptor(descriptors);
  if (!accountDescriptor) return null;
  const picked = selectValue(accountDescriptor) !== DEFAULT_HUB_ACCOUNT;
  const current = currentLabel(accountDescriptor) ?? "";
  const title = `${accountDescriptor.label}: ${current}`;
  const model = props.traits.model ?? "";
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <ComposerControl
                size={props.size}
                disabled={props.disabled}
                className="ps-1.5"
                aria-label={title}
              />
            }
          />
        }
        label={title}
      >
        <ComposerControlIcon
          // Only Claude and Codex accounts can be picked, and an aliased model has Codex ones.
          icon={model.startsWith("openai/") || hubAliasedModel(model) ? OpenAI : ClaudeAI}
          size={props.size}
          className="text-current"
        />
        <span
          dir="auto"
          data-composer-control-label
          className={cn("max-w-40 truncate", props.collapsed && !picked && "sr-only")}
        >
          {picked ? current : accountDescriptor.label}
        </span>
      </SharedTooltipTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        <ComposerAccountSection traits={props.traits} />
      </MenuPopup>
    </Menu>
  );
}
