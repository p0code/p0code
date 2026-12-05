import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ComposerPickerFooter } from "./ComposerModelEffort";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { useComposerMenuProps } from "./composerEventScope";

const state = vi.hoisted(() => ({ update: vi.fn(), allowed: true }));
vi.mock("~/state/entities", async (original) => ({
  ...(await original<typeof import("~/state/entities")>()),
  useThreadShell: () => ({ autoResumeAtLimitReset: false, snoozedUntil: null }),
}));
vi.mock("~/state/server", async (original) => {
  const actual = await original<typeof import("~/state/server")>();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make({
    environment: { capabilities: { threadLimitRecoveryPreference: true } },
  });
  const settings = Atom.make({ autoResumeLimitedThreads: false });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => config) as never,
      settingsValueAtom: (() => settings) as never,
    },
  };
});
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  useEnvironmentScope: () => state.allowed,
}));
vi.mock("~/state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => state.update,
}));

function Picker() {
  const menuProps = useComposerMenuProps();
  return (
    <Popover>
      <PopoverTrigger>Model</PopoverTrigger>
      <PopoverPopup {...menuProps}>
        <ComposerPickerFooter
          traits={null}
          runtimeMode="full-access"
          runtimeModeOptions={[]}
          onRuntimeModeChange={() => {}}
          threadRef={{
            environmentId: EnvironmentId.make("test"),
            threadId: ThreadId.make("thread"),
          }}
        />
      </PopoverPopup>
    </Popover>
  );
}

it("delivers a pointer click on Resume when limit resets inside the picker", async () => {
  state.allowed = true;
  state.update.mockReset();
  await using screen = await render(<Picker />);
  await screen.getByRole("button", { name: "Model", exact: true }).click();
  await page.getByRole("button", { name: "Resume when limit resets", exact: true }).click();
  expect(state.update).toHaveBeenCalledWith({
    environmentId: "test",
    input: { threadId: "thread", autoResumeAtLimitReset: true },
  });
});

it("disables limit recovery without operate permission", async () => {
  state.allowed = false;
  state.update.mockReset();
  await using screen = await render(<Picker />);
  await screen.getByRole("button", { name: "Model", exact: true }).click();
  await expect
    .element(page.getByRole("button", { name: "Resume when limit resets", exact: true }))
    .toBeDisabled();
});
