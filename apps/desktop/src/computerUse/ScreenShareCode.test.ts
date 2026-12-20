import { EnvironmentId, type ScreenShareSessionId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createScreenShareSessionId,
  decodeScreenShareCode,
  encodeScreenShareCode,
} from "./ScreenShareCode.ts";

const sessionId = "abcdefghijklmnopqrstuv" as ScreenShareSessionId;

describe("ScreenShareCode", () => {
  it("round-trips the session and arbitrary host environment ids", () => {
    for (const environmentId of [
      EnvironmentId.make("environment-secondary"),
      EnvironmentId.make("wsl:default"),
      EnvironmentId.make("source-بيئة"),
    ]) {
      const code = encodeScreenShareCode({ sessionId, environmentId });
      expect(decodeScreenShareCode(code)).toEqual({ sessionId, environmentId });
    }
  });

  it("creates fresh unguessable session ids", () => {
    const first = createScreenShareSessionId();
    const second = createScreenShareSessionId();
    expect(first).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(second).not.toBe(first);
  });

  it("rejects malformed, legacy, wrong-version and non-round-tripping codes", () => {
    expect(decodeScreenShareCode(sessionId)).toBeNull();
    expect(decodeScreenShareCode("p0share2.abcdefghijklmnopqrstuv.ZW52")).toBeNull();
    expect(decodeScreenShareCode("p0share1.short.ZW52")).toBeNull();
    expect(decodeScreenShareCode("p0share1.abcdefghijklmnopqrstuv.")).toBeNull();
    expect(decodeScreenShareCode("p0share1.abcdefghijklmnopqrstuv.***")).toBeNull();
    expect(decodeScreenShareCode(`p0share1.abcdefghijklmnopqrstuv.${"A".repeat(600)}`)).toBeNull();
  });
});
