import type { DesktopComputerUseActivity, DesktopComputerUsePreview } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render, stubGlobal } from "../../../test/render";
import { SidebarComputerPreview } from "./SidebarComputerPreview";

const state = vi.hoisted(() => ({
  environmentId: "local",
  threadId: "parent",
  sidebarVisible: true,
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useParams: ({ select }: { select: (params: object) => unknown }) =>
    select({ environmentId: state.environmentId, threadId: state.threadId }),
}));
vi.mock("../../state/primaryEnvironment", async () => {
  const { Atom } = await import("effect/reactivity");
  return { localEnvironmentIdAtom: Atom.make("local") };
});
vi.mock("../../state/entities", () => ({
  useDescendantSubagentShells: (ref: { threadId: string } | null) =>
    ref?.threadId === "parent" ? [{ id: "child", title: "Fill in the form" }] : [],
}));
vi.mock("../ui/sidebar", () => ({
  useSidebarVisibility: () => state.sidebarVisible,
  useSidebarMobile: () => ({ isMobile: false, setOpenMobile: () => {} }),
}));

const PIXEL = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

function setup() {
  Object.assign(state, { environmentId: "local", threadId: "parent", sidebarVisible: true });
  let activity: ((next: DesktopComputerUseActivity | null) => void) | undefined;
  let preview: ((next: DesktopComputerUsePreview | null) => void) | undefined;
  const unwatch = vi.fn();
  const watch = vi.fn((_threadId: string, next: NonNullable<typeof preview>) => {
    preview = next;
    return unwatch;
  });
  return {
    watch,
    unwatch,
    bridge: {
      getClientPlatform: () => "darwin",
      onComputerUseActivity: (next: NonNullable<typeof activity>) => {
        activity = next;
        return () => {};
      },
      watchComputerUsePreview: watch,
    },
    activity: (threadId: string | null) =>
      act(() =>
        activity?.(
          threadId === null
            ? null
            : { threadId, title: "Claude · Notes", action: "Reading controls" },
        ),
      ),
    preview: (next: DesktopComputerUsePreview) => act(() => preview?.(next)),
  };
}

it("shows the controlling thread's window and drops the picture when it is hidden or revoked", async () => {
  const desktop = setup();
  using _bridge = stubGlobal("desktopBridge", desktop.bridge);
  await using screen = await render(<SidebarComputerPreview />);
  const picture = screen.getByRole("img", { name: "Live preview of Claude · Notes" });

  await desktop.activity("unrelated");
  expect(desktop.watch).not.toHaveBeenCalled();

  await desktop.activity("parent");
  expect(desktop.watch).toHaveBeenCalledExactlyOnceWith("parent", expect.any(Function));
  await expect.element(screen.getByText("Reading controls")).toBeVisible();
  await expect.element(picture).not.toBeInTheDocument();
  await desktop.preview({ status: "live", image: PIXEL });
  await expect.element(picture).toBeVisible();
  await desktop.preview({ status: "private" });
  await expect.element(picture).not.toBeInTheDocument();
  await expect.element(screen.getByText("Private content hidden")).toBeVisible();
  expect(screen.container.querySelector("button, a")).toBeNull();

  await desktop.preview({ status: "live", image: PIXEL });
  await desktop.activity(null);
  expect(screen.container.textContent).toBe("");
  expect(desktop.unwatch).toHaveBeenCalledOnce();
});

it("links a subagent's preview to its thread and stops for a remote thread or hidden sidebar", async () => {
  const desktop = setup();
  using _bridge = stubGlobal("desktopBridge", desktop.bridge);
  await using screen = await render(<SidebarComputerPreview />);
  await desktop.activity("child");
  await expect
    .element(screen.getByRole("link", { name: /Fill in the form/ }))
    .toHaveAttribute("href", "/local/child");
  expect(desktop.watch).toHaveBeenCalledExactlyOnceWith("child", expect.any(Function));

  state.sidebarVisible = false;
  await screen.rerender(<SidebarComputerPreview key="hidden" />);
  expect(desktop.unwatch).toHaveBeenCalledOnce();

  Object.assign(state, { environmentId: "remote", sidebarVisible: true });
  await screen.rerender(<SidebarComputerPreview key="remote" />);
  await desktop.activity("parent");
  expect(screen.container.textContent).toBe("");
  expect(desktop.watch).toHaveBeenCalledOnce();
});
