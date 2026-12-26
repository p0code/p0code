import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { generateEnvironmentKeyPair } from "@t3tools/relay-tunnel/auth";
import { LinkConflictError, RelayState } from "./state.ts";
import { generatePassword, relaySetupLink } from "./setupLink.ts";

const PASSWORD = "correct horse battery";

async function withState(run: (state: RelayState, path: string) => Promise<void>): Promise<void> {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0relay-connect-"));
  const path = NodePath.join(directory, "state.sqlite");
  const state = new RelayState(path);
  try {
    await run(state, path);
  } finally {
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
}

it("puts the one-time token in the fragment of the relay origin", () => {
  expect(relaySetupLink("relay.test", "a-b_c")).toBe("https://relay.test/#enroll=a-b_c");
});

it("generates passwords well past the minimum", () => {
  const password = generatePassword();
  expect(password).toMatch(/^[A-Za-z0-9_-]{24}$/);
  expect(generatePassword()).not.toBe(password);
});

it("prints only the private link on stdout and requires an unambiguous account", async () => {
  await withState(async (state, path) => {
    const connect = (...args: string[]) =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [
          NodePath.join(import.meta.dirname, "cli.ts"),
          "connect",
          "--state",
          path,
          "--host",
          "Relay.Test.",
          ...args,
        ],
        { encoding: "utf8" },
      );
    const issue = (...args: string[]) => {
      const result = connect(...args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toMatch(/^https:\/\/relay\.test\/#enroll=[A-Za-z0-9_-]{43}$/);
      const token = result.stdout.trim().split("#enroll=")[1]!;
      expect(result.stderr).not.toContain(token);
      return state.enroll(token, generateEnvironmentKeyPair().publicKey);
    };
    expect(issue().userId).toBeNull();
    await state.addUser("admin", PASSWORD);
    expect(issue().userId).toBe("admin");
    await state.addUser("bob", PASSWORD);
    const ambiguous = connect();
    expect(ambiguous.status).toBe(1);
    expect(ambiguous.stdout).toBe("");
    expect(ambiguous.stderr).toContain("--user");
    expect(issue("--user", "bob").userId).toBe("bob");
    expect(connect("--user", "nobody").status).toBe(1);
    expect(connect("--host", "relay.test/path").status).toBe(1);
  });
});

it("enrolls a setup-link machine under its account, once", async () => {
  await withState(async (state) => {
    await state.addUser("admin", PASSWORD);
    expect(() => state.issueToken(undefined, "nobody")).toThrow("Unknown user");
    const first = generateEnvironmentKeyPair().publicKey;
    const second = generateEnvironmentKeyPair().publicKey;
    const token = state.issueToken(undefined, "Admin");
    const env = state.enroll(token, first, "laptop1");
    expect(env.userId).toBe("admin");
    expect(() => state.enroll(token, second, "desktop1")).toThrow("Invalid or expired");
    const desktop = state.enroll(state.issueToken(undefined, "admin"), second, "desktop1");
    // Machines linked to the same account find each other, as with password sign-in.
    expect(state.peersFor(desktop)).toEqual(["laptop1"]);
    // Re-linking the same key keeps its slug, like the password path.
    expect(state.enroll(state.issueToken(undefined, "admin"), first).slug).toBe("laptop1");
    // A key that already belongs to a token-only enrollment is not taken over.
    const orphan = generateEnvironmentKeyPair().publicKey;
    state.enroll(state.issueToken(), orphan, "orphan1");
    expect(() => state.enroll(state.issueToken(undefined, "admin"), orphan)).toThrow(
      LinkConflictError,
    );
  });
});

it("invalidates unused setup links when the account is removed", async () => {
  await withState(async (state) => {
    await state.addUser("admin", PASSWORD);
    const token = state.issueToken(undefined, "admin");
    state.removeUser("admin");
    await state.addUser("admin", PASSWORD);
    expect(() => state.enroll(token, generateEnvironmentKeyPair().publicKey, "laptop1")).toThrow(
      "Invalid or expired",
    );
  });
});
