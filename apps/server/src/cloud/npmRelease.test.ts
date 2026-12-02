import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as NpmRelease from "./npmRelease.ts";

const api = "https://api.github.com/repos/p0code/p0code/releases";
const download = "https://github.com/p0code/p0code/releases/download";
const nightly = "0.2.6-nightly.20261202.7";

type Routes = Record<string, Response | (() => Response)>;

const makeService = Effect.fnUntraced(function* (routes: Routes) {
  const urls: string[] = [];
  const service = yield* NpmRelease.make().pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        urls.push(request.url);
        const route = routes[request.url];
        const response =
          route === undefined
            ? new Response("{}", { status: 404 })
            : typeof route === "function"
              ? route()
              : route.clone();
        return Effect.succeed(HttpClientResponse.fromWeb(request, response));
      }),
    ),
  );
  return { service, urls };
});

const json = (body: unknown) => new Response(JSON.stringify(body));

it.effect("reads Prod from GitHub's latest release with its migration manifest", () =>
  Effect.gen(function* () {
    const { service, urls } = yield* makeService({
      [`${api}/latest`]: json({ tag_name: "v0.2.6" }),
      [`${download}/v0.2.6/release.json`]: json({ version: "0.2.6", databaseMigration: 125 }),
    });
    expect(yield* service.get({ spec: "latest" })).toEqual({
      version: "0.2.6",
      databaseMigration: 125,
    });
    expect(yield* service.get({ spec: "latest" })).toEqual({
      version: "0.2.6",
      databaseMigration: 125,
    });
    expect(urls).toHaveLength(2);
    yield* TestClock.adjust("1 minute");
    yield* service.get({ spec: "latest" });
    expect(urls).toHaveLength(4);
    expect(urls.some((url) => url.includes("npmjs"))).toBe(false);
  }),
);

it.effect("finds the newest nightly past other releases in the index", () =>
  Effect.gen(function* () {
    const { service } = yield* makeService({
      [`${api}?per_page=100&page=1`]: json([
        { tag_name: "v0.2.6", draft: false },
        { tag_name: "v0.2.7-nightly.20261203.8", draft: true },
        { tag_name: `v${nightly}`, draft: false },
      ]),
      [`${download}/v${nightly}/release.json`]: json({ version: nightly, databaseMigration: 126 }),
    });
    expect(yield* service.get({ spec: "nightly" })).toEqual({
      version: nightly,
      databaseMigration: 126,
    });
  }),
);

it.effect("reads an exact version and leaves releases before release.json unchecked", () =>
  Effect.gen(function* () {
    const { service } = yield* makeService({
      [`${api}/tags/v0.2.5`]: json({ tag_name: "v0.2.5" }),
    });
    expect(yield* service.get({ spec: "0.2.5" })).toEqual({ version: "0.2.5" });
    expect(yield* service.get({ spec: "9.9.9" })).toBeNull();
  }),
);

it.effect.each([
  { name: "a server error", routes: { [`${api}/latest`]: new Response("", { status: 502 }) } },
  { name: "not JSON", routes: { [`${api}/latest`]: new Response("<html>") } },
  {
    name: "a nightly marked latest",
    routes: { [`${api}/latest`]: json({ tag_name: `v${nightly}` }) },
  },
  {
    name: "a manifest for another version",
    routes: {
      [`${api}/latest`]: json({ tag_name: "v0.2.6" }),
      [`${download}/v0.2.6/release.json`]: json({ version: "0.2.5", databaseMigration: 1 }),
    },
  },
])("reports an unavailable lookup rather than an unpublished release: $name", ({ routes }) =>
  Effect.gen(function* () {
    const { service } = yield* makeService(routes);
    const found = yield* service.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(found)).toBe(true);
    if (Result.isFailure(found)) expect(found.failure).toBeInstanceOf(ServerNpmReleaseError);
  }),
);

it.effect("gives up on a stalled request", () =>
  Effect.gen(function* () {
    const { service } = yield* makeService({
      [`${api}/latest`]: () => new Response(new ReadableStream()),
    });
    const stalled = yield* service.get({ spec: "latest" }).pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    expect(Result.isFailure(yield* Fiber.join(stalled))).toBe(true);
  }),
);

it.effect.each(["--registry=https://example.com", "../other", "other-package@latest", "*", ""])(
  "rejects invalid release specs before any request: %s",
  (spec) =>
    Effect.gen(function* () {
      const { service, urls } = yield* makeService({});
      expect(Result.isFailure(yield* service.get({ spec }).pipe(Effect.result))).toBe(true);
      expect(urls).toEqual([]);
    }),
);
