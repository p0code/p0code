// @effect-diagnostics nodeBuiltinImport:off -- The daemon ties desktop lifetime to a Node Unix socket.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import {
  AgentDesktopControlInput,
  type AgentDesktopInput,
  AgentScreenId,
  type AgentScreenInput,
  type AgentScreenList,
  type AgentScreenResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { startLinuxDesktop, type LinuxDesktop } from "./linuxDesktop.ts";
import * as ProcessRunner from "./processRunner.ts";

type AdapterResult =
  | (typeof AgentScreenList.Type & { readonly native?: true })
  | Extract<AgentScreenResult, { status: "frame" }>
  | { readonly status: "missing" | "unavailable" };

interface HostScreens {
  readonly native?: { current?: LinuxDesktop; readonly start: typeof startLinuxDesktop };
  readonly read: (input: AgentScreenInput) => Effect.Effect<AdapterResult>;
}
export class AgentScreens extends Context.Reference<HostScreens>("p0/AgentScreens", {
  defaultValue: () => makeHostScreens(),
}) {}

// Slot zero is reserved for the in-process launcher. The external daemon uses 1..40.
// Share the read path with the read-only MCP tool, never its launch or input rights.
export function makeHostScreens(
  send: typeof fetch = fetch,
  start = startLinuxDesktop,
): HostScreens {
  const native: { current?: LinuxDesktop; start: typeof startLinuxDesktop } = { start };
  const read = Effect.fn("AgentScreens.read")(function* (
    input: AgentScreenInput,
  ): Effect.fn.Return<AdapterResult> {
    const desktop = native.current;
    if (desktop?.alive()) {
      if (input.screenId === undefined)
        return { status: "ready", screens: [{ id: "0", label: "p0code" }] };
      if (input.screenId !== "0") return { status: "missing" };
      return yield* Effect.tryPromise({
        try: async () => ({ status: "frame" as const, jpeg: await desktop.frame() }),
        catch: () => "capture failed" as const,
      }).pipe(Effect.orElseSucceed(() => ({ status: "unavailable" as const })));
    }
    const platform = yield* HostProcess.Platform;
    return yield* readAgentScreen(input, send, platform === "linux");
  });
  return { native, read };
}

const decodeScreens = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const validId = Schema.is(AgentScreenId);
const validSlot = Schema.is(AgentDesktopControlInput.fields.screenId);
const validInput = Schema.is(AgentDesktopControlInput);

async function readBody(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) throw new Error("Desktop response too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

// Only these two GETs to the environment's local agent-screens adapter are supported.
export function readAgentScreen(
  { screenId }: AgentScreenInput,
  send: typeof fetch = fetch,
  allowNative = false,
) {
  return Effect.tryPromise({
    try: async (signal): Promise<AdapterResult> => {
      if (screenId !== undefined && !validId(screenId)) return { status: "missing" };
      const path = screenId === undefined ? "/screens" : `/frame/${screenId}`;
      const response = await send("http://127.0.0.1:45911" + path, {
        headers: { "X-Desktop": "1" },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        return {
          status: screenId !== undefined && response.status === 404 ? "missing" : "unavailable",
        };
      }
      if (screenId === undefined) {
        const data = decodeScreens((await readBody(response, 65536)).toString("utf8"));
        const entries = Object.entries(data);
        const screens = entries
          .filter(([id]) => validId(id))
          .map(([id, label]) => ({ id, label: label.trim().slice(0, 128) }));
        if (entries.length > 0 && screens.length === 0) return { status: "unavailable" };
        return { status: "ready", screens };
      }
      if (response.headers.get("content-type")?.split(";")[0]?.trim() !== "image/jpeg") {
        await response.body?.cancel();
        return { status: "unavailable" };
      }
      const jpeg = await readBody(response, 3 * 1024 * 1024);
      if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff)
        return { status: "unavailable" };
      return { status: "frame", jpeg: jpeg.toString("base64") };
    },
    // A missing listener allows native startup. Never replace an adapter that
    // answered with an error, timed out, or returned a malformed list.
    catch: (error): AdapterResult => {
      const cause = error instanceof Error ? error.cause : undefined;
      if (
        allowNative &&
        screenId === undefined &&
        cause &&
        typeof cause === "object" &&
        "code" in cause &&
        cause.code === "ECONNREFUSED"
      )
        return { status: "ready", screens: [], native: true };
      return { status: "unavailable" };
    },
  }).pipe(Effect.catch(Effect.succeed));
}

export const DesktopControl = Context.Reference<() => NodeStream.Duplex | undefined>(
  "p0/DesktopControl",
  {
    defaultValue: () => () => {
      const uid = process.getuid?.();
      if (uid === undefined) return undefined;
      return NodeNet.createConnection(`/run/user/${uid}/agent-screens/ctl.sock`);
    },
  },
);

const decodeCreated = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      n: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99_999_999 })),
      error: Schema.optionalKey(Schema.Never),
    }),
  ),
);

const daemonRequest = (socket: NodeStream.Duplex, op: "create" | "list") =>
  Effect.callback<string | undefined>((resume) => {
    const finish = (id?: string) => {
      socket.off("data", onData);
      socket.off("close", onClose);
      resume(Effect.succeed(id));
    };
    const onClose = () => finish();
    const line = Buffer.alloc(op === "create" ? 4096 : 65536);
    let length = 0;
    const onData = (chunk: Buffer) => {
      const newline = chunk.indexOf(10);
      const size = newline < 0 ? chunk.length : newline;
      if (length + size > line.length) return finish();
      length += chunk.copy(line, length, 0, size);
      if (newline < 0) return;
      finish(line.toString("utf8", 0, length));
    };
    socket.once("close", onClose);
    socket.on("data", onData);
    socket.write(op === "create" ? '{"op":"create","label":"p0code"}\n' : '{"op":"list"}\n');
  }).pipe(
    Effect.timeoutOrElse({
      duration: op === "create" ? "10 seconds" : "1 second",
      orElse: () => Effect.undefined,
    }),
  );

type DesktopConnection = {
  readonly socket: NodeStream.Duplex;
  lease?: { ownedScreenId: string; leaseId: string };
};

export const makeDesktopViewer = Effect.gen(function* () {
  const adapter = yield* AgentScreens;
  const platform = yield* HostProcess.Platform;
  const connect = yield* DesktopControl;
  const lock = yield* Semaphore.make(1);
  let closed = false;
  // The daemon destroys only the desktop created on this connection when it closes.
  let control: DesktopConnection | undefined;
  let local:
    | { desktop: LinuxDesktop; lease: { ownedScreenId: string; leaseId: string } }
    | undefined;
  const liveLease = () =>
    local?.desktop.alive() ? local.lease : control?.socket.destroyed ? undefined : control?.lease;
  const release = () => {
    if (local) {
      local.desktop.stop();
      if (adapter.native?.current === local.desktop) delete adapter.native.current;
      local = undefined;
    }
    control?.socket.destroy();
    control = undefined;
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
      release();
    }),
  );

  const list = Effect.fn("DesktopViewer.list")(function* (
    known?: AdapterResult,
  ): Effect.fn.Return<AgentScreenResult> {
    const result = known ?? (yield* adapter.read({}));
    if (result.status === "ready" && result.native) return { status: "ready", screens: [] };
    const owner = liveLease();
    if (
      result.status === "ready" &&
      owner &&
      result.screens.some(({ id }) => id === owner.ownedScreenId)
    ) {
      return { ...result, ...owner };
    }
    return result;
  });

  const manage = Effect.fn("DesktopViewer.manage")(
    function* (input: AgentDesktopInput): Effect.fn.Return<AgentScreenResult> {
      if (input.stopId !== undefined) {
        const lease = liveLease();
        if (lease?.ownedScreenId === input.stopId && lease.leaseId === input.leaseId) release();
        return yield* list();
      }

      const current = yield* adapter.read({});
      if (current.status !== "ready" || current.screens.length > 0 || liveLease()) {
        return yield* list(current);
      }
      if (closed || platform !== "linux") return { status: "launchFailed" };
      if (current.native && adapter.native) {
        const native = adapter.native;
        const desktop = yield* Effect.tryPromise({
          try: (signal) => native.start(signal),
          catch: () => "desktop unavailable" as const,
        }).pipe(Effect.orElseSucceed(() => undefined));
        if (!desktop) return { status: "launchFailed" };
        if (closed) {
          desktop.stop();
          return { status: "launchFailed" };
        }
        native.current = desktop;
        local = { desktop, lease: { ownedScreenId: "0", leaseId: NodeCrypto.randomUUID() } };
        return yield* list();
      }
      const socket = yield* Effect.try({
        try: connect,
        catch: () => "control unavailable" as const,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (!socket) return { status: "launchFailed" };
      control = { socket };
      socket.on("error", () => socket.destroy());
      socket.once("end", () => socket.destroy());
      const created = decodeCreated(yield* daemonRequest(socket, "create"));
      const id = Option.isSome(created) ? String(created.value.n) : undefined;
      if (!id || socket.destroyed) return { status: "launchFailed" };
      control.lease = { ownedScreenId: id, leaseId: NodeCrypto.randomUUID() };
      return yield* list();
    },
    Effect.ensuring(
      Effect.sync(() => {
        if (!liveLease()) release();
      }),
    ),
    lock.withPermits(1),
  );

  return Effect.fn("DesktopViewer.read")(function* (
    input: AgentDesktopInput,
  ): Effect.fn.Return<AgentScreenResult> {
    if (input.screenId !== undefined) {
      const controlId =
        platform !== "linux"
          ? undefined
          : input.screenId === "0"
            ? adapter.native?.current?.controlId
            : yield* desktopGeneration(input.screenId);
      const result = yield* adapter.read({ screenId: input.screenId });
      return controlId && result.status === "frame" ? { ...result, controlId } : result;
    }
    if (input.stopId !== undefined) return yield* manage(input);
    const result = yield* list();
    if (input.launchIfEmpty !== true || result.status !== "ready" || result.screens.length > 0)
      return result;
    return yield* manage(input);
  });
});

// agent-screens owns slots 1..40 on :101..:140. Never accept a DISPLAY from a client
// or fall back to the server's desktop. A daemon can reuse a slot after it closes.
const desktopGeneration = Effect.fnUntraced(function* (id: string) {
  const now = yield* Clock.currentTimeMillis;
  return yield* Effect.tryPromise({
    try: async () => {
      if (id === "0" || !validSlot(id)) return undefined;
      const stat = await NodeFSP.lstat(`/tmp/.X11-unix/X${100 + Number(id)}`, { bigint: true });
      const uid = process.getuid?.();
      if (!stat.isSocket() || uid === undefined || stat.uid !== BigInt(uid)) return undefined;
      // The viewer adapter briefly caches a JPEG by slot. Wait out a cached frame
      // from the previous owner before advertising control on a reused display.
      if (now - Number(stat.ctimeMs) < 250) return undefined;
      return NodeCrypto.createHash("sha256")
        .update(`${id}:${stat.dev}:${stat.ino}:${stat.ctimeNs}`)
        .digest("hex");
    },
    catch: () => "display unavailable" as const,
  }).pipe(Effect.orElseSucceed(() => undefined));
});

const decodeListed = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ screens: Schema.Record(Schema.String, Schema.String) })),
);

const registered = Effect.fn("DesktopViewer.registered")(function* (
  connect: () => NodeStream.Duplex | undefined,
  id: string,
) {
  const socket = yield* Effect.try({ try: connect, catch: () => "control unavailable" as const });
  if (!socket) return false;
  socket.on("error", () => socket.destroy());
  socket.once("end", () => socket.destroy());
  const response = yield* daemonRequest(socket, "list").pipe(
    Effect.ensuring(
      Effect.sync(() => {
        socket.destroy();
      }),
    ),
  );
  const list = decodeListed(response);
  return Option.isSome(list) && Object.hasOwn(list.value.screens, id);
});

// Portable agent-screens installations ship xdotool alongside their launcher.
// Only resolve the host user's installed launcher, never a project or client path.
const inputTool = (home: string, architecture: NodeJS.Architecture) =>
  Effect.tryPromise({
    try: async () => {
      const launcher = await NodeFSP.realpath(NodePath.join(home, ".local/bin/agent-screens"));
      const runtime = NodePath.join(NodePath.dirname(launcher), "runtime/usr");
      const command = NodePath.join(runtime, "bin/xdotool");
      await NodeFSP.access(command, NodeFSP.constants.X_OK);
      const arch = architecture === "arm64" ? "aarch64" : "x86_64";
      return {
        command,
        env: { LD_LIBRARY_PATH: NodePath.join(runtime, "lib", arch + "-linux-gnu") },
      };
    },
    catch: () => "no bundled xdotool" as const,
  }).pipe(Effect.orElseSucceed(() => ({ command: "xdotool", env: {} })));

export const makeDesktopController = Effect.gen(function* () {
  const { native } = yield* AgentScreens;
  const runner = yield* ProcessRunner.make();
  const tool = yield* Effect.cached(
    inputTool(yield* HostProcess.HomeDirectory, yield* HostProcess.Architecture),
  );
  const platform = yield* HostProcess.Platform;
  const connect = yield* DesktopControl;
  const lock = yield* Semaphore.make(1);
  return Effect.fn("DesktopViewer.input")(
    function* (input: AgentDesktopControlInput) {
      if (platform !== "linux" || !validInput(input)) return false;
      const { screenId, controlId, action } = input;
      const desktop = screenId === "0" ? native?.current : undefined;
      if (
        screenId === "0"
          ? !desktop?.alive() || desktop.controlId !== controlId
          : !(yield* registered(connect, screenId))
      )
        return false;

      const { command, env } = desktop
        ? { command: "/usr/bin/xdotool", env: desktop.env }
        : yield* tool;
      const execute = Effect.fnUntraced(function* (args: string[], stdin?: string) {
        if (
          desktop
            ? !desktop.alive() || native?.current !== desktop
            : (yield* desktopGeneration(screenId)) !== controlId
        )
          return undefined;
        const result = yield* runner.run({
          command,
          args,
          stdin,
          env: desktop ? desktop.env : { ...env, DISPLAY: `:${100 + Number(screenId)}` },
          timeout: "2 seconds",
          maxOutputBytes: 1024,
        });
        return result.code === 0 && !result.timedOut ? result.stdout : undefined;
      });
      if (action.type === "text")
        return (yield* execute(["type", "--delay", "1", "--file", "-"], action.text)) !== undefined;
      if (action.type === "key") return (yield* execute(["key", "--", action.key])) !== undefined;

      const geometry = yield* execute(["getdisplaygeometry"]);
      const dimensions = geometry?.trim().match(/^([1-9]\d{0,4}) ([1-9]\d{0,4})$/);
      if (!dimensions) return false;
      const move = (x: number, y: number) => [
        "mousemove",
        String(Math.round(x * (Number(dimensions[1]) - 1))),
        String(Math.round(y * (Number(dimensions[2]) - 1))),
      ];
      const args = move(action.x, action.y);
      switch (action.type) {
        case "click":
          args.push("click", String(action.button));
          break;
        case "scroll":
          args.push(
            "click",
            "--repeat",
            String(action.steps),
            "--delay",
            "10",
            String(action.button),
          );
          break;
        case "drag":
          // Never leave a button held across a network round trip.
          args.push("mousedown", "1", ...move(action.toX, action.toY), "mouseup", "1");
          break;
        case "move":
          break;
      }
      return (yield* execute(args)) !== undefined;
    },
    lock.withPermits(1),
    Effect.orElseSucceed(() => false),
  );
});
