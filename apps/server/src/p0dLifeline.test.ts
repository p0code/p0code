// @effect-diagnostics nodeBuiltinImport:off -- This watches process.stdin before the Effect runtime starts.
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";

import { expect, it, vi } from "vite-plus/test";

import { shutDownWithP0d } from "./p0dLifeline.ts";

const makeRuntime = () =>
  Object.assign(new NodeEvents.EventEmitter(), {
    env: { P0D_LIFELINE: "stdin" } as NodeJS.ProcessEnv,
    exit: vi.fn(),
  });

it("shuts down once when p0d's end of the pipe closes", async () => {
  const runtime = makeRuntime();
  const onSigterm = vi.fn();
  runtime.on("SIGTERM", onSigterm);
  const input = new NodeStream.PassThrough();

  shutDownWithP0d(input, runtime as unknown as NodeJS.Process);
  expect(runtime.env.P0D_LIFELINE).toBeUndefined();
  expect(onSigterm).not.toHaveBeenCalled();

  const closed = new Promise((resolve) => input.once("close", resolve));
  input.end();
  await closed;
  expect(onSigterm).toHaveBeenCalledTimes(1);
  expect(runtime.exit).not.toHaveBeenCalled();
});

it("exits when p0d goes away before the server handles signals", async () => {
  const runtime = makeRuntime();
  const input = new NodeStream.PassThrough();
  shutDownWithP0d(input, runtime as unknown as NodeJS.Process);

  const closed = new Promise((resolve) => input.once("close", resolve));
  input.destroy();
  await closed;
  expect(runtime.exit).toHaveBeenCalledTimes(1);
});
