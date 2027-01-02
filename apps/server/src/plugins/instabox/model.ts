import { PluginError } from "@t3tools/plugin-api";
import * as Schema from "effect/Schema";

export const fail = (message: string) => new PluginError({ message });
const provider = Schema.Literals(["ssh", "hosted"]);
const limits = {
  ttlMinutes: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 120 })),
  maxCreatesPerDay: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 })),
};
export const configSchema = Schema.Struct({
  ...limits,
  ssh: Schema.optionalKey(
    Schema.Struct({
      host: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/)),
      image: Schema.Literals(["node:24-alpine", "python:3.13-alpine", "alpine:3.22"]),
    }),
  ),
  hosted: Schema.optionalKey(
    Schema.Struct({
      apiKey: Schema.String.check(Schema.isPattern(/^ibk_[a-zA-Z0-9_-]+$/)),
      allowPaidCreation: Schema.Literal(true),
    }),
  ),
}).check(Schema.makeFilter((c) => !!(c.ssh || c.hosted)));
export type Config = typeof configSchema.Type;
const key = Schema.String.check(Schema.isUUID(4));
export const containerId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const machineId = Schema.String.check(Schema.isPattern(/^m_[a-z0-9]{26}$/));
const owner = { threadId: Schema.NonEmptyString };
const lease = Schema.Struct({
  ...owner,
  key,
  provider,
  expiresAt: Schema.Int,
  remoteId: Schema.NullOr(Schema.Union([containerId, machineId])),
});
export type Lease = typeof lease.Type;
export const remoteName = (box: Lease) => "p0-" + box.key;
export const ledger = Schema.Struct({
  day: Schema.Int,
  count: Schema.Int,
  active: Schema.NullOr(lease),
});
const view = Schema.Struct({
  id: Schema.NullOr(key),
  provider: Schema.NullOr(provider),
  status: Schema.NonEmptyString,
  expiresAt: Schema.NullOr(Schema.String),
});
export const result = Schema.Struct({
  stdout: Schema.String,
  stderr: Schema.String,
  exitCode: Schema.Int,
  truncated: Schema.Boolean,
  timedOut: Schema.Boolean,
});
const settings = Schema.Struct({ hostedDefault: Schema.Boolean, canSwitch: Schema.Boolean });
export const inputs = {
  create: Schema.Struct({
    provider: Schema.optionalKey(provider),
    acceptCharges: Schema.optionalKey(Schema.Literal(true)),
  }),
  exec: Schema.Struct({
    id: key,
    command: Schema.NonEmptyString.check(
      Schema.isMaxLength(8000),
      Schema.makeFilter((s) => !!s.trim() && !s.includes("\0")),
    ),
  }),
  destroy: Schema.Struct({ id: key }),
};
export const actions = {
  "settings.get": { input: Schema.Struct({}), output: settings },
  "settings.set": {
    input: Schema.Struct({ key: Schema.Literal("hostedDefault"), value: Schema.Boolean }),
    output: settings,
  },
  options: {
    input: Schema.Struct({}),
    output: Schema.Struct({
      ...limits,
      defaultProvider: provider,
      hostedConfigured: Schema.Boolean,
      sshImage: Schema.NullOr(Schema.String),
    }),
  },
  create: { input: Schema.Struct({ ...owner, ...inputs.create.fields }), output: view },
  status: { input: Schema.Struct(owner), output: view },
  exec: { input: Schema.Struct({ ...owner, ...inputs.exec.fields }), output: result },
  destroy: { input: Schema.Struct({ ...owner, ...inputs.destroy.fields }), output: view },
};
