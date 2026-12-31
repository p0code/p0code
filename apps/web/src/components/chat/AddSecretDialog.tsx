import {
  composerSecretValue,
  configuredSecretSources,
  detectPastedSecret,
  pastedSecretNameProblem,
  secretRequestPrivacyNote,
  secretRequestReference,
  pastedSecretReference,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type SecretProviderId,
  type ThreadId,
  type ServerSettings,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { useId, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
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
import { InputGroup, InputGroupAddon } from "../ui/input-group";
import { Label } from "../ui/label";
import { SecretInput } from "../settings/SecretInput";
import { useAtomCommand } from "../../state/use-atom-command";
import { SecretSourceSelect, withSecretSourceKinds } from "../settings/SecretSourceInput";

const EXAMPLE_KEY_NAME = "API_KEY";
const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const EMPTY_SECRET_PROVIDERS: ServerSettings["secretProviders"] = {};

function usePastedSecretSources(environmentId: EnvironmentId) {
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const supportsReferences = useAtomValue(
    configAtom,
    (config) =>
      hasFeatureFlag(config, "secretProviders") && config?.pastedSecretReferences === true,
  );
  const secretProviders = useAtomValue(
    configAtom,
    (config) => config?.settings.secretProviders ?? EMPTY_SECRET_PROVIDERS,
  );
  const messages = useMessages();
  // The server reads a reference only for this scope; without it the dialog is typed.
  const canUseReferences = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  return canUseReferences && supportsReferences
    ? withSecretSourceKinds(configuredSecretSources(secretProviders, messages), secretProviders)
    : NO_SOURCES;
}

/** Adds a key to the message on purpose, typed or read from a secret provider. */
export function AddSecretDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly takenNames: readonly string[];
  readonly threadId: ThreadId;
  readonly onAdd: (reference: string) => boolean;
  readonly close: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const sources = usePastedSecretSources(props.environmentId);
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const source = sources.find((candidate) => candidate.id === sourceId) ?? null;
  const [revealed, setRevealed] = useState(false);
  const [value, setValue] = useState("");
  const [reference, setReference] = useState("");
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [rawName, setName] = useState("");
  const name = rawName.trim();
  const [nameEdited, setNameEdited] = useState(false);
  const valueLabel = gt({ context: "noun, the secret's value" })`Value`;
  const trimmedValue = value.trim();
  const problem = name === "" ? null : pastedSecretNameProblem(name, props.takenNames);
  const canAdd =
    (source === null ? trimmedValue !== "" : reference.trim() !== "") &&
    name !== "" &&
    problem === null;
  const command = useAtomCommand(serverEnvironment.storePastedSecret, {
    reportFailure: false,
    reportDefect: false,
  });
  const [saving, setSaving] = useState(false);
  const submit = async () => {
    if (!canAdd || saving) return;
    const parsed = source ? secretRequestReference(source, reference) : undefined;
    if (source && !parsed) {
      setReferenceError(source.invalidReferenceMessage);
      return;
    }
    setSaving(true);
    setReferenceError(null);
    const threadId = props.threadId;
    const result = await command({
      environmentId: props.environmentId,
      input: parsed
        ? { threadId, reference: parsed }
        : { threadId, value: composerSecretValue(value) },
    });
    setSaving(false);
    if (result._tag === "Success" && props.onAdd(pastedSecretReference(name, result.value.file)))
      props.close();
    else setReferenceError(gt`Could not save the secret. Try again.`);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !saving && props.close()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Add a secret</T>
          </DialogTitle>
          <DialogDescription>
            {secretRequestPrivacyNote({ delivery: "file" }, messages)}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <fieldset disabled={saving} className="grid gap-3 min-w-0">
              {" "}
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-value`}>
                  <T>Value</T>
                </Label>
                <div className="flex min-w-0 items-center gap-1.5">
                  {sources.length > 0 ? (
                    <SecretSourceSelect
                      value={source?.id ?? null}
                      sources={sources}
                      label={valueLabel}
                      onValueChange={(next) => {
                        setSourceId(next);
                        setRevealed(false);
                        setReferenceError(null);
                      }}
                    />
                  ) : null}
                  <div className="min-w-0 flex-1">
                    {source === null ? (
                      <InputGroup>
                        <SecretInput
                          unstyled
                          revealed={revealed}
                          id={`${formId}-value`}
                          autoFocus
                          placeholder={gt`Paste the secret`}
                          maxLength={4096}
                          value={value}
                          onChange={(event) => {
                            const next = event.currentTarget.value;
                            setValue(next);
                            if (!nameEdited) setName(detectPastedSecret(next)?.name ?? "");
                          }}
                        />
                        <InputGroupAddon align="inline-end">
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label={gt`Show ${{ label: valueLabel }}`}
                            aria-pressed={revealed}
                            // Keep focus, and the caret, in the input.
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => setRevealed((current) => !current)}
                          >
                            {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
                          </Button>
                        </InputGroupAddon>
                      </InputGroup>
                    ) : (
                      <Input
                        key={source.id}
                        id={`${formId}-value`}
                        autoFocus
                        font="mono"
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        placeholder={source.referencePlaceholder}
                        value={reference}
                        aria-invalid={referenceError !== null || undefined}
                        onChange={(event) => {
                          setReference(event.currentTarget.value);
                          setReferenceError(null);
                        }}
                      />
                    )}
                  </div>
                </div>
                {referenceError !== null ? (
                  <p role="alert" className="text-sm text-destructive">
                    {referenceError}
                  </p>
                ) : null}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-name`}>
                  <T>Name</T>
                </Label>
                <Input
                  id={`${formId}-name`}
                  font="mono"
                  placeholder={EXAMPLE_KEY_NAME}
                  autoComplete="off"
                  spellCheck={false}
                  value={rawName}
                  onChange={(event) => {
                    setName(event.currentTarget.value);
                    setNameEdited(true);
                  }}
                />
                {problem === "taken" ? (
                  <p className="text-sm text-warning-foreground">
                    <T>This message already has a key with that name.</T>
                  </p>
                ) : problem === "invalid" ? (
                  <p className="text-sm text-muted-foreground">
                    <T>
                      Use letters, digits and underscores, starting with a letter or underscore.
                    </T>
                  </p>
                ) : null}
              </div>
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={saving} onClick={props.close}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canAdd || saving}>
            <T>Add to message</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
