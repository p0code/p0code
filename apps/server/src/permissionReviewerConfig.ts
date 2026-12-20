import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
export const permissionReviewerPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const value = yield* Config.String("P0CODE_PERMISSION_REVIEWER").pipe(
    Effect.orElseSucceed(() => ""),
  );
  return path.isAbsolute(value) ? value : null;
});
