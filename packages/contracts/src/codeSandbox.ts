import * as Schema from "effect/Schema";

export const SandboxCodeProvider = Schema.Literals(["local", "boat", "organization"]);
export type SandboxCodeProvider = typeof SandboxCodeProvider.Type;

export const SandboxCodeOptions = Schema.Struct({
  defaultProvider: SandboxCodeProvider,
  organizationOnly: Schema.Boolean,
  boatConfigured: Schema.Boolean,
  organizationConfigured: Schema.Boolean,
});
export type SandboxCodeOptions = typeof SandboxCodeOptions.Type;

export const SandboxCodeInput = Schema.Struct({
  // The settings UI always names the reviewed destination, even when it is the default.
  provider: SandboxCodeProvider,
  language: Schema.Literals(["javascript", "python", "shell"]),
  code: Schema.String.check(
    Schema.isMaxLength(8_000),
    Schema.makeFilter((code) => code.trim().length > 0 && !code.includes("\0")),
  ),
  allowPaid: Schema.optionalKey(Schema.Boolean),
});
export type SandboxCodeInput = typeof SandboxCodeInput.Type;

export const SandboxCodeResult = Schema.Struct({
  provider: SandboxCodeProvider,
  stdout: Schema.String,
  stderr: Schema.String,
  exitCode: Schema.Int,
  truncated: Schema.Boolean,
});
export type SandboxCodeResult = typeof SandboxCodeResult.Type;

export class SandboxCodeError extends Schema.TaggedError<SandboxCodeError>()("SandboxCodeError", {
  message: Schema.String,
}) {}
