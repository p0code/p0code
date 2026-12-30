import { Atom, AsyncResult } from "effect/reactivity";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import "~/index.css";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  connectSshEnvironment: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(
    async () => AsyncResult.success(undefined),
  ),
  connectPairing: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  requestCode: vi.fn<(input: unknown) => Promise<unknown>>(),
  requestLinkedCode: vi.fn<(input: unknown) => Promise<unknown>>(),
  requestRelayCode: vi.fn<(input: unknown) => Promise<unknown>>(),
  useAddableMachines: vi.fn(),
  read: vi.fn(),
  save: vi.fn(),
  canWrite: vi.fn(),
  notify: vi.fn(),
  refresh: () => {},
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectSshEnvironment: mocks.connectSshEnvironment as never,
  connectPairing: mocks.connectPairing as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: [],
    isPending: false,
    error: null,
    refresh: mocks.refresh,
  })) as never,
}));
vi.mock(import("~/state/addableMachines"), () => ({
  useAddableMachines: mocks.useAddableMachines as never,
}));
vi.mock(import("~/state/peerLinks"), () => ({
  peerLinkEnvironment: { pairClient: mocks.requestLinkedCode } as never,
}));
vi.mock(import("~/state/server"), () => ({
  primaryServerKeybindingsAtom: Atom.make([]) as never,
  serverEnvironment: {
    updateSettings: mocks.save,
    t3ConnectPair: mocks.requestCode,
    relayPairPeer: mocks.requestRelayCode,
  } as never,
}));

vi.mock(import("../ui/toast"), async (original) => ({
  ...(await original()),
  toastManager: { add: mocks.notify } as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  readEnvironment: mocks.read as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: mocks.canWrite as never,
}));

import { AccountProfileId, EnvironmentId, SelfRelayOperationError } from "@t3tools/contracts";
import { newAccountProfile } from "@t3tools/shared/accountProfiles";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import type { AddableMachine } from "~/state/addableMachines";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

const bridge = EnvironmentId.make("bridge");
const machine = (source: AddableMachine["source"]): AddableMachine => ({
  environmentId: EnvironmentId.make("7f3a-opaque"),
  label: "Studio",
  host: "https://k2j9.example",
  source,
});

function Owner({ prefill = null }: { readonly prefill?: AddEnvironmentPrefill | null }) {
  const [open, setOpen] = useState(prefill !== null);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <ConfirmDialogHost />
      <AddEnvironmentDialog
        open={open}
        prefill={prefill}
        relayEnvironmentId={bridge}
        routeTarget={null}
        error={error}
        savedEnvironments={[]}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

function setup(machines: ReadonlyArray<AddableMachine> = []) {
  mocks.read.mockReset().mockReturnValue(null);
  mocks.canWrite.mockReset().mockReturnValue(true);
  mocks.save.mockReset();
  mocks.notify.mockClear();
  mocks.requestCode.mockReset();
  mocks.requestLinkedCode.mockReset();
  mocks.requestRelayCode.mockReset();
  mocks.useAddableMachines.mockReturnValue({
    machines,
    someUnreachable: false,
    bridgeEnvironmentId: bridge,
    hasAccount: true,
    isPending: false,
    error: null,
    refresh: mocks.refresh,
  });
  mocks.connectSshEnvironment.mockClear();
  mocks.connectPairing.mockClear();
  return stubGlobal("desktopBridge", {});
}

const linkCard = () => page.getByRole("button", { name: /^Pairing link/ });
const studio = () => page.getByRole("button", { name: /^Studio/ });
const openDialog = () => userEvent.click(page.getByRole("button", { name: "Add environment" }));
const submit = () =>
  userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Add environment" }));
const sshCard = () => page.getByRole("button", { name: /^SSH/ });

async function openDialogOnSsh() {
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await userEvent.click(sshCard());
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "true");
}

async function expectDefaultModeAfterReopen() {
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await expect.element(linkCard()).toHaveAttribute("aria-pressed", "true");
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByRole("textbox", { name: "Pairing link" })).toBeInTheDocument();
}

describe("AddEnvironmentDialog", () => {
  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toMatchObject({ expectedEnvironmentId: vm });
  });

  it("connects over SSH to a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.click(sshCard());
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
    expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
      expectedEnvironmentId: vm,
    });
  });

  it("reopens on Pairing link after adding an SSH environment", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce();

    await expectDefaultModeAfterReopen();
  });

  it("connects a T3 Connect machine in one click and shows its name, not its ID or address", async () => {
    using _bridge = setup([machine("t3-connect")]);
    mocks.requestCode.mockResolvedValue(
      AsyncResult.success({ host: "https://k2j9.example", pairingCode: "ONETIME" }),
    );
    await using _screen = await render(<Owner />);

    await openDialog();
    await expect.element(studio()).toHaveTextContent("StudioT3 ConnectConnect");
    await userEvent.click(studio());

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.requestCode).toHaveBeenCalledExactlyOnceWith({
      environmentId: bridge,
      input: { environmentId: "7f3a-opaque" },
    });
    expect(mocks.connectPairing).toHaveBeenCalledExactlyOnceWith({
      host: "https://k2j9.example",
      pairingCode: "ONETIME",
      expectedEnvironmentId: "7f3a-opaque",
    });
  });

  it("offers to add a relay machine to the active profile before requesting a code", async () => {
    const target = machine("self-relay");
    using _bridge = setup([target]);
    const work = newAccountProfile(AccountProfileId.make("work"), "Work", [bridge]);
    const home = newAccountProfile(AccountProfileId.make("home"), "Home", [bridge]);
    const settings = { activeAccountProfileId: work.id, accountProfiles: [work, home] };
    mocks.read.mockReturnValue({ serverConfig: { settings } });
    const saved = Promise.withResolvers<unknown>();
    mocks.save.mockReturnValue(saved.promise);
    mocks.requestLinkedCode.mockResolvedValue(AsyncResult.fail(new Error("Not linked")));
    mocks.requestRelayCode.mockResolvedValue(
      AsyncResult.success({ host: target.host, pairingCode: "ACCOUNT" }),
    );
    await using _screen = await render(<Owner />);
    await openDialog();
    await studio().click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    expect(page.getByRole("alertdialog").element().textContent).toContain("Work");
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.requestLinkedCode).not.toHaveBeenCalled();
    await studio().click();
    await page.getByRole("button", { name: "Confirm" }).click();
    const accountProfiles = [
      { ...work, linkedEnvironmentIds: [bridge, target.environmentId] },
      home,
    ];
    await vi.waitFor(() =>
      expect(mocks.save).toHaveBeenCalledExactlyOnceWith({
        environmentId: bridge,
        input: { patch: { accountProfiles } },
      }),
    );
    expect(mocks.requestRelayCode).not.toHaveBeenCalled();
    saved.resolve(AsyncResult.success({ ...settings, accountProfiles }));
    await vi.waitFor(() =>
      expect(mocks.connectPairing).toHaveBeenCalledExactlyOnceWith({
        host: target.host,
        pairingCode: "ACCOUNT",
        expectedEnvironmentId: target.environmentId,
      }),
    );
  });

  it("does not change profiles or request a code if the active profile changes during confirmation", async () => {
    using _bridge = setup([machine("self-relay")]);
    const work = newAccountProfile(AccountProfileId.make("work"), "Work", [bridge]);
    const home = newAccountProfile(AccountProfileId.make("home"), "Home", [bridge]);
    const settings = { activeAccountProfileId: work.id, accountProfiles: [work, home] };
    mocks.read.mockReturnValue({ serverConfig: { settings } });
    await using _screen = await render(<Owner />);
    await openDialog();
    await studio().click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    mocks.read.mockReturnValue({
      serverConfig: { settings: { ...settings, activeAccountProfileId: home.id } },
    });
    await page.getByRole("button", { name: "Confirm" }).click();
    await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalled());
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.requestLinkedCode).not.toHaveBeenCalled();
    expect(mocks.requestRelayCode).not.toHaveBeenCalled();
  });

  it("does not send a profile denial to the manual pairing form when local settings are stale", async () => {
    using _bridge = setup([machine("self-relay")]);
    mocks.requestLinkedCode.mockResolvedValue(AsyncResult.fail(new Error("Not linked")));
    mocks.requestRelayCode.mockResolvedValue(
      AsyncResult.fail(
        new SelfRelayOperationError({
          message:
            "This machine is not allowed in the active profile. Link it to the profile in Settings to use it here.",
        }),
      ),
    );
    await using _screen = await render(<Owner />);
    await openDialog();
    await studio().click();
    await vi.waitFor(() =>
      expect(mocks.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          description: expect.stringContaining("active profile"),
        }),
      ),
    );
    await expect.element(page.getByPlaceholder("PAIRCODE")).not.toBeInTheDocument();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.connectPairing).not.toHaveBeenCalled();
  });

  it("pairs an unlinked relay machine through the account and checks who answers", async () => {
    using _bridge = setup([machine("self-relay")]);
    mocks.requestLinkedCode.mockResolvedValue(AsyncResult.fail(new Error("Not linked")));
    mocks.requestRelayCode.mockResolvedValue(
      AsyncResult.success({ host: "https://k2j9.example", pairingCode: "ACCOUNT" }),
    );
    await using _screen = await render(<Owner />);

    await openDialog();
    await userEvent.click(studio());

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.requestRelayCode).toHaveBeenCalledExactlyOnceWith({
      environmentId: bridge,
      input: { environmentId: "7f3a-opaque", host: "https://k2j9.example" },
    });
    expect(mocks.connectPairing).toHaveBeenCalledExactlyOnceWith({
      host: "https://k2j9.example",
      pairingCode: "ACCOUNT",
      expectedEnvironmentId: "7f3a-opaque",
    });
  });

  it("says how to allow account pairing when a relay machine refuses, then pairs only with that machine", async () => {
    using _bridge = setup([machine("self-relay")]);
    mocks.requestLinkedCode.mockResolvedValue(AsyncResult.fail(new Error("Not linked")));
    mocks.requestRelayCode.mockResolvedValue(AsyncResult.fail(new Error("Refused")));
    await using _screen = await render(<Owner />);

    await openDialog();
    await userEvent.click(studio());
    await expect.element(page.getByRole("heading", { name: "Connect to Studio" })).toBeVisible();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "Enter a pairing code or check Settings → Sharing & access → Self-hosted relay → Allow account pairing on the other machine.",
      );
    expect(mocks.connectPairing).not.toHaveBeenCalled();
    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "TYPED");
    await submit();

    await vi.waitFor(() =>
      expect(mocks.connectPairing).toHaveBeenCalledExactlyOnceWith({
        host: "https://k2j9.example",
        pairingCode: "TYPED",
        expectedEnvironmentId: "7f3a-opaque",
      }),
    );
  });

  it("does not redeem a code that arrives after the dialog closes", async () => {
    using _bridge = setup([machine("t3-connect")]);
    const issued = Promise.withResolvers<unknown>();
    mocks.requestCode.mockReturnValue(issued.promise);
    await using _screen = await render(<Owner />);

    await openDialog();
    await userEvent.click(studio());
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    issued.resolve(AsyncResult.success({ host: "https://k2j9.example", pairingCode: "LATE" }));
    await issued.promise;
    await openDialog();
    await expect.element(studio()).toBeEnabled();
    expect(mocks.connectPairing).not.toHaveBeenCalled();
  });

  it("pairs from an app link and refuses a link without a code", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialog();
    const field = page.getByRole("textbox", { name: "Pairing link" });
    await userEvent.fill(field, "https://box.example/");
    await submit();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "That link has no pairing code. Paste the whole link, or use Host and code.",
      );
    expect(mocks.connectPairing).not.toHaveBeenCalled();

    const url = encodeURIComponent("https://box.example/pair#token=CODE");
    await userEvent.fill(field, `t3code://pair#pairingUrl=${url}`);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(mocks.connectPairing).toHaveBeenCalledExactlyOnceWith({
        host: "https://box.example",
        pairingCode: "CODE",
      }),
    );
  });
});
