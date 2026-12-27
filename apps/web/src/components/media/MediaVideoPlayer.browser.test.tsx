import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { act, fakeTimers, render, stubGlobal, type Screen } from "../../../test/render";
import { MediaVideoPlayer } from "./MediaVideoPlayer";

// The observer never reports the video as visible, so it keeps preload="none" and never
// requests these fake URLs; the test fires the media events itself.
class HiddenIntersectionObserver {
  observe() {}
  disconnect() {}
}

function expectVideoSrc(screen: Screen, src: string) {
  return expect.element(screen.getByLabelText("clip")).toHaveAttribute("src", src);
}

async function loadMetadata(screen: Screen) {
  await act(() => {
    screen.getByLabelText("clip").element().dispatchEvent(new Event("loadedmetadata"));
  });
}

describe("MediaVideoPlayer", () => {
  it("cancels the metadata request when the player closes", async () => {
    const session = cdp();
    const paused = vi.fn<(event: { networkId?: string }) => void>();
    const failed = vi.fn();
    session.on("Fetch.requestPaused", paused);
    session.on("Network.loadingFailed", failed);
    await session.send("Network.enable");
    try {
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-video.mp4" }] });
      await using screen = await render(
        <StrictMode>
          <MediaVideoPlayer src="/pending-video.mp4" label="clip" preload="metadata" />
        </StrictMode>,
      );
      await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(1));
      const requestId = paused.mock.calls[0]![0].networkId;
      expect(requestId).toBeDefined();
      await expectVideoSrc(screen, "/pending-video.mp4");
      await screen.unmount();
      await vi.waitFor(() =>
        expect(failed).toHaveBeenCalledWith(expect.objectContaining({ requestId, canceled: true })),
      );
    } finally {
      session.off("Fetch.requestPaused", paused);
      session.off("Network.loadingFailed", failed);
      await session.send("Fetch.disable");
      await session.send("Network.disable");
    }
  });

  it("keeps a loaded paused video when only its URL is re-signed", async () => {
    using _observer = stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    await using screen = await render(
      <MediaVideoPlayer src="/asset/first/clip.mp4" label="clip" revision="file-1" />,
    );
    await loadMetadata(screen);

    await screen.rerender(
      <MediaVideoPlayer src="/asset/renewed/clip.mp4" label="clip" revision="file-1" />,
    );
    await expectVideoSrc(screen, "/asset/first/clip.mp4");

    await screen.rerender(
      <MediaVideoPlayer src="/asset/changed/clip.mp4" label="clip" revision="file-2" />,
    );
    await expectVideoSrc(screen, "/asset/changed/clip.mp4");

    // A second re-sign while the changed file is still loading must not restart that load.
    await screen.rerender(
      <MediaVideoPlayer src="/asset/changed-renewed/clip.mp4" label="clip" revision="file-2" />,
    );
    await expectVideoSrc(screen, "/asset/changed/clip.mp4");
  });

  it("pauses a picture-in-picture video only once nothing shows it", async () => {
    using _observer = stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    await using screen = await render(<MediaVideoPlayer src="/clip.mp4" label="clip" />);
    const video = screen.getByLabelText("clip").element() as HTMLVideoElement;
    using _timers = fakeTimers();
    using pause = vi.spyOn(video, "pause");
    using hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    using shown = vi.spyOn(document, "pictureInPictureElement", "get").mockReturnValue(video);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(pause).not.toHaveBeenCalled();

    // "Back to tab": Chromium sends the leave event while the tab still counts as hidden.
    shown.mockReturnValue(null);
    video.dispatchEvent(new Event("leavepictureinpicture"));
    hidden.mockReturnValue(false);
    vi.runAllTimers();
    expect(pause).not.toHaveBeenCalled();

    hidden.mockReturnValue(true);
    video.dispatchEvent(new Event("leavepictureinpicture"));
    vi.runAllTimers();
    expect(pause).toHaveBeenCalledOnce();
  });
});
