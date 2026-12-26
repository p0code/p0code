import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { TimelineRowCtx } from "./timelineRowContext";

const retractState = vi.hoisted(() => ({
  canRetract: true,
  retracting: false,
  retractSteer: vi.fn(),
}));

vi.mock(import("./useRetractSteer"), () => ({
  useRetractSteer: () => retractState,
}));

import { UserMessageIntentMarker } from "./TimelineUserMessageRow";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const THREAD_ID = ThreadId.make("thread-1");
const MESSAGE_ID = MessageId.make("message-1");
type SteerStatus = OrchestrationV2TurnItemStatus | undefined;

function setup() {
  retractState.canRetract = true;
  retractState.retracting = false;
  retractState.retractSteer.mockReset().mockResolvedValue(undefined);
}

function marker(status: SteerStatus, threadId: ThreadId | null = THREAD_ID) {
  return (
    <TimelineRowCtx
      value={
        {
          activeThreadEnvironmentId: ENVIRONMENT_ID,
          threadRef: threadId === null ? null : { environmentId: ENVIRONMENT_ID, threadId },
        } as never
      }
    >
      <UserMessageIntentMarker intent="steer" status={status} messageId={MESSAGE_ID} />
    </TimelineRowCtx>
  );
}

describe("unread steer Take back", () => {
  it("announces and disables its pending state while the steer is being taken back", async () => {
    setup();
    retractState.retracting = true;
    await using screen = await render(marker("pending"));

    const element = screen
      .getByRole("button", { name: "Taking back…", exact: true })
      .element() as HTMLButtonElement;
    expect(element).toBeDisabled();
    expect(element.getAttribute("aria-busy")).toBe("true");
  });

  it("only shows for an unread steer the user may retract, in a thread", async () => {
    setup();
    await using screen = await render(marker("pending"));
    const action = screen.getByRole("button", { name: "Take back", exact: true });
    await action.click();
    expect(retractState.retractSteer).toHaveBeenCalledExactlyOnceWith(THREAD_ID, MESSAGE_ID);

    for (const status of [
      "completed",
      "cancelled",
      undefined,
    ] as const satisfies ReadonlyArray<SteerStatus>) {
      await screen.rerender(marker(status));
      expect(screen.container.querySelector("button")).toBeNull();
    }

    retractState.canRetract = false;
    await screen.rerender(marker("pending"));
    expect(screen.container.querySelector("button")).toBeNull();

    retractState.canRetract = true;
    await screen.rerender(marker("pending", null));
    expect(screen.container.querySelector("button")).toBeNull();
  });
});
