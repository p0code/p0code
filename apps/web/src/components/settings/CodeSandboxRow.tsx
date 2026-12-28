import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  SandboxCodeInput,
  SandboxCodeOptions,
  SandboxCodeProvider,
  SandboxCodeResult,
} from "@t3tools/contracts";
import { APP_REPOSITORY_URL } from "@t3tools/shared/appRepository";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { SettingsRow } from "./settingsLayout";

const languages = { javascript: "JavaScript", python: "Python", shell: "Shell" } as const;
const examples = {
  javascript: "console.log(6 * 7)",
  python: "print(6 * 7)",
  shell: "echo $((6 * 7))",
} as const;

export function CodeSandboxRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const allowed = useAtomValue(serverEnvironment.runSandboxCode.permissionAtom(environmentId));
  if (!allowed) return null;
  return (
    <SettingsRow
      title={gt`Code sandbox`}
      description={gt`Run a snippet in a local container, on your organization’s server or on Boat. This leaves your agent settings unchanged.`}
      control={
        <Dialog>
          <DialogTrigger render={<Button size="xs" variant="outline" />}>
            <T>Run code</T>
          </DialogTrigger>
          <DialogPopup className="max-w-xl">
            <SandboxDialog environmentId={environmentId} />
          </DialogPopup>
        </Dialog>
      }
    />
  );
}

function SandboxDialog({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { data, error } = useEnvironmentQuery(
    serverEnvironment.sandboxOptions({ environmentId, input: {} }),
  );
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Code sandbox</T>
        </DialogTitle>
        <DialogDescription>
          <T>Only the code you enter is sent. Keep secrets out of your snippet.</T>
        </DialogDescription>
      </DialogHeader>
      {error || !data ? (
        <DialogPanel>
          <p role="status">{error ?? gt`Loading…`}</p>
        </DialogPanel>
      ) : (
        <SandboxEditor environmentId={environmentId} options={data} />
      )}
    </>
  );
}

function SandboxEditor({
  environmentId,
  options,
}: {
  readonly environmentId: EnvironmentId;
  readonly options: SandboxCodeOptions;
}) {
  const gt = useGT();
  const run = useAtomCommand(serverEnvironment.runSandboxCode, { reportFailure: false });
  const [provider, setProvider] = useState<SandboxCodeProvider>(options.defaultProvider);
  const [language, setLanguage] = useState<SandboxCodeInput["language"]>("javascript");
  const [code, setCode] = useState("");
  const [approved, setApproved] = useState(false);
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState<SandboxCodeResult | string | null>(null);
  const providers = { local: gt`Local container`, organization: gt`Organization`, boat: "Boat" };
  const paid = provider === "boat";
  const configured = paid
    ? options.boatConfigured
    : provider === "organization"
      ? options.organizationConfigured
      : true;
  const allowed =
    configured && (!options.organizationOnly || provider === "organization") && (!paid || approved);
  const clear = () => {
    setApproved(false);
    setOutput(null);
  };
  const submit = async () => {
    if (!allowed || running || !code.trim()) return;
    setRunning(true);
    clear();
    const result = await run({
      environmentId,
      input: { provider, language, code, ...(paid ? { allowPaid: true } : {}) },
    });
    setRunning(false);
    if (result._tag === "Success") setOutput(result.value);
    else {
      const failure = squashAtomCommandFailure(result);
      setOutput(failure instanceof Error ? failure.message : gt`Run failed`);
    }
  };
  return (
    <>
      <DialogPanel>
        <div className="grid gap-2 sm:grid-cols-2">
          <Select<SandboxCodeProvider>
            value={provider}
            disabled={running || options.organizationOnly}
            onValueChange={(value) => {
              if (value) {
                setProvider(value);
                clear();
              }
            }}
          >
            <SelectTrigger aria-label={gt`Sandbox provider`}>
              <SelectValue>{providers[provider]}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {(["local", "organization", "boat"] as const).map((id) => (
                <SelectItem key={id} value={id}>
                  {providers[id]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Select<SandboxCodeInput["language"]>
            value={language}
            disabled={running}
            onValueChange={(value) => {
              if (value) {
                setLanguage(value);
                clear();
              }
            }}
          >
            <SelectTrigger aria-label={gt`Language`}>
              <SelectValue>{languages[language]}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {(["javascript", "python", "shell"] as const).map((id) => (
                <SelectItem key={id} value={id}>
                  {languages[id]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <p className="text-xs text-muted-foreground">
          {!configured
            ? gt`This provider needs setup on the selected machine.`
            : paid
              ? gt`Boat uses an existing VM. Files can persist and network access may be enabled.`
              : provider === "organization"
                ? gt`Runs in a temporary container on your organization’s Docker host.`
                : gt`Runs on this environment in a temporary container without network access.`}{" "}
          <a
            className="underline"
            href={APP_REPOSITORY_URL + "/blob/main/docs/user/sandboxes.md#run-a-snippet"}
            target="_blank"
            rel="noreferrer"
          >
            <T>Setup guide</T>
          </a>
        </p>
        <Textarea
          aria-label={gt`Code`}
          rows={6}
          maxLength={8000}
          spellCheck={false}
          value={code}
          placeholder={examples[language]}
          disabled={running}
          onChange={(e) => {
            setCode(e.target.value);
            clear();
          }}
        />
        {paid && configured ? (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={approved} onCheckedChange={setApproved} disabled={running} />
            <T>I approve Boat charges for this run.</T>
          </label>
        ) : null}
        {typeof output === "string" ? (
          <p role="alert" className="wrap-anywhere text-sm text-destructive">
            {output}
          </p>
        ) : output ? (
          <div role="status" className="space-y-1 text-xs">
            <div>
              {gt`Exit code ${{ code: output.exitCode }}`}
              {output.truncated ? (
                <>
                  {" "}
                  · <T>Output truncated</T>
                </>
              ) : null}
            </div>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg bg-muted p-3">
              {output.stdout}
              {output.stderr ? (
                <span className="block text-destructive">{output.stderr}</span>
              ) : null}
            </pre>
          </div>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button disabled={!allowed || !code.trim() || running} onClick={() => void submit()}>
          {running ? gt`Running…` : gt`Run`}
        </Button>
      </DialogFooter>
    </>
  );
}
