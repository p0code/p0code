import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ScreenShareDelivery, ScreenShareSendInput } from "./screenShare.ts";

const sessionId = "abcdefghijklmnopqrstuv";
const send = (reason: string) => ({
  sessionId,
  to: "host",
  signal: { type: "end", reason },
});
const delivery = (reason: string) => ({
  fromSession: "relay",
  signal: { type: "end", reason },
});

const isSend = Schema.is(ScreenShareSendInput);
const isDelivery = Schema.is(ScreenShareDelivery);

describe("screen-share end reasons", () => {
  it("lets peers send ordinary declines and leaves", () => {
    expect(isSend(send("host-declined"))).toBe(true);
    expect(isSend(send("viewer-left"))).toBe(true);
  });

  it("does not let peers forge relay closures or disconnects", () => {
    for (const reason of [
      "host-stopped",
      "viewer-disconnected",
      "relay-closed",
      "sharing-disabled",
    ]) {
      expect(isSend(send(reason))).toBe(false);
      expect(isDelivery(delivery(reason))).toBe(true);
    }
  });
});
