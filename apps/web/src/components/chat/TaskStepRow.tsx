import type { OrchestrationV2PlanStep } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { msg, useMessages, type Msg } from "gt-react";
import { CircleCheckIcon, CircleDotIcon, CircleIcon } from "lucide-react";
import { cn } from "../../lib/utils";

const STATUS_LABEL = {
  pending: msg({ context: "task step that has not started" })`Pending`,
  running: msg("Running"),
  completed: msg("Completed"),
} satisfies Record<OrchestrationV2PlanStep["status"], string | Msg>;

export function TaskStepRow({ step }: { readonly step: OrchestrationV2PlanStep }) {
  const m = useMessages();
  const running = step.status === "running";
  const completed = step.status === "completed";
  return (
    <li
      aria-current={running ? "step" : undefined}
      className={cn(
        "flex min-w-0 items-start gap-2 rounded-md px-2.5 py-1",
        running && "bg-primary/10",
      )}
    >
      <span aria-hidden className="flex h-[1lh] shrink-0 items-center [&>svg]:size-3.5">
        {completed ? (
          <CircleCheckIcon className="text-success-foreground" />
        ) : running ? (
          <CircleDotIcon className="text-primary" />
        ) : (
          <CircleIcon className="text-muted-foreground/50" />
        )}
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere",
          running
            ? "font-medium text-foreground"
            : completed
              ? "text-muted-foreground"
              : "text-foreground/80",
        )}
      >
        <span className="sr-only">{m(STATUS_LABEL[step.status])}: </span>
        <bdi>{step.text}</bdi>
      </span>
      {step.durationMs !== undefined ? (
        <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
          {formatDuration(step.durationMs, m)}
        </span>
      ) : null}
    </li>
  );
}
