import { DEFAULT_SERVER_SETTINGS, type EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { autoUpdateChoice } from "./provider-auto-update";
import type { SettingsTarget } from "./settings-environment-filter";

const environment = (id: string, autoUpdateProviders: boolean, managedPolicy?: object) =>
  ({
    environmentId: id,
    label: id,
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, autoUpdateProviders },
      managedPolicy,
    },
  }) as unknown as SettingsTarget;

it("turns automatic updates on only where this session may and policy allows", () => {
  const choice = autoUpdateChoice(
    [
      environment("on", true),
      environment("off", false),
      environment("readonly", false),
      environment("managed", false, {
        organization: "Acme",
        lockedSettings: ["autoUpdateProviders"],
      }),
    ],
    new Set(["on", "off", "managed"] as unknown as EnvironmentId[]),
  );
  expect(choice.value).toBeNull();
  expect(choice.disabled).toBe(false);
  expect(choice.note).toBe("readonly: View only\nmanaged: Managed by Acme.");
  expect(choice.writes(true).map(({ environmentId }) => environmentId)).toEqual(["off"]);
});
