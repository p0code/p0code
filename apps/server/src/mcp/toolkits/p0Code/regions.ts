import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { PluginHost } from "../../../plugins/PluginHost.ts";
import { regionActions } from "../../../plugins/multiRegion.ts";
import { assertFullAccess, assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import { method, P0ApiError } from "./api.ts";

const decodeStatus = Schema.decodeUnknownEffect(regionActions.status.output);

const action = <I extends Schema.Codec<unknown, unknown>>(
  name: keyof typeof regionActions,
  input: I,
  doc: string,
) =>
  method("regions", {
    name,
    input,
    output: regionActions.status.output,
    doc,
    access: name === "route" || name === "deploy" ? "write" : "read",
    run: Effect.fn("p0.regions")(function* (args) {
      const caller = yield* loadCaller().pipe(
        Effect.tap(assertLiveCaller),
        Effect.tap((c) =>
          assertFullAccess(c, "Regional deployments require Full access and Default mode."),
        ),
        Effect.mapError((e) => new P0ApiError({ detail: e.message })),
      );
      if (
        !caller.caller ||
        caller.scope.client ||
        caller.caller.linkOrigin ||
        (caller.scope.runtimeModeCeiling ?? "full-access") !== "full-access"
      )
        return yield* new P0ApiError({
          detail: "Regional deployments require a local Full access thread.",
        });
      const host = yield* PluginHost;
      const result = yield* host
        .invoke({ pluginId: "multi-region", action: name, input: args })
        .pipe(Effect.mapError((e) => new P0ApiError({ detail: e.message })));
      return yield* decodeStatus(result).pipe(
        Effect.mapError(() => new P0ApiError({ detail: "Invalid regional deployment response." })),
      );
    }),
  });

export const regionsNamespace = {
  name: "regions",
  doc: "One configured p0server app across a relay's regions. Operations run asynchronously. Read status after each one.",
  methods: [
    action("status", regionActions.status.input, "Read targets and the latest operation."),
    action(
      "inspect",
      regionActions.inspect.input,
      "Refresh regional app images, container health and routing state.",
    ),
    action(
      "deploy",
      regionActions.deploy.input,
      "Deploy the user-approved registry digest to replicas then primary. Confirm the exact app name.",
    ),
    action(
      "route",
      regionActions.route.input,
      "Change live Cloudflare traffic to all ready regions or primary only. Get separate user approval and confirm the exact app name.",
    ),
  ],
};
