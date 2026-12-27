import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { AddSecretDialog } from "./AddSecretDialog";

const command = vi.hoisted(() => vi.fn());
vi.mock("../settings/SecretSourceInput", () => ({
  SecretSourceSelect: () => null,
  withSecretSourceKinds: () => [],
}));
vi.mock("~/state/session", () => ({ useEnvironmentScope: () => false }));
vi.mock("~/state/server", () => ({
  serverEnvironment: { storePastedSecret: command, configValueAtom: () => Atom.make(undefined) },
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: (value: unknown) => value }));

it("sends a secret only to its server and inserts only the file reference after retry", async () => {
  const file = "/test/secrets/files/0123456789abcdef0123456789abcdef";
  const onAdd = vi.fn(() => true);
  const close = vi.fn();
  command
    .mockResolvedValueOnce({ _tag: "Failure", cause: new Error("private-test-value") })
    .mockResolvedValueOnce({ _tag: "Success", value: { file } });
  await using _screen = await render(
    <AddSecretDialog
      environmentId={EnvironmentId.make("remote")}
      threadId={ThreadId.make("thread")}
      takenNames={["EXISTING"]}
      onAdd={onAdd}
      close={close}
    />,
  );
  const dialog = page.getByRole("dialog");
  await dialog.getByPlaceholder("Paste the secret").fill(" private-test-value ");
  const name = dialog.getByPlaceholder("API_KEY");
  await name.fill("EXISTING");
  const add = dialog.getByRole("button", { name: "Add to message" });
  await expect.element(add).toBeDisabled();
  await name.fill(" TEST_KEY ");
  await add.click();
  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent("Could not save the secret. Try again.");
  expect(dialog.element().textContent).not.toContain("private-test-value");
  expect(onAdd).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  await add.click();
  expect(command).toHaveBeenLastCalledWith({
    environmentId: "remote",
    input: { threadId: "thread", value: " private-test-value " },
  });
  expect(onAdd).toHaveBeenCalledTimes(1);
  expect(onAdd.mock.calls.flat().join(" ")).toContain(file);
  expect(onAdd.mock.calls.flat().join(" ")).not.toContain("private-test-value");
  expect(close).toHaveBeenCalledTimes(1);
});
