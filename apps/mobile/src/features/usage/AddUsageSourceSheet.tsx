import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  configuredSecretSources,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import {
  type EnvironmentId,
  type SecretProviderId,
  type ServerSettings,
  type UsageLimitSourceConfig,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { parseUrl } from "@t3tools/shared/url";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { Sheet } from "../../components/ui/Sheet";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "../settings/settings-environment-filter";

type UsageSourceKind = UsageLimitSourceConfig["kind"];

const URL_EXAMPLE = "https://hub.example.ts.net:8318";

/** The ID to save a source under: that of the same one, or one no other source uses. */
function usageSourceId(
  url: string,
  sources: ServerSettings["usageLimitSources"],
  kind: UsageSourceKind,
): UsageLimitSourceId {
  const saved = Object.entries(sources).find(
    ([, source]) => source.kind === kind && source.url === url,
  );
  if (saved) return UsageLimitSourceId.make(saved[0]);
  const slug = (parseUrl(url)?.host ?? url)
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // Settings merge by ID, so adding a different hub must not replace an existing entry.
  const base = `${kind}-${slug || "source"}`;
  let id = base;
  for (let suffix = 2; id in sources; suffix += 1) id = `${base}-${suffix}`;
  return UsageLimitSourceId.make(id);
}

function isEndpointUrl(url: string) {
  const endpoint = parseUrl(url);
  return (
    endpoint !== null &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password
  );
}

/** Adds a hub or an HTTP endpoint to one environment. */
export function AddUsageSourceSheet(props: {
  readonly environments: ReadonlyArray<SettingsTarget>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments } = props;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "add usage source",
    // A failure's cause can hold the key, so it's shown and not logged.
    reportFailure: false,
    reportDefect: false,
  });
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(
    environments[0]?.environmentId ?? null,
  );
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const [kind, setKind] = useState<UsageSourceKind>("cliproxy");
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const [key, setKey] = useState("");
  const [reference, setReference] = useState("");
  const [secretSourceId, setSecretSourceId] = useState<SecretProviderId | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Submit then a tap can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);

  const http = kind === "http";
  const config = environment?.serverConfig;
  const secretSources =
    config !== undefined &&
    hasFeatureFlag(config, "secretProviders") &&
    config.secretReferences === true
      ? configuredSecretSources(config.settings.secretProviders, m)
      : [];
  const secretSource = secretSources.find((entry) => entry.id === secretSourceId) ?? null;
  const address = url.trim();
  const urlProblem =
    address === ""
      ? gt`Enter the address.`
      : http && !isEndpointUrl(address)
        ? gt`Enter an http:// or https:// URL without a user name or password.`
        : null;
  const keyLabel = http ? gt`Bearer token (optional)` : gt`Management key`;
  const urlLabel = http ? gt`Endpoint URL` : gt`Hub URL`;

  const managementKeyFrom = (typed: string) =>
    secretSource === null ? typed.trim() : secretRequestReference(secretSource, reference);
  const keyProblemFor = (typed: string) => {
    const managementKey = managementKeyFrom(typed);
    if (managementKey === undefined) return secretSource?.invalidReferenceMessage ?? null;
    return managementKey === "" && !http ? gt`Enter the management key.` : null;
  };
  const keyProblem = keyProblemFor(key);

  const save = async (typed: string) => {
    if (inFlight.current || environment === undefined) return;
    setAttempted(true);
    const managementKey = managementKeyFrom(typed);
    if (urlProblem !== null || managementKey === undefined || keyProblemFor(typed) !== null) return;
    // Read now, so a source added elsewhere since the last render keeps its entry.
    const current = appAtomRegistry.get(
      serverEnvironment.configValueAtom(environment.environmentId),
    )?.settings.usageLimitSources;
    if (current === undefined) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    // iOS offers to save a masked field that leaves the screen with text in it as a password.
    setKey("");
    const sourceId = usageSourceId(address, current, kind);
    const result = await updateSettings({
      environmentId: environment.environmentId,
      input: {
        patch: {
          usageLimitSources: {
            [sourceId]: {
              kind,
              ...(label.trim() ? { label: label.trim() } : {}),
              url: address,
              managementKey,
              enabled: true,
            },
          },
        },
      },
    }).finally(() => {
      inFlight.current = false;
      setSaving(false);
    });
    if (result._tag === "Success") {
      props.onClose();
      return;
    }
    setKey(typed);
    if (isAtomCommandInterrupted(result)) return;
    setError(
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Could not save settings`,
    );
  };

  return (
    <Sheet title={gt`Add usage source`} onClose={props.onClose} dismissDisabled={saving}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-5 px-5 pt-2 pb-8"
      >
        {environments.length > 1 ? (
          <ListSection title={gt`Environment`}>
            {environments.map((entry, index) => (
              <ListChoiceRow
                key={entry.environmentId}
                label={entry.label}
                selected={entry.environmentId === environmentId}
                separated={index > 0}
                disabled={saving}
                onPress={() => {
                  if (entry.environmentId === environmentId) return;
                  setEnvironmentId(entry.environmentId);
                  // A reference names a secret of one environment.
                  setSecretSourceId(null);
                  setReference("");
                }}
              />
            ))}
          </ListSection>
        ) : null}
        <ListSection
          title={gt`Type`}
          footer={
            http
              ? gt`Reads an endpoint the environment can reach.`
              : gt`Shows every account the hub pools.`
          }
        >
          <ListChoiceRow
            label={gt`CLIProxyAPI hub`}
            selected={!http}
            disabled={saving}
            onPress={() => setKind("cliproxy")}
          />
          <ListChoiceRow
            label={gt`HTTP quota source`}
            selected={http}
            separated
            disabled={saving}
            onPress={() => setKind("http")}
          />
        </ListSection>
        <Field label={urlLabel} problem={attempted ? urlProblem : null}>
          <TextInput
            accessibilityLabel={urlLabel}
            placeholder={URL_EXAMPLE}
            value={url}
            onChangeText={setUrl}
            editable={!saving}
            keyboardType="url"
            autoCorrect={false}
            autoCapitalize="none"
            autoComplete="off"
            textContentType="none"
            importantForAutofill="no"
            spellCheck={false}
            returnKeyType="done"
          />
        </Field>
        <Field
          label={keyLabel}
          problem={attempted && !saving ? keyProblem : null}
          note={gt`Stored on the environment and never returned to the app.`}
        >
          {secretSources.length > 0 ? (
            <View className="flex-row flex-wrap gap-2">
              <Chip
                label={gt({ context: "noun, enter the secret value directly" })`Value`}
                size="small"
                selected={secretSource === null}
                disabled={saving}
                onPress={() => setSecretSourceId(null)}
              />
              {secretSources.map((candidate) => (
                <Chip
                  key={candidate.id}
                  label={candidate.label}
                  size="small"
                  selected={candidate.id === secretSource?.id}
                  disabled={saving}
                  onPress={() => {
                    if (candidate.id === secretSource?.id) return;
                    setSecretSourceId(candidate.id);
                    setReference("");
                  }}
                />
              ))}
            </View>
          ) : null}
          {secretSource === null ? (
            <SecretTextInput
              accessibilityLabel={keyLabel}
              placeholder=""
              value={key}
              onChangeText={setKey}
              editable={!saving}
              onSubmitEditing={(typed) => void save(typed)}
            />
          ) : (
            <TextInput
              key={secretSource.id}
              accessibilityLabel={gt`Reference in ${{ source: secretSource.label }}`}
              placeholder={secretSource.referencePlaceholder}
              value={reference}
              onChangeText={setReference}
              editable={!saving}
              autoCorrect={false}
              autoCapitalize="none"
              autoComplete="off"
              textContentType="none"
              importantForAutofill="no"
              spellCheck={false}
              returnKeyType="done"
              onSubmitEditing={() => void save(key)}
            />
          )}
        </Field>
        <Field label={gt`Label (optional)`} problem={null}>
          <TextInput
            accessibilityLabel={gt`Label (optional)`}
            value={label}
            onChangeText={setLabel}
            editable={!saving}
            returnKeyType="done"
            onSubmitEditing={() => void save(key)}
          />
        </Field>
        {error !== null ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="text-sm text-danger-foreground"
          >
            {error}
          </Text>
        ) : null}
        <Button
          label={gt`Add usage source`}
          tone="primary"
          fullWidth
          loading={saving}
          disabled={environment === undefined}
          onPress={() => void save(key)}
        />
      </ScrollView>
    </Sheet>
  );
}

function Field(props: {
  readonly label: string;
  readonly problem: string | null;
  readonly note?: string;
  readonly children: ReactNode;
}) {
  const below = props.problem ?? props.note;
  return (
    <View className="gap-1.5">
      <Text className="font-t3-medium text-sm text-foreground-muted">{props.label}</Text>
      {props.children}
      {below === undefined ? null : (
        <Text
          accessibilityLiveRegion="polite"
          className={
            props.problem === null
              ? "text-sm text-foreground-muted"
              : "text-sm text-danger-foreground"
          }
        >
          {below}
        </Text>
      )}
    </View>
  );
}
