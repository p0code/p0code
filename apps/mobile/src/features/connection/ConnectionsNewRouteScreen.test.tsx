import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
    connectPress: vi.fn(),
    isFocused: true,
    navigation: {
      canGoBack: () => true,
      goBack: vi.fn(),
      dispatch: vi.fn(),
      isFocused: () => harness.isFocused,
    },
    leaveSettingsPage: vi.fn(),
    haptics: vi.fn(async () => {}),
  },
}));

vi.mock("../../lib/appState", () => ({ useAppActive: () => true }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  View: Children,
  Pressable: Children,
  Linking: { openSettings: vi.fn() },
  StyleSheet: { absoluteFill: {} },
}));
vi.mock("react-native-svg", () => ({
  default: Children,
  Defs: Children,
  RadialGradient: Children,
  Rect: () => null,
  Stop: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useIsFocused: () => harness.isFocused,
  useNavigation: () => harness.navigation,
  useRoute: () => ({ name: "ConnectionsNew" }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));

vi.mock("./T3AccountPairing", () => ({
  T3AccountPairing: () => <span data-account />,
}));
vi.mock("expo-camera", () => ({
  CameraView: ({ onBarcodeScanned }: { onBarcodeScanned: (scan: { data: string }) => void }) => (
    <button data-camera onClick={() => onBarcodeScanned({ data: "" })} />
  ),
  useCameraPermissions: () => [{ granted: true }, vi.fn()],
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: harness.haptics,
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/FrostedCutout", () => ({ FrostedCutout: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    actions,
  }: {
    children?: ReactNode;
    actions?: ReadonlyArray<{ disabled?: boolean; onPress?: () => void }>;
  }) => (
    <>
      <button
        aria-label="submit"
        disabled={actions?.[0]?.disabled}
        onClick={actions?.[0]?.onPress}
      />
      {children}
    </>
  ),
}));
vi.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: harness.leaveSettingsPage,
  openSettings: vi.fn(),
}));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));

vi.mock("./CloudEnvironmentRows", () => ({ CloudEnvironmentRows: () => null }));
vi.mock("./environmentSections", () => ({
  splitEnvironmentSections: () => ({ connectedCloudEnvironments: [] }),
}));
vi.mock("./devAutoConnect", () => ({
  autoConnectReport: () => ({ connecting: false, error: null }),
  devAutoConnectAttemptAtom: {},
  pairingLinksAllowed: () => __DEV__,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  setPendingConnectionError: (message: string | null) => {
    harness.pendingConnectionError = message;
  },
  useRemoteConnections: () => ({
    connectionPairingUrl: "",
    connectedEnvironments: [],
    pairingConnectionError: harness.pendingConnectionError,
    onChangeConnectionPairingUrl: vi.fn(),
    onConnectPress: harness.connectPress,
    onSetEnvironmentEnabled: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
  }),
}));

import { ConnectionsNewRouteScreen } from "./ConnectionsNewRouteScreen";

it("splits a pasted pairing link and preserves the code during address edits", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    const code = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
    const enter = (input: HTMLInputElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    enter(code, "manual-code");
    enter(address, "  http://100.82.53.91:3773/pair#token=test-pairing-code\n");
    expect(address.value).toBe("http://100.82.53.91:3773");
    expect(code.value).toBe("test-pairing-code");

    enter(code, "replacement-code");
    for (const value of ["", "100.82.53.92:3773", "http://100.82.53.92:3773/"]) {
      enter(address, value);
      expect(address.value).toBe(value);
      expect(code.value).toBe("replacement-code");
    }
  } finally {
    act(() => root.unmount());
  }
});

it.runIf(process.env.T3_MOBILE_TEST_PLATFORM === "android")(
  "keeps the Android camera off until requested and releases it on cancel even with permission",
  async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("__DEV__", false);
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
      const click = async (label: string) => {
        const button = Array.from(container.querySelectorAll("button")).find(
          (node) => node.textContent === label,
        );
        expect(button).toBeDefined();
        await act(async () => button?.click());
      };
      expect(container.querySelector("[data-camera]")).toBeNull();
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      harness.haptics.mockClear();
      const account = container.querySelector("[data-account]");
      expect(account).not.toBeNull();
      await click("Scan QR code");
      expect(container.querySelector("[data-camera]")).not.toBeNull();
      expect(container.querySelector("[data-account]")).toBe(account);
      const scan = () =>
        act(() => container.querySelector<HTMLButtonElement>("[data-camera]")!.click());
      scan();
      vi.advanceTimersByTime(400);
      await click("Cancel");
      expect(container.querySelector("[data-account]")).toBe(account);
      expect(container.querySelector("[data-camera]")).toBeNull();
      await click("Scan QR code");
      scan();
      vi.advanceTimersByTime(250);
      scan();
      expect(harness.haptics).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(400);
      scan();
      expect(harness.haptics).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it.runIf(process.env.T3_MOBILE_TEST_PLATFORM === "android")(
  "returns to the opener only after a successful Android pairing",
  async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("__DEV__", false);
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      harness.connectPress
        .mockResolvedValueOnce({ ok: false, error: "offline" })
        .mockResolvedValueOnce({ ok: true, error: null });
      act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
      const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          address,
          "https://box.example/pair#token=abc",
        );
        address.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const submit = container.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!;
      await act(async () => submit.click());
      expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
      await act(async () => submit.click());
      expect(harness.leaveSettingsPage).toHaveBeenCalledExactlyOnceWith(
        harness.navigation,
        false,
        "SettingsEnvironments",
      );
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);
