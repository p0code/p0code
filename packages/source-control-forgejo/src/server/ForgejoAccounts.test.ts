import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as ForgejoCli from "./ForgejoCli.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const { processOutput } = TestSourceControlHost;

const TEA_CONFIG = `logins:
  - name: personal
    url: https://code.test
    token: personal-token
    user: maria
  - name: work
    url: https://code.test/
    token: work-token
    user: maria-at-acme
  - name: elsewhere
    url: https://other.test
    token: other-token
    user: maria
`;

/** Two tea logins on one server; `work` can write to `acme`, `personal` cannot see it. */
const withServer = (logins = "", calls: string[] = []) =>
  Effect.provide(
    TestSourceControlHost.layer({
      settings: { ...DEFAULT_SERVER_SETTINGS, sourceControlHosts: { forgejo: { logins } } },
      process: {
        run: (input) => {
          assert.strictEqual(input.command, "tea");
          if (input.args[0] === "login")
            return Effect.succeed(
              processOutput(
                encodeJson([
                  { name: "personal", url: "https://code.test", user: "maria", default: "true" },
                  {
                    name: "work",
                    url: "https://code.test/",
                    user: "maria-at-acme",
                    default: "false",
                  },
                  { name: "elsewhere", url: "https://other.test", user: "maria", default: "false" },
                ]),
              ),
            );
          const login = input.args[input.args.indexOf("--login") + 1] ?? "";
          const url = input.args.at(-1) ?? "";
          calls.push(`${login} ${url}`);
          if (url === "https://code.test/api/v1/repos/acme/app")
            return Effect.succeed(
              login === "work"
                ? processOutput('{"permissions":{"push":true}}', { stderr: "HTTP/1.1 200 OK\n" })
                : processOutput("{}", { stderr: "HTTP/1.1 404 Not Found\n" }),
            );
          if (url === "https://code.test/api/v1/repos/shared/app")
            return Effect.succeed(
              processOutput('{"permissions":{"push":false}}', { stderr: "HTTP/1.1 200 OK\n" }),
            );
          return Effect.succeed(processOutput("[]", { stderr: "HTTP/1.1 200 OK\n" }));
        },
      },
    }),
  );

const provideFiles = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: (path) => Effect.succeed(path.endsWith("config.yml")),
        readFileString: () => Effect.succeed(TEA_CONFIG),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => {
        throw new Error("tea must handle its own HTTP request");
      }),
    ),
    Effect.provideService(HostProcess.HomeDirectory, "/home/maria"),
    Effect.provideService(HostProcess.Platform, "linux"),
  );

const resolve = (cli: ForgejoCli.ForgejoCli["Service"], remoteUrl: string) =>
  cli.resolveRepository({ cwd: "/repo", reference: remoteUrl });

it.effect("chooses the owner's login, then one that can write, and remembers it", () => {
  const calls: string[] = [];
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const own = yield* resolve(cli, "https://code.test/maria-at-acme/app.git");
    assert.deepStrictEqual([own.login, own.picked, calls], ["work", true, []]);
    const org = yield* resolve(cli, "https://code.test/acme/app.git");
    assert.strictEqual(org.login, "work");
    assert.deepStrictEqual(calls, [
      "personal https://code.test/api/v1/repos/acme/app",
      "work https://code.test/api/v1/repos/acme/app",
    ]);
    yield* resolve(cli, "https://code.test/acme/app.git");
    assert.strictEqual(calls.length, 2);
    const readable = yield* resolve(cli, "https://code.test/shared/app.git");
    assert.strictEqual(readable.login, "personal");
    // Requests carry the chosen login; tea's default login is never changed.
    calls.length = 0;
    yield* cli.api({ cwd: "/repo", reference: "https://code.test/acme/app.git", path: "user" });
    assert.deepStrictEqual(calls, ["work https://code.test/api/v1/user"]);
    const single = yield* resolve(cli, "https://other.test/maria/app.git");
    assert.deepStrictEqual([single.login, single.picked], ["elsewhere", undefined]);
  }).pipe(withServer("", calls), provideFiles);
});

it.effect("uses the login Settings names and fails when it is signed out", () =>
  Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const pinned = yield* resolve(cli, "https://code.test/acme/app.git");
    assert.strictEqual(pinned.login, "personal");
    const byAccount = yield* resolve(cli, "https://code.test/maria/app.git");
    assert.strictEqual(byAccount.login, "work");
    const missing = yield* resolve(cli, "https://code.test/gone/app.git").pipe(Effect.flip);
    assert.include(missing.detail, '"retired"');
    assert.strictEqual(missing.reason, "authentication");
  }).pipe(
    withServer(
      [
        "https://code.test/acme personal",
        "code.test maria-at-acme",
        "https://code.test/gone retired",
      ].join("\n"),
    ),
    provideFiles,
  ),
);

it.effect("sends a login's token to Git only over HTTPS below its own server", () =>
  Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const authorization = cli.gitAuthorization!;
    const header = yield* authorization(new URL("https://code.test/acme/app.git"));
    assert.strictEqual(
      header === undefined ? undefined : Redacted.value(header),
      `AUTHORIZATION: basic ${btoa("x-access-token:work-token")}`,
    );
    // One login on its server: Git keeps its own credentials.
    assert.isUndefined(yield* authorization(new URL("https://other.test/maria/app.git")));
    assert.isUndefined(yield* authorization(new URL("http://code.test/acme/app.git")));
    assert.isUndefined(yield* authorization(new URL("https://code.test:8443/acme/app.git")));
    assert.isUndefined(yield* authorization(new URL("https://github.com/acme/app.git")));
  }).pipe(withServer(), provideFiles),
);

it.effect("fails Git transport for a chosen login that is signed out", () =>
  Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const error = yield* cli.gitAuthorization!(new URL("https://code.test/acme/app.git")).pipe(
      Effect.flip,
    );
    assert.include(error.detail, '"retired"');
  }).pipe(withServer("https://code.test/acme retired"), provideFiles),
);
