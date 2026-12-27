import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Duration from "effect/Duration";
import { expect, it } from "vite-plus/test";

import {
  idleCompactionOptions,
  scopedChoice,
  statusCheckPatch,
  statusCheckTargets,
} from "./provider-advanced";
import type { SettingsTarget } from "./settings-environment-filter";

const environment = (id: string, settings: ServerSettings, managedPolicy?: object) =>
  ({
    environmentId: id,
    label: id,
    serverConfig: { settings, managedPolicy },
  }) as unknown as SettingsTarget;

it("changes only the check interval of an environment's background activity", () => {
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    backgroundActivity: {
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "battery-saver",
      overrides: { automaticGitFetchInterval: Duration.seconds(45), pauseWhenOnBattery: false },
    },
  };
  const saved = { ...settings, ...statusCheckPatch(settings, 300) } as ServerSettings;
  expect(resolveServerBackgroundActivitySettings(saved)).toEqual({
    ...resolveServerBackgroundActivitySettings(settings),
    providerHealthRefreshInterval: Duration.seconds(300),
  });
});

it("writes only where this session may and the value differs", () => {
  const at = (seconds: number) =>
    ({
      ...DEFAULT_SERVER_SETTINGS,
      ...statusCheckPatch(DEFAULT_SERVER_SETTINGS, seconds),
    }) as ServerSettings;
  const choice = scopedChoice(
    statusCheckTargets(
      [
        environment("same", at(60)),
        environment("other", at(900)),
        environment("readonly", at(900)),
        environment("managed", at(900), {
          organization: "Acme",
          lockedSettings: ["backgroundActivity.overrides"],
        }),
      ],
      new Set(["same", "other", "managed"] as unknown as EnvironmentId[]),
    ),
  );
  expect(choice.value).toBeNull();
  expect(choice.note).toBe("Can't change 2 environments");
  expect(choice.writes(60).map(({ environmentId }) => environmentId)).toEqual(["other"]);
});

it("offers Never only when every environment can store it", () => {
  const { idleCompaction: _mode, ...rest } = DEFAULT_SERVER_SETTINGS;
  const modern = environment("modern", { ...rest, idleCompaction: "onReturn" });
  const old = environment("old", { ...rest, compactIdleThreads: false });
  expect(idleCompactionOptions([modern])).toContain("off");
  expect(idleCompactionOptions([modern, old])).not.toContain("off");
});
