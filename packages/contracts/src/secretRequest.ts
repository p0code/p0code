import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonBlankString,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { SecretProviderId, SecretReference } from "./secretReference.ts";

/** A key pasted into the composer, kept out of chat in an owner-only file like a `file` answer. */
export const SecretStorePastedInput = Schema.Union([
  Schema.Struct({
    threadId: ThreadId,
    value: NonBlankString.check(Schema.isMaxLength(4096)),
  }),
  /** Read once through a configured secret provider; only servers advertising `pastedSecretReferences` accept it. */
  Schema.Struct({ threadId: ThreadId, reference: SecretReference }),
]);
export type SecretStorePastedInput = typeof SecretStorePastedInput.Type;

export const SecretStorePastedResult = Schema.Struct({ file: Schema.String });
export type SecretStorePastedResult = typeof SecretStorePastedResult.Type;

/** The http(s) page a secret card may open, or null for anything else. */
export function secretRequestPageUrl(value: string): URL | null {
  // React Native's URL has no `canParse`.
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.host !== "" ? url : null;
  } catch {
    return null;
  }
}

// Restrict persistent injection to explicit test credentials, never PATH, shell hooks or runtime options.
export const isProjectTestKey = (name: string) =>
  name.length <= 80 &&
  /^(?:[A-Z][A-Z0-9]*_)*TEST_(?:[A-Z0-9]+_)*(?:KEY|SECRET|TOKEN|PASSWORD)$/.test(name);
export const isThreadKeyName = (name: string) => /^[A-Z][A-Z0-9_]{0,63}$/.test(name);
const ThreadKeyName = Schema.String.check(
  Schema.makeFilter(isThreadKeyName, { expected: "an uppercase key name" }),
);
export const LOCAL_SECRET_PROVIDER = SecretProviderId.make("p0code_local_v1");
export function localSecretReference(environmentId: EnvironmentId, name: string): SecretReference {
  return { provider: LOCAL_SECRET_PROVIDER, reference: `${environmentId}/${name}` };
}

export const LocalSecretInput = Schema.Union([
  Schema.Struct({ environmentId: EnvironmentId, action: Schema.Literal("list") }),
  Schema.Struct({
    environmentId: EnvironmentId,
    action: Schema.Literal("remove"),
    name: ThreadKeyName,
  }),
  Schema.Struct({
    environmentId: EnvironmentId,
    action: Schema.Literals(["add", "replace"]),
    name: ThreadKeyName,
    secret: Schema.RedactedFromValue(NonBlankString.check(Schema.isMaxLength(4096))),
  }),
]);
export type LocalSecretInput = typeof LocalSecretInput.Type;
export const ThreadKeyInfo = Schema.Struct({ name: ThreadKeyName, allowFile: Schema.Boolean });
export const ThreadKeyInput = Schema.Union([
  Schema.Struct({ threadId: ThreadId, action: Schema.Literal("list") }),
  Schema.Struct({ threadId: ThreadId, action: Schema.Literal("remove"), name: ThreadKeyName }),
  Schema.Struct({
    threadId: ThreadId,
    action: Schema.Literals(["add", "replace"]),
    name: ThreadKeyName,
    secret: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    allowFile: Schema.Boolean,
  }),
]);
export type ThreadKeyInput = typeof ThreadKeyInput.Type;

export const ProjectKeyInput = Schema.Union([
  Schema.Struct({ projectId: ProjectId, action: Schema.Literal("list") }),
  Schema.Struct({
    projectId: ProjectId,
    action: Schema.Literal("remove"),
    name: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    projectId: ProjectId,
    action: Schema.Literals(["add", "replace"]),
    name: TrimmedNonEmptyString,
    secret: TrimmedNonEmptyString,
  }),
]);
export type ProjectKeyInput = typeof ProjectKeyInput.Type;

/** Server stores the value under a one-use SecretRef; the thread learns only status. */
export const SecretRequestAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("save"),
      secret: TrimmedNonEmptyString,
      saveForProject: Schema.optionalKey(Schema.Boolean),
    }),
    /** A request with `fields`: one value per field name. */
    Schema.Struct({
      type: Schema.Literal("save"),
      values: Schema.Record(Schema.String, TrimmedNonEmptyString),
    }),
    Schema.Struct({ type: Schema.Literal("decline") }),
    /** Read once through a configured secret provider; only servers advertising `secretRequestReferences` accept it. */
    Schema.Struct({ type: Schema.Literal("reference"), reference: SecretReference }),
  ]),
});
export type SecretRequestAnswerInput = typeof SecretRequestAnswerInput.Type;

/** What the agent reads when its card ends without a secret. */
export const SECRET_REQUEST_UNSAVED_NOTE = {
  declined:
    "The user declined. Don't ask for it in chat or another way; say what's blocked and go on without it.",
  cancelled:
    "The card closed with the run. Ask again with a new clientRequestId only if the secret is still needed.",
  timed_out:
    "No answer in time. Don't ask in chat; ask again with a new clientRequestId only if it is still needed.",
} as const;

const SECRET_REQUEST_FAILURE_MESSAGES = {
  local_secret_in_use: "Remove references to this secret in Settings first.",
  local_keychain_unavailable: "Unlock the selected machine's OS keychain and try again.",
  keychain_required: "Enable OS keychain storage on this machine before saving thread credentials.",
  key_not_granted:
    "No matching credential is available to this thread in its current profile and delivery mode.",
  key_exists: "This name is already saved. Choose Replace to change it.",
  invalid_project_key: "Choose a named project and a test key such as STRIPE_TEST_KEY.",
  load_failed: "Could not load the secret request.",
  not_found: "This secret request no longer exists.",
  already_answered: "This secret request was already answered.",
  fields_mismatch: "This request asks for different values. Update the app and try again.",
  agent_stopped: "The agent that asked has stopped, so this secret can't be used.",
  store_failed: "Could not store the secret.",
  reference_unreadable: "Could not read the secret from the secret provider.",
  record_failed: "Saved the secret, but could not update the request.",
  invalid_ref: "That secretRef is not valid.",
  read_failed: "Could not read the secret.",
  ref_unavailable:
    "That secretRef was already used or does not exist. Ask the user again with request_secret.",
  ref_expired: "That secretRef expired. Ask the user again with request_secret.",
  consume_failed: "Could not use that secretRef. Try again.",
  not_a_file_request:
    'The user did not save this secret for shell use. Ask again with request_secret and delivery: "file".',
} as const;

export const SecretRequestFailureReason = Schema.Literals(
  Object.keys(SECRET_REQUEST_FAILURE_MESSAGES) as Array<
    keyof typeof SECRET_REQUEST_FAILURE_MESSAGES
  >,
);
export type SecretRequestFailureReason = typeof SecretRequestFailureReason.Type;

export class SecretRequestError extends Schema.TaggedError<SecretRequestError>()(
  "SecretRequestError",
  {
    reason: SecretRequestFailureReason,
    /** The secret provider a `reference_unreadable` answer named. */
    provider: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "reference_unreadable" && this.provider !== undefined) {
      return `Could not read the secret from the secret provider "${this.provider}". Unlock it and try again, or enter the value.`;
    }
    return SECRET_REQUEST_FAILURE_MESSAGES[this.reason];
  }
}
