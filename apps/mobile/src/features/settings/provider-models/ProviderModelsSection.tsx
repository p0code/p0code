import { useNavigation } from "@react-navigation/native";
import type { ServerProvider } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { ListRow } from "../../../components/ui/ListRow";
import { SettingsSection } from "../components/SettingsSection";
import type { SettingsTarget } from "../settings-environment-filter";
import { providerModelLists, shownModelsLabel } from "./providerModels";

/** Opens each provider's models, saying how many the model picker shows. */
export function ProviderModelsSection(props: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environment, providers } = props;
  if (providers.length === 0) return null;
  const { settings } = environment.serverConfig;
  return (
    <SettingsSection title={gt`Models`}>
      {providers.map((provider, index) => (
        <View
          key={provider.instanceId}
          className={index > 0 ? "border-t border-border-subtle" : undefined}
        >
          <ListRow
            label={provider.displayName ?? provider.driver}
            detail={m(shownModelsLabel(providerModelLists({ provider, providers, settings })))}
            onPress={() =>
              navigation.navigate("SettingsProviderModels", {
                environmentId: environment.environmentId,
                instanceId: provider.instanceId,
              })
            }
          />
        </View>
      ))}
    </SettingsSection>
  );
}
