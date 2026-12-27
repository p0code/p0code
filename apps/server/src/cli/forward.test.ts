import { assert, describe, it } from "@effect/vitest";
import { forwardArgs } from "./forward.ts";

const base = {
  target: "dev@box",
  localPort: 8080,
  remotePort: 3000,
  sshPort: 2222,
  networkId: undefined,
};
const network = {
  nwid: "0123456789abcdef",
  type: "PRIVATE",
  status: "OK",
  assignedAddresses: ["10.25.1.2/24", "fd00:abcd::3/64"],
};
const peer = { ...base, networkId: network.nwid, target: "user@10.25.1.23" };

describe("SSH forwarding", () => {
  it("opens only a local loopback listener and uses the configured host", () => {
    const args = forwardArgs(base, []);
    if (!Array.isArray(args)) throw args;
    assert.deepEqual(args.slice(-6), [
      "-p",
      "2222",
      "-L",
      "127.0.0.1:8080:127.0.0.1:3000",
      "--",
      "dev@box",
    ]);
    assert.includeMembers(args, [
      "-N",
      "-T",
      "ExitOnForwardFailure=yes",
      "GatewayPorts=no",
      "ForkAfterAuthentication=no",
    ]);
    assert.notInclude(args, "-F");
  });
  it("rejects option-like destinations, extra arguments and invalid ports", () => {
    for (const target of [
      "-v",
      "-oProxyCommand=foo",
      "dev@-host",
      "u@@host",
      "user@host:22",
      "host foo",
      "@host",
      "host\n",
    ]) {
      assert.instanceOf(forwardArgs({ ...base, target }, []), Error);
    }
    for (const port of [0, 65536, -1, 0.5])
      for (const key of ["localPort", "remotePort", "sshPort"]) {
        assert.instanceOf(forwardArgs({ ...base, [key]: port }, []), Error);
      }
  });
  it("binds to the matching address and bypasses host rewrites on a selected private network", () => {
    for (const [target, local] of [
      ["user@10.25.1.23", "10.25.1.2"],
      ["fd00:abcd::2", "fd00:abcd::3"],
    ] as const) {
      const args = forwardArgs({ ...peer, target }, [network]);
      if (!Array.isArray(args)) throw args;
      assert.deepEqual(args.slice(args.indexOf("-F"), args.indexOf("-F") + 4), [
        "-F",
        "none",
        "-b",
        local,
      ]);
      assert.equal(args.at(-1), target);
    }
  });
  it("does not fall back to a different network or an unbound connection", () => {
    for (const target of ["dev@box", "10.25.2.23", "fd00:abce::2"])
      assert.instanceOf(forwardArgs({ ...peer, target }, [network]), Error);
    for (const override of [
      { nwid: "0123456789abcdee" },
      { type: "PUBLIC" },
      { status: "ACCESS_DENIED" },
      { assignedAddresses: ["invalid", "10.25.1.2/0", "10.25.1.2/33"] },
    ]) {
      assert.instanceOf(forwardArgs(peer, [{ ...network, ...override }]), Error);
    }
  });
});
