import { CALM_HOST_PRESSURE, EnvironmentId, type HostPressure, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "@fontsource-variable/inter";
import "~/index.css";
import { act, render } from "../../../test/render";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";

type Machine = {
  readonly environment: {
    readonly label: string;
    readonly capabilities: { agentStorage: boolean };
  };
  hostPressure: HostPressure;
};
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  disconnected: new Set<string>(),
  noDiagnostics: new Set<string>(),
  presentationsAtom: Symbol("presentationsAtom"),
  hostPressureAtom: Symbol("hostPressureAtom"),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: state.presentationsAtom },
  environmentHostPressureAtom: state.hostPressureAtom,
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) => {
      if (atom === state.presentationsAtom) {
        return new Map(
          [...state.configs.keys()].map((id) => [
            id,
            { connection: { phase: state.disconnected.has(id) ? "offline" : "connected" } },
          ]),
        );
      }
      if (atom === state.hostPressureAtom) {
        return new Map([...state.configs].map(([id, config]) => [id, config.hostPressure]));
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest);
    },
  };
});
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => state.configs,
  useQuietThreadShell: () => null,
}));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: (environmentId: string) => !state.noDiagnostics.has(environmentId),
}));
vi.mock("../chat/useForceStopThread", () => ({
  useForceStopThread: () => ({
    canForceStop: false,
    stoppingThreadId: null,
    forceStopThread: async () => {},
  }),
}));

function setup(
  machines: Record<string, Partial<HostPressure>>,
  disconnected: string[] = [],
  noDiagnostics: string[] = [],
) {
  state.disconnected = new Set(disconnected);
  state.noDiagnostics = new Set(noDiagnostics);
  state.configs = new Map(
    Object.entries(machines).map(([label, pressure]) => [
      EnvironmentId.make(label),
      {
        environment: { label, capabilities: { agentStorage: true } },
        hostPressure: {
          ...CALM_HOST_PRESSURE,
          heaviestAgents: [
            {
              threadId: ThreadId.make(`${label}-thread`),
              agent: "codex",
              memoryBytes: 6_000_000_000,
              cpuCores: 2,
            },
          ],
          ...pressure,
        },
      },
    ]),
  );
}

describe("SidebarHostPressureWarning", () => {
  it("names the machine when only one of several is strained", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await render(<SidebarHostPressureWarning />);
    expect(screen.container.querySelectorAll("[data-host-pressure]")).toHaveLength(1);
    expect(screen.container.textContent).toBe("cups is low on memory");
  });

  it("fits the whole title in a narrow sidebar", async () => {
    setup({ remoteTasker4: { disk: "severe" } });
    await using screen = await render(
      // Inter, the font the app ships for machines without the Apple system font, so the width
      // checked is the same everywhere instead of whatever the test machine falls back to.
      <div style={{ width: 240, fontFamily: '"Inter Variable"' }}>
        <SidebarHostPressureWarning />
      </div>,
    );
    expect(await document.fonts.load('12px "Inter Variable"')).not.toHaveLength(0);
    const title = screen.container.querySelector<HTMLElement>("[data-host-pressure] span")!;
    expect(title.textContent).toBe("remoteTasker4 is almost out of disk space");
    expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
    expect(title.scrollHeight).toBeLessThanOrEqual(title.clientHeight);
  });

  it("links a disk warning to that machine's storage breakdown", async () => {
    setup({ cups: { disk: "severe" } });
    await using screen = await render(<SidebarHostPressureWarning />);
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!.click(),
    );
    await act(() =>
      [...document.querySelectorAll("button")]
        .find((button) => button.textContent === "See what's using space")!
        .click(),
    );
    await vi.waitFor(() =>
      expect(screen.router!.state.location.href).toBe("/settings/about#storage-cups"),
    );
  });

  it("leaves out the storage link when the session can't read diagnostics", async () => {
    setup({ cups: { disk: "severe" } }, [], ["cups"]);
    await using screen = await render(<SidebarHostPressureWarning />);
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!.click(),
    );
    await vi.waitFor(() => expect(document.querySelector("[role='dialog']")).not.toBeNull());
    expect(
      [...document.querySelectorAll("button")].some(
        (button) => button.textContent === "See what's using space",
      ),
    ).toBe(false);
  });

  it("stays hidden until the problem clears, then shows its return", async () => {
    using _dismissals = { [Symbol.dispose]: () => localStorage.clear() };
    setup({ cups: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await render(<SidebarHostPressureWarning />);
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!.click(),
    );
    const untilClear = await vi.waitFor(() => {
      const button = [...document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Until it clears",
      );
      expect(button).toBeDefined();
      return button!;
    });
    await act(() => untilClear.click());
    expect(screen.container.textContent).toBe("");

    setup({ cups: { cpu: "severe", severeSince: { cpu: 90_000 } } });
    // The mocked configs are not reactive, so remount to read the new episode.
    await screen.rerender(<SidebarHostPressureWarning key="returned" />);
    expect(screen.container.textContent).toBe("cups is overloaded");
  });
});
