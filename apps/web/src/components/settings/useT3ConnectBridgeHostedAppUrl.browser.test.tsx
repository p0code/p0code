import { EnvironmentId, type BridgeStatus } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useT3ConnectBridgeHostedAppUrl } from "./useT3ConnectBridgeHostedAppUrl";

const harness = vi.hoisted(() => ({
  canConfigure: true,
  status: undefined as BridgeStatus | undefined,
  subscribe: vi.fn(),
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => harness.canConfigure,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => ({
    data: atom === null ? undefined : harness.status,
  })) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, t3Connect: harness.subscribe },
  };
});

const environmentId = EnvironmentId.make("environment-bridge");
const status: BridgeStatus = {
  enabled: true,
  account: "howard",
  signedIn: true,
  pendingSignIn: null,
  linked: true,
  tunnel: "connected",
  hostname: "relay.example.com",
  error: null,
  config: {
    relayUrl: "https://relay.t3.codes",
    clerkPublishableKey: "pk_test",
    cliOAuthClientId: "client",
    hostedAppUrl: "https://app.t3.codes",
    pushNotifications: true,
  },
};

function Probe() {
  const hostedAppUrl = useT3ConnectBridgeHostedAppUrl(environmentId);
  return <output data-testid="hosted-app-url">{hostedAppUrl ?? "none"}</output>;
}

it("uses live bridge settings and clears the URL on failure or disablement", async () => {
  harness.canConfigure = true;
  harness.status = status;
  await using screen = await render(<Probe />);
  const output = screen.getByTestId("hosted-app-url");
  await expect.element(output).toHaveTextContent("https://app.t3.codes");

  harness.status = {
    ...status,
    config: { ...status.config, hostedAppUrl: "https://other.example.com" },
  };
  await screen.rerender(<Probe />);
  await expect.element(output).toHaveTextContent("https://other.example.com");

  harness.status = { ...status, tunnel: "failed" };
  await screen.rerender(<Probe />);
  await expect.element(output).toHaveTextContent("none");

  harness.status = { ...status, enabled: false };
  await screen.rerender(<Probe />);
  await expect.element(output).toHaveTextContent("none");
});

it("does not subscribe without relay configuration permission", async () => {
  harness.canConfigure = false;
  harness.subscribe.mockClear();
  harness.status = status;
  await using screen = await render(<Probe />);
  await expect.element(screen.getByTestId("hosted-app-url")).toHaveTextContent("none");
  expect(harness.subscribe).not.toHaveBeenCalled();
});
