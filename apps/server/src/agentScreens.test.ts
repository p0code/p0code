import { expect, it } from "@effect/vitest";
import { AgentScreenInput } from "@t3tools/contracts";
import { Effect, Schema } from "effect";
import { readAgentScreen } from "./agentScreens.ts";

const validInput = Schema.is(AgentScreenInput);

it.effect("reads only the local adapter's list and numbered JPEGs", () =>
  Effect.gen(function* () {
    const requests: string[] = [];
    const send: typeof fetch = async (url, init) => {
      requests.push(String(url));
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toEqual({ "X-Desktop": "1" });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return requests.length === 1
        ? Response.json({ "2": " Work ", bad: "skip" })
        : new Response(Uint8Array.of(255, 216, 255, 217), {
            headers: { "Content-Type": "image/jpeg" },
          });
    };
    expect(yield* readAgentScreen({}, send)).toEqual({
      status: "ready",
      screens: [{ id: "2", label: "Work" }],
    });
    expect(yield* readAgentScreen({ screenId: "2" }, send)).toEqual({
      status: "frame",
      jpeg: "/9j/2Q==",
    });
    expect(validInput({ screenId: "../other" })).toBe(false);
    expect(yield* readAgentScreen({ screenId: "../other" }, send)).toEqual({ status: "missing" });
    expect(requests).toEqual(["http://127.0.0.1:45911/screens", "http://127.0.0.1:45911/frame/2"]);
  }),
);

it.effect("distinguishes a closed desktop from an unavailable or invalid adapter", () =>
  Effect.gen(function* () {
    const frame = { screenId: "1" };
    expect(yield* readAgentScreen(frame, async () => new Response(null, { status: 404 }))).toEqual({
      status: "missing",
    });
    for (const response of [
      new Response(null, { status: 503 }),
      new Response("bad", { headers: { "content-type": "image/jpeg" } }),
      new Response("text"),
    ]) {
      expect(yield* readAgentScreen(frame, async () => response)).toEqual({
        status: "unavailable",
      });
    }
    for (const response of [
      Response.json({ "1": false }),
      Response.json({ "1": "a".repeat(66000) }),
    ]) {
      expect(yield* readAgentScreen({}, async () => response)).toEqual({ status: "unavailable" });
    }
  }),
);
