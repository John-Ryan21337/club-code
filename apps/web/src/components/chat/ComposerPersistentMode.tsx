import {
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ScopedThreadRef,
  type ServerProviderModel,
} from "@cafecode/contracts";
import {
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
} from "@cafecode/shared/model";
import { InfinityIcon } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";

import { type DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { getProviderModelCapabilities } from "../../providerModels";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const EFFORT_OPTION_ID = "reasoningEffort";
const PERSISTENT_EFFORT = "persistent";

export function useComposerPersistentMode({
  provider,
  providerInstanceId,
  model,
  models,
  modelOptions,
  threadTarget,
}: {
  provider: ProviderDriverKind;
  providerInstanceId: ProviderInstanceId;
  model: string;
  models: ReadonlyArray<ServerProviderModel>;
  modelOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
  threadTarget: ScopedThreadRef | DraftId;
}) {
  const setProviderModelOptions = useComposerDraftStore((store) => store.setProviderModelOptions);
  const descriptor = useMemo(() => {
    if (provider !== "codex") return undefined;
    const effort = getProviderOptionDescriptors({
      caps: getProviderModelCapabilities(models, model, provider),
      selections: modelOptions,
    }).find((option) => option.id === EFFORT_OPTION_ID);
    return effort?.type === "select" ? effort : undefined;
  }, [model, modelOptions, models, provider]);
  const supported = descriptor?.options.some((option) => option.id === PERSISTENT_EFFORT);
  const effort = getProviderOptionCurrentValue(descriptor);
  const pressed = effort === PERSISTENT_EFFORT;
  const threadKey =
    typeof threadTarget === "string"
      ? JSON.stringify([threadTarget])
      : JSON.stringify([threadTarget.environmentId, threadTarget.threadId]);
  const selectionKey = JSON.stringify([providerInstanceId, model]);
  const previousEfforts = useRef({ threadKey, bySelection: new Map<string, string>() });

  // Keep the last visible effort when the menu selects Persistent or the footer hides.
  useEffect(() => {
    if (previousEfforts.current.threadKey !== threadKey) {
      previousEfforts.current = { threadKey, bySelection: new Map() };
    }
    if (supported && typeof effort === "string" && effort !== PERSISTENT_EFFORT) {
      previousEfforts.current.bySelection.set(selectionKey, effort);
    }
  }, [effort, selectionKey, supported, threadKey]);

  if (!supported || !descriptor) return null;

  const alternatives = descriptor.options.filter((option) => option.id !== PERSISTENT_EFFORT);
  return {
    pressed,
    disabled: pressed && alternatives.length === 0,
    onToggle: () => {
      const previous =
        previousEfforts.current.threadKey === threadKey
          ? previousEfforts.current.bySelection.get(selectionKey)
          : undefined;
      const nextEffort = pressed
        ? (alternatives.find((option) => option.id === previous)?.id ??
          alternatives.find((option) => option.id === "high")?.id ??
          alternatives.find((option) => option.isDefault)?.id ??
          alternatives[0]?.id)
        : PERSISTENT_EFFORT;
      if (!nextEffort) return;
      setProviderModelOptions(
        threadTarget,
        provider,
        [
          ...(modelOptions?.filter((option) => option.id !== EFFORT_OPTION_ID) ?? []),
          { id: EFFORT_OPTION_ID, value: nextEffort },
        ],
        { instanceId: providerInstanceId, model, persistSticky: true },
      );
    },
  };
}

export function ComposerPersistentMode({
  compact,
  pressed,
  disabled,
  onToggle,
}: {
  compact: boolean;
  pressed: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Persistent reasoning"
            aria-pressed={pressed}
            data-composer-persistent-mode="true"
            disabled={disabled}
            className={cn(
              "h-8 shrink-0 gap-1 px-2 text-muted-foreground",
              compact && "w-8 px-0",
              pressed && "bg-primary/12 text-primary hover:bg-primary/18",
            )}
            onClick={onToggle}
          />
        }
      >
        <InfinityIcon aria-hidden="true" className="size-4" />
        {!compact && <span>Persistent</span>}
      </TooltipTrigger>
      <TooltipPopup side="top">Persistent reasoning</TooltipPopup>
    </Tooltip>
  );
}
