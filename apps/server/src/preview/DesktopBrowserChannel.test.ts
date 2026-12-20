import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import { writeAllToFileDescriptor } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

vi.mock("@effect/platform-node/NodeStream", () => ({ fromReadable: vi.fn() }));
vi.mock("../resourceTelemetry/DesktopTelemetryReceiver.ts", () => ({
  writeAllToFileDescriptor: vi.fn(),
}));
vi.mock("node:net", () => ({
  Socket: class {
    destroy() {}
  },
}));

it.effect("protects unknown desktop visibility until an explicit hidden report arrives", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const key = { threadId: "thread-1", tabId: "tab-1" };
      const send = (event: object) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));

      expect(channel.isShown(key)).toBe(true);
      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-1" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-1" }, "5 seconds");
      expect(channel.isShown(key)).toBe(false);

      const shown = yield* channel.awaitShown(key, "5 seconds").pipe(Effect.forkChild);
      yield* send({ type: "shown", ...key, shown: true });
      expect(yield* Fiber.join(shown)).toBe(true);
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "detached", ...key });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-3" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-3" }, "5 seconds");
      expect(channel.isShown(key)).toBe(true);
    }).pipe(
      Effect.provide(
        DesktopBrowserChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-channel-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("correlates native control replies and cancels interrupted requests", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const written = yield* Queue.unbounded<string>();
      vi.mocked(writeAllToFileDescriptor).mockImplementation((_fd, bytes) =>
        Queue.offer(written, bytes.toString()).pipe(Effect.asVoid),
      );
      const step = {
        threadId: "one",
        provider: "claude",
        session: "local",
        input: { action: "press", ref: "c1" },
      } as const;
      const request = channel.computerUse(step, Effect.void);
      const first = yield* Effect.forkChild(request);
      const line = yield* Queue.take(written);
      const command = JSON.parse(line) as { type: string; requestId: string };
      expect(command.type).toBe("computerUseV2");
      const ready = (requestId: string) =>
        Queue.offer(
          input,
          new TextEncoder().encode(JSON.stringify({ type: "computerUseReady", requestId }) + "\n"),
        );
      yield* ready("stale");
      yield* ready(command.requestId);
      expect(JSON.parse(yield* Queue.take(written))).toEqual({
        type: "authorizeComputerUse",
        requestId: command.requestId,
      });
      const respond = (requestId: string, message: string) =>
        Queue.offer(
          input,
          new TextEncoder().encode(
            JSON.stringify({ type: "computerUseResult", requestId, ok: true, message }) + "\n",
          ),
        );
      yield* respond("stale", "wrong");
      yield* respond(command.requestId, "correct");
      expect((yield* Fiber.join(first))?.message).toBe("correct");
      const refusal = new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Plan mode",
      });
      const denied = yield* Effect.forkChild(
        channel.computerUse(step, Effect.fail(refusal)).pipe(Effect.flip),
      );
      const blocked = JSON.parse(yield* Queue.take(written)) as { requestId: string };
      yield* ready(blocked.requestId);
      expect(yield* Fiber.join(denied)).toBe(refusal);
      expect(JSON.parse(yield* Queue.take(written))).toEqual({
        type: "cancelComputerUse",
        requestId: blocked.requestId,
      });
      const second = yield* Effect.forkChild(request);
      const next = JSON.parse(yield* Queue.take(written)) as { requestId: string };
      yield* Fiber.interrupt(second);
      expect(JSON.parse(yield* Queue.take(written))).toEqual({
        type: "cancelComputerUse",
        requestId: next.requestId,
      });
    }).pipe(
      Effect.provide(
        DesktopBrowserChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-channel-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("correlates viewer agent events and writes remote step commands to the desktop", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const written = yield* Queue.unbounded<string>();
      vi.mocked(writeAllToFileDescriptor).mockImplementation((_fd, bytes) =>
        Queue.offer(written, bytes.toString()).pipe(Effect.asVoid),
      );
      const events = yield* channel.remoteComputerEvents.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      const event = {
        type: "remoteComputerGrant",
        requestId: "req-1",
        threadId: "thread-1",
        peerId: "peer-1",
        sessionId: "session-1",
        grantId: "grant-1",
      };
      yield* Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));
      expect(yield* Fiber.join(events)).toEqual([event]);
      yield* channel.sendRemoteComputerCommand({
        type: "remoteComputerStep",
        requestId: "step-1",
        peerId: "peer-1",
        sessionId: "session-1",
        grantId: "grant-1",
        step: { action: "snapshot" },
      });
      expect(JSON.parse(yield* Queue.take(written))).toEqual({
        type: "remoteComputerStep",
        requestId: "step-1",
        peerId: "peer-1",
        sessionId: "session-1",
        grantId: "grant-1",
        step: { action: "snapshot" },
      });
    }).pipe(
      Effect.provide(
        DesktopBrowserChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-channel-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
