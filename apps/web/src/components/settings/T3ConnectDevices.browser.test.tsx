import { BridgeError, EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useT3ConnectDevices } from "../../state/t3Connect";
import { T3ConnectDeviceRows } from "./T3ConnectDevices";

const request = vi.hoisted(() => vi.fn());
const device = {
  environmentId: EnvironmentId.make("box"),
  label: "Box",
  httpBaseUrl: "https://box.example",
  online: true,
  current: false,
};
const prefill = {
  environmentId: device.environmentId,
  label: device.label,
  host: device.httpBaseUrl,
};

vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => request }));
vi.mock(import("../../state/t3Connect"), async (original) => ({
  ...(await original()),
  useT3ConnectDevices: vi.fn(),
}));

async function setup(bridgeEnvironmentId: EnvironmentId | null = EnvironmentId.make("bridge")) {
  request.mockReset();
  vi.mocked(useT3ConnectDevices).mockReturnValue({
    bridgeEnvironmentId,
    signedIn: true,
    devices: [device],
    error: null,
    isPending: false,
    refresh: vi.fn(),
  });
  const onPair = vi.fn();
  const screen = await render(
    <T3ConnectDeviceRows savedEnvironmentIds={new Set()} onPair={onPair} />,
  );
  return Object.assign(screen, { onPair });
}

it("offers manual pairing in the device menu without requesting a code", async () => {
  await using screen = await setup();
  await expect.element(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
  await expect
    .element(screen.getByRole("button", { name: "Pair with code" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "More actions for Box" }).click();
  expect(screen.onPair).not.toHaveBeenCalled();
  await page.getByRole("menuitem", { name: "Pair with code" }).click();
  expect(screen.onPair).toHaveBeenCalledExactlyOnceWith(prefill);
  expect(request).not.toHaveBeenCalled();
});

it("keeps pairing failures inline and offers manual pairing alongside retry", async () => {
  await using screen = await setup();
  const code = { host: device.httpBaseUrl, pairingCode: "123456" };
  const pending = Promise.withResolvers<unknown>();
  request
    .mockResolvedValueOnce({ _tag: "Success", value: code })
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new Error("Get a pairing code from the other machine.")),
    });
  await screen.getByRole("button", { name: "Connect" }).click();
  await expect.element(screen.getByRole("status", { name: "Loading" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "More actions for Box" })).toBeDisabled();
  expect(request).toHaveBeenLastCalledWith({
    ...code,
    expectedEnvironmentId: device.environmentId,
  });
  pending.resolve({ _tag: "Failure", cause: Cause.fail(new Error("Wrong environment.")) });
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Wrong environment.");
  await expect.element(screen.getByRole("button", { name: "Pair with code" })).toBeEnabled();
  expect(screen.onPair).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Retry" }).click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Get a pairing code from the other machine.");
  expect(screen.onPair).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Pair with code" }).click();
  expect(screen.onPair).toHaveBeenCalledExactlyOnceWith(prefill);
  expect(request).toHaveBeenCalledTimes(3);
});

it("offers manual pairing directly when the bridge is unavailable", async () => {
  await using screen = await setup(null);
  await expect.element(screen.getByRole("button", { name: "Connect" })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Pair with code" }).click();
  expect(screen.onPair).toHaveBeenCalledExactlyOnceWith(prefill);
  expect(request).not.toHaveBeenCalled();
});

it("uses the full-access link's own address when an older bridge rejects a device sign-in", async () => {
  await using screen = await setup();
  const host = "https://trusted.example";
  request
    .mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(
        new BridgeError({
          message:
            "T3 Connect rejected this sign-in for automatic pairing. Choose Pair with code and enter a code from the other machine.",
        }),
      ),
    })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: {
        type: "credential",
        environmentId: device.environmentId,
        urls: [host],
        credential: "LINK",
      },
    })
    .mockResolvedValueOnce({ _tag: "Success", value: true })
    .mockResolvedValueOnce({ _tag: "Success", value: device.environmentId });
  await screen.getByRole("button", { name: "Connect" }).click();
  await vi.waitFor(() =>
    expect(request).toHaveBeenLastCalledWith({
      host,
      pairingCode: "LINK",
      expectedEnvironmentId: device.environmentId,
    }),
  );
  expect(screen.onPair).not.toHaveBeenCalled();
});
