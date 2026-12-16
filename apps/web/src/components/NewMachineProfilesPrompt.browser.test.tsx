import { AccountProfileId, EnvironmentId, type AccountProfile } from "@t3tools/contracts";
import { newAccountProfile, profilesMissingEnvironment } from "@t3tools/shared/accountProfiles";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../test/render";
import { MachineProfilesDialog, NewMachineProfilesPrompt } from "./NewMachineProfilesPrompt";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const machines = [{ environmentId: local, label: "Local" }];
const profiles = [
  newAccountProfile(AccountProfileId.make("personal"), "Personal", [local]),
  newAccountProfile(AccountProfileId.make("school"), "School", [local]),
  newAccountProfile(AccountProfileId.make("all"), "All", []),
];
const update = vi.fn();
vi.mock("../state/environments", () => ({
  usePrimaryEnvironmentId: () => local,
  useEnvironments: () => ({ isReady: true, environments: [...machines] }),
  readEnvironment: () => ({ serverConfig: { settings: { accountProfiles: profiles } } }),
}));
vi.mock("../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../hooks/useSettings", () => ({
  usePrimarySettings: (select: (settings: { accountProfiles: AccountProfile[] }) => unknown) =>
    select({ accountProfiles: profiles }),
  useUpdatePrimarySettings: () => update,
}));

it("allows a dismissed machine to be added later without changing other profiles", async () => {
  await using screen = await render(<NewMachineProfilesPrompt />);
  machines.push({ environmentId: remote, label: "Desktop" });
  await screen.rerender(<NewMachineProfilesPrompt />);
  await page.getByRole("button", { name: "Not now" }).click();
  await screen.rerender(<NewMachineProfilesPrompt />);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(update).not.toHaveBeenCalled();

  await screen.rerender(
    <MachineProfilesDialog
      environmentId={remote}
      label="Desktop"
      missing={profilesMissingEnvironment(profiles, remote)}
      onClose={vi.fn()}
    />,
  );
  await expect.element(page.getByRole("checkbox", { name: "All" })).not.toBeInTheDocument();
  await page.getByRole("checkbox", { name: "School" }).click();
  profiles.push(newAccountProfile(AccountProfileId.make("other"), "Other", [local]));
  await page.getByRole("button", { name: "Add", exact: true }).click();
  expect(update).toHaveBeenCalledExactlyOnceWith({
    accountProfiles: [
      { ...profiles[0], linkedEnvironmentIds: [local, remote] },
      ...profiles.slice(1),
    ],
  });
});
