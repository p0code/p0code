import { AgentScreenId, type AgentScreenInput, type AgentScreenResult } from "@t3tools/contracts";
import { Effect, Schema } from "effect";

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
    try: async (signal): Promise<AgentScreenResult> => {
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
        return {
          status: "ready",
          screens: Object.entries(data)
            .filter(([id]) => validId(id))
            .map(([id, label]) => ({ id, label: label.trim().slice(0, 128) })),
        };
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
