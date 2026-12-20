import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { createCloudflareDeployProvider } from "@t3tools/deploy-cloudflare";
import { createVercelDeployProvider } from "@t3tools/deploy-vercel";
import type { DeployProviderStorage } from "@t3tools/plugin-api";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as DeployCli from "./DeployCli.ts";

const platform = Layer.mergeAll(
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
  NodeCrypto.layer,
  NodeServices.layer,
);

const token = "fake-oauth-credential-never-persisted";
const storage: DeployProviderStorage = {
  get: () => Effect.die("CLI deployments should not read stored credentials"),
  set: () => Effect.die("CLI deployments should not write stored credentials"),
  remove: () => Effect.die("CLI deployments should not delete stored credentials"),
};

const installFakeCli = Effect.fn("DeployCli.test.installFakeCli")(function* (
  provider: "vercel" | "cloudflare",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "p0-deploy-cli-test-" });
  const binary = path.join(root, provider === "vercel" ? "vercel" : "wrangler");
  const state = path.join(root, "state.json");
  const env = { HOME: root, PATH: root, XDG_DATA_HOME: root };
  const source = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const state = ${JSON.stringify(state)};
const token = ${JSON.stringify(token)};
const isVercel = ${provider === "vercel"};
const account = { id: "team_test", name: "Test Team" };
if (args[0] === 'login') {
  if (fs.existsSync(state + ".hang")) {
    setInterval(() => {}, 5000);
  } else {
    console.error("https://vercel.com/oauth/device?user_code=REJECT&token=" + token);
    console.error("https://dash.cloudflare.com.evil.test/oauth2/device?user_code=REJECT");
    if (isVercel) {
      process.stderr.write("Visit https://vercel.com/oauth/device?user_");
      process.stderr.write("code=TEST-CODE\\n");
    } else {
      console.log("Visit https://dash.cloudflare.com/oauth2/device\\nand enter the code:\\nTEST-CODE\\n");
    }
    if (isVercel) {
      const dir = args[2];
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ token }));
    }
    fs.writeFileSync(state, JSON.stringify({ username: "test-user", email: "test@example.test" }));
    console.error("private CLI output " + token);
  }
} else if (!fs.existsSync(state)) {
  console.error("private CLI output " + token);
  process.exitCode = 1;
} else if (args[0] === "whoami") {
  const identity = JSON.parse(fs.readFileSync(state));
  console.log(JSON.stringify(isVercel ? { ...identity, team: account } : {
    loggedIn: true, authType: "OAuth Token", email: identity.email, accounts: [account]
  }));
} else if (args[0] === "auth" && args[1] === "token") {
  console.log(JSON.stringify({ type: "oauth", token }));
} else {
  process.exitCode = 2;
}
`;
  const install = fs.writeFileString(binary, source).pipe(Effect.andThen(fs.chmod(binary, 0o700)));
  const cli = yield* DeployCli.make(provider, path.join(root, "tools")).pipe(
    Effect.provideService(HostProcess.Environment, env),
  );
  return { cli, install, state };
});

describe("deploy CLI authentication", () => {
  for (const provider of ["vercel", "cloudflare"] as const) {
    it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      `${provider} deploys with the CLI's own session`,
      () =>
        Effect.gen(function* () {
          const { cli, install, state } = yield* installFakeCli(provider);
          const fs = yield* FileSystem.FileSystem;
          expect(yield* cli.status()).toEqual({ state: "missing" });
          yield* install;
          expect(yield* cli.status()).toEqual({ state: "signed-out" });
          const authorizationUrls: string[] = [];
          yield* cli.login((url) => authorizationUrls.push(url));
          expect(authorizationUrls).toEqual([
            provider === "vercel"
              ? "https://vercel.com/oauth/device?user_code=TEST-CODE"
              : "https://dash.cloudflare.com/oauth2/device?user_code=TEST-CODE",
          ]);
          const status = yield* cli.status();
          expect(status).toEqual({ state: "signed-in", label: "Test Team", teamId: "team_test" });
          const identity = yield* cli.session();
          expect(JSON.stringify(identity)).not.toContain(token);
          const account = {
            accountId: "local-account",
            cliSubject: identity.subject,
            teamId: "team_test",
          };

          expect(yield* cli.status(identity.subject)).toMatchObject({ matchesAccount: true });
          expect(yield* cli.status("another-subject")).toMatchObject({ matchesAccount: false });
          const api = HttpClient.make((request) =>
            Effect.sync(() => {
              expect(request.headers.authorization).toBe(`Bearer ${token}`);
              const route = new URL(request.url);
              let payload: unknown;
              if (provider === "cloudflare") {
                expect(route.pathname).toBe(
                  "/client/v4/accounts/team_test/pages/projects/web/deployments",
                );
                payload = {
                  success: true,
                  result: { id: "deploy_test", url: "https://test.pages.dev" },
                };
              } else {
                expect(route.searchParams.get("teamId")).toBe("team_test");
                payload =
                  request.method === "GET"
                    ? { id: "web", name: "web", link: { type: "github", repoId: 42 } }
                    : { id: "deploy_test", url: "test.vercel.app" };
              }
              return HttpClientResponse.fromWeb(request, Response.json(payload));
            }),
          );
          const adapter = yield* (
            provider === "vercel"
              ? createVercelDeployProvider({ storage, cliSession: cli.session })
              : createCloudflareDeployProvider({ storage, cliSession: cli.session })
          ).pipe(Effect.provideService(HttpClient.HttpClient, api));
          const result = yield* adapter.deploy({
            account,
            target: {
              kind: provider === "vercel" ? "vercel-project" : "pages",
              id: "web",
            },
            environment: "preview",
            source: { kind: "git", branch: "feature" },
          });
          expect(result.deploymentId).toContain("deploy_test");
          expect(JSON.stringify(result)).not.toContain(token);

          yield* fs.writeFileString(
            state,
            JSON.stringify({ username: "different", email: "other@example.test" }),
          );
          expect((yield* adapter.status(account)).state).toBe(
            provider === "vercel" ? "error" : "expired",
          );
          if (provider === "vercel") {
            yield* fs.remove(state);
            expect((yield* cli.status()).state).toBe("error");
            expect((yield* adapter.status(account)).state).toBe("error");
            expect((yield* Effect.flip(cli.session(account))).message).toContain(
              "signing in again",
            );
          }
          const error = yield* Effect.flip(cli.session(account));
          expect(error.message).not.toContain(token);
        }).pipe(Effect.scoped, Effect.provide(platform)),
    );
  }

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "releases the login slot after canceling or timing out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const runner = yield* ProcessRunner.ProcessRunner;
        const started = yield* Deferred.make<void>();
        let shortDeadline = false;
        const { cli, install, state } = yield* installFakeCli("vercel").pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              runner.run({
                ...input,
                ...(shortDeadline ? { timeout: "5 millis" } : {}),
                onSpawn: () => Deferred.doneUnsafe(started, Effect.void),
              }),
          }),
        );
        yield* install;
        yield* fs.writeFileString(state + ".hang", "");
        const login = yield* cli.login(() => {}).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(login);
        shortDeadline = true;
        const timeout = yield* Effect.flip(cli.login(() => {}));
        expect(timeout.message).toContain("sign-in timed out");
        shortDeadline = false;
        yield* fs.remove(state + ".hang");
        yield* cli.login(() => {});
        expect((yield* cli.status()).state).toBe("signed-in");
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});

describe("deploy CLI install", () => {
  const setupHost = Effect.fn("DeployCli.test.setupHost")(function* (
    tools: ReadonlyArray<string>,
    exitCode = 0,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "p0-deploy-cli-install-" });
    const bin = path.join(root, "bin");
    yield* fs.makeDirectory(bin);
    for (const tool of tools) {
      yield* fs.writeFileString(path.join(bin, tool), "#!/bin/sh\n");
      yield* fs.chmod(path.join(bin, tool), 0o700);
    }
    const calls: Array<{ command: string; args: ReadonlyArray<string>; cwd: string | undefined }> =
      [];
    const runner = ProcessRunner.ProcessRunner.of({
      run: (input) =>
        Effect.gen(function* () {
          calls.push({ command: input.command, args: input.args, cwd: input.cwd });
          // Only the package manager succeeds; the shim's `whoami` exits 1 (signed out).
          const installing = path.dirname(input.command) === bin;
          if (installing && exitCode === 0 && input.cwd !== undefined) {
            // What a real install leaves behind: the CLI's bin shim.
            const shim = path.join(input.cwd, "node_modules", ".bin", "wrangler");
            yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
            yield* fs.writeFileString(shim, "#!/bin/sh\nexit 1\n");
            yield* fs.chmod(shim, 0o700);
          }
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(installing ? exitCode : 1),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }).pipe(Effect.orDie),
    });
    const toolsDir = path.join(root, "tools");
    const cli = yield* DeployCli.make("cloudflare", toolsDir).pipe(
      Effect.provideService(HostProcess.Environment, {
        HOME: root,
        PATH: bin,
        XDG_DATA_HOME: root,
      }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
    );
    return { cli, calls, bin, prefix: path.join(toolsDir, "wrangler") };
  });

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "installs into p0code's tools folder with pnpm first, then finds it there",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { cli, calls, bin, prefix } = yield* setupHost(["node", "npm", "bun", "pnpm"]);
        expect(yield* cli.status()).toEqual({ state: "missing" });
        yield* cli.install();
        expect(calls).toEqual([
          {
            command: path.join(bin, "pnpm"),
            args: ["add", "wrangler", "--dir", prefix],
            cwd: prefix,
          },
        ]);
        expect(yield* fs.exists(path.join(prefix, "package.json"))).toBe(true);
        // The shim is found in the prefix (it fails `whoami`, so the CLI reads as signed out).
        calls.length = 0;
        expect((yield* cli.status()).state).toBe("signed-out");
        expect(calls[0]?.command).toBe(path.join(prefix, "node_modules", ".bin", "wrangler"));
        // Installed already: nothing runs.
        calls.length = 0;
        yield* cli.install();
        expect(calls).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "falls back to npm with a local prefix",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { cli, calls, bin, prefix } = yield* setupHost(["node", "npm"]);
        yield* cli.install();
        expect(calls).toEqual([
          {
            command: path.join(bin, "npm"),
            args: ["install", "wrangler", "--prefix", prefix, "--no-fund", "--no-audit"],
            cwd: prefix,
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "asks for Node.js when there is no node or package manager",
    () =>
      Effect.gen(function* () {
        for (const tools of [[], ["pnpm"], ["node"]]) {
          const { cli, calls } = yield* setupHost(tools);
          const error = yield* Effect.flip(cli.install());
          expect(error.message).toContain("needs Node.js");
          expect(calls).toEqual([]);
        }
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")("reports a failed install", () =>
    Effect.gen(function* () {
      const { cli } = yield* setupHost(["node", "pnpm"], 1);
      const error = yield* Effect.flip(cli.install());
      expect(error.message).toBe("Could not install Wrangler with pnpm (exit code 1).");
      expect(yield* cli.status()).toEqual({ state: "missing" });
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
