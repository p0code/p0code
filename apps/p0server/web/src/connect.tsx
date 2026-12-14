import type { ReactNode } from "react";

import { CopyField } from "./ui";

const CONNECT_COMMAND = "sudo -u p0server p0s connect";

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="grid size-6 shrink-0 place-items-center rounded-full bg-accent/12 text-xs font-semibold text-accent">
        {n}
      </span>
      <div className="min-w-0 flex-1 pt-0.5">
        <p className="font-medium">{title}</p>
        <div className="mt-1 text-muted">{children}</div>
      </div>
    </li>
  );
}

/** How to point p0code at this server: the step every new install needs next. */
export function ConnectSteps() {
  return (
    <ol className="space-y-4">
      <Step n={1} title="Create a connection line on the server">
        <p className="mb-2">
          It prints the panel address and a new API token. Treat it like a password.
        </p>
        <CopyField value={CONNECT_COMMAND} label="Copy command" />
      </Step>
      <Step n={2} title="Add the server in p0code">
        Open <b className="font-medium text-ink">Settings → Deploy → Add</b>, choose{" "}
        <b className="font-medium text-ink">Your server (p0server)</b> and paste the line.
      </Step>
      <Step n={3} title="Deploy a project">
        In a thread, open the rocket menu and choose{" "}
        <b className="font-medium text-ink">Deploy to</b> this server. p0server builds the project
        and it shows up under Apps, at its own address.
      </Step>
    </ol>
  );
}
