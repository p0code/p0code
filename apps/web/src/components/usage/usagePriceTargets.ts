import type {
  EnvironmentId,
  ServerSettingsPatch,
  UsageModelPriceOverride,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";

export interface UsagePriceTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly prices: Readonly<Record<string, UsageModelPriceOverride>> | null;
  readonly aliases: Readonly<Record<string, string>> | null;
  /** Context window tokens per model; `null` when the server cannot store them. */
  readonly contextWindows: Readonly<Record<string, number>> | null;
  readonly unavailable: string | null;
}

/** `null` removes the model's custom price, mapping or context window. */
export type UsagePriceChange =
  | { readonly model: string; readonly price: UsageModelPriceOverride | null }
  | { readonly model: string; readonly alias: string | null }
  | { readonly model: string; readonly contextWindow: number | null };

export type UsagePriceWriteResult =
  | { readonly status: "saved" }
  | { readonly status: "failed"; readonly error: string };

/** Destinations settle independently; retries pass only failures. */
export async function writeUsagePrices(input: {
  readonly targets: readonly UsagePriceTarget[];
  readonly changes: ReadonlyMap<EnvironmentId, readonly UsagePriceChange[]>;
  readonly write: (input: {
    environmentId: EnvironmentId;
    input: { patch: ServerSettingsPatch };
  }) => Promise<{ readonly _tag: "Success" | "Failure" }>;
  readonly onResult: (environmentId: EnvironmentId, result: UsagePriceWriteResult) => void;
}) {
  await Promise.all(
    input.targets.map(async (target) => {
      let result: UsagePriceWriteResult;
      const changes = input.changes.get(target.environmentId) ?? [];
      const prices = changes.flatMap((change) =>
        "price" in change ? [[change.model, change.price] as const] : [],
      );
      const aliases = changes.flatMap((change) =>
        "alias" in change ? [[change.model, change.alias] as const] : [],
      );
      const contextWindows = changes.flatMap((change) =>
        "contextWindow" in change ? [[change.model, change.contextWindow] as const] : [],
      );
      if (target.unavailable !== null) {
        result = { status: "failed", error: target.unavailable };
      } else if (aliases.length > 0 && target.aliases === null) {
        result = { status: "failed", error: m(msg("Update server to map models")) };
      } else if (contextWindows.length > 0 && target.contextWindows === null) {
        result = { status: "failed", error: m(msg("Update server to set context windows")) };
      } else {
        try {
          const saved =
            changes.length === 0
              ? { _tag: "Success" as const }
              : await input.write({
                  environmentId: target.environmentId,
                  input: {
                    patch: {
                      ...(prices.length > 0
                        ? { usagePriceOverrides: Object.fromEntries(prices) }
                        : {}),
                      ...(aliases.length > 0
                        ? { usageModelAliases: Object.fromEntries(aliases) }
                        : {}),
                      ...(contextWindows.length > 0
                        ? { modelContextWindows: Object.fromEntries(contextWindows) }
                        : {}),
                    },
                  },
                });
          result =
            saved._tag === "Success"
              ? { status: "saved" }
              : { status: "failed", error: m(msg("Could not save. Try again.")) };
        } catch {
          result = { status: "failed", error: m(msg("Could not save. Try again.")) };
        }
      }
      input.onResult(target.environmentId, result);
    }),
  );
}
