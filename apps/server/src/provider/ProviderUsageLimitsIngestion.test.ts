import { expect, it } from "@effect/vitest";
import {
  AuthProvidersManageScope,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  requiredScopesForServerSettingsPatch,
  UsageLimitSourceId,
  type ServerProviderResetCredits,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { makeResetSweep } from "./ProviderUsageLimitsIngestion.ts";
import { codexRateLimitsToLimits } from "./codexUsageLimits.ts";

const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claudeAgent");
const hub = UsageLimitSourceId.make("hub");
const credits: ServerProviderResetCredits = {
  availableCount: 1,
  nextCreditId: "pass",
  nextExpiresAt: at(300_001),
};
const usage = (resetCredits: ServerProviderResetCredits) => ({
  checkedAt: at(0),
  windows: [],
  resetCredits,
});

function fixture(endpoint = "https://hub.invalid") {
  const calls: string[] = [];
  let enabled = false;
  let refresh = () => {};
  const native = (
    id: string,
    driverKind: typeof codex,
    resetCredits: ServerProviderResetCredits,
    email = id,
  ) => ({
    instanceId: ProviderInstanceId.make(id),
    driverKind,
    enabled: true,
    snapshot: {
      getSnapshot: Effect.succeed({
        enabled: true,
        auth: { status: "authenticated" as const, email },
        usageLimits: usage(resetCredits),
      }),
      refreshUsage: () => Effect.sync(() => refresh()),
    },
    consumeResetCredit: (creditId: string | undefined) =>
      Effect.sync(() => {
        calls.push(id + "/" + creditId);
        return "reset" as const;
      }),
  });
  const option = { label: "Weekly", description: "Weekly usage", availableCount: 1 };
  const list = [
    native("first", codex, credits),
    native("alias", codex, credits, "first"),
    native("second", codex, credits),
    native("pooled", codex, credits),
    native("blocked", codex, credits),
    native("unpinned", codex, { availableCount: 1, nextExpiresAt: at(300_001) }),
    native("claude", claude, {
      ...credits,
      options: [
        { ...option, creditId: "expired", expiresAt: at(1) },
        { ...option, creditId: "weekly", expiresAt: at(300_001) },
        { ...option, creditId: "longer", expiresAt: at(900_000) },
        { ...option, creditId: "unknown" },
        { ...option, creditId: "empty", availableCount: 0, expiresAt: at(300_001) },
      ],
    }),
  ];
  const sweep = makeResetSweep(
    Effect.sync(() => ({
      autoResetApplierEnabled: enabled,
      providerInstances: Object.fromEntries(
        list.map(({ instanceId, driverKind }) => [
          instanceId,
          {
            driver: driverKind,
            enabled: true,
            usageAccess: instanceId === "blocked" ? ("denied" as const) : ("allowed" as const),
          },
        ]),
      ),
      usageLimitSources: {
        [hub]: {
          kind: "cliproxy" as const,
          enabled: true,
          url: "https://hub.invalid",
          managementKey: "fake",
        },
      },
    })),
    {
      listInstances: Effect.succeed(list),
      getInstance: (id) => Effect.succeed(list.find((instance) => instance.instanceId === id)),
    },
    {
      current: Effect.succeed([
        {
          id: hub,
          kind: "cliproxy" as const,
          label: "Hub",
          endpoint,
          checkedAt: at(0),
          accounts: [
            { driver: codex, id: "account", email: "pooled", usageLimits: usage(credits) },
          ],
        },
      ]),
      consumeResetCredit: (input) =>
        Effect.sync(() => {
          calls.push([input.sourceId, input.accountId, input.creditId].join("/"));
          return { outcome: "reset" as const };
        }),
    },
  );
  return {
    calls,
    sweep,
    enable: () => {
      enabled = true;
    },
    disableOnRefresh: () => {
      refresh = () => {
        enabled = false;
      };
    },
  };
}

it("requires provider management and defaults to off", () => {
  expect(DEFAULT_SERVER_SETTINGS.autoResetApplierEnabled).toBe(false);
  expect(requiredScopesForServerSettingsPatch({ autoResetApplierEnabled: true })).toEqual([
    AuthProvidersManageScope,
  ]);
});

it.effect(
  "uses only expiring passes once per account, preferring the hub to duplicate logins",
  () =>
    Effect.gen(function* () {
      const f = fixture();
      yield* TestClock.setTime(1);
      yield* f.sweep;
      expect(f.calls).toEqual([]);
      f.enable();
      yield* f.sweep;
      yield* f.sweep;
      expect(f.calls).toEqual(["hub/account/pass", "first/pass", "second/pass", "claude/weekly"]);
    }),
);

it.effect("waits for five minutes remaining and honors revocation during refresh", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.enable();
    yield* f.sweep;
    expect(f.calls).toEqual(["claude/expired"]);
    f.disableOnRefresh();
    yield* TestClock.setTime(1);
    yield* f.sweep;
    expect(f.calls).toEqual(["claude/expired", "hub/account/pass"]);
  }),
);

it("pins Codex redemption to the available credit with the nearest expiry", () => {
  const limits = codexRateLimitsToLimits({
    snapshot: {},
    checkedAt: at(0),
    resetCredits: {
      availableCount: 2,
      credits: [
        { id: "later", resetType: "codexRateLimits", status: "available", expiresAt: 800 },
        { id: "gone", resetType: "codexRateLimits", status: "redeemed", expiresAt: 10 },
        { id: "soon", resetType: "codexRateLimits", status: "available", expiresAt: 100 },
      ],
    },
  });
  expect(limits.resetCredits).toEqual({
    availableCount: 2,
    nextCreditId: "soon",
    nextExpiresAt: at(100_000),
  });
});

it.effect("does not forward a saved pass to a replacement hub", () =>
  Effect.gen(function* () {
    const f = fixture("https://former.invalid");
    f.enable();
    yield* TestClock.setTime(1);
    yield* f.sweep;
    expect(f.calls).toEqual(["first/pass", "second/pass", "pooled/pass", "claude/weekly"]);
  }),
);
