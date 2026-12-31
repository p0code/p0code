import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  displayPoolUsagePercent,
  displayUsagePercent,
  formatQuotaBalance,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceDisplayPercent,
  remainingPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { T, Var, useGT, useMessages, plural, part } from "gt-react";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronsUpDownIcon,
  ExternalLinkIcon,
  SearchIcon,
  TicketIcon,
  XIcon,
} from "lucide-react";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ensureLocalApi } from "../../localApi";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { cn, normalizeSearchText } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { useUsageFind } from "./useUsageFind";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { PaceIcon, ResetCreditDialog, barColor, usePaceMark, useResetCredit } from "./UsageLimits";
import { ExpiredCredentialNotices } from "./ExpiredCredentialNotices";
import { collectExpiredCredentialAccounts } from "./expiredCredentials";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  formatDuration,
  formatEvenPaceByNow,
  formatPaceWindowPercent,
  formatResetsIn,
  formatUsageModeWord,
  formatUsagePercent,
  formatWindowUsagePercent,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";

function accountInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
}

function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  const gt = useGT();
  return (
    <span
      role="img"
      aria-label={gt`Account ${{ initials: accountInitials(email) }}`}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(email)}
    </span>
  );
}

function AccountAvatar({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.redeem) {
    return (
      <ProviderInstanceIcon
        driverKind={account.driver}
        displayName={
          account.displayName ??
          providerClients.get(account.driver)?.label ??
          String(account.driver)
        }
        accentColor={account.accentColor}
        showBadge={Boolean(account.displayName)}
        indicatorBackground="var(--popover)"
        className={cn("size-5", className)}
        iconClassName="size-4 text-foreground/80"
      />
    );
  }
  return account.email ? <AccountChip email={account.email} /> : null;
}

function AccountName({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.displayName) return <span className={className}>{account.displayName}</span>;
  if (account.email) {
    return (
      <span className={cn("inline-flex min-w-0 items-center", className)}>
        <AccountChip email={account.email} />
      </span>
    );
  }
  return (
    <span className={className}>
      {providerClients.get(account.driver)?.label ?? String(account.driver)}
    </span>
  );
}

function accountLocation(account: LimitAccount) {
  return account.environments.length > 0
    ? account.environments.map((environment) => environment.label).join(", ")
    : account.sourceLabel;
}

function SegmentAccount({
  account,
  index,
}: {
  readonly account: LimitAccount;
  readonly index: number | null;
}) {
  const provider = providerClients.get(account.driver)?.label ?? String(account.driver);
  const where = accountLocation(account);
  const name =
    account.displayName?.toLowerCase() === provider.toLowerCase() ? null : account.displayName;
  return (
    <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
      {index !== null ? (
        <span className="text-2xs text-muted-foreground tabular-nums">#{index}</span>
      ) : null}
      {account.email ? <AccountChip email={account.email} /> : null}
      <span className="min-w-0 wrap-anywhere">
        {name ?? where ?? provider}
        {name && where && where !== name ? (
          <span className="font-normal text-muted-foreground"> · {where}</span>
        ) : null}
      </span>
    </span>
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 wrap-anywhere text-foreground tabular-nums">{children}</dd>
    </div>
  );
}

function SegmentPopover({
  account,
  window,
  reset,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: (choice: ResetCreditChoice) => void;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const usageDisplayMode = useClientSettings((settings) => settings.usageDisplayMode);
  const gt = useGT();
  const m = useMessages();
  const displayed = displayUsagePercent(window, usageDisplayMode);
  const pacePosition = paceDisplayPercent(window, now, usageDisplayMode);
  const resetsIn = formatResetsIn(window, now, m, "in");
  const where = accountLocation(account);
  const choices =
    redeem && account.redeem && account.limits.resetCredits?.availableCount
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} />
          <span className="truncate">
            {account.displayName ?? providerClients.get(account.driver)?.label ?? account.driver}
          </span>
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={gt`Toggle account email visibility`}
            revealTooltip={gt`Click to reveal email`}
            hideTooltip={gt`Click to hide email`}
            className="w-fit"
          />
        ) : null}
      </div>
      <dl className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? (
          <Row label={gt({ context: "subscription plan" })`Plan`}>{account.plan}</Row>
        ) : null}
        {where ? (
          <Row
            label={
              account.environments.length > 0
                ? gt`Signed in`
                : gt({ context: "signed in through a source" })`Via`
            }
          >
            {where}
          </Row>
        ) : null}
      </dl>
      <dl className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row
          label={
            usageDisplayMode === "used"
              ? gt({ context: "used usage" })`Used`
              : gt({ context: "remaining usage" })`Left`
          }
        >
          {formatUsagePercent(displayed, usageDisplayMode, m)}
        </Row>
        {window.resetsAt ? (
          <Row label={gt({ context: "when the usage window resets" })`Resets`}>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
            {resetsIn ? ` · ${resetsIn}` : ""}
          </Row>
        ) : null}
        {pacePosition !== null ? (
          <Row label={gt`Even pace`}>{formatEvenPaceByNow(pacePosition, usageDisplayMode, m)}</Row>
        ) : null}
        {reset && reset.restoresPercent > 0 ? (
          <Row label={gt({ context: "a reset credit restores part of the pool" })`Restores`}>
            {gt`+${{ percent: reset.restoresPercent }}% of pool`}
          </Row>
        ) : null}
      </dl>
      {choices.length > 0 && redeem ? (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-muted-foreground">
          {choices.map((choice) => (
            <span key={choice.key} className="flex items-center gap-3">
              <span className="tabular-nums">{choice.summary}</span>
              {choice.availableCount > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={redeem.busy || !redeem.canManageProviders}
                  className="ms-auto"
                  onClick={() => onRedeem(choice)}
                >
                  {redeem.busy ? gt`Using…` : choice.actionLabel}
                </Button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Every segment on the page shares one popover, so hovering or clicking another
 * segment moves it instead of opening a second one. The payload is the segment
 * it currently describes.
 */
type SegmentPayload = Omit<Parameters<typeof SegmentPopover>[0], "now" | "onRedeem">;
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
  readonly now: number;
}) {
  const available = pools.some((pool) =>
    displayLimitWindows(pool).some((window) =>
      window.members.some(
        (member) =>
          member.account.key === payload.account.key &&
          member.window.id === payload.window.id &&
          member.window.kind === payload.window.kind &&
          Boolean(member.account.redeem) === Boolean(payload.redeem),
      ),
    ),
  );
  // The trigger is gone, so the popup has nothing to anchor to: an exit transition would
  // slide it to the viewport origin. Unmount it outright, which also clears Base UI's
  // active-trigger bookkeeping so the segment can open again when it comes back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  return (
    <PopoverPopup side="top" sideOffset={6}>
      <SegmentPopover
        {...payload}
        now={now}
        onRedeem={(choice) => {
          handle.close();
          payload.redeem?.confirm(choice);
        }}
      />
    </PopoverPopup>
  );
}

/**
 * The confirm is a sibling of the popover, not a child: dialogs stack under
 * popovers, and the popover closes as the confirm opens.
 */
function PoolSegment({
  account,
  ...props
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number | null;
}) {
  return account.redeem ? (
    <RedeemableSegment account={account} redeemAt={account.redeem} {...props} />
  ) : (
    <SegmentTrigger account={account} redeem={null} {...props} />
  );
}

function RedeemableSegment({
  redeemAt,
  ...props
}: Omit<Parameters<typeof SegmentTrigger>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const redeem = useResetCredit(redeemAt.environmentId);
  const gt = useGT();
  return (
    <>
      <SegmentTrigger redeem={redeem} {...props} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {/* The popover closed before the confirm, so progress and the outcome need a home outside it. */}
      {redeem.busy || redeem.status ? (
        <span role="status" className="col-span-full text-xs text-muted-foreground">
          <AccountName account={props.account} className="font-medium text-foreground" />{" "}
          {redeem.busy ? gt`Using reset credit…` : redeem.status}
        </span>
      ) : null}
    </>
  );
}

function SegmentTrigger({
  account,
  window,
  reset,
  redeem,
  refillPercent,
  color,
  now,
  index,
}: SegmentPayload & {
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number | null;
}) {
  const popover = use(SegmentPopoverContext) ?? undefined;
  const usageDisplayMode = useClientSettings((settings) => settings.usageDisplayMode);
  const payload: SegmentPayload = { account, window, reset, redeem };
  const remaining = remainingPercent(window);
  const displayed = displayUsagePercent(window, usageDisplayMode);
  const pacePosition = paceDisplayPercent(window, now, usageDisplayMode);
  const [segmentRef, paceMark] = usePaceMark(pacePosition);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m);
  const refillIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  const usageText = formatUsagePercent(displayed, usageDisplayMode, m);
  const paceText =
    pacePosition === null ? null : formatPaceWindowPercent(pacePosition, usageDisplayMode, m);
  const refillWidth = Math.min(100 - remaining, refillPercent);
  const segmentLabel = [
    gt`${{ name: account.displayName ?? (account.email ? accountInitials(account.email) : account.driver) }}: ${{ usage: usageText }}`,
    index === null ? null : `${gt`Segment`} ${index}`,
    accountLocation(account),
    resetsIn,
    paceText,
    credits
      ? gt`${plural(
          { count: credits },
          {
            one: part`${{ count: credits }} reset credit banked`,
            other: part`${{ count: credits }} reset credits banked`,
          },
        )}`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      openOnHover
      render={
        <button
          type="button"
          aria-label={segmentLabel}
          className="flex min-w-0 cursor-pointer flex-col justify-end gap-1.5 rounded-md p-1.5 text-start text-xs outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[popup-open]:bg-muted/40"
        />
      }
    >
      <span className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <SegmentAccount account={account} index={index} />
        <span className="ms-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1 tabular-nums">
          {index !== null ? (
            <span className="font-semibold whitespace-nowrap text-foreground">{usageText}</span>
          ) : null}
          {refillIn ? (
            <span className="whitespace-nowrap text-muted-foreground">{refillIn}</span>
          ) : null}
          {credits ? (
            <span aria-hidden className="inline-flex items-center gap-0.5 font-semibold">
              <TicketIcon className="size-3" aria-hidden />
              {credits}
            </span>
          ) : null}
        </span>
      </span>
      <span
        ref={segmentRef}
        aria-hidden
        className="relative block h-2 w-full rounded-md bg-muted"
        style={paceMark?.gappedTrack}
      >
        <span aria-hidden className="absolute inset-0 overflow-hidden rounded-md">
          {/* Clipped inside the rounded clip so the bar's own corners keep their antialiasing. */}
          <span className="absolute inset-0" style={paceMark?.gap}>
            <span
              aria-hidden
              className="absolute inset-y-0 left-0 rounded-md opacity-65"
              style={{ width: `${displayed}%`, backgroundColor: color }}
            />
            {remaining < 100 && reset && refillWidth > 0 ? (
              <span
                aria-hidden
                className={
                  usageDisplayMode === "used"
                    ? "absolute inset-y-0 opacity-35"
                    : "absolute inset-y-0 right-0 opacity-35"
                }
                style={{
                  ...(usageDisplayMode === "used"
                    ? { left: `${Math.max(0, displayed - refillWidth)}%` }
                    : {}),
                  width: `${refillWidth}%`,
                  // A bare 45° gradient repeats every 5√2px, so some stripes rasterize thinner; a whole-pixel tile doesn't.
                  backgroundImage: `repeating-linear-gradient(135deg, transparent 0 1px, ${color} 1px 2px, transparent 2px 50%)`,
                  backgroundSize: "7px 7px",
                }}
              />
            ) : null}
          </span>
        </span>
        {paceMark ? (
          <span
            aria-hidden
            className="absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={paceMark.tick}
          />
        ) : null}
      </span>
    </PopoverTrigger>
  );
}

function PoolBar({
  pool,
  order,
  color,
  now,
}: {
  readonly pool: LimitPoolWindow;
  readonly order: readonly number[];
  readonly color: string;
  readonly now: number;
}) {
  const restores = new Map(pool.resets.map((reset) => [reset.member.account.key, reset]));
  const gt = useGT();
  return (
    <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] gap-x-3 gap-y-1.5">
      {order.map((position) => {
        const member = pool.columns[position]!;
        // Use the same number across windows, even when an account only reports some of them.
        const index = pool.columns.length > 1 ? position + 1 : null;
        return member.window ? (
          <PoolSegment
            key={member.account.key}
            account={member.account}
            window={member.window}
            reset={restores.get(member.account.key)}
            refillPercent={member.refillPercent}
            color={normalizeProviderAccentColor(member.account.accentColor) ?? color}
            now={now}
            index={index}
          />
        ) : pool.kind === "monthly" && member.account.limits.zeroSpendCap ? (
          <div
            key={member.account.key}
            className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 rounded-md border border-dashed border-border px-2 text-xs text-muted-foreground"
          >
            <SegmentAccount account={member.account} index={index} />
            <span className="whitespace-nowrap">{gt`$0 cap`}</span>
          </div>
        ) : null;
      })}
    </div>
  );
}

function PoolWindowCard({
  pool,
  order,
  color,
  now,
  label,
  description,
}: {
  readonly pool: LimitPoolWindow;
  readonly order: readonly number[];
  readonly color: string;
  readonly now: number;
  readonly label?: ReactNode;
  readonly description?: string | undefined;
}) {
  const m = useMessages();
  const usageDisplayMode = useClientSettings((settings) => settings.usageDisplayMode);
  const displayed = displayPoolUsagePercent(pool, usageDisplayMode);
  const single = pool.columns.length === 1;
  const nextRefill = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  return (
    <div
      className={cn(
        "grid items-center rounded-lg border border-border/60",
        single
          ? "gap-x-3 gap-y-1 px-3 py-2 @xl/limits:grid-cols-[minmax(0,8rem)_minmax(0,1fr)]"
          : "gap-x-6 gap-y-3 p-4 @xl/limits:grid-cols-[11rem_minmax(0,1fr)]",
      )}
    >
      <div
        className={cn(
          "flex min-w-0 wrap-anywhere",
          single
            ? "flex-wrap items-center gap-x-2 @xl/limits:flex-col @xl/limits:items-start"
            : "flex-col gap-1",
        )}
      >
        {label !== null ? (
          <span className="text-sm font-medium text-foreground">{label ?? pool.label}</span>
        ) : null}
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
          <span
            className={cn(
              "font-semibold text-foreground tabular-nums",
              single ? "text-base" : "text-3xl",
            )}
          >
            {displayed}%
          </span>
          <span
            className={cn(
              "inline-flex items-center gap-1.5 text-muted-foreground",
              single ? "text-xs" : "text-sm",
            )}
          >
            <span>{formatUsageModeWord(usageDisplayMode, m)}</span>
            {pool.pace ? <PaceIcon pace={pool.pace} /> : null}
          </span>
        </span>
        {nextRefill && pool.columns.length > 1 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            <T context="usage limit refill">
              <span className="font-medium text-foreground">
                ↻ +<Var>{nextRefill.restoresPercent}</Var>%
              </span>{" "}
              in <Var>{formatDuration(nextRefill.at - now, m)}</Var>
            </T>
          </span>
        ) : null}
      </div>
      <PoolBar pool={pool} order={order} color={color} now={now} />
      {description ? (
        <p className="text-xs text-muted-foreground @xl/limits:col-span-2">{description}</p>
      ) : null}
    </div>
  );
}

function QuotaSortButton({
  label,
  direction,
  onClick,
}: {
  readonly label: string;
  readonly direction: "ascending" | "descending" | undefined;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const mode = useClientSettings((settings) => settings.usageDisplayMode);
  const action = `${gt`Sort by`} ${label} (% ${formatUsageModeWord(mode, m)})`;
  const Icon =
    direction === undefined
      ? ChevronsUpDownIcon
      : direction === "descending"
        ? ArrowDownIcon
        : ArrowUpIcon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<button type="button" />}
        aria-label={direction ? `${action} ${direction === "descending" ? "↓" : "↑"}` : action}
        aria-pressed={direction !== undefined}
        className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded text-start hover:text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:text-primary"
        onClick={onClick}
      >
        {label}
        <Icon aria-hidden className="size-3.5 shrink-0 opacity-70" />
      </TooltipTrigger>
      <TooltipPopup>{action}</TooltipPopup>
    </Tooltip>
  );
}

function PoolSection({ pool, now }: { readonly pool: LimitPool; readonly now: number }) {
  const color = barColor(pool.driver);
  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const windows = displayLimitWindows(pool);
  const m = useMessages();
  const mode = useClientSettings((settings) => settings.usageDisplayMode);
  const [sort, setSort] = useState<{ key: string; direction: "ascending" | "descending" } | null>(
    null,
  );
  function cycleSort(key: string) {
    if (sort?.key !== key) setSort({ key, direction: "descending" });
    else if (sort.direction === "descending") setSort({ key, direction: "ascending" });
    else setSort(null);
  }
  const sortedWindow = windows.find(
    (window) => window.members.length > 1 && `${window.kind}:${window.id}` === sort?.key,
  );
  // Keep the same account numbers across windows. Missing readings always come last.
  const order = pool.accounts.map((_, index) => index);
  if (sortedWindow && sort) {
    order.sort((a, b) => {
      const left = sortedWindow.columns[a]!.window;
      const right = sortedWindow.columns[b]!.window;
      if (!left || !right) return Number(!left) - Number(!right);
      return (
        (displayUsagePercent(left, mode) - displayUsagePercent(right, mode)) *
        (sort.direction === "descending" ? -1 : 1)
      );
    });
  }
  return (
    <section className="@container/limits flex min-w-0 flex-col gap-3">
      <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
        <ProviderInstanceIcon
          driverKind={pool.driver}
          displayName={label}
          indicatorBackground="var(--background)"
          className="size-5"
          iconClassName="size-4 text-foreground/80"
        />
        {label}
      </h2>
      {windows.map((window) => {
        const details =
          pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
        const key = `${window.kind}:${window.id}`;
        return (
          <PoolWindowCard
            key={key}
            pool={window}
            order={order}
            color={color}
            now={now}
            label={
              window.members.length > 1 ? (
                <QuotaSortButton
                  label={details?.label ?? window.label}
                  direction={sortedWindow === window ? sort?.direction : undefined}
                  onClick={() => cycleSort(key)}
                />
              ) : (
                details?.label
              )
            }
            description={details?.description}
          />
        );
      })}
    </section>
  );
}

export function UsageLimitsPooled({
  presentations,
  now,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const usageDisplayMode = useClientSettings((settings) => settings.usageDisplayMode);
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const [query, setQuery] = useState("");
  const searchRef = useUsageFind();
  const accounts = collectLimitAccounts(presentations);
  const sources = collectHttpQuotaSources(presentations);
  const notices = collectLimitNotices(presentations, m);
  const links = collectExternalUsageLinks(presentations, m);
  const accountCount =
    accounts.length +
    sources.reduce((sum, source) => sum + (source.quotaAccounts?.length ?? 0), 0) +
    links.reduce((sum, link) => sum + link.accounts.length, 0);
  const search = normalizeSearchText(query);
  const terms = search.split(" ");
  // Only match public labels. Account keys can also contain a redacted email.
  function matches(...labels: (string | null)[]) {
    const text = normalizeSearchText(labels.join(" "));
    return terms.every((term) => text.includes(term));
  }
  const pools = collectLimitPools(
    search
      ? accounts.filter((account) =>
          matches(
            providerClients.get(account.driver)?.label ?? account.driver,
            account.displayName,
            accountLocation(account),
          ),
        )
      : accounts,
    now,
  );
  const quotaSources = search
    ? sources.flatMap((source) => {
        const quotaAccounts = source.quotaAccounts?.filter((account) =>
          matches(source.label, account.label, ...source.environmentLabels),
        );
        return quotaAccounts?.length ? [{ ...source, quotaAccounts }] : [];
      })
    : sources;
  const externalLinks = search
    ? links.flatMap((link) => {
        const names = link.accounts.filter((name) => matches(link.label, name));
        return names.length ? [{ ...link, accounts: names }] : [];
      })
    : links;
  const searchLabel = gt`Search by account or machine`;
  function clearSearch() {
    setQuery("");
    searchRef.current?.focus();
  }
  const expiredCredentials = collectExpiredCredentialAccounts(presentations).length > 0;
  return (
    <div className="flex flex-col gap-8">
      {expiredCredentials ? <ExpiredCredentialNotices presentations={presentations} /> : null}
      {accountCount > 1 || query ? (
        <InputGroup className="-mb-4 max-w-72">
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            size="sm"
            type="search"
            ref={searchRef}
            autoComplete="off"
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                clearSearch();
              }
            }}
          />
          {query ? (
            <InputGroupAddon align="inline-end" inset="pill">
              <Button
                variant="ghost"
                size="icon-micro"
                aria-label={gt`Clear search`}
                onClick={clearSearch}
              >
                <XIcon aria-hidden />
              </Button>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
      ) : null}
      {search && pools.length === 0 && externalLinks.length === 0 && quotaSources.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>No matching accounts.</T>
        </p>
      ) : accountCount === 0 && notices.length === 0 && !expiredCredentials ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}
      <SegmentPopoverContext value={segmentPopover}>
        {pools.map((pool) => (
          <Fragment key={pool.driver}>
            <PoolSection pool={pool} now={now} />
          </Fragment>
        ))}
      </SegmentPopoverContext>
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={pools}
              now={now}
            />
          ) : null
        }
      </Popover>
      {quotaSources.map((source) => (
        <section key={source.key} className="space-y-3 rounded-xl border p-4">
          <h2 className="text-sm font-medium">{source.label}</h2>
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1">
              <h3 className="text-sm font-medium">{account.label}</h3>
              {account.windows.map((window) => {
                const reset = formatResetsIn(window, now, m);
                return (
                  <div
                    key={window.id}
                    className="flex justify-between gap-3 text-sm text-muted-foreground"
                  >
                    <span>{window.label}</span>
                    <span>
                      {formatWindowUsagePercent(window, usageDisplayMode, m)}
                      {reset ? ` · ${reset}` : ""}
                    </span>
                  </div>
                );
              })}
              {account.balance ? (
                <div className="flex justify-between gap-3 text-sm text-muted-foreground">
                  <span>{gt({ context: "money left on an account" })`Balance`}</span>
                  <span className="tabular-nums">{formatQuotaBalance(account.balance)}</span>
                </div>
              ) : null}
            </div>
          ))}
        </section>
      ))}
      {externalLinks.map((link) => (
        <section
          key={link.url}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              {link.url === CHATGPT_USAGE_URL ? (
                <p className="text-xs text-muted-foreground">
                  <T>View usage in ChatGPT with your connected account.</T>
                </p>
              ) : link.message ? (
                <p className="max-w-xl text-xs text-muted-foreground">{link.message}</p>
              ) : null}
            </div>
          </div>
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
          >
            {gt`Manage usage`}
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </section>
      ))}
      <LimitNotices notices={notices} />
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
