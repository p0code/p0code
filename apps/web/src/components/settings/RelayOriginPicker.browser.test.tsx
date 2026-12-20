import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { RelayOriginPicker } from "./RelayOriginPicker";

const status = {
  connected: true,
  deployOrigins: ["https://deploy.example.org"],
  peerOrigins: ["https://home.example.org"],
};
vi.mock("~/state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("~/state/server", () => ({ serverEnvironment: { relayStatus: () => null } }));
vi.mock("~/state/query", () => ({ useEnvironmentQuery: () => ({ data: { ...status } }) }));

it("keeps environment and deploy choices separate and allows BYO after a disconnect", async () => {
  const change = vi.fn();
  const props = {
    environmentId: EnvironmentId.make("local"),
    disabled: false,
    value: "",
    onChange: change,
  };
  await using screen = await render(<RelayOriginPicker {...props} kind="peerOrigins" />);
  const menu = page.getByRole("combobox");
  expect(menu.element().textContent).toContain("home.example.org");
  expect(menu.element().textContent).not.toContain("deploy.example.org");
  await screen.rerender(<RelayOriginPicker {...props} kind="deployOrigins" />);
  await menu.selectOptions("https://deploy.example.org");
  expect(change).toHaveBeenCalledWith("https://deploy.example.org");
  status.connected = false;
  await screen.rerender(
    <RelayOriginPicker {...props} kind="deployOrigins" value="https://deploy.example.org" />,
  );
  await menu.selectOptions("");
  expect(change).toHaveBeenLastCalledWith("");
});
