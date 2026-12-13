import "../../index.css";
import {
  CODEX_AUTO_DELEGATE_OPTION_ID,
  CODEX_SUBAGENT_THREAD_LIMIT_OPTION_ID,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@cafecode/contracts";
import { scopeThreadRef } from "@cafecode/client-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { cleanup, render } from "vitest-browser-react";

import { useComposerDraftStore, useComposerThreadDraft } from "../../composerDraftStore";
import { ComposerPersistentMode, useComposerPersistentMode } from "./ComposerPersistentMode";
import { TraitsPicker } from "./TraitsPicker";
import { getComposerProviderState } from "./composerProviderState";

const provider = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex-other");
const threadRef = scopeThreadRef(
  EnvironmentId.make("test-environment"),
  ThreadId.make("persistent-mode"),
);
const model = "test-model";
const modelChoices = [
  { id: "low", label: "Low", isDefault: true },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "persistent", label: "Persistent" },
];
const models = modelWithChoices(modelChoices);

function modelWithChoices(options: typeof modelChoices): ReadonlyArray<ServerProviderModel> {
  return [
    {
      slug: model,
      name: model,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          { id: "reasoningEffort", label: "Reasoning effort", type: "select", options },
        ],
      },
    },
  ];
}

function Composer({
  compact = false,
  providerKind = provider,
  inventory = models,
  onSubmit = vi.fn(),
}: {
  compact?: boolean;
  providerKind?: ProviderDriverKind;
  inventory?: ReadonlyArray<ServerProviderModel>;
  onSubmit?: () => void;
}) {
  const draft = useComposerThreadDraft(threadRef);
  const modelOptions = draft.modelSelectionByProvider[instanceId]?.options;
  const persistentMode = useComposerPersistentMode({
    provider: providerKind,
    providerInstanceId: instanceId,
    model,
    models: inventory,
    modelOptions,
    threadTarget: threadRef,
  });
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <TraitsPicker
        provider={providerKind}
        providerInstanceId={instanceId}
        models={inventory}
        model={model}
        modelOptions={modelOptions}
        threadRef={threadRef}
        prompt={draft.prompt}
        onPromptChange={(prompt) => useComposerDraftStore.getState().setPrompt(threadRef, prompt)}
      />
      {persistentMode && <ComposerPersistentMode compact={compact} {...persistentMode} />}
    </form>
  );
}

function seedEffort(effort: string, otherOptions: ReadonlyArray<ProviderOptionSelection> = []) {
  useComposerDraftStore
    .getState()
    .setProviderModelOptions(
      threadRef,
      provider,
      [...otherOptions, { id: "reasoningEffort", value: effort }],
      { model, instanceId, persistSticky: true },
    );
}

function readOptions() {
  return useComposerDraftStore.getState().getComposerDraft(threadRef)?.modelSelectionByProvider[
    instanceId
  ]?.options;
}

afterEach(async () => {
  await cleanup();
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
});

it("changes only the exact instance's reasoning effort and keeps the traits menu in sync", async () => {
  const savedOptions = [
    { id: "agent", value: "build" },
    { id: "contextWindow", value: "400k" },
    { id: "serviceTier", value: "ultrafast" },
    { id: CODEX_AUTO_DELEGATE_OPTION_ID, value: false },
    { id: CODEX_SUBAGENT_THREAD_LIMIT_OPTION_ID, value: "4" },
  ];
  seedEffort("medium", savedOptions);
  useComposerDraftStore.getState().setPrompt(threadRef, "Keep this draft");
  useComposerDraftStore
    .getState()
    .setProviderModelOptions(threadRef, provider, [{ id: "reasoningEffort", value: "low" }], {
      model,
      instanceId: ProviderInstanceId.make("codex"),
      persistSticky: true,
    });
  const onSubmit = vi.fn();
  await render(<Composer onSubmit={onSubmit} />);

  const toggle = page.getByRole("button", { name: "Persistent reasoning" });
  const traits = page.getByRole("button", { name: /^(Medium|Persistent)$/ });
  await expect.element(toggle).toHaveTextContent("Persistent");
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
  await expect.element(traits).toHaveTextContent("Persistent");
  expect(readOptions()).toEqual([...savedOptions, { id: "reasoningEffort", value: "persistent" }]);
  const { modelOptionsForDispatch } = getComposerProviderState({
    provider,
    model,
    models,
    modelOptions: readOptions(),
    prompt: "Keep this draft",
  });
  expect(modelOptionsForDispatch).toEqual([
    { id: "reasoningEffort", value: "persistent" },
    { id: CODEX_SUBAGENT_THREAD_LIMIT_OPTION_ID, value: "4" },
    { id: CODEX_AUTO_DELEGATE_OPTION_ID, value: false },
  ]);
  expect(
    useComposerDraftStore.getState().stickyModelSelectionByProvider[instanceId]?.options,
  ).toEqual([...savedOptions.slice(0, 3), { id: "reasoningEffort", value: "persistent" }]);

  await toggle.click();
  await expect.element(traits).toHaveTextContent("Medium");
  await traits.click();
  await page.getByRole("menuitemradio", { name: "Persistent" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
  expect(readOptions()).toEqual([...savedOptions, { id: "reasoningEffort", value: "persistent" }]);
  await toggle.click();
  await expect.element(traits).toHaveTextContent("Medium");
  expect(readOptions()).toEqual([...savedOptions, { id: "reasoningEffort", value: "medium" }]);

  await toggle.click();
  await traits.click();
  await page.getByRole("menuitemradio", { name: "High (default)" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  expect(readOptions()).toEqual([...savedOptions, { id: "reasoningEffort", value: "high" }]);

  const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
  expect(draft?.modelSelectionByProvider[ProviderInstanceId.make("codex")]?.options).toEqual([
    { id: "reasoningEffort", value: "low" },
  ]);
  expect(draft?.prompt).toBe("Keep this draft");
  expect(onSubmit).not.toHaveBeenCalled();
});

it("shows a compact accessible control and uses the model default if High is unavailable", async () => {
  seedEffort("persistent");
  await render(
    <Composer
      compact
      inventory={modelWithChoices(modelChoices.filter(({ id }) => id !== "high"))}
    />,
  );
  const toggle = page.getByRole("button", { name: "Persistent reasoning" });
  await expect.element(toggle).toHaveTextContent("");
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
  toggle.element().focus();
  await userEvent.keyboard(" ");
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  expect(readOptions()).toEqual([{ id: "reasoningEffort", value: "low" }]);
});

it("requires Persistent reasoning from the selected Codex model", async () => {
  const screen = await render(<Composer inventory={[]} />);
  const toggle = page.getByRole("button", { name: "Persistent reasoning" });
  await expect.element(toggle).not.toBeInTheDocument();
  await screen.rerender(
    <Composer inventory={modelWithChoices(modelChoices.filter(({ id }) => id !== "persistent"))} />,
  );
  await expect.element(toggle).not.toBeInTheDocument();
  await screen.rerender(<Composer providerKind={ProviderDriverKind.make("claudeAgent")} />);
  await expect.element(toggle).not.toBeInTheDocument();
  await screen.rerender(<Composer />);
  await expect.element(toggle).toBeVisible();
});
