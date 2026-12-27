import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const ConnectionJson = Schema.fromJsonString(
  Schema.Struct({ url: Schema.String, token: Schema.String }),
);

const decode = Schema.decodeOption(ConnectionJson);
export const portConnection = (stored: Uint8Array | undefined) => {
  if (stored === undefined) return undefined;
  const connection = decode(new TextDecoder().decode(stored));
  if (Option.isNone(connection)) return undefined;
  const { url } = connection.value;
  return url.startsWith("https://") && URL.canParse(url) && new URL(url).origin === url
    ? connection.value
    : undefined;
};

export const p0serverConnectionSecret = (accountId: string) =>
  `deploy-builtin:p0server:${accountId}:connection`;
export const portGrantSecret = (accountId: string) => `p0server-port-grant:${accountId}`;
export const isPortGrant = (value: string) => /^p0sg_[0-9a-f]{64}$/.test(value);
