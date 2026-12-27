import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import { listZeroTierNetworks, markZeroTierHosts } from "./zeroTier.ts";

const hosts = [
  {
    alias: "devbox",
    hostname: "10.25.1.23",
    username: null,
    port: null,
    source: "ssh-config",
  },
  {
    alias: "other",
    hostname: "other.example",
    username: null,
    port: null,
    source: "known-hosts",
  },
] as const;
function fakeCli(raw: string) {
  return Layer.mock(ChildProcessSpawner.ChildProcessSpawner, { string: () => Effect.succeed(raw) });
}
describe("ZeroTier discovery", () => {
  it.effect("returns only public display fields and annotates existing literal IP matches", () =>
    Effect.gen(function* () {
      const networks = yield* listZeroTierNetworks();
      assert.deepEqual(networks, [
        {
          nwid: "0123456789abcdef",
          status: "OK",
          type: "PRIVATE",
          assignedAddresses: ["10.25.1.2/24"],
        },
      ]);
      assert.deepEqual(yield* markZeroTierHosts(hosts), [
        { ...hosts[0], zeroTier: true },
        hosts[1],
      ]);
    }).pipe(
      Effect.provide(
        fakeCli(
          '[{"nwid":"0123456789abcdef","name":"private project","status":"OK","type":"PRIVATE","assignedAddresses":["10.25.1.2/24","bad"],"routes":[{}]}]',
        ),
      ),
    ),
  );
  it.effect("keeps SSH discovery working without a usable ZeroTier CLI", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* markZeroTierHosts(hosts), hosts);
      assert.equal((yield* Effect.flip(listZeroTierNetworks()))._tag, "ZeroTierUnavailable");
    }).pipe(Effect.provide(fakeCli("not json"))),
  );
});
