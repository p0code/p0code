import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  DockerApp,
  DockerAppAction,
  DockerDeployInput,
  EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { EllipsisIcon, RocketIcon } from "lucide-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { deployEnvironment } from "../../state/deploy";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const failureText = (result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : fallback;
};

/** The Docker account's apps: containers this environment runs on its own Docker Engine. */
export function DockerAppsSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const list = useEnvironmentQuery(deployEnvironment.dockerApps({ environmentId, input: {} }));
  const canDeploy = useAtomValue(deployEnvironment.dockerDeploy.permissionAtom(environmentId));
  const [deploying, setDeploying] = useState(false);
  const engine = list.data?.engine;
  const apps = list.data?.apps ?? [];

  return (
    <SettingsSection
      title={gt("Apps", { $context: "docker deploy" })}
      titleAction={
        canDeploy && engine?.available ? (
          <Button size="xs" variant="outline" onClick={() => setDeploying(true)}>
            <RocketIcon />
            <T>Deploy app</T>
          </Button>
        ) : null
      }
    >
      {engine && !engine.available ? (
        <SettingsRow
          title={gt("Docker is not running")}
          description={engine.message ?? undefined}
        />
      ) : apps.length === 0 ? (
        <p
          className="px-4 py-3 text-sm text-muted-foreground"
          role={list.error ? "alert" : "status"}
        >
          {list.error ?? (list.data ? gt("No apps yet.") : gt("Loading…"))}
        </p>
      ) : (
        apps.map((app) => <DockerAppRow key={app.name} environmentId={environmentId} app={app} />)
      )}
      {deploying ? (
        <DockerDeployDialog environmentId={environmentId} onClose={() => setDeploying(false)} />
      ) : null}
    </SettingsSection>
  );
}

function DockerStateBadge({ app }: { readonly app: DockerApp }) {
  const gt = useGT();
  if (app.state !== "running") {
    return (
      <Badge variant={app.state === "exited" || app.state === "created" ? "outline" : "error"}>
        {app.state === "exited"
          ? gt("Stopped", { $context: "container state" })
          : app.state === "restarting"
            ? gt("Restarting", { $context: "container state" })
            : app.state === "created"
              ? gt("Created", { $context: "container state" })
              : gt("Failed", { $context: "container state" })}
      </Badge>
    );
  }
  switch (app.health) {
    case "unhealthy":
      return <Badge variant="error">{gt("Unhealthy")}</Badge>;
    case "starting":
      return <Badge variant="info">{gt("Starting", { $context: "container state" })}</Badge>;
    default:
      return <Badge variant="success">{gt("Running", { $context: "container state" })}</Badge>;
  }
}

function DockerAppRow({
  environmentId,
  app,
}: {
  readonly environmentId: EnvironmentId;
  readonly app: DockerApp;
}) {
  const gt = useGT();
  const canAct = useAtomValue(deployEnvironment.dockerAction.permissionAtom(environmentId));
  const act = useAtomCommand(deployEnvironment.dockerAction, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const running = app.state === "running" || app.state === "restarting";

  const run = async (action: DockerAppAction) => {
    if (
      action === "remove" &&
      !(await ensureLocalApi().dialogs.confirm(
        gt("Remove {app}? Its container and built images are deleted.", { app: app.name }),
      ))
    ) {
      return;
    }
    setBusy(true);
    setFailure(null);
    const result = await act({ environmentId, input: { name: app.name, action } });
    setBusy(false);
    if (result._tag === "Failure") setFailure(failureText(result, gt("The request failed.")));
  };

  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          {app.name}
          <DockerStateBadge app={app} />
        </span>
      }
      description={
        <>
          <span className="font-mono text-xs">
            {app.image}
            {app.localUrl ? ` · ${app.localUrl.replace(/^http:\/\//, "")}` : ""}
            {app.restartCount > 0
              ? ` · ${gt("{count, plural, one {{count} restart} other {{count} restarts}}", {
                  count: app.restartCount,
                })}`
              : ""}
          </span>
          {failure ? (
            <span role="alert" className="block text-destructive">
              {failure}
            </span>
          ) : null}
          <DockerLogsSheet
            open={logsOpen}
            onClose={() => setLogsOpen(false)}
            environmentId={environmentId}
            name={app.name}
          />
        </>
      }
      control={
        <div className="flex items-center gap-2">
          <Button size="xs" variant="outline" onClick={() => setLogsOpen(true)}>
            <T>Logs</T>
          </Button>
          {canAct ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    variant="ghost-muted"
                    size="icon-xs"
                    disabled={busy}
                    aria-label={gt("Manage {app}", { app: app.name })}
                  >
                    <EllipsisIcon />
                  </Button>
                }
              />
              <MenuPopup align="end">
                <MenuItem onClick={() => void run("redeploy")}>
                  <T>Redeploy</T>
                </MenuItem>
                {app.canRollback ? (
                  <MenuItem onClick={() => void run("rollback")}>
                    <T>Roll back</T>
                  </MenuItem>
                ) : null}
                <MenuItem onClick={() => void run(running ? "stop" : "start")}>
                  {running ? gt("Stop") : gt("Start")}
                </MenuItem>
                <MenuSeparator />
                <MenuItem variant="destructive" onClick={() => void run("remove")}>
                  <T>Remove</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
      }
    />
  );
}

function DockerLogsSheet({
  open,
  onClose,
  environmentId,
  name,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly name: string;
}) {
  return (
    <Sheet open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <SheetPopup side="right" className="w-[min(90vw,40rem)]">
        <SheetHeader>
          <SheetTitle>
            <T>
              Logs for <Var>{name}</Var>
            </T>
          </SheetTitle>
        </SheetHeader>
        {open ? <DockerLogLines environmentId={environmentId} name={name} /> : null}
      </SheetPopup>
    </Sheet>
  );
}

function DockerLogLines({
  environmentId,
  name,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
}) {
  const gt = useGT();
  const logs = useEnvironmentQuery(
    deployEnvironment.dockerLogs({ environmentId, input: { name } }),
  );
  const lines = logs.data?.lines ?? [];
  return (
    <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap px-4 pb-4 font-mono text-xs">
      {lines.length > 0
        ? lines.join("\n")
        : (logs.error ?? (logs.data ? gt("No log lines yet.") : gt("Loading…")))}
    </pre>
  );
}

const IMAGE_SOURCE = "image";

function DockerDeployDialog({
  environmentId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const deploy = useAtomCommand(deployEnvironment.dockerDeploy, { reportFailure: false });
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [name, setName] = useState("");
  // The image, or the project whose Dockerfile to build.
  const [source, setSource] = useState<string>(IMAGE_SOURCE);
  const [image, setImage] = useState("");
  const [port, setPort] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const project = projects.find((candidate) => candidate.id === source);
  const portNumber = Number.parseInt(port, 10);
  const ready =
    /^[a-z0-9][a-z0-9-]{0,47}$/.test(name) &&
    (source === IMAGE_SOURCE ? image.trim().length > 0 : project !== undefined) &&
    (port === "" || (portNumber >= 1 && portNumber <= 65_535));

  const submit = async () => {
    setBusy(true);
    setFailure(null);
    const input: DockerDeployInput = {
      name,
      source:
        project === undefined
          ? { _tag: "image", image: image.trim() }
          : { _tag: "project", projectId: project.id },
      ...(port === "" ? {} : { port: portNumber }),
    };
    const result = await deploy({ environmentId, input });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(failureText(result, gt("The request failed.")));
      return;
    }
    onClose();
  };

  return (
    <Dialog
      open
      disablePointerDismissal={busy}
      onOpenChange={(open) => (open || busy ? undefined : onClose())}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Deploy app</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            <label className="flex items-center justify-between gap-3 text-sm">
              <T>Name</T>
              <Input
                size="sm"
                className="w-56"
                value={name}
                spellCheck={false}
                placeholder="my-app"
                onChange={(event) => setName(event.target.value.toLowerCase())}
              />
            </label>
            <label className="flex items-center justify-between gap-3 text-sm">
              <T>Source</T>
              <Select
                value={source}
                onValueChange={(next) => {
                  if (typeof next === "string") setSource(next);
                }}
              >
                <SelectTrigger size="sm" className="w-56">
                  <SelectValue>
                    {project === undefined
                      ? gt("Image", { $context: "docker deploy source" })
                      : gt("{project} Dockerfile", { project: project.title })}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={IMAGE_SOURCE}>
                    {gt("Image", { $context: "docker deploy source" })}
                  </SelectItem>
                  {projects.map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.id}>
                      {gt("{project} Dockerfile", { project: candidate.title })}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
            {source === IMAGE_SOURCE ? (
              <label className="flex items-center justify-between gap-3 text-sm">
                <T>Image</T>
                <Input
                  size="sm"
                  className="w-56"
                  value={image}
                  spellCheck={false}
                  placeholder="nginx:1.27"
                  onChange={(event) => setImage(event.target.value)}
                />
              </label>
            ) : null}
            <label className="flex items-center justify-between gap-3 text-sm">
              <T>Port</T>
              <Input
                size="sm"
                className="w-56"
                inputMode="numeric"
                value={port}
                placeholder={gt("From the image")}
                onChange={(event) => setPort(event.target.value.replace(/\D/g, ""))}
              />
            </label>
            {failure ? (
              <p role="alert" className="text-sm text-destructive">
                {failure}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={busy || !ready} onClick={() => void submit()}>
            <RocketIcon />
            {busy ? gt("Deploying…") : gt("Deploy")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
