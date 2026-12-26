// @effect-diagnostics nodeBuiltinImport:off -- The daemon ties desktop lifetime to a Node Unix socket.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import {
  type AgentDesktopInput,
  AgentScreenId,
  type AgentScreenInput,
  type AgentScreenList,
  type AgentScreenResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

type AdapterResult =
  | typeof AgentScreenList.Type
  | Extract<AgentScreenResult, { status: "frame" }>
  | { readonly status: "missing" | "unavailable" };

export class AgentScreens extends Context.Reference<{
  readonly read: (input: AgentScreenInput) => Effect.Effect<AdapterResult>;
}>("p0/AgentScreens", {
  defaultValue: () => ({ read: readAgentScreen }),
}) {}

const decodeScreens = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const validId = Schema.is(AgentScreenId);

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
export function readAgentScreen({ screenId }: AgentScreenInput, send: typeof fetch = fetch) {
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
    catch: () => "adapter unavailable" as const,
  }).pipe(Effect.orElseSucceed(() => ({ status: "unavailable" }) as const));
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

const createDesktop = (socket: NodeStream.Duplex) =>
  Effect.callback<string | undefined>((resume) => {
    const finish = (id?: string) => {
      socket.off("data", onData);
      socket.off("close", onClose);
      resume(Effect.succeed(id));
    };
    const onClose = () => finish();
    const line = Buffer.alloc(4096);
    let length = 0;
    const onData = (chunk: Buffer) => {
      const newline = chunk.indexOf(10);
      const size = newline < 0 ? chunk.length : newline;
      if (length + size > line.length) return finish();
      length += chunk.copy(line, length, 0, size);
      if (newline < 0) return;
      const result = decodeCreated(line.toString("utf8", 0, length));
      finish(Option.isSome(result) ? String(result.value.n) : undefined);
    };
    socket.once("close", onClose);
    socket.on("data", onData);
    socket.write('{"op":"create","label":"p0code"}\n');
  }).pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.undefined }));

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
  const liveLease = () => (control?.socket.destroyed ? undefined : control?.lease);
  const release = () => {
    control?.socket.destroy();
    control = undefined;
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
      release();
    }),
  );

  const list = Effect.fn("DesktopViewer.list")(function* (): Effect.fn.Return<AgentScreenResult> {
    const result = yield* adapter.read({});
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

      const current = yield* list();
      if (current.status !== "ready" || current.screens.length > 0 || liveLease()) {
        return current;
      }
      if (closed || platform !== "linux") return { status: "launchFailed" };
      const socket = yield* Effect.try({
        try: connect,
        catch: () => "control unavailable" as const,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (!socket) return { status: "launchFailed" };
      control = { socket };
      socket.on("error", () => socket.destroy());
      socket.once("end", () => socket.destroy());
      const id = yield* createDesktop(socket);
      if (!id || socket.destroyed) return { status: "launchFailed" };
      control.lease = { ownedScreenId: id, leaseId: NodeCrypto.randomUUID() };
      return yield* list();
    },
    Effect.ensuring(
      Effect.sync(() => {
        if (!control?.lease) release();
      }),
    ),
    lock.withPermits(1),
  );

  return Effect.fn("DesktopViewer.read")(function* (
    input: AgentDesktopInput,
  ): Effect.fn.Return<AgentScreenResult> {
    if (input.screenId !== undefined) return yield* adapter.read({ screenId: input.screenId });
    if (input.stopId !== undefined) return yield* manage(input);
    const result = yield* list();
    if (input.launchIfEmpty !== true || result.status !== "ready" || result.screens.length > 0)
      return result;
    return yield* manage(input);
  });
});
