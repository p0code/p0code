import { definePlugin, PluginContext } from "@t3tools/plugin-api";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { submitUsage } from "./submit.ts";

export const TOKSCALE_PLUGIN_ID = "tokscale";

export const tokscalePlugin = definePlugin({
  manifest: {
    id: TOKSCALE_PLUGIN_ID,
    name: "Tokscale CLI",
    description:
      "For command-line users. Run `tokscale login` on this machine first. Turning this on submits usage publicly now and every hour. For sign-in and preview in p0code, leave this off and install Tokscale auto-publish from the Shop.",
    version: "0.1.0",
    unofficial: true,
    externalServices: ["Tokscale (tokscale.ai)", "npm registry, when tokscale runs through bunx or npx"],
    capabilities: ["network:outbound", "process:spawn"],
    httpRoutes: [],
  },
  actions: {},
  start: Effect.gen(function* () {
    const context = yield* PluginContext;
    const push = submitUsage().pipe(
      Effect.andThen(DateTime.now),
      Effect.flatMap((now) =>
        context.reportStatus(
          `Last pushed ${DateTime.formatLocal(now, { dateStyle: "medium", timeStyle: "short" })}`,
        ),
      ),
      Effect.catch((error) => context.reportStatus(error.message)),
    );
    yield* context.reportStatus("Pushing usage…");
    yield* push.pipe(Effect.repeat(Schedule.spaced("1 hour")), Effect.forkIn(yield* Effect.scope));
    return { actions: {} };
  }),
});
