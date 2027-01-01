import { lazy, Suspense } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { isMacPlatform } from "~/lib/utils";
import { PortalContainerContext } from "../ui/portal-container";
import { ComposerDrawingDialog } from "./ComposerDrawingDialog";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import { ZoomableImage } from "./ZoomableImage";

function mouse(type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) {
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  return cdp().send("Input.dispatchMouseEvent", {
    type,
    x: frame.left + x,
    y: frame.top + y,
    button: "left",
    buttons: type === "mouseReleased" ? 0 : 1,
    clickCount: 1,
  });
}

describe("ExpandedImageDialog", () => {
  it("cancels unfinished images when advancing and closing the gallery", async () => {
    const session = cdp();
    const paused = vi.fn<(event: { networkId?: string }) => void>();
    const failed = vi.fn();
    session.on("Fetch.requestPaused", paused);
    session.on("Network.loadingFailed", failed);
    await session.send("Network.enable");
    try {
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/gallery-pending-*.png" }] });
      const first = { src: "/gallery-pending-one.png", name: "one.png" };
      const images = [first, { src: "/gallery-pending-two.png", name: "two.png" }];
      // A discarded render must not keep the first slide's request alive.
      const Pending = lazy(() => Promise.withResolvers<never>().promise);
      await using screen = await render(
        <Suspense fallback={null}>
          <ZoomableImage {...first} onError={vi.fn()} />
          <Pending />
        </Suspense>,
        // The gallery handles slide navigation without reading or changing the route.
        { router: false },
      );
      await screen.rerender(
        <ExpandedImageDialog preview={{ images, index: 0 }} onClose={vi.fn()} />,
      );
      const expectCanceled = async (index: number) => {
        const requestId = paused.mock.calls[index]![0].networkId;
        expect(requestId).toBeDefined();
        await vi.waitFor(() =>
          expect(failed).toHaveBeenCalledWith(
            expect.objectContaining({ requestId, canceled: true }),
          ),
        );
      };
      await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(1));
      await userEvent.click(page.getByRole("button", { name: "Next media" }));
      await expectCanceled(0);
      await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(2));
      await screen.unmount();
      await expectCanceled(1);
    } finally {
      session.off("Fetch.requestPaused", paused);
      session.off("Network.loadingFailed", failed);
      await session.send("Fetch.disable");
      await session.send("Network.disable");
    }
  });

  it("disables Draw on image when the image fails to load", async () => {
    const file = new File(["not an image"], "shot.png", { type: "image/png" });
    const edit = { file, name: "shot.png", mimeType: "image/png", save: vi.fn() };
    await using screen = await render(
      <ExpandedImageDialog
        preview={{
          images: [
            { src: "data:image/png;base64,AAAA", name: "shot.png", mimeType: "image/png", edit },
          ],
          index: 0,
        }}
        onClose={vi.fn()}
      />,
      { router: false },
    );

    await expect.element(screen.getByText(/could not be loaded|Image unavailable/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Draw on image" })).toBeDisabled();
  });

  it("adds a marked-up copy to a draft only after intake succeeds, without replacing the sent image", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 260;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const item = { src: canvas.toDataURL(), name: "sent.png", mimeType: "image/png" };
    const original = item.src;
    const onClose = vi.fn();
    const copies: File[] = [];
    await using screen = await render(
      <ExpandedImageDialog
        preview={{ images: [item], index: 0 }}
        onClose={onClose}
        onAttachFile={async (readFile) => {
          copies.push(await readFile());
          return copies.length === 2;
        }}
      />,
      { router: false },
    );
    const draw = screen.getByRole("button", { name: "Draw a copy and add to chat" });
    await draw.click();
    const overlay = screen.getByRole("img", { name: "Draw on sent.png" });
    await expect.element(overlay).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(draw).toBeVisible();
    expect(copies).toHaveLength(0);
    await draw.click();
    await expect.element(overlay).toBeVisible();
    await screen.getByRole("button", { name: "Add a text label (T)" }).click();
    await overlay.click({ position: { x: 45, y: 55 } });
    await screen.getByRole("textbox", { name: "Text label" }).fill("Move this");
    await userEvent.keyboard("{Enter}");
    const done = screen.getByRole("button", { name: "Done" });
    await done.click();
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
    await done.click();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(item.src).toBe(original);
    expect(copies).toHaveLength(2);
    const bitmap = await createImageBitmap(copies[1]!);
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    expect(
      context.getImageData(0, 0, canvas.width, canvas.height).data.some((value) => value !== 255),
    ).toBe(true);
  });

  it("keeps the screenshot pixels inside a rectangle drawn on a scaled preview", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 2400;
    canvas.height = 1600;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#224466";
    context.fillRect(1300, 500, 400, 200);
    const src = canvas.toDataURL();
    const file = new File([await (await fetch(src)).blob()], "shot.png", { type: "image/png" });
    const save = vi.fn(async (saved: File) => ({ src, file: saved }));
    const edit = { file, name: file.name, mimeType: file.type, save };
    await using screen = await render(
      <ExpandedImageDialog
        preview={{ images: [{ src, name: file.name, mimeType: file.type, edit }], index: 0 }}
        onClose={vi.fn()}
      />,
      // The dialog renders no links and reads no route.
      { router: false },
    );

    await screen.getByRole("button", { name: "Draw on image" }).click();
    await screen.getByRole("button", { name: "Draw a rectangle (R)" }).click();
    await screen.getByRole("radio", { name: "Red" }).click();
    const box = screen
      .getByRole("img", { name: "Draw on shot.png" })
      .element()
      .getBoundingClientRect();
    expect(box.width).toBeLessThan(canvas.width);
    await mouse("mousePressed", box.left + box.width / 2, box.top + box.height / 4);
    await mouse("mouseMoved", box.left + box.width * 0.75, box.top + box.height / 2);
    await mouse("mouseReleased", box.left + box.width * 0.75, box.top + box.height / 2);
    await screen.getByRole("button", { name: "Done" }).click();
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());

    const exported = await drawingPixels(save.mock.calls[0]![0]);
    expect([exported.canvas.width, exported.canvas.height]).toEqual([2400, 1600]);
    const pixel = (x: number, y: number) => [...exported.getImageData(x, y, 1, 1).data];
    const red = [239, 68, 68, 255];
    expect(pixel(1200, 600)).toEqual(red);
    expect(pixel(1800, 600)).toEqual(red);
    expect(pixel(1500, 400)).toEqual(red);
    expect(pixel(1500, 800)).toEqual(red);
    expect(pixel(1500, 600)).toEqual([34, 68, 102, 255]);
    expect(pixel(1250, 450)).toEqual([255, 255, 255, 255]);
  });

  it("Enter saves after using the canvas following a toolbar click", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const src = canvas.toDataURL("image/png");
    const file = new File([await (await fetch(src)).blob()], "shot.png", { type: "image/png" });
    const save = vi.fn(async (saved: File) => ({ src, file: saved }));
    const edit = { file, name: "shot.png", mimeType: "image/png", save };
    await using screen = await render(
      <ExpandedImageDialog
        preview={{ images: [{ src, name: "shot.png", mimeType: "image/png", edit }], index: 0 }}
        onClose={vi.fn()}
      />,
      // The dialog renders no links and reads no route.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Draw on image" }));
    const overlay = screen.getByRole("img", { name: "Draw on shot.png" });
    await expect.element(overlay).toBeVisible();
    const strokeCount = () => overlay.element().querySelectorAll(":scope > path").length;
    const drawStroke = async (yOffset: number) => {
      const before = strokeCount();
      const box = overlay.element().getBoundingClientRect();
      await mouse("mousePressed", box.left + 10, box.top + yOffset);
      await mouse("mouseMoved", box.left + 40, box.top + yOffset);
      await mouse("mouseReleased", box.left + 40, box.top + yOffset);
      await vi.waitFor(() => expect(strokeCount()).toBe(before + 1));
    };
    const erase = screen.getByRole("button", { name: "Erase a stroke (E)" });
    const done = screen.getByRole("button", { name: "Done" });

    for (const yOffset of [12, 36]) await drawStroke(yOffset);

    await userEvent.click(erase);
    await expect.element(erase).toHaveFocus();
    const box = overlay.element().getBoundingClientRect();
    await mouse("mousePressed", box.left + 25, box.top + 36);
    await mouse("mouseReleased", box.left + 25, box.top + 36);
    await vi.waitFor(() => expect(strokeCount()).toBe(1));
    await expect.element(done).toHaveFocus();

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    await expect.element(done).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Draw on image" })).toHaveFocus();
  });

  it("picking a color swatch while typing a text label recolors the preview and saved image", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 400;
    canvas.height = 240;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Expected a 2d canvas context");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const src = canvas.toDataURL("image/png");
    const file = new File([await (await fetch(src)).blob()], "shot.png", { type: "image/png" });
    let savedFile: File | null = null;
    const save = vi.fn(async (saved: File) => {
      savedFile = saved;
      return { src, file: saved };
    });
    await using screen = await render(
      <ExpandedImageDialog
        preview={{
          images: [
            {
              src,
              name: "shot.png",
              mimeType: "image/png",
              edit: { file, name: "shot.png", mimeType: "image/png", save },
            },
          ],
          index: 0,
        }}
        onClose={vi.fn()}
      />,
      // The dialog renders no links and reads no route.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Draw on image" }));
    await userEvent.click(screen.getByRole("button", { name: "Add a text label (T)" }));
    const overlay = screen.getByRole("img", { name: "Draw on shot.png" });
    await expect.element(overlay).toBeVisible();
    const box = overlay.element().getBoundingClientRect();
    const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    await cdp().send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: frame.left + box.left + 80,
      y: frame.top + box.top + 80,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await cdp().send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: frame.left + box.left + 80,
      y: frame.top + box.top + 80,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });

    const input = screen.getByRole("textbox", { name: "Text label" });
    await userEvent.type(input, "Bug");
    await userEvent.click(screen.getByRole("radio", { name: "Red" }));
    await userEvent.type(input, " here");
    await vi.waitFor(() => {
      const label = overlay.element().querySelector("text");
      expect(label?.textContent).toBe("Bug here");
      expect(label?.getAttribute("fill")).toBe("#ef4444");
      expect(label?.getAttribute("stroke")).toBe("rgba(0,0,0,0.6)");
    });

    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    if (!savedFile) throw new Error("Expected flattened image file");

    const bitmap = await createImageBitmap(savedFile);
    using _bitmap = { [Symbol.dispose]: () => bitmap.close() };
    const decoded = document.createElement("canvas");
    decoded.width = bitmap.width;
    decoded.height = bitmap.height;
    const decodedContext = decoded.getContext("2d");
    if (!decodedContext) throw new Error("Expected a 2d canvas context");
    decodedContext.drawImage(bitmap, 0, 0);
    const { data } = decodedContext.getImageData(0, 0, decoded.width, decoded.height);
    let redPixels = 0;
    let bluePixels = 0;
    for (let index = 0; index < data.length; index += 4) {
      const r = data[index]!;
      const g = data[index + 1]!;
      const b = data[index + 2]!;
      if (r > 180 && g < 120 && b < 120) redPixels += 1;
      else if (b > 150 && r < 120) bluePixels += 1;
    }
    expect(redPixels).toBeGreaterThan(0);
    expect(bluePixels).toBe(0);
  });

  it("handles image annotation keyboard shortcuts in a thread pop-out", async () => {
    const popoutWindow = window.open("about:blank", "", "popup,width=640,height=480");
    if (popoutWindow === null) throw new Error("expected pop-out window to open");
    using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 120;
    const src = canvas.toDataURL("image/png");
    const file = new File([await (await fetch(src)).blob()], "shot.png", { type: "image/png" });
    const save = vi.fn(async (saved: File) => ({ src, file: saved }));
    const edit = { file, name: "shot.png", mimeType: "image/png", save };

    await using _screen = await render(
      createPortal(
        <OwnerWindowContext value={popoutWindow}>
          <PortalContainerContext value={popoutWindow.document.body}>
            <ExpandedImageDialog
              preview={{
                images: [{ src, name: "shot.png", mimeType: "image/png", edit }],
                index: 0,
              }}
              onClose={vi.fn()}
            />
          </PortalContainerContext>
        </OwnerWindowContext>,
        popoutWindow.document.body,
      ),
      // The dialog renders no links and reads no route.
      { router: false },
    );

    const drawButton = await vi.waitFor(() => {
      const button = popoutWindow.document.querySelector<HTMLButtonElement>(
        'button[aria-label="Draw on image"]:not(:disabled)',
      );
      if (button === null) throw new Error("waiting for enabled Draw on image button");
      return button;
    });
    await act(async () => {
      drawButton.click();
    });

    const overlay = await vi.waitFor(() => {
      const svg = popoutWindow.document.querySelector<SVGSVGElement>(
        'svg[aria-label="Draw on shot.png"]',
      );
      if (svg === null) throw new Error("waiting for annotation overlay");
      return svg;
    });

    const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
    const PopoutPointerEvent = (popoutWindow as typeof window).PointerEvent;
    const press = (key: string, init: KeyboardEventInit = {}) =>
      act(async () => {
        (popoutWindow.document.activeElement ?? popoutWindow.document.body).dispatchEvent(
          new PopoutKeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
        );
      });

    // Tool shortcut `t` switches to Text tool in the pop-out.
    const textTool = popoutWindow.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Add a text label (T)"]',
    );
    if (textTool === null) throw new Error("expected Text tool button");
    expect(textTool.getAttribute("aria-pressed")).toBe("false");
    await press("t");
    expect(textTool.getAttribute("aria-pressed")).toBe("true");

    // Clicking the canvas opens the text label input; Escape cancels only the label.
    const box = overlay.getBoundingClientRect();
    await act(async () => {
      overlay.dispatchEvent(
        new PopoutPointerEvent("pointerdown", {
          button: 0,
          buttons: 1,
          pointerId: 1,
          clientX: box.left + 40,
          clientY: box.top + 40,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const labelInput = popoutWindow.document.querySelector<HTMLInputElement>(
      'input[aria-label="Text label"]',
    );
    if (labelInput === null) throw new Error("expected text label input");
    await press("Escape");
    expect(popoutWindow.document.querySelector('input[aria-label="Text label"]')).toBeNull();
    expect(
      popoutWindow.document.querySelector('svg[aria-label="Draw on shot.png"]'),
    ).not.toBeNull();

    // Committing a text label and pressing Mod+Z undoes it in the pop-out.
    const setInputValue = Object.getOwnPropertyDescriptor(
      (popoutWindow as typeof window).HTMLInputElement.prototype,
      "value",
    )?.set;
    if (!setInputValue) throw new Error("expected pop-out HTMLInputElement value setter");
    const PopoutEvent = (popoutWindow as typeof window).Event;
    await act(async () => {
      overlay.dispatchEvent(
        new PopoutPointerEvent("pointerdown", {
          button: 0,
          buttons: 1,
          pointerId: 2,
          clientX: box.left + 40,
          clientY: box.top + 40,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const secondInput = popoutWindow.document.querySelector<HTMLInputElement>(
      'input[aria-label="Text label"]',
    );
    if (secondInput === null) throw new Error("expected second text label input");
    await act(async () => {
      setInputValue.call(secondInput, "Note");
      secondInput.dispatchEvent(new PopoutEvent("input", { bubbles: true }));
    });
    await press("Enter");
    expect(overlay.querySelector("text")?.textContent).toBe("Note");

    const modKey = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
    await press("z", modKey);
    expect(overlay.querySelector("text")).toBeNull();
  });
});

async function drawingPixels(file: File) {
  expect(file.type).toBe("image/png");
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d")!;
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  return context;
}

it("erases ink through a hollow rectangle and keeps its outline in the PNG after undo", async () => {
  const onAttach = vi.fn<(file: File) => Promise<boolean>>().mockResolvedValue(true);
  await using screen = await render(
    <ComposerDrawingDialog onAttach={onAttach} onClose={vi.fn()} />,
    { router: false },
  );
  const paper = screen.getByRole("img", { name: "Drawing canvas" });
  await expect.element(paper).toBeVisible();
  const ink = () => paper.element().querySelectorAll(":scope > path").length;
  const box = paper.element().getBoundingClientRect();
  const diagonal = (type: "mousePressed" | "mouseMoved" | "mouseReleased", at: number) =>
    mouse(type, box.left + box.width * at, box.top + box.height * at);
  await diagonal("mousePressed", 0.2);
  await diagonal("mouseMoved", 0.8);
  await diagonal("mouseReleased", 0.8);
  await vi.waitFor(() => expect(ink()).toBe(1));
  await screen.getByRole("button", { name: "Erase a stroke (E)" }).click();
  await paper.click({ position: { x: box.width * 0.25, y: box.height * 0.75 } });
  expect(ink()).toBe(1);
  await paper.click();
  expect(ink()).toBe(0);
  await screen.getByRole("button", { name: "Undo" }).click();
  expect(ink()).toBe(1);

  await userEvent.keyboard("r");
  await paper.click();
  expect(ink()).toBe(1);
  await diagonal("mousePressed", 0.8);
  await diagonal("mouseMoved", 0.2);
  await diagonal("mouseReleased", 0.2);
  await vi.waitFor(() => expect(ink()).toBe(2));
  await userEvent.keyboard("e");
  await paper.click();
  expect(ink()).toBe(1);
  await paper.click();
  expect(ink()).toBe(1);
  await paper.click({ position: { x: box.width * 0.2, y: box.height * 0.5 } });
  expect(ink()).toBe(0);
  await screen.getByRole("button", { name: "Undo" }).click();
  await screen.getByRole("button", { name: "Attach to chat" }).click();
  await vi.waitFor(() => expect(onAttach).toHaveBeenCalledOnce());
  const context = await drawingPixels(onAttach.mock.calls[0]![0]);
  const { canvas } = context;
  const pixel = (x: number, y: number) =>
    context.getImageData(canvas.width * x, canvas.height * y, 1, 1).data[0];
  expect(pixel(0.5, 0.5)).toBe(255);
  for (const edge of [0.2, 0.8]) {
    expect(pixel(edge, 0.5)).toBeLessThan(128);
    expect(pixel(0.5, edge)).toBeLessThan(128);
  }
});

it("exports a tap on blank paper as ink on an opaque PNG and retains it after a failed attachment", async () => {
  const onAttach = vi
    .fn<(file: File) => Promise<boolean>>()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  await using screen = await render(
    <ComposerDrawingDialog onAttach={onAttach} onClose={vi.fn()} />,
    { router: false },
  );
  const attach = screen.getByRole("button", { name: "Attach to chat" });
  await expect.element(attach).toBeDisabled();
  await screen.getByRole("img", { name: "Drawing canvas" }).click();
  await attach.click();
  await vi.waitFor(() => expect(onAttach).toHaveBeenCalledTimes(1));
  await expect.element(attach).toBeEnabled();
  await attach.click();
  await vi.waitFor(() => expect(onAttach).toHaveBeenCalledTimes(2));
  const file = onAttach.mock.calls[1]![0];
  const context = await drawingPixels(file);
  const { canvas } = context;
  expect([...context.getImageData(0, 0, 1, 1).data]).toEqual([255, 255, 255, 255]);
  const center = context.getImageData(canvas.width / 2 - 5, canvas.height / 2 - 5, 10, 10);
  expect(center.data.some((value) => value < 128)).toBe(true);
});

it("can redo an undone drawing until a new stroke replaces it", async () => {
  await using screen = await render(
    <ComposerDrawingDialog onAttach={vi.fn()} onClose={vi.fn()} />,
    { router: false },
  );
  const attach = screen.getByRole("button", { name: "Attach to chat" });
  const paper = screen.getByRole("img", { name: "Drawing canvas" });
  const redo = screen.getByRole("button", { name: "Redo" });
  const undo = screen.getByRole("button", { name: "Undo" });
  await paper.click();
  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  await expect.element(attach).toBeDisabled();
  await redo.click();
  await expect.element(attach).toBeEnabled();
  await undo.click();
  await userEvent.keyboard("{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}");
  await expect.element(attach).toBeEnabled();
  await undo.click();
  await paper.click({ position: { x: 28, y: 28 } });
  await expect.element(redo).toBeDisabled();
  await expect.element(attach).toBeEnabled();
});
