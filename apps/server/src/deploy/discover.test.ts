import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  matchProject,
  normalizeName,
  originUrl,
  readLocalProjectHints,
  repositorySlug,
} from "./discover.ts";

describe("deploy discovery", () => {
  it("reads owner/repo from the Git URL forms people use", () => {
    assert.equal(repositorySlug("https://github.com/Acme/Web.git"), "acme/web");
    assert.equal(repositorySlug("git@github.com:acme/web.git"), "acme/web");
    assert.equal(repositorySlug("ssh://git@gitlab.com/group/sub/web"), "sub/web");
    assert.isNull(repositorySlug("https://example.com/"));
  });

  it("finds only the origin remote's URL", () => {
    const config = [
      '[remote "upstream"]',
      "\turl = https://github.com/other/web",
      '[remote "origin"]',
      "\turl = git@github.com:acme/web.git",
    ].join("\n");
    assert.equal(originUrl(config), "git@github.com:acme/web.git");
    assert.isNull(originUrl('[remote "upstream"]\n\turl = x'));
  });

  it("normalizes scoped and spaced names", () => {
    assert.equal(normalizeName("@acme/My Web_App"), "my-web-app");
  });

  it("ranks a vercel link over the repository over the name, and skips create placeholders", () => {
    const hints = { vercelProjectId: "prj_1", repository: "acme/web", names: ["web"] };
    assert.equal(
      matchProject({ id: "prj_1", name: "other", kind: "vercel-project" }, hints),
      "vercel-link",
    );
    assert.equal(
      matchProject(
        { id: "prj_2", name: "other", kind: "vercel-project", repository: "Acme/Web" },
        hints,
      ),
      "repository",
    );
    assert.equal(
      matchProject(
        { id: "app", name: "shop / prod / web", appName: "web", kind: "docker-app" },
        hints,
      ),
      "name",
    );
    assert.isNull(matchProject({ id: "x", name: "shop / prod / web", kind: "docker-app" }, hints));
    assert.isNull(
      matchProject({ id: "new", name: "web", kind: "docker-app", createsNew: true }, hints),
    );
  });

  it.effect("reads the vercel link, a worktree's shared origin and the package name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped();
      const common = path.join(base, "repo", ".git");
      const gitDir = path.join(common, "worktrees", "feature");
      const root = path.join(base, "My Site");
      yield* fs.makeDirectory(gitDir, { recursive: true });
      yield* fs.makeDirectory(path.join(root, ".vercel"), { recursive: true });
      yield* fs.writeFileString(
        path.join(common, "config"),
        '[remote "origin"]\n\turl = https://github.com/acme/site.git\n',
      );
      yield* fs.writeFileString(path.join(gitDir, "commondir"), "../..\n");
      yield* fs.writeFileString(path.join(root, ".git"), `gitdir: ${gitDir}\n`);
      yield* fs.writeFileString(
        path.join(root, ".vercel", "project.json"),
        JSON.stringify({ projectId: "prj_site", orgId: "team_1" }),
      );
      yield* fs.writeFileString(path.join(root, "package.json"), '{"name":"@acme/site"}');

      const hints = yield* readLocalProjectHints(root);
      assert.deepStrictEqual(hints, {
        vercelProjectId: "prj_site",
        repository: "acme/site",
        names: ["my-site", "site"],
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves out what an empty folder does not say", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "plain-" });
      const hints = yield* readLocalProjectHints(root);
      assert.isNull(hints.vercelProjectId);
      assert.isNull(hints.repository);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
