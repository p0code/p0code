import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { RelayHostRequestHostView } from "./relayHostRequests.ts";

const decodeHostView = Schema.decodeUnknownSync(RelayHostRequestHostView);

it("strips account details from the host view of a link request", () => {
  const view = {
    requestId: "hr_0123456789abcdef",
    status: "pending",
    expiresAt: "2026-06-02T01:00:00.000Z",
    challenge: null,
  };
  expect(
    decodeHostView({
      ...view,
      address: "owner@example.com",
      accountId: "owner",
    }),
  ).toEqual(view);
});
