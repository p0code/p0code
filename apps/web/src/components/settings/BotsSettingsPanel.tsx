import { useGT } from "gt-react";

import { BotActivityHistory } from "./BotActivityHistory";
import { BotsSettingsRow } from "./BotsSettingsRow";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

export function BotsSettingsPanel() {
  const gt = useGT();
  return (
    <SettingsPageContainer>
      <SettingsSection title={gt`Bots`} hideTitle>
        <BotsSettingsRow />
      </SettingsSection>
      <BotActivityHistory />
    </SettingsPageContainer>
  );
}
