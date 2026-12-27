import { expect, it } from "vite-plus/test";

import { isOwnScreenOffer } from "./OwnScreen.ts";

const sdp = (...addresses: string[]) =>
  [
    "v=0",
    ...addresses.map(
      (address, index) =>
        `a=candidate:${index} 1 udp 2122260223 ${address} 5${index}000 typ host generation 0`,
    ),
  ].join("\r\n");

it("recognizes only offers whose every known address is on this computer", () => {
  const own = sdp("192.168.1.5", "172.17.0.1", "FD00::5");
  expect(isOwnScreenOffer(sdp("192.168.1.5", "172.17.0.1", "fd00::5"), own)).toBe(true);
  expect(isOwnScreenOffer(sdp("192.168.1.9", "172.17.0.1"), own)).toBe(false);
  expect(isOwnScreenOffer(sdp("0b1c.local", "127.0.0.1"), sdp("127.0.0.1"))).toBe(false);
  expect(isOwnScreenOffer("offer", "answer")).toBe(false);
});
