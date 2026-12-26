import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { PluginContext } from "@t3tools/plugin-api";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import packageJson from "../../package.json" with { type: "json" };
import { t3AnalyticsPlugin } from "./t3Analytics.ts";

const setup = (
  respond: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<Response>,
  env: Record<string, string> = {},
) =>
  Effect.gen(function* () {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const statuses = yield* Queue.unbounded<string | null>();
    const scope = yield* Effect.acquireRelease(Scope.make(), (made) =>
      Scope.close(made, Exit.void),
    );
    const start = t3AnalyticsPlugin.start.pipe(
      Scope.provide(scope),
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(PtyAdapter.PtyAdapter)({}),
          // Anything else the plugin read from its context would fail the test.
          Layer.succeed(PluginContext, {
            pluginId: "t3-analytics",
            deviceAccess: {
              issueCredential: () => Effect.die("unused"),
              revokeAll: Effect.die("unused"),
            },
            agentActivity: {
              changes: Stream.empty,
              read: () => Effect.die("unused"),
              activeThreadIds: Effect.die("unused"),
            },
            dataBackup: {
              snapshot: Effect.die("unused"),
              stageRestore: () => Effect.die("unused"),
              pendingRestore: Effect.die("unused"),
              cancelRestore: Effect.die("unused"),
            },
            usage: { dailyTotals: () => Effect.die("unused") },
            dataDir: "",
            environment: {
              localOrigin: Effect.die("unused"),
              descriptor: Effect.die("unused"),
              environmentId: Effect.die("unused"),
            },
            storage: {
              get: () => Effect.die("unused"),
              set: () => Effect.die("unused"),
              remove: () => Effect.die("unused"),
            },

            reportStatus: (message) => Queue.offer(statuses, message).pipe(Effect.asVoid),
          }),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              requests.push(request);
              return respond(request).pipe(
                Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
              );
            }),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Environment, env),
    );
    return { requests, statuses, start, stop: Scope.close(scope, Exit.void) };
  });

const bodyOf = (request: HttpClientRequest.HttpClientRequest | undefined) => {
  if (request?.body._tag !== "Uint8Array") throw new Error("Expected a JSON body.");
  return JSON.parse(new TextDecoder().decode(request.body.body));
};

const answer = (status: number) => () => Effect.succeed(new Response(null, { status }));

it.effect("sends only the anonymous p0code event, then stops for good when turned off", () =>
  Effect.gen(function* () {
    const { requests, statuses, start, stop } = yield* setup(answer(200));
    yield* start;
    expect(yield* Queue.take(statuses)).toBe("Sending to T3…");
    expect(yield* Queue.take(statuses)).toMatch(/^Last sent to T3/);

    expect(requests[0]?.url).toBe("https://ingest.t3.codes/v2/events");
    // The whole payload: a new field here is a new disclosure to the user.
    expect(bodyOf(requests[0])).toEqual({
      schemaVersion: 2,
      tier: "minimal",
      installId: null,
      context: { appVersion: `${packageJson.version}+p0code`, channel: "dev" },
      events: [
        {
          uuid: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7/),
          event: "feature.used",
          timestamp: "1970-01-01T00:00:00.000Z",
          properties: { feature: "p0code.server", variant: "running" },
        },
      ],
    });
    for (const header of ["traceparent", "b3", "authorization", "cookie"])
      expect(requests[0]?.headers).not.toHaveProperty(header);

    yield* TestClock.adjust("24 hours");
    yield* Queue.take(statuses);
    expect(requests).toHaveLength(2);

    yield* stop;
    yield* TestClock.adjust("72 hours");
    expect(requests).toHaveLength(2);
  }).pipe(Effect.scoped),
);

it.effect("turning it off interrupts a send in flight", () =>
  Effect.gen(function* () {
    const sending = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const { requests, start, stop } = yield* setup(() =>
      Deferred.succeed(sending, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
      ),
    );
    yield* start;
    yield* Deferred.await(sending);
    yield* stop;
    yield* Deferred.await(interrupted);
    yield* TestClock.adjust("72 hours");
    expect(requests).toHaveLength(1);
  }).pipe(Effect.scoped),
);

it.effect("retries an outage with the same event, but not a rejected one", () =>
  Effect.gen(function* () {
    const outage = yield* setup(answer(503));
    yield* outage.start;
    yield* Queue.take(outage.statuses);
    yield* TestClock.adjust("1 hour");
    expect(yield* Queue.take(outage.statuses)).toMatch(/^Couldn't send/);
    expect(outage.requests).toHaveLength(9);
    expect(new Set(outage.requests.map((request) => bodyOf(request).events[0].uuid)).size).toBe(1);

    const rejected = yield* setup(answer(400));
    yield* rejected.start;
    yield* Queue.take(rejected.statuses);
    expect(yield* Queue.take(rejected.statuses)).toMatch(/^Couldn't send/);
    yield* TestClock.adjust("1 hour");
    expect(rejected.requests).toHaveLength(1);
  }).pipe(Effect.scoped),
);

it.effect.each([
  { DO_NOT_TRACK: "1" },
  { T3CODE_TELEMETRY_ENABLED: "false" },
  { T3CODE_TELEMETRY_TIER: "off" },
])("an environment opt-out wins over the toggle: %o", (env) =>
  Effect.gen(function* () {
    const { requests, start } = yield* setup(answer(200), env);
    expect((yield* Effect.flip(start)).message).toContain("opts out of telemetry");
    yield* TestClock.adjust("72 hours");
    expect(requests).toHaveLength(0);
  }).pipe(Effect.scoped),
);
