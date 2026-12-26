import {
  resolveProviderInstanceEnabled,
  type ServerProvider,
  type ProviderInstanceId,
  type ServerProviderUsageLimits,
  type ServerSettings,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";

import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { cliproxyEndpoint, UsageLimitSources } from "../usage/UsageLimitSources.ts";
import { ProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";

const encodeKey = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const resetWindowMs = 5 * 60_000;

function expiring(limits: ServerProviderUsageLimits | undefined, now: number) {
  const credits = limits?.resetCredits;
  if (!credits?.availableCount || limits?.needsUsageAccess || limits?.unavailable) return [];
  // Claude's distinct grant types have independent expiry dates. Never fall back to
  // an unqualified "next" redemption, even if the provider reports only one pass.
  const options = credits.options ?? [
    {
      creditId: credits.nextCreditId,
      expiresAt: credits.nextExpiresAt,
      availableCount: credits.availableCount,
    },
  ];
  return options.flatMap(({ creditId, expiresAt, availableCount }) => {
    if (!creditId || !expiresAt || !availableCount) return [];
    const expiry = Date.parse(expiresAt);
    return expiry > now && expiry - now <= resetWindowMs ? [{ creditId, expiry }] : [];
  });
}

type ResetInstance = Pick<
  ProviderInstance,
  "enabled" | "instanceId" | "driverKind" | "consumeResetCredit"
> & {
  readonly snapshot: {
    readonly getSnapshot: Effect.Effect<Pick<ServerProvider, "enabled" | "auth" | "usageLimits">>;
    readonly refreshUsage?: ProviderInstance["snapshot"]["refreshUsage"];
  };
};

export const makeResetSweep = (
  getSettings: Effect.Effect<
    Pick<ServerSettings, "autoResetApplierEnabled" | "providerInstances" | "usageLimitSources">,
    Error
  >,
  instances: {
    readonly listInstances: Effect.Effect<ReadonlyArray<ResetInstance>>;
    readonly getInstance: (id: ProviderInstanceId) => Effect.Effect<ResetInstance | undefined>;
  },
  sources: Pick<UsageLimitSources["Service"], "current" | "consumeResetCredit">,
) => {
  // One worker per server, not per open window. Reserve before dispatch, including
  // uncertain failures, so an old snapshot cannot spend the same grant twice.
  const attempted = new Map<string, number>();
  return Effect.gen(function* () {
    const settings = yield* getSettings;
    if (!settings.autoResetApplierEnabled) return;
    const now = yield* Clock.currentTimeMillis;
    for (const [key, expiry] of attempted) if (expiry <= now) attempted.delete(key);
    const apply = Effect.fn("AutoResetApplier.apply")(function* (
      driver: string,
      account: { readonly workspaceId?: string | undefined; readonly email?: string | undefined },
      credit: { creditId: string; expiry: number },
      redeem: Effect.Effect<unknown, Error>,
    ) {
      const key = encodeKey([
        driver,
        account.workspaceId ?? "",
        account.email?.trim().toLowerCase() ?? "",
        credit.creditId,
      ]);
      const remaining = credit.expiry - (yield* Clock.currentTimeMillis);
      if (attempted.has(key) || remaining <= 0 || remaining > resetWindowMs) return;
      attempted.set(key, credit.expiry);
      yield* redeem.pipe(
        Effect.timeout(remaining),
        Effect.catch(() =>
          Effect.logWarning("Could not confirm an automatic reset credit redemption."),
        ),
      );
    });
    // Prefer the hub so a successful reset also clears its routing cooldown.
    for (const source of yield* sources.current) {
      const configured = settings.usageLimitSources[source.id];
      if (
        source.kind !== "cliproxy" ||
        source.error ||
        !configured?.enabled ||
        configured.kind !== "cliproxy"
      )
        continue;
      const url = URL.parse(configured.url);
      if (!url || source.endpoint !== cliproxyEndpoint(url)) continue;
      for (const account of source.accounts) {
        if (account.driver !== "codex") continue;
        for (const credit of expiring(account.usageLimits, now)) {
          if (credit.creditId !== account.usageLimits.resetCredits?.nextCreditId) continue;
          const latest = yield* getSettings;
          if (!latest.autoResetApplierEnabled) return;
          const current = latest.usageLimitSources[source.id];
          if (!current?.enabled || current.kind !== "cliproxy" || current.url !== configured.url)
            continue;
          yield* apply(
            account.driver,
            account,
            credit,
            Effect.suspend(() =>
              sources.consumeResetCredit(
                {
                  sourceId: source.id,
                  accountId: account.id,
                  creditId: credit.creditId,
                },
                source,
              ),
            ),
          );
        }
      }
    }
    for (const instance of yield* instances.listInstances) {
      const { instanceId, driverKind, consumeResetCredit } = instance;
      const allowed = (current: Pick<ServerSettings, "providerInstances">) => {
        const entry = current.providerInstances[instanceId];
        return (
          entry?.usageAccess === "allowed" &&
          entry.driver === driverKind &&
          resolveProviderInstanceEnabled(entry)
        );
      };
      if (
        !instance.enabled ||
        !consumeResetCredit ||
        !allowed(settings) ||
        (driverKind !== "codex" && driverKind !== "claudeAgent")
      )
        continue;
      const snapshot = yield* instance.snapshot.getSnapshot;
      if (!snapshot.enabled || snapshot.auth.status !== "authenticated") continue;
      for (const credit of expiring(snapshot.usageLimits, now)) {
        const latest = yield* getSettings;
        if (!latest.autoResetApplierEnabled) return;
        if (!allowed(latest) || (yield* instances.getInstance(instanceId)) !== instance) continue;
        yield* apply(
          driverKind,
          snapshot.auth,
          credit,
          Effect.gen(function* () {
            // Re-probe the exact instance. The account, access or grant can change
            // between the background reading and the five-minute window.
            if (!instance.snapshot.refreshUsage) return;
            yield* instance.snapshot.refreshUsage({ fresh: true });
            const fresh = yield* instance.snapshot.getSnapshot;
            if (
              !fresh.enabled ||
              fresh.auth.status !== "authenticated" ||
              fresh.auth.workspaceId !== snapshot.auth.workspaceId ||
              fresh.auth.email !== snapshot.auth.email ||
              !expiring(fresh.usageLimits, yield* Clock.currentTimeMillis).some(
                (candidate) =>
                  candidate.creditId === credit.creditId && candidate.expiry === credit.expiry,
              )
            )
              return;
            const confirmed = yield* getSettings;
            if (
              !confirmed.autoResetApplierEnabled ||
              !allowed(confirmed) ||
              (yield* instances.getInstance(instanceId)) !== instance
            )
              return;
            yield* consumeResetCredit(credit.creditId);
          }),
        );
      }
    }
  }).pipe(Effect.catch(() => Effect.logWarning("Automatic reset credit check skipped.")));
};

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const instances = yield* ProviderInstanceRegistry;
    const sources = yield* UsageLimitSources;
    const sweep = makeResetSweep(settings.getSettings, instances, sources);
    yield* forkParked(sweep.pipe(Effect.repeat(Schedule.spaced("30 seconds"))));
  }),
);
