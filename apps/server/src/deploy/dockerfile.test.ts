import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeDockerfileFor } from "./dockerfile.ts";

it.layer(NodeServices.layer)("makeDockerfileFor", (it) => {
  const project = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "p0-dockerfile-" });
    const context = path.join(root, "project");
    const outside = path.join(root, "outside");
    yield* fs.makeDirectory(context);
    yield* fs.makeDirectory(outside);
    yield* fs.writeFileString(path.join(context, "index.html"), "<h1>Hi</h1>");
    return { fs, path, context, outside, dockerfileFor: makeDockerfileFor(fs, path) };
  });

  it.effect("writes a generated Dockerfile into the project", () =>
    Effect.gen(function* () {
      const { fs, path, context, dockerfileFor } = yield* project;
      const dockerfile = yield* dockerfileFor(context);
      assert.strictEqual(path.dirname(dockerfile), path.join(context, ".p0code"));
      assert.isTrue(yield* fs.exists(dockerfile));
      // A second deploy finds its own files there.
      assert.strictEqual(yield* dockerfileFor(context), dockerfile);
    }).pipe(Effect.scoped),
  );

  it.effect("does not write through a linked folder", () =>
    Effect.gen(function* () {
      const { fs, path, context, outside, dockerfileFor } = yield* project;
      yield* fs.symlink(outside, path.join(context, ".p0code"));
      const error = yield* Effect.flip(dockerfileFor(context));
      assert.include(error.message, "symbolic link");
      assert.deepEqual(yield* fs.readDirectory(outside), []);
    }).pipe(Effect.scoped),
  );

  it.effect("does not write through a linked file", () =>
    Effect.gen(function* () {
      const { fs, path, context, outside, dockerfileFor } = yield* project;
      const dockerfile = yield* dockerfileFor(context);
      yield* fs.remove(dockerfile);
      yield* fs.symlink(path.join(outside, "new"), dockerfile);
      const error = yield* Effect.flip(dockerfileFor(context));
      assert.include(error.message, "symbolic link");
      assert.deepEqual(yield* fs.readDirectory(outside), []);
    }).pipe(Effect.scoped),
  );
});
