import {
  type StaticScreenProps,
  useIsFocused,
  useNavigation,
  usePreventRemove,
} from "@react-navigation/native";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Keyboard, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { CatalogPicker } from "../CatalogPicker";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import type { SettingsTarget } from "../settings-environment-filter";
import {
  customModelCloseQuestion,
  type CustomModelDraft,
  customModelDraft,
  type CustomModelMode,
  customModelPlaceholder,
  type DescriptorPreset,
  type EditorDescriptor,
  emptyEditorChoice,
  optionPresets,
  optionSources,
  settleCustomModel,
  unusedOptionPresets,
  withChoice,
  withCopiedOptions,
  withNewOption,
  withOption,
  withOptionPreset,
  withoutOption,
} from "./customModelEditor";
import { forgetModelPatch } from "./providerModels";
import { useProviderModels, useProviderModelsTarget } from "./useProviderModels";

type Change = (update: (draft: CustomModelDraft) => CustomModelDraft) => void;

/** Adds a custom model, or edits the one `slug` names, with the options the composer shows. */
export function SettingsProviderCustomModelRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly slug?: string;
}>) {
  const gt = useGT();
  const { environmentId, instanceId, slug } = route.params;
  const { target, connected } = useProviderModelsTarget(environmentId);
  if (target === null) {
    return (
      <FormPage title={gt`Models`}>
        <Text className="px-2 text-base text-foreground-muted">
          {gt`Connect an environment to change its settings.`}
        </Text>
      </FormPage>
    );
  }
  return (
    <LoadedForm environment={target} instanceId={instanceId} slug={slug} connected={connected} />
  );
}

interface FormProps {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly connected: boolean;
}

function LoadedForm(props: FormProps & { readonly slug: string | undefined }) {
  const gt = useGT();
  const models = useProviderModels(props.environment, props.instanceId);
  // The form keeps what it opened with, so a change from elsewhere can't replace the draft.
  const [mode] = useState((): CustomModelMode | null => {
    if (props.slug === undefined) return { kind: "add" };
    const entry = models?.lists.customModels.find(({ slug }) => slug === props.slug);
    return entry === undefined ? null : { kind: "edit", entry };
  });
  if (models === null || mode === null) {
    return (
      <FormPage title={gt`Models`}>
        <Text className="px-2 text-base text-foreground-muted">
          {models === null
            ? gt`This provider instance is no longer available on this device.`
            : gt`This custom model no longer exists.`}
        </Text>
      </FormPage>
    );
  }
  return <CustomModelForm {...props} models={models} mode={mode} />;
}

function FormPage(props: {
  readonly title: string;
  readonly guardBack?: boolean;
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={props.title} guardBack={props.guardBack ?? false}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {props.children}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function CustomModelForm(
  props: FormProps & {
    readonly models: NonNullable<ReturnType<typeof useProviderModels>>;
    readonly mode: CustomModelMode;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const focused = useIsFocused();
  const { environment, instanceId, connected, mode, models } = props;
  const { lists, locks } = models;
  const { driver } = models.provider;
  const [draft, setDraft] = useState(() => customModelDraft(mode));
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<CustomModelDefinition | null>(null);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [page, setPage] = useState<{ readonly option: string } | "copy" | null>(null);
  const left = useRef(false);
  const presets = optionPresets(driver, m);
  const sources = optionSources(lists.models);
  const settled = settleCustomModel(mode, draft, lists.models, lists.customModels, sent, m);
  // A save whose reply was lost is done once the environment comes back and has the model.
  const finished = done || (!saving && settled.kind === "saved");
  const locked = saving || finished || locks.customModels !== null;
  const option =
    page !== null && page !== "copy"
      ? draft.descriptors.find(({ key }) => key === page.option)
      : undefined;
  const subpage = page === "copy" || option !== undefined;
  const question = customModelCloseQuestion(mode, draft, saving);

  const guard = !finished && (subpage || question !== null);
  usePreventRemove(guard, ({ data }) => {
    if (subpage && (data.action.type === "GO_BACK" || data.action.type === "POP")) {
      setPage(null);
      return;
    }
    const leave = () => {
      left.current = true;
      navigation.dispatch(data.action);
    };
    if (question === null) {
      leave();
      return;
    }
    Dialog.alert(m(question.title), m(question.message), [
      { text: m(question.stay), style: "cancel" },
      { text: m(question.leave), style: "destructive", onPress: leave },
    ]);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Leaves only after the commit that lifts the removal guard.
  useEffect(() => {
    if (finished && focused && !left.current) {
      left.current = true;
      navigation.goBack();
    }
  }, [finished, focused, navigation]);

  const change: Change = (update) => {
    setProblem(null);
    setDraft(update);
  };
  const store = async (
    next: ReadonlyArray<CustomModelDefinition>,
    sending: CustomModelDefinition | null,
  ) => {
    if (!connected) {
      setProblem(gt`The environment is not connected. Reconnect it and try again.`);
      return false;
    }
    setSent(sending);
    setSaving(true);
    setProblem(null);
    const failure = await models.saveCustomModels(next);
    setSaving(false);
    if (failure === null) return true;
    if (left.current) Dialog.alert(gt`Could not update provider instance`, failure);
    else setProblem(failure);
    return false;
  };
  const submit = async () => {
    Keyboard.dismiss();
    if (locked || settled.kind === "saved") return;
    if (settled.kind === "problem") {
      setProblem(settled.text);
      return;
    }
    if (await store(settled.customModels, settled.sent)) setDone(true);
  };
  const remove = async (slug: string) => {
    if (
      !(await store(
        lists.customModels.filter((entry) => entry.slug !== slug),
        null,
      ))
    )
      return;
    const patch = forgetModelPatch(instanceId, lists, locks, slug);
    if (patch !== null) void models.write(patch);
    setDone(true);
  };

  if (page === "copy") {
    return (
      <FormPage title={gt`Copy options`} guardBack>
        <CatalogPicker
          items={sources.map((model) => ({ id: model.slug, name: model.name, model }))}
          value=""
          disabled={locked}
          footer={gt`Replaces the options this model has now.`}
          searchLabel={gt`Search models`}
          placeholder={gt`Search models`}
          empty={gt`No models match.`}
          showAllLabel={(count) => gt`Show all ${{ count }} models`}
          onChange={({ model }) => {
            change((current) => withCopiedOptions(current, model, driver));
            setPage(null);
          }}
        />
      </FormPage>
    );
  }
  if (option !== undefined) {
    return (
      <FormPage title={option.label.trim() || gt`Option`} guardBack>
        <OptionFields
          option={option}
          presets={presets}
          locked={locked}
          change={change}
          onRemove={() => {
            setPage(null);
            change((current) => withoutOption(current, option.key));
          }}
        />
      </FormPage>
    );
  }
  return (
    <FormPage
      title={mode.kind === "add" ? gt`Add custom model` : gt`Edit ${{ name: mode.entry.name }}`}
      guardBack={guard}
    >
      <SettingsSection {...(locks.customModels === null ? {} : { footer: m(locks.customModels) })}>
        <Field
          label={gt`Model ID`}
          placeholder={customModelPlaceholder(driver)}
          value={draft.slug}
          autoFocus={mode.kind === "add"}
          disabled={locked || mode.kind === "edit"}
          onChange={(slug) => change((current) => ({ ...current, slug }))}
        />
        <Field
          divider
          label={gt`Display name`}
          placeholder={draft.slug}
          value={draft.name}
          disabled={locked}
          onChange={(name) => change((current) => ({ ...current, name }))}
        />
      </SettingsSection>
      <SettingsSection
        title={gt`Options shown in the composer`}
        {...(draft.descriptors.length > 0
          ? {}
          : {
              footer: gt`No custom options. The composer uses the provider's default options.`,
            })}
      >
        {draft.descriptors.map((descriptor) => {
          const id = descriptor.id.trim();
          return (
            <ListRow
              key={descriptor.key}
              label={descriptor.label.trim() || id || gt`Unnamed`}
              {...(id === "" ? {} : { detail: id })}
              disabled={locked}
              onPress={() => setPage({ option: descriptor.key })}
            />
          );
        })}
        {unusedOptionPresets(draft, presets).map((preset) => (
          <ListActionRow
            key={preset.id}
            icon="plus"
            label={preset.label}
            disabled={locked}
            onPress={() => change((current) => withNewOption(current, preset).draft)}
          />
        ))}
        <ListActionRow
          icon="plus"
          label={gt`Custom option`}
          disabled={locked}
          onPress={() => {
            const added = withNewOption(draft, null);
            change(() => added.draft);
            setPage({ option: added.key });
          }}
        />
        {sources.length === 0 ? null : (
          <ListActionRow
            icon="doc.on.doc"
            label={gt`Copy options from a built-in model`}
            disabled={locked}
            onPress={() => setPage("copy")}
          />
        )}
      </SettingsSection>
      {problem === null ? null : (
        <Text accessibilityRole="alert" className="px-2 text-danger-foreground">
          {problem}
        </Text>
      )}
      <SettingsSection>
        <ListActionRow
          icon="checkmark"
          label={
            mode.kind === "add"
              ? gt({ context: "verb, adds a custom model" })`Add`
              : gt({ context: "verb" })`Save`
          }
          loading={saving}
          disabled={locked}
          onPress={() => void submit()}
        />
        {mode.kind === "add" ? null : (
          <ListActionRow
            icon="trash"
            tone="danger"
            label={gt`Remove custom model`}
            disabled={locked}
            onPress={() =>
              Dialog.confirm({
                title: gt`Remove ${{ name: mode.entry.name }}?`,
                message: gt`It is removed from ${{ environment: environment.label }}.`,
                confirmText: gt`Remove`,
                destructive: true,
                onConfirm: () => void remove(mode.entry.slug),
              })
            }
          />
        )}
      </SettingsSection>
    </FormPage>
  );
}

function OptionFields(props: {
  readonly option: EditorDescriptor;
  readonly presets: ReadonlyArray<DescriptorPreset>;
  readonly locked: boolean;
  readonly change: Change;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const { option, presets, locked, change } = props;
  const isPreset = presets.some(({ id }) => id === option.id);
  return (
    <>
      {presets.length === 0 ? null : (
        <SettingsSection title={gt`Option id`}>
          {presets.map((preset) => (
            <ListChoiceRow
              key={preset.id}
              label={preset.label}
              description={preset.id}
              selected={preset.id === option.id}
              disabled={locked}
              onPress={() => {
                if (preset.id !== option.id) {
                  change((current) => withOptionPreset(current, option.key, preset));
                }
              }}
            />
          ))}
          <ListChoiceRow
            label={gt`Custom…`}
            selected={!isPreset}
            disabled={locked}
            onPress={() => {
              if (isPreset) change((current) => withOptionPreset(current, option.key, null));
            }}
          />
        </SettingsSection>
      )}
      <SettingsSection>
        {isPreset ? null : (
          <Field
            label={gt`Option id`}
            placeholder="optionId"
            value={option.id}
            disabled={locked}
            onChange={(id) => change((current) => withOption(current, option.key, { id }))}
          />
        )}
        <Field
          divider={!isPreset}
          label={gt`Option label`}
          value={option.label}
          disabled={locked}
          onChange={(label) => change((current) => withOption(current, option.key, { label }))}
        />
      </SettingsSection>
      <SettingsSection title={gt`Option type`}>
        {(["select", "boolean"] as const).map((type) => (
          <ListChoiceRow
            key={type}
            label={
              type === "select" ? gt`Choices` : gt({ context: "noun, on/off option type" })`Toggle`
            }
            selected={option.type === type}
            disabled={locked}
            onPress={() => change((current) => withOption(current, option.key, { type }))}
          />
        ))}
      </SettingsSection>
      {option.type === "select" ? (
        <>
          {option.choices.map((choice) => (
            <SettingsSection
              key={choice.key}
              title={choice.label.trim() || choice.id.trim() || gt`Choice`}
            >
              <Field
                label={gt`Choice value`}
                value={choice.id}
                disabled={locked}
                onChange={(id) =>
                  change((current) => withChoice(current, option.key, choice.key, { id }))
                }
              />
              <Field
                divider
                label={gt`Choice label`}
                placeholder={choice.id}
                value={choice.label}
                disabled={locked}
                onChange={(label) =>
                  change((current) => withChoice(current, option.key, choice.key, { label }))
                }
              />
              <View className="border-t border-border-subtle">
                <ListToggleRow
                  label={gt({ context: "marks the default choice" })`Default`}
                  value={choice.isDefault}
                  disabled={locked}
                  onValueChange={(isDefault) =>
                    change((current) => withChoice(current, option.key, choice.key, { isDefault }))
                  }
                />
                <ListActionRow
                  icon="trash"
                  tone="danger"
                  label={gt`Remove choice`}
                  disabled={locked}
                  onPress={() =>
                    change((current) =>
                      withOption(current, option.key, {
                        choices: option.choices.filter(({ key }) => key !== choice.key),
                      }),
                    )
                  }
                />
              </View>
            </SettingsSection>
          ))}
          <SettingsSection>
            <ListActionRow
              icon="plus"
              label={gt`Add choice`}
              disabled={locked}
              onPress={() =>
                change((current) =>
                  withOption(current, option.key, {
                    choices: [...option.choices, emptyEditorChoice()],
                  }),
                )
              }
            />
          </SettingsSection>
        </>
      ) : null}
      <SettingsSection>
        <ListActionRow
          icon="trash"
          tone="danger"
          label={gt`Remove option`}
          disabled={locked}
          onPress={props.onRemove}
        />
      </SettingsSection>
    </>
  );
}

function Field(props: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly disabled: boolean;
  readonly autoFocus?: boolean;
  readonly divider?: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <View
      className={
        props.divider ? "gap-1 border-t border-border-subtle px-4 py-3" : "gap-1 px-4 py-3"
      }
    >
      <Text textRole="footnote" className="text-foreground-muted">
        {props.label}
      </Text>
      <AppTextInput
        accessibilityLabel={props.label}
        className={
          props.disabled
            ? "min-h-0 border-0 bg-transparent px-0 py-1 opacity-60"
            : "min-h-0 border-0 bg-transparent px-0 py-1"
        }
        placeholder={props.placeholder}
        value={props.value}
        autoFocus={props.autoFocus ?? false}
        editable={!props.disabled}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        onChangeText={props.onChange}
      />
    </View>
  );
}
