import { useNavigation } from "@react-navigation/native";
import type { ServerProvider } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ListRow } from "../../../components/ui/ListRow";
import { SettingsSection } from "../components/SettingsSection";
import type { SettingsTarget } from "../settings-environment-filter";

/** Opens the conversations each agent keeps itself, for the agents that can list them. */
export function NativeSessionsSection(props: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const agents = props.providers.filter((provider) => provider.nativeSessions?.canList === true);
  if (agents.length === 0) return null;
  return (
    <SettingsSection title={gt`Native sessions`}>
      {agents.map((provider, index) => (
        <View
          key={provider.instanceId}
          className={index > 0 ? "border-t border-border-subtle" : undefined}
        >
          <ListRow
            label={provider.displayName ?? provider.driver}
            onPress={() =>
              navigation.navigate("SettingsProviderSessions", {
                environmentId: props.environment.environmentId,
                instanceId: provider.instanceId,
              })
            }
          />
        </View>
      ))}
    </SettingsSection>
  );
}
