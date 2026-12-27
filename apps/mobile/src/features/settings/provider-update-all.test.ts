import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { providerUpdateFailure, providerUpdateMachines } from "./provider-update-all";
import type { SettingsTarget } from "./settings-environment-filter";

const provider = (instanceId: string, driver: string, overrides: object = {}) =>
  ({
    instanceId,
    driver,
    enabled: true,
    checkedAt: "2026-12-28T00:00:00.000Z",
    versionAdvisory: {
      status: "behind_latest",
      latestVersion: "2.0.0",
      canUpdate: true,
      updateCommand: `update ${driver}`,
    },
    ...overrides,
  }) as unknown as ServerProvider;

const environment = (id: string, managedPolicy?: object) =>
  ({
    environmentId: id,
    label: id,
    serverConfig: { managedPolicy },
  }) as unknown as SettingsTarget;

const candidates = (providers: ReadonlyArray<ServerProvider>) =>
  providerUpdateMachines(
    [environment("mac")],
    new Set(["mac" as EnvironmentId]),
    new Map([["mac", providers]]),
  ).flatMap((machine) => machine.candidates.map(({ instanceId }) => instanceId));

it("updates each shared CLI once and leaves what the server can't update", () => {
  expect(
    candidates([
      provider("codex_work", "codex"),
      provider("codex", "codex"),
      provider("claudeAgent", "claudeAgent", { updateState: { status: "running" } }),
      provider("cursor", "cursor", { enabled: false }),
      provider("grok", "grok", { compatibilityAdvisory: { latestVersionStatus: "broken" } }),
      provider("opencode", "opencode"),
      provider("opencode_other", "opencode", {
        versionAdvisory: {
          status: "behind_latest",
          latestVersion: "2.0.0",
          canUpdate: true,
          updateCommand: "another install",
        },
      }),
    ]),
  ).toEqual(["codex"]);
});

it("skips environments this session may not manage", () => {
  const providers = [provider("codex", "codex")];
  expect(
    providerUpdateMachines(
      [environment("mac"), environment("shared")],
      new Set(["mac" as EnvironmentId]),
      new Map([
        ["mac", providers],
        ["shared", providers],
      ]),
    ).map(({ environmentId }) => environmentId),
  ).toEqual(["mac"]);
});

it("reports an update that returned without succeeding as failed", () => {
  const run = (instanceId: string, status: string) => {
    const updated = provider(instanceId, instanceId, { updateState: { status, message: null } });
    return {
      machineLabel: "mac",
      driver: updated.driver,
      instanceId: updated.instanceId,
      result: AsyncResult.success({ providers: [updated] }),
    };
  };
  expect(providerUpdateFailure([run("codex", "succeeded")])).toBeNull();
  expect(
    providerUpdateFailure([run("codex", "succeeded"), run("cursor", "unchanged")]),
  ).toMatchObject({
    title: "1 of 2 provider updates failed",
    reason: expect.stringContaining("Provider update did not finish."),
  });
});
