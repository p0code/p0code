import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { T3ConnectDeviceRows } from "./T3ConnectDevices";

const request = vi.hoisted(() => vi.fn());
const device = {
  environmentId: EnvironmentId.make("box"),
  label: "Box",
  httpBaseUrl: "https://box.example",
  online: true,
  current: false,
};

vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => request }));
vi.mock(import("../../state/t3Connect"), async (original) => ({
  ...(await original()),
  useT3ConnectDevices: () => ({
    bridgeEnvironmentId: EnvironmentId.make("bridge"),
    signedIn: true,
    devices: [device],
    error: null,
    isPending: false,
    refresh: vi.fn(),
  }),
}));

it("keeps pairing failures inline and opens the prefilled dialog only on request", async () => {
  request.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(new Error("Get a pairing code from the other machine.")),
  });
  const onPair = vi.fn();
  await using screen = await render(
    <T3ConnectDeviceRows savedEnvironmentIds={new Set()} onPair={onPair} />,
  );
  await screen.getByRole("button", { name: "Connect" }).click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Get a pairing code from the other machine.");
  expect(request).toHaveBeenCalledTimes(1);
  expect(onPair).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(request).toHaveBeenCalledTimes(2);
  expect(onPair).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Pair with code" }).click();
  expect(onPair).toHaveBeenCalledExactlyOnceWith({
    environmentId: device.environmentId,
    label: device.label,
    host: device.httpBaseUrl,
  });
  expect(request).toHaveBeenCalledTimes(2);
});
