import type { ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import { type AuthMcpClientAccess, EnvironmentId, mcpApprovalCode } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { fake, Children } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  fake: {
    scopes: new Set<string>(),
    capabilities: { selfRelay: true, mcpApprovalCodes: true },
    httpBaseUrl: "http://192.168.1.5:3773",
    relayWorks: true,
    sessions: [] as Array<object>,
    create: vi.fn(),
    revokeCode: vi.fn(),
    revokeClient: vi.fn(),
    share: vi.fn(async (_content: { message: string }) => {}),
    confirm: vi.fn(),
    alert: vi.fn(),
  },
}));

vi.mock("react-native", () => ({ View: Children, Share: { share: fake.share } }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: (value: unknown) => value }));
vi.mock("../settings/settings-navigation", () => ({ openSettings: vi.fn() }));
vi.mock("../../state/auth", () => ({
  authEnvironment: {
    createPairingCredential: fake.create,
    revokePairingLink: fake.revokeCode,
    revokeClient: fake.revokeClient,
    accessChanges: () => "access",
  },
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { relayStatus: () => "relay" } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({ environment: { capabilities: fake.capabilities } }),
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ presentation: null }),
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => null },
  sessionHasScope: (_session: unknown, scope: string) => fake.scopes.has(scope),
  useEnvironmentScope: (_id: string, scope: string) => fake.scopes.has(scope),
  usePreparedConnection: () => Option.some({ httpBaseUrl: fake.httpBaseUrl }),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: "access" | "relay" | null) => ({
    error: null,
    isPending: false,
    refresh: () => {},
    data:
      query === "access"
        ? { type: "snapshot", payload: { clientSessions: fake.sessions } }
        : query === "relay"
          ? {
              linked: true,
              connected: fake.relayWorks,
              certificate: "ready",
              problem: null,
              publicOrigin: "https://mac.relay.test",
            }
          : null,
  }),
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: async () => true }));
vi.mock("../../components/ui/Dialog", () => ({ alert: fake.alert, confirm: fake.confirm }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Children }));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: (props: { label: string; disabled: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));

import { shareableMcpUrl } from "@t3tools/client-runtime/state/guest-share";
import { type McpApprovalState, ThreadMcpShare } from "./ThreadMcpShare";

const environmentId = EnvironmentId.make("mac");
const ADMIN_SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "source-control:write",
  "access:read",
  "access:write",
  "relay:read",
];
const issued = (issuedAccess: AuthMcpClientAccess | null, credential: string) => ({
  _tag: "Success",
  value: {
    id: "code-1",
    credential,
    expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
    ...(issuedAccess === null ? {} : { access: issuedAccess }),
  },
});

function Harness() {
  const [approval, setApproval] = useState<McpApprovalState>({ status: "idle" });
  return (
    <ThreadMcpShare environmentId={environmentId} approval={approval} setApproval={setApproval} />
  );
}

async function setup(scopes: ReadonlyArray<string> = ADMIN_SCOPES) {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fake.scopes = new Set(scopes);
  fake.capabilities = { selfRelay: true, mcpApprovalCodes: true };
  fake.httpBaseUrl = "http://192.168.1.5:3773";
  fake.relayWorks = true;
  fake.sessions = [];
  fake.revokeCode.mockResolvedValue({ _tag: "Success", value: { revoked: true } });
  fake.revokeClient.mockResolvedValue({ _tag: "Success", value: { revoked: true } });
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => act(async () => root.render(<Harness />));
  const find = (label: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === label);
  const press = (label: string) =>
    act(async () => {
      const button = find(label);
      expect(button, label).toBeDefined();
      button!.click();
    });
  return {
    container,
    render,
    find,
    press,
    [Symbol.asyncDispose]: async () => {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

it("shares a bare link, and issues a read-only code only when asked", async () => {
  await using screen = await setup();
  const code = mcpApprovalCode("read-only", "ABCDEFGH2345");
  fake.create.mockResolvedValue(issued("read-only", code));
  await screen.render();
  expect(screen.container.textContent).toContain("https://mac.relay.test/mcp");
  expect(fake.create).not.toHaveBeenCalled();

  await screen.press("Create approval code");
  expect(fake.create).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { access: "read-only" },
  });
  expect(screen.container.textContent).toContain(code);

  await screen.press("Share MCP link");
  expect(fake.share.mock.calls[0]![0].message).toContain("https://mac.relay.test/mcp");
  expect(JSON.stringify(fake.share.mock.calls)).not.toContain(code);

  await screen.press("Cancel code");
  expect(fake.revokeCode).toHaveBeenCalledWith({ environmentId, input: { id: "code-1" } });
  expect(screen.container.textContent).not.toContain(code);
});

it.each([
  ["a plain pairing credential", issued(null, "ABCDEFGH2345")],
  ["a broader level", issued("full-access", mcpApprovalCode("full-access", "ABCDEFGH2345"))],
])("cancels and never shows %s the host returned instead", async (_name, result) => {
  await using screen = await setup();
  fake.create.mockResolvedValue(result);
  await screen.render();
  await screen.press("Create approval code");
  expect(fake.revokeCode).toHaveBeenCalledWith({ environmentId, input: { id: "code-1" } });
  expect(screen.container.textContent).not.toContain("ABCDEFGH2345");
  expect(screen.container.textContent).toContain("it was cancelled");
});

it("asks before issuing full access", async () => {
  await using screen = await setup();
  await screen.render();
  await screen.press("Full access");
  await screen.press("Create approval code");
  expect(fake.confirm).toHaveBeenCalledOnce();
  expect(fake.create).not.toHaveBeenCalled();
});

it("offers no level the phone's session does not hold", async () => {
  await using screen = await setup(["orchestration:read", "access:write", "relay:read"]);
  await screen.render();
  expect(screen.find("Read only")!.disabled).toBe(false);
  expect(screen.find("Auto")!.disabled).toBe(true);
  expect(screen.find("Full access")!.disabled).toBe(true);
});

it.each(["no access permission", "an older host"])("offers no code with %s", async (reason) => {
  await using screen = await setup(
    reason === "an older host" ? ADMIN_SCOPES : ["orchestration:read", "relay:read"],
  );
  if (reason === "an older host") fake.capabilities.mcpApprovalCodes = false;
  await screen.render();
  expect(screen.find("Create approval code")).toBeUndefined();
  expect(screen.find("Share MCP link")).toBeDefined();
});

it("offers setup instead of a link when only a LAN address is known", async () => {
  await using screen = await setup();
  fake.relayWorks = false;
  await screen.render();
  expect(screen.find("Share MCP link")).toBeUndefined();
  expect(screen.find("Create approval code")).toBeUndefined();
  expect(screen.find("Open environment settings")).toBeDefined();
});

it("lists only agent sessions and revokes one after confirmation", async () => {
  await using screen = await setup();
  const session = (sessionId: string, subject: string, label: string) => ({
    sessionId,
    subject,
    scopes: ["orchestration:read"],
    client: { label },
    expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
  });
  fake.sessions = [
    session("muse", "mcp-client", "Muse"),
    session("laptop", "one-time-token", "Laptop"),
  ];
  await screen.render();
  expect(screen.container.textContent).toContain("Muse");
  expect(screen.container.textContent).not.toContain("Laptop");
  await screen.press("Revoke");
  expect(fake.revokeClient).not.toHaveBeenCalled();
  await act(async () => fake.confirm.mock.calls[0]![0].onConfirm());
  expect(fake.revokeClient).toHaveBeenCalledWith({
    environmentId,
    input: { sessionId: "muse" },
  });
});

it("shares only an https origin other devices can use", () => {
  const url = (relayOrigin: string | null, connectedHttpBaseUrl: string | null) =>
    shareableMcpUrl({
      relayOrigin,
      connectedHttpBaseUrl,
      entry: null as ConnectionCatalogEntry | null,
    });
  expect(url("https://relay.test", "https://mac.ts.net")).toBe("https://relay.test/mcp");
  expect(url(null, "https://user:secret@mac.ts.net/?token=x#y")).toBe("https://mac.ts.net/mcp");
  expect(url(null, "http://100.64.0.2:3773")).toBeNull();
  expect(url(null, "https://localhost:3773")).toBeNull();
});
