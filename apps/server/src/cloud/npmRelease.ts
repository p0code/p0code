// Release lookups for the track switch. The RPC and contracts keep their npm-era names, but
// releases resolve from p0code's GitHub Releases only: `p0` on npm is an unrelated package.
import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts";
import {
  RELEASE_MANIFEST_FILE,
  ReleaseManifest,
  cliReleaseApiUrl,
  cliReleaseAssetUrl,
  cliReleaseIndexPageUrl,
  newestCliReleaseVersion,
} from "@t3tools/shared/cliRelease";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

const Release = Schema.Struct({ tag_name: Schema.String, draft: Schema.optional(Schema.Boolean) });
const decodeRelease = Schema.decodeUnknownOption(Schema.fromJsonString(Release));
const decodeReleaseIndex = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Release)));
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(ReleaseManifest));
const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

/** Nightlies are listed newest first; this many pages always reaches the newest one. */
const NIGHTLY_INDEX_PAGES = 3;

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("p0/cloud/npmRelease") {}

const unreachable = new ServerNpmReleaseError({
  reason: "GitHub Releases could not be reached.",
});
const invalid = new ServerNpmReleaseError({
  reason: "GitHub returned invalid release metadata.",
});

export const make = Effect.fn("NpmRelease.make")(function* () {
  const http = yield* HttpClient.HttpClient;
  /** The body, or none for a 404. */
  const fetchText = Effect.fn("NpmRelease.fetchText")(function* (url: string) {
    return yield* Effect.gen(function* () {
      const response = yield* http.execute(
        HttpClientRequest.get(url).pipe(
          HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
        ),
      );
      if (response.status === 404) return Option.none<string>();
      if (response.status < 200 || response.status >= 300) return yield* unreachable;
      return Option.some(yield* response.text);
    }).pipe(
      Effect.timeout(Duration.seconds(15)),
      Effect.mapError(() => unreachable),
    );
  });

  const resolveVersion = Effect.fn("NpmRelease.resolveVersion")(function* (spec: string) {
    if (spec === "nightly") {
      for (let page = 1; page <= NIGHTLY_INDEX_PAGES; page += 1) {
        const body = yield* fetchText(cliReleaseIndexPageUrl(page));
        if (Option.isNone(body)) return undefined;
        const releases = Option.getOrUndefined(decodeReleaseIndex(body.value));
        if (releases === undefined) return yield* invalid;
        const version = newestCliReleaseVersion(releases, "nightly");
        if (version !== undefined || releases.length === 0) return version;
      }
      return undefined;
    }
    const body = yield* fetchText(cliReleaseApiUrl(spec === "latest" ? "latest" : spec));
    if (Option.isNone(body)) return undefined;
    const release = Option.getOrUndefined(decodeRelease(body.value));
    if (release === undefined) return yield* invalid;
    // GitHub's `latest` is the newest release marked latest, which release.yml sets for Prod only.
    const version =
      spec === "latest" ? newestCliReleaseVersion([release], "stable") : release.tag_name.slice(1);
    if (version === undefined || release.draft || (spec !== "latest" && version !== spec)) {
      return yield* invalid;
    }
    return version;
  });

  const cache = yield* Cache.make({
    capacity: 32,
    timeToLive: Duration.minutes(1),
    lookup: Effect.fn("NpmRelease.lookup")(function* (spec: string) {
      const version = yield* resolveVersion(spec);
      if (version === undefined) return null;
      // Releases from before release.json exist but cannot vouch for a database.
      const manifestBody = yield* fetchText(cliReleaseAssetUrl(version, RELEASE_MANIFEST_FILE));
      if (Option.isNone(manifestBody)) return { version };
      const manifest = Option.getOrUndefined(decodeManifest(manifestBody.value));
      if (manifest === undefined || manifest.version !== version) return yield* invalid;
      return { version, databaseMigration: manifest.databaseMigration };
    }),
  });
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make()).pipe(Layer.provide(FetchHttpClient.layer));
