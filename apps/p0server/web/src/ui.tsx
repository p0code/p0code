import {
  ArrowDown,
  Check,
  CircleAlert,
  ExternalLink,
  Copy,
  Info,
  LoaderCircle,
  type LucideIcon,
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
  useRef,
  useState,
} from "react";

import type { AppView } from "./api";
import { ago, splitLogLine } from "./format";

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
export function CopyField({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-lg border border-line bg-page py-0.5 pr-0.5 pl-3">
      <code className="min-w-0 flex-1 truncate font-mono text-xs">{value}</code>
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

/** Exit codes of a process ended by `docker stop` (SIGTERM, then SIGKILL), not by a crash. */
export const STOP_SIGNALS = new Set([137, 143]);

/** An app's state in the words a person would use, from Docker's state and health. */
export function appState(
  app: Pick<AppView, "state" | "health" | "restartCount">,
  exitCode?: number | null,
): { tone: Tone; label: string } {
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

export function ErrorNote({ message }: { message: string | null | undefined }) {
  return message ? <Note title={friendlyError(message)} /> : null;
}

/** Rewrites the server's terse errors into something a person can act on. */
export function friendlyError(message: string): string {
  if (
    message === "Failed to fetch" ||
    message === "Load failed" ||
    message === "NetworkError when attempting to fetch resource."
  ) {
    return "Can't reach p0server. Check your connection; the page retries on its own.";
  }
  if (/Bad Gateway|Service Unavailable|Gateway Timeout/i.test(message)) {
    return "p0server isn't answering. It may be restarting; the page retries on its own.";
  }
  if (message === "caddy adapt failed")
    return "Couldn't read Caddy's configuration. Is Caddy installed and running?";
  if (message === "docker pull failed")
    return "Docker couldn't pull that image. Check the name and tag, and that the registry is reachable.";
  if (
    /Cannot connect to the Docker daemon|docker: command not found|executable file not found/i.test(
      message,
    )
  ) {
    return "Docker isn't running on this server.";
  }
  if (message === "subdomain already in use")
    return "Another app or the panel already uses that subdomain.";
  return message.charAt(0).toUpperCase() + message.slice(1);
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

/** A `<time>` that reads "5 min ago" and shows the exact moment on hover. */
export function Ago({ at, className }: { at: string; className?: string }) {
  return (
    <time dateTime={at} className={cx("whitespace-nowrap", className)}>
      {ago(at)}
    </time>
  );
}

/**
 * Container or build output. Follows new lines while scrolled to the bottom, and offers a way
 * back once the reader scrolls up.
 */
export function LogView({
  lines,
  truncated = false,
  title = "Logs",
  empty = "No output yet.",
  error,
  className,
  height = "h-[28rem] max-h-[60vh]",
}: {
  lines: string[] | undefined;
  truncated?: boolean;
  title?: ReactNode;
  empty?: ReactNode;
  error?: string | undefined;
  className?: string;
  height?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const [wrap, setWrap] = useState(true);
  const rows = (lines ?? []).map(splitLogLine);
  const stamped = rows.some((row) => row.at);

  useEffect(() => {
    const node = ref.current;
    if (node && following) node.scrollTop = node.scrollHeight;
  });

  const plain = rows.map((row) => row.text).join("\n");

  return (
    <div className={cx("min-w-0 overflow-hidden rounded-xl border border-line", className)}>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-b border-line bg-panel py-1.5 pr-1.5 pl-4">
        <h2 className="text-[13px] font-semibold">{title}</h2>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            aria-pressed={wrap}
            onClick={() => setWrap(!wrap)}
            className="aria-pressed:text-ink"
          >
            <WrapText className="size-3.5" />
            Wrap
          </Button>
          <CopyButton text={plain} label="Copy logs" />
        </div>
      </div>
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
          {truncated ? <p className="px-3 text-[#7d828c]">Older lines are not shown.</p> : null}
          {rows.length ? (
            <table className="w-full border-collapse">
              <tbody>
                {rows.map((row, index) => (
                  // oxlint-disable-next-line react/no-array-index-key -- log lines have no identity; the list only grows at the end.
                  <tr key={index} className="align-top hover:bg-white/4">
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
                      {row.text || " "}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : lines === undefined && !error ? (
            <p className="px-3 text-[#7d828c]">Loading…</p>
          ) : !error ? (
            <p className="px-3 text-[#7d828c]">{empty}</p>
          ) : null}
        </div>
        {following || !rows.length ? null : (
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

/** Runs one request at a time, reporting failures as a toast. */
export function useAction() {
  const { notify } = useFeedback();
  const [busy, setBusy] = useState<string>();
  const run = async (key: string, work: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try {
      await work();
      if (done) notify(done);
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "bad");
      return false;
    } finally {
      setBusy(undefined);
    }
  };
  return { busy, run };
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
