import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { useContentTopInset } from "../../../components/ui/useBarInset";
import { SettingsScreen } from "../components/SettingsScreen";
import type { SettingsTarget } from "../settings-environment-filter";
import { supportsCustomModels } from "./customModelEditor";
import { ProviderModelList } from "./ProviderModelList";
import {
  favoriteModelPatch,
  hideAllQuestion,
  hideModelsPatch,
  listProviderModels,
  moveProviderModel,
  orderModelsPatch,
  providerModelCounts,
  providerModelsNote,
} from "./providerModels";
import { useProviderModels, useProviderModelsTarget } from "./useProviderModels";

/** A provider's models: which the picker shows, their order, favorites and custom ones. */
export function SettingsProviderModelsRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}>) {
  const gt = useGT();
  const { target, connected } = useProviderModelsTarget(route.params.environmentId);
  if (target === null) {
    return <ModelsNotice text={gt`Connect an environment to change its settings.`} />;
  }
  return (
    <ProviderModels
      environment={target}
      instanceId={route.params.instanceId}
      connected={connected}
    />
  );
}

function ModelsNotice({ text }: { readonly text: string }) {
  const gt = useGT();
  const top = useContentTopInset();
  return (
    <SettingsScreen title={gt`Models`}>
      <View className="px-7" style={{ paddingTop: top + 16 }}>
        <Text className="text-base text-foreground-muted">{text}</Text>
      </View>
    </SettingsScreen>
  );
}

function ProviderModels(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environment, instanceId, connected } = props;
  const models = useProviderModels(environment, instanceId);
  const [query, setQuery] = useState("");
  const [held, setHeld] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  if (models === null) {
    return (
      <ModelsNotice text={gt`This provider instance is no longer available on this device.`} />
    );
  }
  const { provider, providers, settings, lists, locks, write } = models;
  const listing = listProviderModels(lists, held, query);
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: gt`Filter models`,
    clearAccessibilityLabel: gt`Clear search`,
  };
  const hide = (slugs: ReadonlyArray<string>, hidden: boolean) =>
    void write(hideModelsPatch(instanceId, slugs, hidden));
  const edit = (slug?: string) =>
    navigation.navigate("SettingsProviderCustomModel", {
      environmentId: environment.environmentId,
      instanceId,
      ...(slug === undefined ? {} : { slug }),
    });

  return (
    <SettingsScreen title={provider.displayName ?? provider.driver} search={search}>
      <ProviderModelList
        search={search}
        listing={listing}
        counts={providerModelCounts(lists.models, listing, m)}
        note={
          connected
            ? providerModelsNote(locks, provider.driver, environment.label, listing.rows, m)
            : gt`The environment is not connected. Reconnect it and try again.`
        }
        canHide={connected && locks.lists === null}
        canStar={connected && models.canStar}
        customModels={
          supportsCustomModels(provider.driver) ? connected && locks.customModels === null : null
        }
        onAdd={() => edit()}
        onEdit={edit}
        onMove={(slug, to) => {
          const order = moveProviderModel(listing.rows, slug, to);
          if (order !== null) void write(orderModelsPatch(instanceId, order));
        }}
        onHideAll={(hidden) => {
          const slugs = listing.builtIn.map(({ slug }) => slug);
          const apply = () => {
            setHeld(new Map());
            hide(slugs, hidden);
          };
          if (!hidden) {
            apply();
            return;
          }
          Dialog.confirm({
            ...hideAllQuestion(slugs.length, environment.label, m),
            destructive: true,
            onConfirm: apply,
          });
        }}
        onHide={({ model, hidden }) => {
          // The row stays where it is until all are switched or the page opens again.
          setHeld((current) =>
            current.has(model.slug) ? current : new Map(current).set(model.slug, hidden),
          );
          hide([model.slug], !hidden);
        }}
        onStar={({ model, group }) =>
          void write(
            favoriteModelPatch(
              settings,
              providers,
              lists.favorites,
              instanceId,
              model.slug,
              group !== "favorite",
            ),
          )
        }
      />
    </SettingsScreen>
  );
}
