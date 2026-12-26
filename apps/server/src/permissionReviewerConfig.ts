import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

export interface ModelReviewerConfig {
  readonly type: "model";
  readonly url: string;
  readonly model: string;
  readonly keyFile: string;
}

const setting = (key: string) => Config.String(key).pipe(Effect.orElseSucceed(() => ""));

// Only the operator chooses where approval details go. Never accept a URL or executable from a client.
export const permissionReviewerConfig = Effect.gen(function* () {
  const path = yield* Path.Path;
  const value = yield* setting("P0CODE_PERMISSION_REVIEWER");
  if (path.isAbsolute(value)) return { type: "executable" as const, path: value };
  if (value !== "opencode-model") return null;

  const endpoint = yield* setting("P0CODE_PERMISSION_REVIEWER_URL");
  const model = (yield* setting("P0CODE_PERMISSION_REVIEWER_MODEL")).trim();
  const keyFile = yield* setting("P0CODE_PERMISSION_REVIEWER_KEY_FILE");
  if (!model || (keyFile && !path.isAbsolute(keyFile)) || !URL.canParse(endpoint)) return null;
  const url = new URL(endpoint);
  const local = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null;
  return { type: "model", url: url.href, model, keyFile } satisfies ModelReviewerConfig;
});
