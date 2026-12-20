import "~/index.css";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type AgentTeam,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useRef, useState } from "react";
import { render } from "../../../test/render";
import { ThreadTeamDialog, teamThreadIdFor } from "./ThreadTeamDialog";
import { ComposerPickerFooter } from "./ComposerModelEffort";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { useComposerMenuProps } from "./composerEventScope";
import { ComposerHandleContext, type ComposerHandleRef } from "../../composerHandleContext";

const state = vi.hoisted(() => ({ save: vi.fn() }));
const team: AgentTeam = {
  orchestrator: { providerInstanceId: ProviderInstanceId.make("configured"), model: "small" },
  members: [],
};
vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentSettings: () => ({
    ...DEFAULT_SERVER_SETTINGS,
    ...DEFAULT_CLIENT_SETTINGS,
    defaultTeam: team,
  }),
  useUpdateEnvironmentSettings: () => state.save,
}));
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../settings/TeamEditor", () => ({ TeamEditor: () => null }));

it("applies the default orchestrator and lets a thread switch off and restore inheritance", async () => {
  state.save.mockClear();
  const select = vi.fn();
  await using _screen = await render(
    <ThreadTeamDialog
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("reserved-draft-thread")}
      disabled={false}
      open
      onClose={() => {}}
      onOrchestratorChange={select}
    />,
  );
  await vi.waitFor(() => expect(select.mock.calls).toEqual([[team.orchestrator]]));
  await page.getByRole("combobox", { name: "Thread team" }).click();
  await page.getByRole("option", { name: "Off", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect(state.save.mock.calls[0]?.[0]).toEqual({ threadTeams: { "reserved-draft-thread": null } });
  await page.getByRole("combobox", { name: "Thread team" }).click();
  await page.getByRole("option", { name: "Use global default" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect(state.save.mock.calls[1]?.[0]).toEqual({
    threadTeams: { "reserved-draft-thread": "default" },
  });
});

it("keeps a delegated child's assigned model instead of applying the global orchestrator", async () => {
  const select = vi.fn();
  const threadId = ThreadId.make("delegated-child");
  const child = { lineage: { relationshipToParent: "subagent" as const }, delegatedFrom: null };
  await using _screen = await render(
    <>
      <ThreadTeamDialog
        environmentId={EnvironmentId.make("test")}
        threadId={teamThreadIdFor(threadId, child)}
        disabled={false}
        open={false}
        onClose={() => {}}
        onOrchestratorChange={select}
      />
      <ThreadTeamDialog
        environmentId={EnvironmentId.make("test")}
        threadId={teamThreadIdFor(ThreadId.make("top-level"), {
          lineage: { relationshipToParent: null },
          delegatedFrom: null,
        })}
        disabled={false}
        open={false}
        onClose={() => {}}
        onOrchestratorChange={select}
      />
    </>,
  );
  // The top-level thread still follows the team, which proves the effects ran.
  await vi.waitFor(() => expect(select.mock.calls).toEqual([[team.orchestrator]]));
});

function PickerWithTeam({ disabled = false }: { disabled?: boolean }) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [teamOpen, setTeamOpen] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const handle = useRef({ focusAtEnd: () => editor.current?.focus() });
  return (
    <ComposerHandleContext value={handle as unknown as ComposerHandleRef}>
      <textarea ref={editor} aria-label="Message" />
      <TeamControls
        pickerOpen={pickerOpen}
        setPickerOpen={setPickerOpen}
        openTeam={() => setTeamOpen(true)}
        disabled={disabled}
      />
      <ThreadTeamDialog
        environmentId={EnvironmentId.make("test")}
        threadId={ThreadId.make("reserved-draft-thread")}
        disabled={disabled}
        open={teamOpen}
        onClose={() => setTeamOpen(false)}
        onOrchestratorChange={() => {}}
      />
    </ComposerHandleContext>
  );
}

function TeamControls({
  pickerOpen,
  setPickerOpen,
  openTeam,
  disabled,
}: {
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
  openTeam: () => void;
  disabled: boolean;
}) {
  const menuProps = useComposerMenuProps();
  return (
    <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
      <PopoverTrigger>Model</PopoverTrigger>
      <PopoverPopup {...menuProps}>
        <ComposerPickerFooter
          traits={null}
          runtimeMode="full-access"
          runtimeModeOptions={[]}
          onRuntimeModeChange={() => {}}
          team={{
            on: true,
            disabled,
            onOpen: () => {
              setPickerOpen(false);
              openTeam();
            },
          }}
        />
      </PopoverPopup>
    </Popover>
  );
}

it.each([1280, 390])(
  "opens Team at width %i without losing focus, and resets unsaved choices",
  async (width) => {
    state.save.mockClear();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(width, 844);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await using screen = await render(<PickerWithTeam />);
    await screen.getByRole("button", { name: "Model", exact: true }).click();
    await page.getByRole("button", { name: "Team on", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Thread team" });
    await expect.element(dialog).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Team on", exact: true }))
      .not.toBeInTheDocument();
    await vi.waitFor(() => expect(dialog.element().contains(document.activeElement)).toBe(true));
    await page.getByRole("combobox", { name: "Thread team" }).click();
    await page.getByRole("option", { name: "Off", exact: true }).click();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Model", exact: true }).click();
    await page.getByRole("button", { name: "Team on", exact: true }).click();
    await expect
      .element(page.getByRole("combobox", { name: "Thread team" }))
      .toHaveTextContent("Use global default");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(state.save.mock.calls[0]?.[0]).toEqual({
      threadTeams: { "reserved-draft-thread": "default" },
    });
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Model", exact: true }).click();
    await page.getByRole("button", { name: "Team on", exact: true }).click();
    await expect.element(dialog).toBeVisible();
    // Passing document.body makes Vitest infer a locator from changing page text.
    const outside = dialog.element().closest('[data-slot="dialog-viewport"]');
    expect(outside).not.toBeNull();
    outside?.setAttribute("data-testid", "team-dialog-viewport");
    await page.getByTestId("team-dialog-viewport").click({ position: { x: 1, y: 1 } });
    await expect.element(dialog).not.toBeInTheDocument();
  },
);

it("disables Team when permissions do not allow changes", async () => {
  await using screen = await render(<PickerWithTeam disabled />);
  await screen.getByRole("button", { name: "Model", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Team on", exact: true })).toBeDisabled();
});
