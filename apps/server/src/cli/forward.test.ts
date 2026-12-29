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
    const plan = forwardArgs(base, []);
    if (plan instanceof Error) throw plan;
    const { args } = plan;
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
  it("keeps all forwards on loopback and refuses duplicate or malformed listeners", () => {
    const plan = forwardArgs({ ...base, also: ["5432", "8081:3001"] }, []);
    if (plan instanceof Error) throw plan;
    assert.deepEqual(plan.args.slice(-8), [
      "-L",
      "127.0.0.1:8080:127.0.0.1:3000",
      "-L",
      "127.0.0.1:5432:127.0.0.1:5432",
      "-L",
      "127.0.0.1:8081:127.0.0.1:3001",
      "--",
      "dev@box",
    ]);
    for (const also of [
      ["8080:4000"],
      ["3001", "03001:4000"],
      ["0"],
      ["1:65536"],
      ["1:2:3"],
      ["0.0.0.0:1:2"],
      ["1:-v"],
      ["22:"],
    ]) {
      assert.instanceOf(forwardArgs({ ...base, also }, []), Error);
    }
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
      const plan = forwardArgs({ ...peer, target }, [network]);
      if (plan instanceof Error) throw plan;
      const { args } = plan;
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
