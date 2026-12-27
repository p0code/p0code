import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  isThreadKeyName,
  SecretRequestError,
  type EnvironmentId,
  type LocalSecretInput,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { KeyRoundIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const isSecretRequestError = Schema.is(SecretRequestError);

type Edit = { action: "add" } | { action: "replace" | "remove"; name: string };

export function LocalSecrets({
  environmentId,
  label,
  readOnly,
}: {
  environmentId: EnvironmentId;
  label: string;
  readOnly: boolean;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const allowed = useAtomValue(serverEnvironment.localSecrets.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    allowed
      ? serverEnvironment.localSecretNames({ environmentId, input: { environmentId } })
      : null,
  );
  const [edit, setEdit] = useState<Edit | null>(null);
  const editable = allowed && !readOnly && query.isSuccess;
  return (
    <SettingsSection
      {...setting("local-secrets")}
      description={gt`Stored only in the OS keychain on ${{ label }}. Pick Local secret as the source of a provider variable to use one.`}
      headerAction={
        editable ? (
          <Button size="xs" variant="outline" onClick={() => setEdit({ action: "add" })}>
            <PlusIcon className="size-3" aria-hidden />
            <T>Add secret</T>
          </Button>
        ) : null
      }
    >
      {!allowed ? (
        <SettingsRow title={gt`Managing local secrets requires permission to manage providers.`} />
      ) : query.error ? (
        <SettingsRow
          title={gt`Could not open the OS keychain on ${{ label }}.`}
          description={gt`Check that the keychain is available and unlocked on this machine.`}
          control={
            <Button size="xs" variant="outline" onClick={query.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      ) : !query.data ? (
        <SettingsRow title={gt`Loading…`} />
      ) : query.data.length === 0 ? (
        <SettingsRow title={gt`No local secrets saved.`} />
      ) : (
        query.data.map((name) => (
          <SettingsRow
            key={name}
            title={
              <span className="flex items-center gap-2 font-mono text-xs break-all">
                <KeyRoundIcon aria-hidden className="size-4 shrink-0" />
                {name}
              </span>
            }
            control={
              editable ? (
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => setEdit({ action: "replace", name })}
                  >
                    <T>Replace</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost-destructive"
                    onClick={() => setEdit({ action: "remove", name })}
                  >
                    <T>Remove</T>
                  </Button>
                </div>
              ) : null
            }
          />
        ))
      )}
      {editable && edit && query.data ? (
        <LocalSecretDialog
          key={environmentId}
          edit={edit}
          label={label}
          environmentId={environmentId}
          names={query.data}
          close={() => setEdit(null)}
          refresh={query.refresh}
        />
      ) : null}
    </SettingsSection>
  );
}

function LocalSecretDialog({
  edit,
  label,
  environmentId,
  names,
  close,
  refresh,
}: {
  edit: Edit;
  label: string;
  environmentId: EnvironmentId;
  names: ReadonlyArray<string>;
  close: () => void;
  refresh: () => void;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(edit.action === "add" ? "" : edit.name);
  const secret = useRef<HTMLInputElement>(null);
  const change = useAtomCommand(serverEnvironment.localSecrets, {
    reportFailure: false,
    reportDefect: false,
  });
  const duplicate = edit.action === "add" && names.includes(name);
  const valid = !duplicate && isThreadKeyName(name);
  const removing = edit.action === "remove";

  const submit = async () => {
    if (!valid || busy) return;
    let input: LocalSecretInput;
    if (edit.action === "remove") {
      input = { environmentId, action: "remove", name };
    } else {
      const field = secret.current;
      if (!field?.value.trim()) {
        setError(gt`Enter a secret value.`);
        return;
      }
      if (field.value.length > 4096) {
        setError(gt`Use a secret of up to 4,096 characters.`);
        return;
      }
      input = { environmentId, action: edit.action, name, secret: Redacted.make(field.value) };
      field.value = "";
    }
    setBusy(true);
    setError(null);
    const result = await change({ environmentId, input }).finally(() => {
      if ("secret" in input) Redacted.wipeUnsafe(input.secret);
    });
    setBusy(false);
    if (result._tag === "Success") {
      close();
      refresh();
      return;
    }
    const failure = squashAtomCommandFailure(result);
    const reason = isSecretRequestError(failure) ? failure.reason : undefined;
    setError(
      reason === "local_secret_in_use"
        ? gt`Remove references to this secret in Settings first.`
        : reason === "key_exists"
          ? gt`This name is already saved. Choose Replace to change it.`
          : gt`Could not change this secret. Check your permissions and the keychain on ${{ label }}.`,
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {edit.action === "add"
              ? gt`Add local secret`
              : removing
                ? gt`Remove ${{ name }}?`
                : gt`Replace ${{ name }}`}
          </DialogTitle>
          <DialogDescription>
            {removing ? (
              <T>
                Remove this secret from <Var>{label}</Var>. Running processes may still have the old
                value.
              </T>
            ) : (
              <T>
                Save only on <Var>{label}</Var>. A provider you assign this to can read and use the
                value.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="local-secret-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {edit.action === "add" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="local-secret-name">
                  <T>Key name</T>
                </Label>
                <Input
                  id="local-secret-name"
                  autoComplete="off"
                  placeholder={gt`OPENAI_API_KEY`}
                  spellCheck={false}
                  disabled={busy}
                  required
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  aria-describedby="local-secret-name-hint"
                  aria-invalid={!!name && !valid}
                />
                <p id="local-secret-name-hint" className="text-xs text-muted-foreground">
                  {duplicate
                    ? gt`This name is already saved. Choose Replace to change it.`
                    : gt`Start with an uppercase letter. Use up to 64 uppercase letters, digits or underscores.`}
                </p>
              </div>
            ) : null}
            {!removing ? (
              <div className="grid gap-1.5">
                <Label htmlFor="local-secret-value">
                  <T>Secret value</T>
                </Label>
                <Input
                  nativeInput
                  id="local-secret-value"
                  type="password"
                  ref={secret}
                  required
                  autoComplete="new-password"
                  data-1p-ignore
                  data-lpignore="true"
                  data-bwignore="true"
                  disabled={busy}
                />
              </div>
            ) : null}
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={busy}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="local-secret-form"
            variant={removing ? "destructive" : "default"}
            disabled={!valid || busy}
          >
            {removing ? gt`Remove` : gt`Save`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
