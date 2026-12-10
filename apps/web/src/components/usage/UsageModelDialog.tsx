import { T, useGT, useLocale, Var, plural, part } from "gt-react";
import { formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { isModelCostUnknown, type ModelTotals } from "@t3tools/shared/usageMerge";

import { mergeAnsweredUsage, type EnvironmentUsageStatus } from "../../state/usage";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { UsageProviderChart, type UsageChartMetric } from "./UsageProviderChart";
import { UsageShareBar } from "./UsageShareBar";
import {
  cacheHitRate,
  costPerMillionTokens,
  costTypeSegments,
  speedCostSegments,
  tokenTypeSegments,
} from "./usageBreakdown";
import { PROVIDER_PRESENTATION } from "./usageProviders";

export interface UsageChartWindow {
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly resolution: "day" | "hour";
  readonly timeZone: string;
  readonly referenceTime: string | undefined;
  readonly hour12: boolean;
}

export function UsageModelDialog({
  model,
  environments,
  metric,
  chartWindow,
  onSetPrice,
  onClose,
}: {
  readonly model: ModelTotals;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly metric: UsageChartMetric;
  readonly chartWindow: UsageChartWindow;
  readonly onSetPrice: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const usage = mergeAnsweredUsage(
    environments,
    (bucket) => bucket.provider === model.provider && bucket.model === model.model,
  );
  const providers = [model.provider];
  const presentation = PROVIDER_PRESENTATION[model.provider];
  const upstreamProviders = model.upstreamProviders ?? [];
  const singleUpstream = upstreamProviders.length === 1 ? upstreamProviders[0] : undefined;
  const costUnknown = isModelCostUnknown(model);
  const hitRate = cacheHitRate(model);
  const perMillion = costPerMillionTokens(model);
  const stats = [
    { label: gt`Cost`, value: costUnknown ? gt`Unpriced` : formatUsd(model.costUsd, locale) },
    { label: gt`Tokens`, value: formatTokens(model.totalTokens, locale) },
    perMillion === null ? null : { label: gt`Per 1M tokens`, value: formatUsd(perMillion, locale) },
    hitRate === null
      ? null
      : { label: gt`Cache hit`, value: formatPercent(hitRate, undefined, locale) },
  ].filter((stat) => stat !== null);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <ProviderInstanceIcon
              driverKind={presentation.driverKind}
              displayName={presentation.label}
              iconClassName="size-5"
            />
            <DialogTitle>{model.model}</DialogTitle>
          </div>
          <DialogDescription>
            {presentation.label}
            {singleUpstream === undefined ? null : (
              <> · {singleUpstream.providerId ?? gt`Unknown`}</>
            )}
            {costUnknown
              ? ""
              : ` · ${gt`${{ share: formatPercent(model.costShare, undefined, locale) }} of cost`}`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-8">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
              {stats.map((stat) => (
                <div key={stat.label} className="flex min-w-0 flex-col gap-0.5">
                  <dt className="text-xs text-muted-foreground">{stat.label}</dt>
                  <dd className="text-2xl font-semibold text-foreground">{stat.value}</dd>
                </div>
              ))}
            </dl>

            {upstreamProviders.length > 1 ? (
              <table className="w-full text-sm">
                <thead className="border-b text-xs text-muted-foreground">
                  <tr>
                    <th scope="col" className="pb-2 text-start font-medium">
                      <T>Providers</T>
                    </th>
                    <th scope="col" className="pb-2 ps-4 text-end font-medium">
                      {gt`Cost`}
                    </th>
                    <th scope="col" className="pb-2 ps-4 text-end font-medium">
                      {gt`Tokens`}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {upstreamProviders.map((upstream) => (
                    <tr key={upstream.providerId ?? ""} className="border-b border-border/50">
                      <th scope="row" className="py-2 text-start font-medium wrap-anywhere">
                        {upstream.providerId ?? gt`Unknown`}
                      </th>
                      <td className="py-2 ps-4 text-end whitespace-nowrap tabular-nums">
                        {upstream.unpricedRecords === upstream.records
                          ? gt`Unpriced`
                          : formatUsd(upstream.costUsd, locale)}
                        {upstream.unpricedRecords > 0 && upstream.unpricedRecords < upstream.records
                          ? " +"
                          : ""}
                      </td>
                      <td className="py-2 ps-4 text-end whitespace-nowrap tabular-nums">
                        {formatTokens(upstream.totalTokens)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}

            {/* Unpriced cost is unknown, not zero, so its trend shows tokens. */}
            <UsageProviderChart
              providers={providers}
              days={chartWindow.days}
              daily={usage.daily}
              hours={chartWindow.hours}
              hourly={usage.hourly}
              metric={costUnknown ? "tokens" : metric}
              referenceTime={chartWindow.referenceTime}
              resolution={chartWindow.resolution}
              timeZone={chartWindow.timeZone}
              hour12={chartWindow.hour12}
            />

            <div className="grid gap-x-10 gap-y-8 sm:grid-cols-2">
              {costUnknown ? null : (
                <UsageShareBar
                  label={gt`Cost by type`}
                  segments={costTypeSegments(usage.categoryCost)}
                  format={(value: number) => formatUsd(value, locale)}
                />
              )}
              <UsageShareBar
                label={gt`Tokens by type`}
                segments={tokenTypeSegments(model.tokens)}
                format={(value) => formatTokens(value, locale)}
              />
              {usage.speedCost.fast + usage.speedCost.ultrafast > 0 ? (
                <UsageShareBar
                  label={gt`Cost by speed`}
                  segments={speedCostSegments(usage.speedCost)}
                  format={(value: number) => formatUsd(value, locale)}
                  aside={<SpeedPremium premiumUsd={usage.speedCost.premium} />}
                />
              ) : null}
            </div>
          </div>
        </DialogPanel>
        {model.unpricedTokens > 0 ? (
          <DialogFooter variant="bare" className="items-center sm:justify-between">
            <span className="text-xs text-muted-foreground sm:flex-1">
              {gt`${plural(
                { n: Math.round(model.unpricedTokens) },
                {
                  one: part`${{ tokens: formatTokens(model.unpricedTokens, locale) }} token has no known price`,
                  other: part`${{ tokens: formatTokens(model.unpricedTokens, locale) }} tokens have no known price`,
                },
              )}`}
            </span>
            <Button onClick={onSetPrice}>
              <T>Set price</T>
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

export function SpeedPremium({ premiumUsd }: { readonly premiumUsd: number }) {
  const locale = useLocale();
  return (
    <span className="text-xs text-muted-foreground">
      <T>
        Premium{" "}
        <span className="text-foreground tabular-nums">
          <Var>{formatUsd(premiumUsd, locale)}</Var>
        </span>
      </T>
    </span>
  );
}
