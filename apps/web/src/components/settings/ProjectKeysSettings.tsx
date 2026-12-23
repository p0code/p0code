import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  isProjectTestKey,
  type EnvironmentId,
  type ProjectId,
  type ProjectKeyInput,
} from "@t3tools/contracts";
import { useEnvironmentQuery } from "../../state/query";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SecretInput } from "./SecretInput";
import { SettingsSection, SettingsRow } from "./settingsLayout";

export function ProjectKeysSettings({
  projectId,
  environmentId,
}: {
  projectId: ProjectId;
  environmentId: EnvironmentId;
}) {
  const allowed = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.projectTestKeys === true,
  );
  if (!allowed || !supported) return null;
  return <ProjectKeysEditor environmentId={environmentId} projectId={projectId} />;
}
function ProjectKeysEditor({
  environmentId,
  projectId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.projectKeyNames({ environmentId, input: { projectId } }),
    useMessages(),
  );
  const names: ReadonlyArray<string> = query.data ?? [];
  const command = useAtomCommand(serverEnvironment.projectKeys, {
    reportFailure: false,
    reportDefect: false,
  });
  const [name, setName] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const change = async (input: ProjectKeyInput) => {
    setBusy(true);
    const result = await command({ environmentId, input });
    setBusy(false);
    setFailed(result._tag !== "Success");
    if (result._tag === "Success") {
      query.refresh();
      setName("");
      setSecret("");
    }
  };
  return (
    <SettingsSection
      title={gt`Test keys`}
      description={gt`Stored on this machine for new terminals and actions in this project. Trusted scripts can read and print them. Restart existing terminals after changes.`}
    >
      {names.map((key) => (
        <SettingsRow
          key={key}
          title={key}
          control={
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setName(key);
                  setSecret("");
                }}
              >{gt`Replace`}</Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void change({ projectId, action: "remove", name: key })}
              >{gt`Remove`}</Button>
            </div>
          }
        />
      ))}
      <div className="flex flex-wrap gap-2 p-3">
        <Input
          className="min-w-36 flex-1"
          aria-label={gt`Test key name`}
          placeholder={gt`Test key name`}
          value={name}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
        />
        <SecretInput
          className="min-w-32 flex-1"
          aria-label={gt`Test key value`}
          placeholder={gt`Secret value`}
          value={secret}
          disabled={busy}
          onChange={(e) => setSecret(e.target.value)}
        />
        <Button
          disabled={busy || query.data === null || !isProjectTestKey(name) || !secret.trim()}
          onClick={() =>
            void change({
              projectId,
              action: names.includes(name) ? "replace" : "add",
              name,
              secret: secret.trim(),
            })
          }
        >
          {names.includes(name) ? gt`Replace` : gt`Add key`}
        </Button>
        {name && !isProjectTestKey(name) ? (
          <p className="basis-full text-xs text-muted-foreground">{gt`Use an uppercase name like STRIPE_TEST_KEY or TEST_API_TOKEN.`}</p>
        ) : null}
        {failed || query.error !== null ? (
          <p
            role="alert"
            className="basis-full text-xs text-destructive"
          >{gt`Could not access project test keys. Try again.`}</p>
        ) : null}
      </div>
    </SettingsSection>
  );
}
