import "~/index.css";
import { SecretRequestError } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ThreadKeysDialogHost } from "./ThreadKeysDialog";

const state = vi.hoisted(() => ({
  granted: true,
  list: vi.fn(),
  change: vi.fn(),
}));
vi.mock("./threadKeysDialogState", () => ({
  threadKeysDialogAtom: Atom.make({
    threadRef: { environmentId: "remote", threadId: "bot" },
    title: "Inbox",
  }),
  closeThreadKeysDialog: vi.fn(),
}));
vi.mock("~/state/environments", () => ({ useEnvironment: () => ({ label: "Remote machine" }) }));
vi.mock("~/state/session", () => ({
  useEnvironmentScope: (id: string, scope: string) =>
    state.granted && id === "remote" && scope === "providers:manage",
}));
vi.mock("~/state/server", () => ({
  serverEnvironment: { threadKeys: state.change, threadKeyNames: state.list },
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));

it("limits key access to the authorized host and explains unavailable keychain storage", async () => {
  state.granted = false;
  state.list
    .mockReset()
    .mockReturnValue(
      Atom.make(AsyncResult.fail(new SecretRequestError({ reason: "keychain_required" }))),
    );
  {
    await using _screen = await render(<ThreadKeysDialogHost />);
    expect(state.list).not.toHaveBeenCalled();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  }
  state.granted = true;
  await using _screen = await render(<ThreadKeysDialogHost />);
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(page.getByRole("alert").element().textContent).toContain("Enable OS keychain");
  expect(state.list).toHaveBeenCalledWith({ environmentId: "remote", input: { threadId: "bot" } });
  await expect.element(page.getByRole("button", { name: "Add key" })).not.toBeInTheDocument();
});

it("clears a failed submission and requires fresh file consent on replacement", async () => {
  state.granted = true;
  state.list.mockReturnValue(
    Atom.make(AsyncResult.success([{ name: "OLD_KEY", allowFile: true }])),
  );
  state.change
    .mockReset()
    .mockResolvedValueOnce(AsyncResult.fail(new Error("private-test-value")))
    .mockResolvedValue(AsyncResult.success([]));
  await using _screen = await render(<ThreadKeysDialogHost />);
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("Inbox · Remote machine")).toBeVisible();
  await dialog.getByRole("button", { name: "Add key" }).click();
  await dialog.getByLabelText("Key name").fill("NEW_KEY");
  const value = dialog.getByLabelText("Secret value");
  await value.fill("private-test-value");
  await dialog.getByRole("button", { name: "Add key" }).click();
  expect(state.change).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: {
      threadId: "bot",
      action: "add",
      name: "NEW_KEY",
      secret: "private-test-value",
      allowFile: false,
    },
  });
  await expect.element(value).toHaveValue("");
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  expect(dialog.element().textContent).not.toContain("private-test-value");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.getByRole("button", { name: "Replace" }).click();
  await expect.element(dialog.getByRole("checkbox")).not.toBeChecked();
  await dialog.getByRole("checkbox").click();
  await value.fill("new-test-value");
  await dialog.getByRole("button", { name: "Replace key" }).click();
  expect(state.change).toHaveBeenLastCalledWith({
    environmentId: "remote",
    input: {
      threadId: "bot",
      action: "replace",
      name: "OLD_KEY",
      secret: "new-test-value",
      allowFile: true,
    },
  });
  await dialog.getByRole("button", { name: "Remove" }).click();
  expect(state.change).toHaveBeenCalledTimes(2);
  await dialog.getByRole("button", { name: "Remove key" }).click();
  expect(state.change).toHaveBeenLastCalledWith({
    environmentId: "remote",
    input: { threadId: "bot", action: "remove", name: "OLD_KEY" },
  });
});
