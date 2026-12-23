import {
  ArrowDown,
  Check,
  CircleAlert,
  Copy,
  Download,
  ExternalLink,
  Info,
  LoaderCircle,
  type LucideIcon,
  Pause,
  Play,
  RefreshCw,
  Search,
  WrapText,
  X,
} from "lucide-react";
import {
  createContext,
  type ButtonHTMLAttributes,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { type AppView, errorOutput } from "./api";
import { ago, splitLogLine } from "./format";
import {
  filterLogRows,
  friendlyError,
  isErrorLogLine,
  isWarnLogLine,
  STOP_SIGNALS,
} from "./troubleshoot";

export { friendlyError, STOP_SIGNALS };

export const cx = (...names: (string | false | null | undefined)[]) =>
  names.filter(Boolean).join(" ");

/** Sets the browser tab title while a page is shown. */
export function usePageTitle(title: string | undefined) {
  useEffect(() => {
    document.title = title ? `${title} · p0server` : "p0server";
  }, [title]);
}

const VARIANTS = {
  primary: "bg-accent text-white border-transparent hover:brightness-110",
  secondary: "bg-panel border-line hover:bg-raised",
  ghost: "border-transparent text-muted hover:bg-raised hover:text-ink",
  danger: "bg-panel border-line text-bad hover:bg-bad/10",
  "danger-solid": "bg-bad text-white border-transparent hover:brightness-110",
};

export function Button({
  variant = "secondary",
  busy,
  square,
  small,
  children,
  className,
  disabled,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: keyof typeof VARIANTS;
  busy?: boolean;
  /** An icon-only button. */
  square?: boolean | undefined;
  small?: boolean | undefined;
}) {
  return (
    <button
      type="button"
      className={cx(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border text-[13px] font-medium whitespace-nowrap transition-colors disabled:cursor-default disabled:opacity-45",
        small ? (square ? "size-6" : "h-6 px-2") : square ? "size-8" : "h-8 px-3",
        VARIANTS[variant],
        className,
      )}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...props}
    >
      {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
      {children}
    </button>
  );
}

export function copyText(text: string): Promise<void> {
  return navigator.clipboard.writeText(text);
}

/** Copies `text`, then shows a check for a moment. */
export function CopyButton({
  text,
  label = "Copy",
  className,
  showLabel,
  small,
}: {
  text: string;
  label?: string;
  className?: string;
  showLabel?: boolean;
  small?: boolean | undefined;
}) {
  const [copied, setCopied] = useState(false);
  const { notify } = useFeedback();
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const Icon = copied ? Check : Copy;
  return (
    <Button
      variant="ghost"
      aria-label={showLabel ? undefined : label}
      square={!showLabel}
      small={small}
      className={className}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        copyText(text).then(
          () => setCopied(true),
          () => notify("Your browser blocked the clipboard. Select the text and copy it.", "bad"),
        );
      }}
    >
      <Icon className={cx("size-3.5", copied && "text-good")} />
      {showLabel ? (copied ? "Copied" : label) : null}
    </Button>
  );
}

/** A command or address in monospace, with a copy button. */
export function CopyField({
  value,
  label,
  className,
}: {
  value: string;
  label: string;
  className?: string;
}) {
  return (
    <div
      className={cx(
        "flex min-w-0 items-center gap-1 rounded-lg border border-line bg-page py-0.5 pr-0.5 pl-3",
        className,
      )}
    >
      <code className="min-w-0 flex-1 truncate font-mono text-xs select-all">{value}</code>
      <CopyButton text={value} label={label} />
    </div>
  );
}

export function Card({
  title,
  action,
  children,
  className,
  id,
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={cx("min-w-0 rounded-xl border border-line bg-panel", className)}>
      {title ? (
        <header className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2">
          <h2 className="text-[13px] font-semibold">{title}</h2>
          {action}
        </header>
      ) : null}
      {children}
    </section>
  );
}

export function PageHeader({
  title,
  subtitle,
  children,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="truncate text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle ? <div className="mt-1 text-muted">{subtitle}</div> : null}
      </div>
      {children ? <div className="flex flex-wrap items-center gap-2">{children}</div> : null}
    </div>
  );
}

const TONES = {
  good: "text-good",
  warn: "text-warn",
  bad: "text-bad",
  idle: "text-muted",
};
export type Tone = keyof typeof TONES;

/** A dot and a word, so state never depends on colour alone. */
export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className={cx("size-2 shrink-0 rounded-full bg-current", TONES[tone])} />
      <span>{children}</span>
    </span>
  );
}

export function stateTone(state: string, health = "none"): Tone {
  if (health === "unhealthy" || state === "dead") return "bad";
  if (state === "restarting" || health === "starting" || state === "paused") return "warn";
  return state === "running" ? "good" : "idle";
}

/** An app's state in the words a person would use, from Docker's state and health. */
export function appState(
  app: Pick<AppView, "state" | "health" | "restartCount" | "oomKilled">,
  exitCode?: number | null,
): { tone: Tone; label: string } {
  if (
    app.oomKilled &&
    (app.state === "exited" || app.state === "restarting" || app.state === "dead")
  )
    return { tone: "bad", label: "Out of memory" };
  switch (app.state) {
    case "running":
      if (app.health === "unhealthy") return { tone: "bad", label: "Unhealthy" };
      if (app.health === "starting") return { tone: "warn", label: "Starting" };
      if (app.restartCount > 0) {
        const times = app.restartCount === 1 ? "once" : `${app.restartCount} times`;
        return { tone: "warn", label: `Running, restarted ${times}` };
      }
      return { tone: "good", label: "Running" };
    case "restarting":
      return { tone: "bad", label: "Crashing" };
    case "exited":
      return exitCode && !STOP_SIGNALS.has(exitCode)
        ? { tone: "bad", label: `Crashed (exit code ${exitCode})` }
        : { tone: "idle", label: "Stopped" };
    case "paused":
      return { tone: "warn", label: "Paused" };
    case "created":
      return { tone: "idle", label: "Not started" };
    case "dead":
      return { tone: "bad", label: "Container missing" };
    default:
      return { tone: "idle", label: app.state };
  }
}

export function Badge({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 rounded-md border border-line bg-raised px-1.5 py-0.5 text-xs whitespace-nowrap text-muted",
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Empty({
  icon: Icon,
  title,
  children,
  action,
}: {
  icon?: LucideIcon;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
      {Icon ? (
        <span className="mb-1 grid size-10 place-items-center rounded-full bg-raised text-muted">
          <Icon className="size-5" />
        </span>
      ) : null}
      {title ? <p className="font-medium">{title}</p> : null}
      {children ? <div className="max-w-md text-muted">{children}</div> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

export function Loading({ children = "Loading…" }: { children?: ReactNode }) {
  return (
    <p className="flex items-center justify-center gap-2 px-4 py-10 text-muted">
      <LoaderCircle className="size-4 animate-spin" />
      {children}
    </p>
  );
}

/** A coloured note: `bad` for failures, `info` for guidance. */
export function Note({
  tone = "bad",
  title,
  children,
  action,
  className,
}: {
  tone?: "bad" | "warn" | "info";
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const Icon = tone === "info" ? Info : CircleAlert;
  return (
    <div
      role={tone === "info" ? "note" : "alert"}
      className={cx(
        "mb-4 flex min-w-0 gap-3 rounded-xl border px-4 py-3",
        tone === "bad" && "border-bad/30 bg-bad/8",
        tone === "warn" && "border-warn/30 bg-warn/8",
        tone === "info" && "border-accent/25 bg-accent/6",
        className,
      )}
    >
      <Icon
        className={cx(
          "mt-0.5 size-4 shrink-0",
          tone === "bad" && "text-bad",
          tone === "warn" && "text-warn",
          tone === "info" && "text-accent",
        )}
      />
      <div className="min-w-0 flex-1">
        {title ? <p className="font-medium">{title}</p> : null}
        {children ? (
          <div className={cx("text-muted", title ? "mt-0.5" : undefined)}>{children}</div>
        ) : null}
      </div>
      {action ? <div className="shrink-0 self-center">{action}</div> : null}
    </div>
  );
}

export function ErrorNote({
  message,
  output,
  onRetry,
  onDismiss,
}: {
  message: string | null | undefined;
  output?: string | undefined;
  onRetry?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}) {
  if (!message) return null;
  const actions =
    onRetry || onDismiss ? (
      <div className="flex items-center gap-1">
        {onRetry ? (
          <Button variant="ghost" onClick={onRetry}>
            <RefreshCw className="size-3.5" />
            Retry
          </Button>
        ) : null}
        {onDismiss ? (
          <Button variant="ghost" square aria-label="Dismiss error" onClick={onDismiss}>
            <X className="size-3.5" />
          </Button>
        ) : null}
      </div>
    ) : undefined;
  return (
    <Note title={friendlyError(message)} action={actions}>
      {output ? (
        <div className="mt-2">
          <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted">
            <span>Startup output</span>
            <CopyButton
              text={`${friendlyError(message)}\n\n${output}`}
              label="Copy error"
              showLabel
              small
            />
          </div>
          <pre className="max-h-44 overflow-auto rounded-lg bg-[#0b0c0e] px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap text-[#d5d8de]">
            {output.trim()}
          </pre>
        </div>
      ) : null}
    </Note>
  );
}

export const inputClass =
  "w-full min-w-0 rounded-lg border border-line bg-page px-3 py-1.5 text-ink placeholder:text-muted/70 disabled:opacity-50 aria-invalid:border-bad";

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="block min-w-0">
      <span className="mb-1 block text-[13px] font-medium">{label}</span>
      {children}
      {error ? (
        <span className="mt-1 block text-xs text-bad">{error}</span>
      ) : hint ? (
        <span className="mt-1 block text-xs text-muted">{hint}</span>
      ) : null}
    </label>
  );
}

export function Table({ head, children }: { head: (string | null)[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left [&_td]:px-4 [&_td]:py-2.5 [&_tbody_tr]:border-t [&_tbody_tr]:border-line [&_tbody_tr:first-child]:border-t-0">
        <thead className="border-b border-line text-xs text-muted">
          <tr>
            {head.map((label, index) => (
              <th key={label ?? index} className="px-4 py-2 font-medium whitespace-nowrap">
                {label ? label : <span className="sr-only">Actions</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function Modal({
  title,
  onClose,
  children,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    // showModal focuses the first control, the close button; prefer the one the dialog is for.
    dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className={cx(
        "m-auto max-h-[90vh] w-[calc(100%-2rem)] overflow-hidden rounded-xl border border-line bg-panel p-0 text-ink shadow-2xl backdrop:bg-black/50",
        wide ? "max-w-4xl" : "max-w-lg",
      )}
    >
      <div className="flex max-h-[90vh] flex-col">
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line py-2 pr-2 pl-4">
          <h2 id={titleId} className="truncate font-semibold">
            {title}
          </h2>
          <Button variant="ghost" square aria-label="Close" onClick={onClose}>
            <X className="size-4" />
          </Button>
        </header>
        <div className="min-h-0 overflow-y-auto p-4">{children}</div>
      </div>
    </dialog>
  );
}

/** A `<time>` that reads "5 min ago" with the ISO timestamp in `dateTime`. */
export function Ago({ at, className }: { at: string; className?: string }) {
  return (
    <time dateTime={at} className={cx("whitespace-nowrap", className)}>
      {ago(at)}
    </time>
  );
}

function downloadText(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Highlight({ text, query }: { text: string; query: string }) {
  const needle = query.trim();
  if (!needle) return <>{text || " "}</>;
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let matchIndex = lowerText.indexOf(lowerNeedle, cursor);
  while (matchIndex !== -1) {
    if (matchIndex > cursor) parts.push(text.slice(cursor, matchIndex));
    parts.push(
      <mark key={matchIndex} className="rounded bg-warn/35 px-0.5 text-white">
        {text.slice(matchIndex, matchIndex + needle.length)}
      </mark>,
    );
    cursor = matchIndex + needle.length;
    matchIndex = lowerText.indexOf(lowerNeedle, cursor);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts.length ? parts : " "}</>;
}

/**
 * Container or build output. Follows new lines while scrolled to the bottom, and offers search,
 * error filtering, pause/line controls and copy/download for troubleshooting.
 */
export function LogView({
  lines,
  truncated = false,
  title = "Logs",
  empty = "No output yet.",
  error,
  className,
  height = "h-[28rem] max-h-[60vh]",
  downloadName,
  paused,
  onTogglePause,
  onRefresh,
  refreshing,
  lineLimit,
  onLineLimitChange,
}: {
  lines: string[] | undefined;
  truncated?: boolean;
  title?: ReactNode;
  empty?: ReactNode;
  error?: string | undefined;
  className?: string;
  height?: string;
  downloadName?: string | undefined;
  paused?: boolean | undefined;
  onTogglePause?: (() => void) | undefined;
  onRefresh?: (() => void) | undefined;
  refreshing?: boolean | undefined;
  lineLimit?: number | undefined;
  onLineLimitChange?: ((lines: number) => void) | undefined;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const [wrap, setWrap] = useState(true);
  const [query, setQuery] = useState("");
  const [errorsOnly, setErrorsOnly] = useState(false);

  const rows = useMemo(
    () => (lines ?? []).map((line, index) => ({ ...splitLogLine(line), index })),
    [lines],
  );
  const stamped = useMemo(() => rows.some((row) => row.at), [rows]);
  const errorCount = useMemo(
    () => rows.reduce((total, row) => total + (isErrorLogLine(row.text) ? 1 : 0), 0),
    [rows],
  );
  const visible = useMemo(() => filterLogRows(rows, query, errorsOnly), [rows, query, errorsOnly]);
  const filtering = Boolean(query.trim()) || errorsOnly;

  useEffect(() => {
    const node = ref.current;
    if (node && following && !filtering) node.scrollTop = node.scrollHeight;
  });

  const plain = visible.map((row) => row.text).join("\n");

  return (
    <div className={cx("min-w-0 overflow-hidden rounded-xl border border-line", className)}>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-b border-line bg-panel py-1.5 pr-2 pl-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[13px] font-semibold">{title}</h2>
          {rows.length ? (
            <span className="text-xs text-muted tabular-nums">
              {filtering ? `${visible.length} of ${rows.length} lines` : `${rows.length} lines`}
            </span>
          ) : null}
          {paused ? <Badge className="text-warn">Paused</Badge> : null}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {lineLimit !== undefined && onLineLimitChange ? (
            <select
              aria-label="Log lines"
              value={lineLimit}
              onChange={(event) => onLineLimitChange(Number(event.target.value))}
              className="h-8 rounded-lg border border-line bg-page px-2 text-xs text-ink"
            >
              <option value={200}>Last 200</option>
              <option value={500}>Last 500</option>
              <option value={2000}>Last 2,000</option>
            </select>
          ) : null}
          {onTogglePause ? (
            <Button
              variant="ghost"
              aria-pressed={paused}
              onClick={onTogglePause}
              className="aria-pressed:text-ink"
            >
              {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
              {paused ? "Resume" : "Pause"}
            </Button>
          ) : null}
          {onRefresh ? (
            <Button
              variant="ghost"
              square
              aria-label="Refresh logs"
              onClick={onRefresh}
              disabled={refreshing}
            >
              <RefreshCw className={cx("size-3.5", refreshing && "animate-spin")} />
            </Button>
          ) : null}
          <Button
            variant="ghost"
            aria-pressed={wrap}
            onClick={() => setWrap(!wrap)}
            className="aria-pressed:text-ink"
          >
            <WrapText className="size-3.5" />
            Wrap
          </Button>
          <CopyButton text={plain} label={filtering ? "Copy filtered logs" : "Copy logs"} />
          {downloadName && rows.length ? (
            <Button
              variant="ghost"
              square
              aria-label="Download logs"
              onClick={() => downloadText(downloadName, plain)}
            >
              <Download className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </div>
      {rows.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-line bg-raised/50 px-3 py-1.5">
          <div className="relative min-w-44 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" />
            <input
              type="search"
              aria-label="Filter logs"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter output (e.g. error, timeout, 500)…"
              className="h-7 w-full rounded-md border border-line bg-page pr-7 pl-8 text-xs text-ink placeholder:text-muted/70"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-muted hover:text-ink"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
          <Button
            variant={errorsOnly ? "danger" : "ghost"}
            small
            aria-pressed={errorsOnly}
            onClick={() => setErrorsOnly(!errorsOnly)}
          >
            Errors{errorCount > 0 ? ` (${errorCount})` : ""}
          </Button>
          {filtering ? (
            <Button
              variant="ghost"
              small
              onClick={() => {
                setQuery("");
                setErrorsOnly(false);
              }}
            >
              Clear
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="relative">
        <div
          ref={ref}
          onScroll={(event) => {
            const node = event.currentTarget;
            const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
            if (atBottom !== following) setFollowing(atBottom);
          }}
          className={cx(
            "overflow-auto bg-[#0b0c0e] py-2 font-mono text-xs leading-5 text-[#d5d8de]",
            height,
          )}
          role="log"
          aria-live="off"
        >
          {error ? <p className="px-3 text-[#ff8a8d]">{friendlyError(error)}</p> : null}
          {truncated ? (
            <p className="px-3 pb-1 text-[#7d828c]">
              Older lines are not shown.
              {lineLimit !== undefined && lineLimit < 2000 && onLineLimitChange ? (
                <>
                  {" "}
                  <button
                    type="button"
                    onClick={() => onLineLimitChange(2000)}
                    className="text-[#7db4ff] underline hover:brightness-110"
                  >
                    Load up to 2,000 lines
                  </button>
                </>
              ) : null}
            </p>
          ) : null}
          {visible.length ? (
            <table className="w-full border-collapse">
              <tbody>
                {visible.map((row) => {
                  const isErr = isErrorLogLine(row.text);
                  const isWarn = !isErr && isWarnLogLine(row.text);
                  return (
                    <tr
                      key={row.index}
                      className={cx(
                        "align-top hover:bg-white/5",
                        isErr && "bg-[#ff6b6f]/10 text-[#ffb4b6]",
                        isWarn && "text-[#f2cc7c]",
                      )}
                    >
                      {stamped ? (
                        <td className="w-0 pr-3 pl-3 whitespace-nowrap text-[#6b707a] select-none">
                          {row.at ? clockSeconds(row.at) : ""}
                        </td>
                      ) : null}
                      <td
                        className={cx(
                          "pr-3",
                          stamped ? "" : "pl-3",
                          wrap ? "break-all whitespace-pre-wrap" : "whitespace-pre",
                        )}
                      >
                        <Highlight text={row.text} query={query} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : rows.length > 0 && filtering ? (
            <p className="px-3 text-[#7d828c]">
              No matching lines.{" "}
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setErrorsOnly(false);
                }}
                className="text-[#7db4ff] underline"
              >
                Show all {rows.length} lines
              </button>
            </p>
          ) : lines === undefined && !error ? (
            <p className="px-3 text-[#7d828c]">Loading…</p>
          ) : !error ? (
            <p className="px-3 text-[#7d828c]">{empty}</p>
          ) : null}
        </div>
        {following || filtering || !visible.length ? null : (
          <button
            type="button"
            onClick={() => {
              setFollowing(true);
              const node = ref.current;
              if (node) node.scrollTop = node.scrollHeight;
            }}
            className="absolute right-4 bottom-3 inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-[#1d1f24] px-3 py-1 text-xs font-medium text-[#d5d8de] shadow-lg hover:bg-[#262930]"
          >
            <ArrowDown className="size-3.5" />
            Jump to latest
          </button>
        )}
      </div>
    </div>
  );
}

const clockSeconds = (iso: string) => {
  const at = new Date(iso);
  const today = new Date().toDateString() === at.toDateString();
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return today ? time : `${at.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
};

type Notify = (message: string, tone?: "good" | "bad") => void;
interface Confirmation {
  title: string;
  body: ReactNode;
  action: string;
  /** Styles the confirm button as destructive. */
  danger?: boolean;
  /** Asks the person to type this before the action unlocks. */
  typeToConfirm?: string;
}
interface Feedback {
  notify: Notify;
  confirm: (request: Confirmation) => Promise<boolean>;
}

const FeedbackContext = createContext<Feedback | null>(null);

export function useFeedback(): Feedback {
  const value = useContext(FeedbackContext);
  if (!value) throw new Error("FeedbackProvider is missing");
  return value;
}

function ConfirmDialog({
  question,
}: {
  question: Confirmation & { answer: (ok: boolean) => void };
}) {
  const [typed, setTyped] = useState("");
  const locked = question.typeToConfirm !== undefined && typed !== question.typeToConfirm;
  return (
    <Modal title={question.title} onClose={() => question.answer(false)}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!locked) question.answer(true);
        }}
      >
        <div className="mb-4 space-y-2 text-muted">{question.body}</div>
        {question.typeToConfirm !== undefined ? (
          <Field label={`Type ${question.typeToConfirm} to confirm`}>
            <input
              data-autofocus
              className={`${inputClass} mb-4 font-mono`}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button
            onClick={() => question.answer(false)}
            data-autofocus={
              question.danger && question.typeToConfirm === undefined ? true : undefined
            }
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant={question.danger ? "danger-solid" : "primary"}
            disabled={locked}
            data-autofocus={
              !question.danger && question.typeToConfirm === undefined ? true : undefined
            }
          >
            {question.action}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<{ id: number; message: string; tone: "good" | "bad" }>();
  const [question, setQuestion] = useState<Confirmation & { answer: (ok: boolean) => void }>();

  const notify = useCallback<Notify>((message, tone = "good") => {
    setToast({ id: Date.now(), message: tone === "bad" ? friendlyError(message) : message, tone });
  }, []);
  const confirm = useCallback(
    (request: Confirmation) =>
      new Promise<boolean>((resolve) => {
        setQuestion({
          ...request,
          answer: (ok) => {
            setQuestion(undefined);
            resolve(ok);
          },
        });
      }),
    [],
  );

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(undefined), toast.tone === "bad" ? 8000 : 3000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  return (
    <FeedbackContext value={{ notify, confirm }}>
      {children}
      {question ? <ConfirmDialog key={question.title} question={question} /> : null}
      {toast ? (
        <div
          key={toast.id}
          role={toast.tone === "bad" ? "alert" : "status"}
          className="fixed right-4 bottom-4 left-4 z-50 ml-auto flex max-w-sm items-start gap-3 rounded-xl border border-line bg-panel py-2.5 pr-2 pl-4 shadow-xl"
        >
          <span className="min-w-0 flex-1 pt-1">
            <Status tone={toast.tone}>
              <span className="whitespace-normal">{toast.message}</span>
            </Status>
          </span>
          <Button variant="ghost" square aria-label="Dismiss" onClick={() => setToast(undefined)}>
            <X className="size-3.5" />
          </Button>
        </div>
      ) : null}
    </FeedbackContext>
  );
}

export interface ActionFailure {
  key: string;
  message: string;
  output?: string;
}

/** Runs one request at a time, reporting failures as a toast and keeping structured failure details for inline display. */
export function useAction() {
  const { notify } = useFeedback();
  const [busy, setBusy] = useState<string>();
  const [failure, setFailure] = useState<ActionFailure>();
  const clearFailure = useCallback(() => setFailure(undefined), []);
  const run = async (
    key: string,
    work: () => Promise<unknown>,
    done?: string,
    options?: { silentErrorToast?: boolean },
  ) => {
    setBusy(key);
    setFailure(undefined);
    try {
      await work();
      if (done) notify(done);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const output = errorOutput(error);
      setFailure({ key, message, ...(output !== undefined ? { output } : {}) });
      if (!options?.silentErrorToast) notify(message, "bad");
      return false;
    } finally {
      setBusy(undefined);
    }
  };
  return { busy, failure, clearFailure, run };
}

/** The p0server mark. index.html carries the same drawing as the favicon. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" className={cx("shrink-0", className)}>
      <rect width="32" height="32" rx="8" fill="var(--accent)" />
      <rect
        x="8"
        y="8.5"
        width="16"
        height="6"
        rx="1.75"
        fill="none"
        stroke="#fff"
        strokeWidth="2"
      />
      <rect
        x="8"
        y="17.5"
        width="16"
        height="6"
        rx="1.75"
        fill="none"
        stroke="#fff"
        strokeWidth="2"
      />
      <circle cx="11.5" cy="11.5" r="1.1" fill="#fff" />
      <circle cx="11.5" cy="20.5" r="1.1" fill="#fff" />
    </svg>
  );
}

/** An app's public address: opens in a new tab, with a copy button beside it. */
export function Address({ url, className }: { url: string; className?: string }) {
  if (!url) return <span className="text-muted">No address</span>;
  return (
    <span className={cx("inline-flex min-w-0 items-center gap-0.5", className)}>
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        onClick={(event) => event.stopPropagation()}
        className="inline-flex min-w-0 items-center gap-1 text-accent hover:underline"
      >
        <span className="truncate">{url.replace(/^https?:\/\//, "")}</span>
        <ExternalLink className="size-3 shrink-0" />
      </a>
      <CopyButton text={url} label="Copy address" small />
    </span>
  );
}
