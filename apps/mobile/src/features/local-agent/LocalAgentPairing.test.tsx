import { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SelfRelaySection } from "../connection/SelfRelaySection";
import { LocalAgentPairing } from "./LocalAgentPairing.android";
import {
  IDENTITY_SCRIPT,
  LOCAL_ORIGIN,
  PAIR_SCRIPT,
  PAIR_RELAY_HOST_SCRIPT,
  SAVED_ID_SCRIPT,
  START_SCRIPT,
  STATUS_SCRIPT,
  STOP_SCRIPT,
} from "./termuxScripts";

const ok = (stdout = "") => ({ stdout, stderr: "", exitCode: 0, error: null });
const native = vi.hoisted(() => ({
  isTermuxInstalled: vi.fn(() => true),
  hasPermission: vi.fn(() => true),
  requestPermission: vi.fn(async () => ({ granted: true })),
  openTermux: vi.fn(() => true),
  launch: vi.fn(),
  run: vi.fn(),
}));
vi.mock("../../components/ui/ListToggleRow", () => ({
  ListToggleRow: ({
    label,
    onValueChange,
  }: {
    label: string;
    onValueChange: (value: boolean) => void;
  }) => <button onClick={() => onValueChange(true)}>{label}</button>,
}));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => native }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
const { ui, relay, pair, share, Children } = vi.hoisted(() => {
  const command = () => Object.assign(vi.fn(), { permissionAtom: () => true });
  return {
    ui: { linked: false, connected: false, certificate: "pending", allowAccess: true },
    relay: {
      relayStatus: vi.fn(),
      relayLink: command(),
      relaySetAccountPairing: command(),
      relayUnlink: command(),
      relayExposePort: command(),
      relayUnexposePort: command(),
      relayPortLink: command(),
    },
    pair: vi.fn(),
    share: vi.fn(),
    Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  };
});
vi.mock("../../state/server", () => ({ serverEnvironment: relay }));
vi.mock("../../state/auth", () => ({ authEnvironment: { createPairingCredential: pair } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({ environment: { capabilities: { selfRelay: true } } }),
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (_id: string, scope: string) => scope !== "access:write" || ui.allowAccess,
  environmentSession: { sessionStateAtom: () => true },
  sessionHasScope: () => true,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: boolean, select?: (value: boolean) => boolean) =>
    select ? select(atom) : atom,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    isSuccess: true,
    data: {
      ...ui,
      publicOrigin: "https://phone.example.org",
      caaRecords: [],
      ports: [],
      problem: null,
    },
    refresh: vi.fn(),
  }),
}));
vi.mock("../settings/components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled: boolean;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("react-native-svg", () => ({ default: () => <svg />, Path: () => null }));
vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
  View: Children,
  Share: { share },
  TextInput: ({
    value,
    secureTextEntry,
    onChangeText,
  }: {
    value: string;
    secureTextEntry?: boolean;
    onChangeText: (text: string) => void;
  }) => (
    <input
      type={secureTextEntry ? "password" : "text"}
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
      readOnly
    />
  ),
}));

function setupScreen() {
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(async () => {
      const button = [...container.querySelectorAll("button")].find(
        (item) => item.textContent === label,
      );
      expect(button).toBeDefined();
      button?.click();
    });
  return { container, root, press };
}

it("runs nothing until asked, then starts the Termux server and pairs over loopback", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ environmentId: "local" })),
  );
  native.run.mockClear().mockImplementation(async (script: string) => {
    if (script === STATUS_SCRIPT) return { ...ok(), exitCode: 1 };
    if (script === IDENTITY_SCRIPT) return ok("local");
    if (script === PAIR_SCRIPT || script === PAIR_RELAY_HOST_SCRIPT)
      return ok('{"credential":"one-time"}');
    return ok("installed");
  });
  const { container, root, press } = setupScreen();
  const onPair = vi.fn(async () => true);
  try {
    act(() => root.render(<LocalAgentPairing disabled={false} onPair={onPair} />));
    expect(native.run).not.toHaveBeenCalled();
    await press("Set up");
    expect(native.run).not.toHaveBeenCalled();
    await press("Start and connect");
    expect(native.launch).toHaveBeenCalledWith(START_SCRIPT, "p0code server");
    expect(onPair).toHaveBeenCalledWith(LOCAL_ORIGIN, "one-time");
    expect(native.run.mock.calls.some(([script]) => script === PAIR_SCRIPT)).toBe(true);
    await press("Allow relay setup");
    await press("Connect");
    expect(native.run.mock.calls.some(([script]) => script === PAIR_RELAY_HOST_SCRIPT)).toBe(true);
    native.run.mockClear();
    onPair.mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ environmentId: "other" })),
    );
    await press("Connect");
    expect(container.textContent).toContain("does not match");
    expect(native.run.mock.calls.some(([script]) => script === PAIR_SCRIPT)).toBe(false);
    expect(onPair).not.toHaveBeenCalled();
    expect(native.run.mock.calls.some(([script]) => script === PAIR_RELAY_HOST_SCRIPT)).toBe(false);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("resumes only the saved Termux host and stops only its verified process, without pairing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let persisted = "other";
  let running = "saved";
  let listener = "saved";
  vi.stubGlobal("fetch", async () => Response.json({ environmentId: listener }));
  native.launch.mockClear();
  native.run.mockClear().mockImplementation(async (script: string) => {
    if (script === SAVED_ID_SCRIPT) return ok(persisted);
    if (script === STATUS_SCRIPT) return { ...ok(), exitCode: 1 };
    if (script === IDENTITY_SCRIPT) return ok(running);
    return ok("installed");
  });
  const { root, press } = setupScreen();
  const onResume = vi.fn(async () => {});
  const onStop = vi.fn(async () => {});
  try {
    act(() =>
      root.render(
        <LocalAgentPairing
          disabled={false}
          environmentId={EnvironmentId.make("saved")}
          onResume={onResume}
          onStop={onStop}
        />,
      ),
    );
    await press("Start or resume");
    expect(native.launch).not.toHaveBeenCalled();
    persisted = "saved";
    listener = "other";
    await press("Start or resume");
    expect(onResume).not.toHaveBeenCalled();
    await press("Stop local server");
    expect(native.run.mock.calls.some(([script]) => script === STOP_SCRIPT)).toBe(false);
    listener = "saved";
    await press("Start or resume");
    expect(native.launch).toHaveBeenCalledWith(START_SCRIPT, "p0code server");
    expect(onResume).toHaveBeenCalledOnce();
    expect(native.run.mock.calls.some(([script]) => script.includes("auth pairing"))).toBe(false);
    running = "other";
    await press("Stop local server");
    expect(native.run.mock.calls.some(([script]) => script === STOP_SCRIPT)).toBe(false);
    expect(onStop).not.toHaveBeenCalled();
    running = "saved";
    await press("Stop local server");
    expect(native.run.mock.calls.some(([script]) => script === STOP_SCRIPT)).toBe(true);
    expect(onStop).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps enrollment private, gates pairing on readiness and shares only the chosen link", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("phone");
  const { container, root, press } = setupScreen();
  const render = () => act(() => root.render(<SelfRelaySection environmentId={environmentId} />));
  const enter = (selector: string, value: string) =>
    act(() => {
      const input = container.querySelector<HTMLInputElement>(selector)!;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  relay.relayLink.mockResolvedValue({ _tag: "Success" });
  relay.relayExposePort.mockResolvedValue({
    _tag: "Success",
    value: { url: "https://port.example.org" },
  });
  pair.mockResolvedValue({
    _tag: "Success",
    value: {
      credential: "pair-only",
      expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
    },
  });
  try {
    render();
    await press("Set up remote access");
    enter("input", "https://relay.example.org/#enroll=private-token");
    expect(container.textContent).not.toContain("private-token");
    expect(container.querySelector("input")?.value).toBe("https://relay.example.org");
    expect(container.querySelectorAll("input[type=password]")).toHaveLength(2);
    await press("Link relay");
    expect(relay.relayLink).toHaveBeenCalledWith({
      environmentId,
      input: {
        relayUrl: "https://relay.example.org",
        token: "private-token",
        allowAccountPairing: true,
      },
    });
    expect(container.innerHTML).not.toContain("private-token");

    ui.linked = true;
    ui.connected = true;
    render();
    expect(container.textContent).not.toContain("Create pairing link");
    ui.certificate = "ready";
    render();
    await press("Create pairing link");
    const readScopes: string[] = pair.mock.calls[0]![0].input.scopes;
    expect(readScopes).toContain("orchestration:read");
    expect(readScopes.every((scope) => scope.endsWith(":read"))).toBe(true);
    await press("Operate");
    expect(container.querySelector("svg")).toBeNull();
    await press("Create pairing link");
    const operateScopes: string[] = pair.mock.calls[1]![0].input.scopes;
    expect(operateScopes).toContain("orchestration:operate");
    expect(operateScopes).not.toContain("access:write");
    expect(operateScopes).not.toContain("relay:write");
    expect(operateScopes).not.toContain("relay:configure");

    await press("Expose a local port");
    enter("input:last-of-type", "3000");
    await press("Anyone with link");
    await press("Share port link");
    expect(share).toHaveBeenLastCalledWith({ message: "https://port.example.org" });
    await press("Share pairing link");
    expect(share).toHaveBeenLastCalledWith({
      message: "https://phone.example.org/pair#token=pair-only",
    });
    expect(container.querySelector("svg")).not.toBeNull();
    ui.connected = false;
    render();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).not.toContain("Share port link");
    ui.connected = true;
    ui.allowAccess = false;
    render();
    expect(container.textContent).not.toContain("Create pairing link");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
