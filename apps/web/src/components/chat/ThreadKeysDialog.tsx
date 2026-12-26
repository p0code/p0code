import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isThreadKeyName,
  SecretRequestError,
  type ScopedThreadRef,
  type ThreadKeyInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { useEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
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
} from "../ui/dialog";
import { Input } from "../ui/input";
import { closeThreadKeysDialog, threadKeysDialogAtom } from "./threadKeysDialogState";

const isSecretRequestError = Schema.is(SecretRequestError);

export function ThreadKeysDialogHost() {
  const target = useAtomValue(threadKeysDialogAtom);
  const granted = useEnvironmentScope(
    target?.threadRef.environmentId ?? null,
    AuthProvidersManageScope,
  );
  if (!target || !granted) return null;
  return <ThreadKeysDialog key={scopedThreadKey(target.threadRef)} {...target} />;
}

function ThreadKeysDialog({ threadRef, title }: { threadRef: ScopedThreadRef; title: string }) {
  const gt = useGT();
  const { threadId, environmentId } = threadRef;
  const host = useEnvironment(environmentId)?.label ?? environmentId;
  const command = useAtomCommand(serverEnvironment.threadKeys, {
    reportFailure: false,
    reportDefect: false,
  });
  const query = useEnvironmentQuery(
    serverEnvironment.threadKeyNames({ environmentId, input: { threadId } }),
  );
  const keys = query.isSuccess ? query.data : null;
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [editing, setEditing] = useState<"add" | "replace" | "remove" | null>(null);
  const [name, setName] = useState("");
  const [allowFile, setAllowFile] = useState(false);
  const secretInput = useRef<HTMLInputElement>(null);

  // Never display the underlying transport error or log the submitted value.
  const errorMessage = (failure: unknown) => {
    if (isSecretRequestError(failure)) {
      if (failure.reason === "keychain_required")
        return gt`Enable OS keychain storage on the thread’s machine to use thread keys.`;
      if (failure.reason === "key_exists")
        return gt`This name is already saved. Choose Replace to change it.`;
    }
    return gt`Could not access thread keys. Check your permissions and server version, then try again.`;
  };
  const error = writeError ?? (query.error ? errorMessage(query.failure) : null);

  const change = async (input: ThreadKeyInput) => {
    setBusy(true);
    setWriteError(null);
    const result = await command({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") {
      setEditing(null);
      query.refresh();
      return;
    }
    setWriteError(errorMessage(squashAtomCommandFailure(result)));
  };

  const edit = (action: typeof editing, key = "") => {
    setWriteError(null);
    setName(key);
    setAllowFile(false);
    setEditing(action);
  };
  const duplicate = editing === "add" && keys?.some((key) => key.name === name);
  const invalid = !isThreadKeyName(name) || duplicate || !keys;
  const submit = () => {
    if (!editing || busy || invalid) return;
    if (editing === "remove") {
      void change({ threadId, action: "remove", name });
      return;
    }
    // The secret exists only in the masked input and in the in-flight request.
    const field = secretInput.current;
    if (!field || !field.value) return;
    if (field.value.length > 4096) {
      setWriteError(gt`Use a secret of up to 4,096 characters.`);
      return;
    }
    const secret = field.value;
    field.value = "";
    void change({ threadId, action: editing, name, secret, allowFile });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeThreadKeysDialog();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <form
          autoComplete="off"
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Thread keys</T>
            </DialogTitle>
            <div className="line-clamp-2 break-words text-sm font-medium">
              {title} · {host}
            </div>
            <DialogDescription>
              <T>
                This thread can reuse each key until you remove it. The host stores keys in its OS
                keychain, separately for each profile.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3 text-sm">
              {!editing && keys && (
                <p className="text-xs text-muted-foreground">
                  <T>
                    In a local thread with Full access and Default mode, ask the agent to use{" "}
                    <code>request_secret</code> with <code>savedKey</code> set to the key name.
                  </T>
                </p>
              )}
              {editing === "remove" ? (
                <p className="break-all">{gt`Remove ${name} from this thread? This does not revoke the key at its provider.`}</p>
              ) : editing ? (
                <>
                  <label className="grid gap-1">
                    <T>Key name</T>
                    <Input
                      font="mono"
                      placeholder={gt`OPENAI_API_KEY`}
                      value={name}
                      spellCheck={false}
                      autoCapitalize="characters"
                      readOnly={editing === "replace"}
                      disabled={busy}
                      onChange={(event) => setName(event.currentTarget.value)}
                    />
                  </label>
                  {name && invalid ? (
                    <p role="alert" className="text-xs text-destructive">
                      {duplicate
                        ? gt`This name is already saved. Choose Replace to change it.`
                        : gt`Start with an uppercase letter. Use up to 64 uppercase letters, digits or underscores.`}
                    </p>
                  ) : null}
                  <label className="grid gap-1">
                    <T>Secret value</T>
                    <Input
                      nativeInput
                      type="password"
                      ref={secretInput}
                      required
                      autoComplete="new-password"
                      data-1p-ignore
                      data-lpignore="true"
                      data-bwignore="true"
                      disabled={busy}
                    />
                  </label>
                  <label className="flex items-center gap-2">
                    <Checkbox checked={allowFile} onCheckedChange={setAllowFile} disabled={busy} />
                    <T>Allow temporary file access</T>
                  </label>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      When enabled, commands can read the key from a temporary plaintext file and
                      could print or copy it.
                    </T>
                  </p>
                </>
              ) : keys ? (
                keys.length ? (
                  keys.map((key) => (
                    <div key={key.name} className="flex flex-wrap items-center gap-2">
                      <div className="min-w-24 flex-1">
                        <div className="break-all font-mono text-xs">{key.name}</div>
                        {key.allowFile && (
                          <span className="text-xs text-muted-foreground">
                            <T>File access allowed</T>
                          </span>
                        )}
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => edit("replace", key.name)}
                      >
                        <T>Replace</T>
                      </Button>
                      <Button
                        type="button"
                        variant="ghost-destructive"
                        size="sm"
                        onClick={() => edit("remove", key.name)}
                      >
                        <T>Remove</T>
                      </Button>
                    </div>
                  ))
                ) : (
                  <p className="text-muted-foreground">
                    <T>No keys saved for this thread.</T>
                  </p>
                )
              ) : !error ? (
                <p role="status">
                  <T>Loading…</T>
                </p>
              ) : null}
              {error && (
                <p className="text-sm text-destructive" role="alert">
                  {error}
                </p>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            {editing ? (
              <>
                <Button type="button" variant="outline" disabled={busy} onClick={() => edit(null)}>
                  <T>Cancel</T>
                </Button>
                <Button
                  type="submit"
                  disabled={busy || invalid}
                  variant={editing === "remove" ? "destructive" : "default"}
                >
                  {editing === "remove"
                    ? gt`Remove key`
                    : editing === "replace"
                      ? gt`Replace key`
                      : gt`Add key`}
                </Button>
              </>
            ) : (
              <>
                <Button type="button" variant="outline" onClick={closeThreadKeysDialog}>
                  <T>Done</T>
                </Button>
                {keys ? (
                  <Button type="button" onClick={() => edit("add")}>
                    <T>Add key</T>
                  </Button>
                ) : error ? (
                  <Button type="button" onClick={query.refresh}>
                    <T>Retry</T>
                  </Button>
                ) : null}
              </>
            )}
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
