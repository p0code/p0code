import { EnvironmentId, type SelfRelayStatus } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { SelfRelaySettings } from "./SelfRelaySettings";

const mocks = vi.hoisted(() => ({
  status: null as unknown,
  command: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({ label: "Studio Mac" })) as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: mocks.status,
    error: null,
    isPending: false,
    refresh: mocks.refresh,
  })) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const command = (name: string) => ({ name, permissionAtom: () => Atom.make(true) }) as never;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      relayLink: command("link"),
      relaySetAccountPairing: command("pairing"),
      relayUnlink: command("unlink"),
      relayUnexposePort: command("unexpose"),
      relayPortLink: command("portLink"),
    },
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { name: string }) => (input: unknown) =>
    mocks.command(command.name, input)) as never,
}));

const environmentId = EnvironmentId.make("local");
const linked: SelfRelayStatus = {
  slug: "studio",
  linked: true,
  connected: true,
  relayUrl: "https://relay.test",
  publicOrigin: "https://studio.relay.test",
  certificate: "ready",
  problem: null,
  acmeAccountUri: "https://acme.test/1",
  caaRecords: ['studio.relay.test CAA 0 issue "letsencrypt.org"'],
  publicHosts: false,
  publicDomain: null,
  ports: [],
};

const open = async (status: SelfRelayStatus) => {
  mocks.command.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mocks.refresh.mockReset();
  mocks.status = status;
  const screen = await render(<SelfRelaySettings environmentId={environmentId} />);
  await screen.getByRole("button", { name: /^Self-hosted relay/ }).click();
  if (status.linked) await expect.element(screen.getByText("Studio Mac")).toBeVisible();
  return screen;
};

it("shows the machine and its encryption, with no sharing forms and pinning folded", async () => {
  await using screen = await open(linked);
  await expect.element(screen.getByText("https://studio.relay.test")).toBeVisible();
  await expect.element(screen.getByText(/^End to end/)).toBeVisible();
  await expect.element(screen.getByText(/CAA 0 issue/)).not.toBeVisible();
  expect(
    screen.container.querySelectorAll("input:not([type=checkbox]), [role=combobox]"),
  ).toHaveLength(0);
});

it("defaults new relay links to account pairing and lets the owner require a code", async () => {
  await using screen = await open({
    ...linked,
    linked: false,
    connected: false,
    slug: null,
    relayUrl: null,
    publicOrigin: null,
    certificate: "unlinked",
  });
  const pairing = screen.getByRole("switch", { name: "Allow account pairing" });
  await expect.element(pairing).toBeChecked();
  await screen
    .getByLabelText("Relay URL or setup link")
    .fill("https://relay.test/#enroll=test-token");
  await pairing.click();
  await screen.getByRole("button", { name: "Link relay", exact: true }).click();
  expect(mocks.command).toHaveBeenCalledWith("link", {
    environmentId,
    input: { relayUrl: "https://relay.test", token: "test-token", allowAccountPairing: false },
  });
});

it("binds account pairing consent to the displayed machine, relay and account", async () => {
  await using screen = await open({
    ...linked,
    accountName: "studio-owner",
    accountPairingEnabled: false,
  });
  const toggle = screen.getByRole("switch", { name: "Allow account pairing" });
  await expect.element(toggle).not.toBeChecked();
  await toggle.click();
  expect(mocks.command).toHaveBeenCalledWith("pairing", {
    environmentId,
    input: {
      slug: linked.slug,
      relayUrl: linked.relayUrl,
      accountName: "studio-owner",
      enabled: true,
    },
  });
  expect(mocks.refresh).toHaveBeenCalled();
});

it("never shows certificate records for a relay behind a reverse proxy", async () => {
  await using screen = await open({ ...linked, behindProxy: true });
  await expect.element(screen.getByText(/^Reverse proxy/)).toBeVisible();
  await expect
    .element(screen.getByRole("switch", { name: "Allow account pairing" }))
    .toBeDisabled();
  await expect.element(screen.getByText(/Update the relay and p0code/)).toBeVisible();
  expect(screen.container.textContent).not.toContain("CAA");
});

it("shows the reported certificate problem with a remedy, and links again without unlinking", async () => {
  const problem =
    "The relay switched to reverse-proxy mode. The proxy and relay can read traffic. If you trust both, link the relay again.";
  await using screen = await open({
    ...linked,
    certificate: "error",
    behindProxy: true,
    tlsModeChanged: true,
    problem,
  });
  await expect.element(screen.getByText(problem)).toBeVisible();
  expect(screen.container.textContent).not.toContain("CAA");
  await screen.getByRole("button", { name: "Link again" }).click();
  await expect
    .element(screen.getByLabelText("Relay URL or setup link"))
    .toHaveValue("https://relay.test");
  await screen.getByLabelText("Username").fill("howard");
  await screen.getByLabelText("Password").fill("secret");
  await screen.getByRole("button", { name: "Sign in and link" }).click();
  await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
  expect(mocks.command.mock.calls).toEqual([
    [
      "link",
      {
        environmentId,
        input: {
          relayUrl: "https://relay.test",
          username: "howard",
          password: "secret",
          allowAccountPairing: false,
        },
      },
    ],
  ]);
});

it("keeps shared ports visible and revocable outside the relay card", async () => {
  await using screen = await open({
    ...linked,
    ports: [
      {
        port: 3000,
        access: "link",
        origin: "https://3000-studio.relay.test",
        expiresAt: Date.parse("2999-01-01T00:00:00Z"),
      },
    ],
  });
  await screen.getByRole("button", { name: /Ports shared through the relay/ }).click();
  await expect.element(screen.getByText(/Anyone with the link/)).toBeVisible();
  await screen.getByRole("button", { name: "Stop sharing port 3000" }).click();
  expect(mocks.command).toHaveBeenCalledWith("unexpose", { environmentId, input: { port: 3000 } });
  await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
});
