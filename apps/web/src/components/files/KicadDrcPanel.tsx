import { CircleCheckIcon, XIcon } from "lucide-react";
import { part, plural, T, useGT } from "gt-react";

import { Badge } from "~/components/ui/badge";

import { FileSurfaceAction } from "./fileSurfaceChrome";
import type { KicadDrcState } from "./kicadPlugin";

const SEVERITY_ORDER = ["error", "warning"];

function severityRank(severity: string): number {
  const rank = SEVERITY_ORDER.indexOf(severity);
  return rank < 0 ? SEVERITY_ORDER.length : rank;
}

export function KicadDrcPanel(props: {
  readonly state: Extract<KicadDrcState, { status: "failed" | "done" }>;
  /** The source now on screen; results for any other source are marked as outdated. */
  readonly source: string;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const { state } = props;
  const result = state.status === "done" ? state.result : null;
  const violations = result
    ? result.violations.toSorted((a, b) => severityRank(a.severity) - severityRank(b.severity))
    : [];
  return (
    <section
      aria-label={gt`Design rule check results`}
      className="flex max-h-[40%] shrink-0 flex-col border-t border-border/60 text-xs"
    >
      <div className="flex min-h-8 shrink-0 items-center gap-2 px-3" role="status">
        {result === null ? (
          <span className="min-w-0 flex-1 py-1 text-destructive">
            {(state.status === "failed" ? state.message : null) ??
              gt`The design rule check could not run. Please try again.`}
          </span>
        ) : result.total === 0 ? (
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-success-foreground">
            <CircleCheckIcon aria-hidden className="size-3.5 shrink-0" />
            <T>No violations of KiCad's default rules</T>
          </span>
        ) : (
          <span className="min-w-0 flex-1 font-medium">
            {gt`${plural(
              { count: result.total },
              {
                one: "1 design rule violation",
                other: part`${{ count: result.total }} design rule violations`,
              },
            )}`}
          </span>
        )}
        {state.status === "done" && state.source !== props.source ? (
          <span className="shrink-0 text-muted-foreground">
            <T>Board changed since this check</T>
          </span>
        ) : null}
        <FileSurfaceAction label={gt`Close results`} onPress={props.onDismiss}>
          <XIcon className="size-3.5" />
        </FileSurfaceAction>
      </div>
      {result && violations.length > 0 ? (
        <ul className="min-h-0 overflow-y-auto px-3 pb-2" tabIndex={0}>
          {violations.map((violation, index) => (
            // Violations have no id, and the same rule can fail twice with the same text.
            // oxlint-disable-next-line react/no-array-index-key -- the list is replaced as a whole
            <li key={index} className="flex items-baseline gap-2 py-1">
              <Badge
                size="sm"
                variant={
                  violation.severity === "error"
                    ? "error"
                    : violation.severity === "warning"
                      ? "warning"
                      : "secondary"
                }
              >
                {violation.severity}
              </Badge>
              <span className="min-w-0 wrap-anywhere">{violation.description}</span>
            </li>
          ))}
          {result.total > violations.length ? (
            <li className="py-1 text-muted-foreground">
              {gt`Showing ${{ shown: violations.length }} of ${{ total: result.total }}`}
            </li>
          ) : null}
        </ul>
      ) : null}
    </section>
  );
}
