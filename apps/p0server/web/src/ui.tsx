import { LoaderCircle, X } from "lucide-react";
import {
  createContext,
  type ButtonHTMLAttributes,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

export const cx = (...names: (string | false | undefined)[]) => names.filter(Boolean).join(" ");

const VARIANTS = {
  primary: "bg-accent text-white border-transparent hover:brightness-110",
  secondary: "bg-panel border-line hover:bg-raised",
  ghost: "border-transparent text-muted hover:bg-raised hover:text-ink",
  danger: "bg-panel border-line text-bad hover:bg-raised",
};

export function Button({
  variant = "secondary",
  busy,
  children,
  className,
  disabled,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: keyof typeof VARIANTS;
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      className={cx(
        "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium whitespace-nowrap transition disabled:opacity-45",
        VARIANTS[variant],
        className,
      )}
      disabled={disabled || busy}
      {...props}
    >
      {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
      {children}
    </button>
  );
}

export function Card({
  title,
  action,
  children,
  className,
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cx("min-w-0 rounded-xl border border-line bg-panel", className)}>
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
        {subtitle ? <p className="mt-0.5 text-muted">{subtitle}</p> : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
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

export function Badge({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-md border border-line bg-raised px-1.5 py-0.5 text-xs text-muted">
      {children}
    </span>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-10 text-center text-muted">{children}</p>;
}

export function ErrorNote({ message }: { message: string | undefined }) {
  return message ? (
    <p role="alert" className="mb-4 rounded-lg border border-line bg-panel px-3 py-2 text-bad">
      {message}
    </p>
  ) : null;
}

export const inputClass =
  "w-full min-w-0 rounded-lg border border-line bg-page px-3 py-1.5 text-ink placeholder:text-muted/70 disabled:opacity-50";

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="block min-w-0">
      <span className="mb-1 block text-[13px] font-medium">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-xs text-muted">{hint}</span> : null}
    </label>
  );
}

export function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left [&_td]:px-4 [&_td]:py-2.5 [&_tbody_tr]:border-t [&_tbody_tr]:border-line [&_tbody_tr:first-child]:border-t-0">
        <thead className="border-b border-line text-xs text-muted">
          <tr>
            {head.map((label) => (
              <th key={label} className="px-4 py-2 font-medium whitespace-nowrap">
                {label}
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
  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      className={cx(
        "m-auto max-h-[90vh] w-[calc(100%-2rem)] rounded-xl border border-line bg-panel p-0 text-ink shadow-2xl backdrop:bg-black/50",
        wide ? "max-w-3xl" : "max-w-lg",
      )}
    >
      <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
        <h2 className="truncate font-semibold">{title}</h2>
        <Button variant="ghost" aria-label="Close" onClick={onClose}>
          <X className="size-4" />
        </Button>
      </header>
      <div className="p-4">{children}</div>
    </dialog>
  );
}

export function LogView({ lines, truncated }: { lines: string[]; truncated: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  useEffect(() => {
    const node = ref.current;
    if (node && pinned.current) node.scrollTop = node.scrollHeight;
  });
  return (
    <pre
      ref={ref}
      onScroll={(event) => {
        const node = event.currentTarget;
        pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
      }}
      className="h-96 overflow-auto rounded-b-xl bg-[#0b0c0e] p-3 font-mono text-xs leading-relaxed text-[#d5d8de]"
    >
      {truncated ? "[Older output omitted]\n" : ""}
      {lines.join("\n") || "No output yet."}
    </pre>
  );
}

type Notify = (message: string, tone?: "good" | "bad") => void;
interface Confirmation {
  title: string;
  body: string;
  action: string;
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

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<{ id: number; message: string; tone: "good" | "bad" }>();
  const [question, setQuestion] = useState<Confirmation & { answer: (ok: boolean) => void }>();

  const notify = useCallback<Notify>((message, tone = "good") => {
    setToast({ id: Date.now(), message, tone });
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
      {question ? (
        <Modal title={question.title} onClose={() => question.answer(false)}>
          <p className="mb-4 text-muted">{question.body}</p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => question.answer(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => question.answer(true)}>
              {question.action}
            </Button>
          </div>
        </Modal>
      ) : null}
      {toast ? (
        <div
          role="status"
          className="fixed right-4 bottom-4 z-50 max-w-sm rounded-lg border border-line bg-panel px-4 py-3 shadow-xl"
        >
          <Status tone={toast.tone}>{toast.message}</Status>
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
