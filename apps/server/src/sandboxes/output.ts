import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

// Drain both streams through exit even when the caller's JSON budget has been exhausted.
export const output = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.runFold(
    stream,
    () => ({ bytes: Buffer.alloc(10_000), size: 0 }),
    (state, chunk) => {
      if (state.size < state.bytes.length)
        state.bytes.set(chunk.subarray(0, state.bytes.length - state.size), state.size);
      state.size += chunk.length;
      return state;
    },
  ).pipe(
    Effect.map(({ bytes, size }) => {
      let text = bytes.toString("utf8", 0, size);
      let truncated = size > bytes.length;
      while (Buffer.byteLength(JSON.stringify(text)) > bytes.length) {
        text = text.slice(0, Math.floor(text.length * 0.9));
        truncated = true;
      }
      return { text, truncated };
    }),
  );
