import { definePlugin, PluginContext, PluginError } from "@t3tools/plugin-api";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schedule from "effect/Schedule";

import packageJson from "../../package.json" with { type: "json" };
import { telemetryChannel } from "../config.ts";

const INGEST_URL = "https://ingest.t3.codes/v2/events";

const isOptedOut = (env: Readonly<Record<string, string | undefined>>) => {
  const read = (name: string) => env[name]?.trim().toLowerCase() ?? "";
  return (
    ["true", "yes", "on", "1", "y"].includes(read("DO_NOT_TRACK")) ||
    ["false", "no", "off", "0", "n"].includes(read("T3CODE_TELEMETRY_ENABLED")) ||
    read("T3CODE_TELEMETRY_TIER") === "off"
  );
};

// Any other status rejects the event itself, so sending it again cannot help.
const isRetryable = (error: HttpClientError.HttpClientError) => {
  const status = error.response?.status;
  return status === undefined || status === 408 || status === 429 || status >= 500;
};

/**
 * One event in T3 Code's v2 ingest format. `installId: null` is that format's anonymous form: the
 * event goes alone, and its context holds only the version and channel. The version and the feature
 * name both say p0code, so T3 can tell these events from its own app's.
 */
const makeEvent = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return {
    schemaVersion: 2,
    tier: "minimal",
    installId: null,
    context: { appVersion: `${packageJson.version}+p0code`, channel: telemetryChannel },
    events: [
      {
        uuid: yield* random.uuidV7(),
        event: "feature.used",
        timestamp: DateTime.formatIso(yield* DateTime.now),
        properties: { feature: "p0code.server", variant: "running" },
      },
    ],
  };
});

const send = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  // Built once, so every retry carries the same UUID and ingest can drop duplicates.
  const request = yield* HttpClientRequest.post(INGEST_URL).pipe(
    HttpClientRequest.bodyJson(yield* makeEvent),
  );
  yield* client.execute(request).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    // Trace headers would link the event to this server's own traces.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.timeout("10 seconds"),
    Effect.retry({
      while: (error) => error._tag !== "HttpClientError" || isRetryable(error),
      schedule: Schedule.exponential("2 seconds"),
      times: 8,
    }),
  );
});

export const t3AnalyticsPlugin = definePlugin({
  manifest: {
    id: "t3-analytics",
    name: "T3 analytics",
    description:
      "Sends usage data to T3 Tools, the makers of T3 Code, not to p0code. While it's on, one event goes out when the server starts and every 24 hours: that a p0code server is running, its version and release channel, a random event ID and the time. It never sends code, prompts, paths, account details or an install ID. T3's servers see your IP address when they receive it. Turning it off stops sending, but can't recall events already sent.",
    version: "1.0.0",
    unofficial: true,
    externalServices: ["T3 Tools analytics (ingest.t3.codes)"],
    capabilities: ["network:outbound"],
    httpRoutes: [],
  },
  actions: {},
  start: Effect.gen(function* () {
    const context = yield* PluginContext;
    if (isOptedOut(yield* HostProcess.Environment))
      return yield* new PluginError({
        message: "This server's environment opts out of telemetry, so nothing is sent.",
      });
    yield* context.reportStatus("Sending to T3…");
    // Forked in the plugin's scope: turning it off interrupts a send, its retries and the timer.
    yield* send.pipe(
      Effect.andThen(DateTime.now),
      Effect.flatMap((now) =>
        context.reportStatus(
          `Last sent to T3 ${DateTime.formatLocal(now, { dateStyle: "medium", timeStyle: "short" })}`,
        ),
      ),
      Effect.catch(() =>
        context.reportStatus("Couldn't send to T3. The next event goes out in 24 hours."),
      ),
      Effect.repeat(Schedule.spaced("24 hours")),
      Effect.forkScoped,
    );
    return { actions: {} };
  }),
});
