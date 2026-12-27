import "~/index.css";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Result from "effect/Result";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { GuestShareDialogHost } from "./GuestShareControls";

const state = vi.hoisted(() => ({
  mint: vi.fn(),
  guest: vi.fn(),
  revoke: vi.fn(),
  copy: vi.fn(),
}));
vi.mock("./guestShareDialogState", () => ({
  guestShareDialogThreadAtom: Atom.make({ environmentId: "remote", threadId: "thread" }),
}));
vi.mock("./guestShareAvailability", () => ({ canShareWithGuestAtom: () => Atom.make(true) }));
vi.mock("~/assets/assetUrls", () => ({}));
vi.mock("~/state/use-orchestration-command", () => ({}));
vi.mock("~/state/threads", () => ({}));
vi.mock("~/state/assets", () => ({}));
vi.mock("./ExpandedImagePreview", () => ({}));
vi.mock("./GuestMessageAttachments", () => ({}));
vi.mock("~/state/entities", () => ({ useQuietThreadProjection: () => null }));
vi.mock("~/state/managedPolicy", () => ({ useManagedPolicy: () => undefined }));
vi.mock("~/state/environments", () => ({
  useEnvironment: (environmentId: string) => ({
    environmentId,
    label: "Work",
    connection: { phase: "connected" },
    entry: null,
    serverConfig: {
      environment: {
        publicOrigin: "https://work.example.test",
        capabilities: { mcpApprovalCodes: true },
      },
    },
  }),
}));
vi.mock("~/state/session", () => ({
  useEnvironmentScope: (_id: string, scope: string) => scope === "access:write",
  useEnvironmentSessionState: () => ({
    data: { authenticated: true, permissions: ["access:write", "orchestration:read"] },
  }),
  usePreparedConnection: () => Option.some({ httpBaseUrl: "http://localhost:3773" }),
}));
vi.mock("~/state/peerPairingCode", () => ({ mintMcpApprovalCodeOn: state.mint }));
vi.mock("~/state/server", () => ({ serverEnvironment: { createGuestShare: state.guest } }));
vi.mock("~/state/auth", () => ({ authEnvironment: { revokePairingLink: state.revoke } }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("~/hooks/useCopyToClipboard", () => ({
  namedClipboardTarget: (name: string) => name,
  useCopyToClipboard: () => ({ copyToClipboard: state.copy }),
}));

it("keeps the guest invite separate from an agent URL, and limits approval to the held scopes", async () => {
  vi.clearAllMocks();
  state.revoke.mockResolvedValue({ _tag: "Success", value: { revoked: true } });
  state.guest.mockResolvedValue({
    _tag: "Success",
    value: { url: "https://work.example.test/guest#invite" },
  });
  state.mint.mockResolvedValue(
    Result.succeed({
      id: "approval",
      credential: "READ-Q8RZ3NWD5KTC",
      access: "read-only",
      expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
    }),
  );
  await using _screen = await render(<GuestShareDialogHost />);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Create link").click();
  await expect
    .element(page.getByRole("textbox", { name: "Guest link" }))
    .toHaveValue("https://work.example.test/guest#invite");
  await button("MCP link").click();
  await button("Copy MCP link").click();
  expect(state.copy.mock.calls[0]?.[0]).toBe("https://work.example.test/mcp");
  expect(state.mint).not.toHaveBeenCalled();
  const access = page.getByRole("combobox", { name: "Agent access" });
  await access.click();
  await expect
    .element(page.getByRole("option", { name: "Full access" }))
    .toHaveAttribute("aria-disabled", "true");
  await page.getByRole("option", { name: "Read only" }).click();
  await button("Get code").click();
  await expect.element(page.getByText("READ-Q8RZ3NWD5KTC")).toBeVisible();
  expect(state.mint).toHaveBeenCalledWith("remote", "read-only");
  expect(state.copy).toHaveBeenCalledTimes(1);
  await button("Cancel code").click();
  await expect.element(page.getByText("READ-Q8RZ3NWD5KTC")).not.toBeInTheDocument();
  expect(state.revoke).toHaveBeenCalledWith({ environmentId: "remote", input: { id: "approval" } });
  await button("Guest link").click();
  await expect
    .element(page.getByRole("textbox", { name: "Guest link" }))
    .toHaveValue("https://work.example.test/guest#invite");
  expect(state.guest).toHaveBeenCalledTimes(1);
});
