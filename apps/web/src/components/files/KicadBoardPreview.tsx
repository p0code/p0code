import type { EnvironmentId } from "@t3tools/contracts";
import {
  addKicadSegment,
  parseKicadBoard,
  type KicadBoard,
  type KicadPoint,
  type KicadSegment,
} from "@t3tools/shared/kicadBoard";
import { ListChecksIcon, MousePointer2Icon, SplineIcon, Undo2Icon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState, type KeyboardEvent } from "react";

import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";

import { changeFileSaveSession, useFileSaveSession } from "./fileSaveSessions";
import { FileSurfaceAction, FileSurfaceFailure } from "./fileSurfaceChrome";
import { KicadCopper } from "./KicadCopper";
import { KicadDrcPanel } from "./KicadDrcPanel";
import { KicadViewport, type BoardCursor } from "./KicadViewport";
import {
  BOARD_COLORS,
  copperLayers,
  EMPTY_HISTORY,
  itemOutline,
  layerColor,
  pickItem,
  preferredTraceWidth,
  recordEdit,
  recordUndo,
  samePoint,
  tracePoint,
  undoSource,
  type BoardItem,
} from "./kicadBoardView";
import { useKicadDrc } from "./kicadPlugin";
import {
  getOptimisticProjectFileQueryData,
  setProjectFileQueryData,
} from "./projectFilesQueryState";

const GRIDS_MM = [0.05, 0.1, 0.25, 0.5, 1, 1.27, 2.54];
const DEFAULT_GRID_MM = 0.25;
const TRACE_WIDTHS_MM = [0.15, 0.2, 0.25, 0.3, 0.5, 1];

interface KicadBoardPreviewProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly contents: string;
  readonly readOnly: boolean;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
  readonly onShowSource: () => void;
}

function readBoard(source: string): KicadBoard | string {
  try {
    return parseKicadBoard(source);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function addSegment(source: string, segment: KicadSegment) {
  try {
    return { source: addKicadSegment(source, segment) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function KicadBoardPreview(props: KicadBoardPreviewProps) {
  const gt = useGT();
  const board = readBoard(props.contents);
  if (typeof board !== "string") return <KicadBoardEditor {...props} board={board} />;
  return (
    <FileSurfaceFailure
      message={gt`This board could not be shown. ${{ reason: board }}`}
      actions={
        <Button type="button" size="xs" variant="outline" onClick={props.onShowSource}>
          <T>Show board source</T>
        </Button>
      }
    />
  );
}

function KicadBoardEditor({
  environmentId,
  cwd,
  relativePath,
  contents,
  readOnly,
  onPendingChange,
  board,
}: KicadBoardPreviewProps & { readonly board: KicadBoard }) {
  const gt = useGT();
  const format = new Intl.NumberFormat(useFormattingLocale(), { maximumFractionDigits: 3 });
  const saveTarget = { environmentId, cwd, relativePath };
  useFileSaveSession(saveTarget, onPendingChange);
  const drc = useKicadDrc(environmentId);

  const [drawPreferred, setDrawPreferred] = useState(false);
  const [layerPreferred, setLayerPreferred] = useState<string | null>(null);
  const [hiddenLayers, setHiddenLayers] = useState<ReadonlySet<string>>(new Set());
  const [width, setWidth] = useState(() => preferredTraceWidth(board));
  const [grid, setGrid] = useState(DEFAULT_GRID_MM);
  const [netPreferred, setNetPreferred] = useState<string | null>(null);
  const [selection, setSelection] = useState<BoardItem | null>(null);
  const [cursor, setCursor] = useState<BoardCursor | null>(null);
  const [trace, setTrace] = useState<{ start: KicadPoint; net: string } | null>(null);
  const [history, setHistory] = useState(EMPTY_HISTORY);
  const [problem, setProblem] = useState<string | null>(null);

  const layers = copperLayers(board);
  const activeLayer =
    layerPreferred !== null && layers.includes(layerPreferred)
      ? layerPreferred
      : (layers[0] ?? null);
  const drawing = drawPreferred && !readOnly && activeLayer !== null;
  const pickLayers = drawing ? [activeLayer] : layers.filter((layer) => !hiddenLayers.has(layer));
  const activeTrace = drawing ? trace : null;
  const net = activeTrace?.net || netPreferred;
  const canUndo = !readOnly && undoSource(history, contents) !== null;

  const hovered = cursor ? pickItem(board, pickLayers, cursor.point, cursor.tolerance) : null;
  const landing = (at: BoardCursor, item: BoardItem | null) =>
    tracePoint({
      start: activeTrace?.start ?? null,
      point: at.point,
      item,
      grid,
      tolerance: at.tolerance,
    });
  const target = drawing && cursor ? landing(cursor, hovered) : null;

  const mm = (value: number) => format.format(value);
  const netLabel = (name: string) => name || gt`No net`;
  const describe = (item: BoardItem) => {
    const name = netLabel(item.net);
    if (item.kind === "pad") return gt`Pad ${{ number: item.pad.number }} · ${{ net: name }}`;
    if (item.kind === "via") {
      return gt`Via ${{ size: mm(item.via.size) }} mm · ${{ net: name }}`;
    }
    return gt`Track ${{ width: mm(item.track.width) }} mm · ${{ layer: item.track.layer }} · ${{ net: name }}`;
  };

  const latestSource = () =>
    getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? contents;
  const writeSource = (next: string) => {
    setProjectFileQueryData(environmentId, cwd, relativePath, next);
    changeFileSaveSession(saveTarget, next);
  };

  const setDrawing = (next: boolean) => {
    setDrawPreferred(next);
    setTrace(null);
    setProblem(null);
    setSelection(null);
  };

  const undo = () => {
    const previous = undoSource(history, latestSource());
    if (previous === null || readOnly) return;
    writeSource(previous);
    setHistory(recordUndo(history));
    // The trace being drawn may continue from the segment that just went away.
    setTrace(null);
    setProblem(null);
  };

  const placeTracePoint = (layer: string, at: BoardCursor, item: BoardItem | null) => {
    const point = landing(at, item);
    if (!activeTrace) {
      setTrace({ start: point, net: item?.net || netPreferred || "" });
      return;
    }
    if (samePoint(activeTrace.start, point)) {
      setTrace(null);
      return;
    }
    if (activeTrace.net && item?.net && item.net !== activeTrace.net) {
      setProblem(gt`This would short ${{ from: activeTrace.net }} to ${{ to: item.net }}.`);
      return;
    }
    const segmentNet = activeTrace.net || item?.net || "";
    const before = latestSource();
    const edit = addSegment(before, {
      start: activeTrace.start,
      end: point,
      width,
      layer,
      net: segmentNet,
    });
    if (edit.source === undefined) {
      setProblem(edit.error);
      return;
    }
    writeSource(edit.source);
    setHistory(recordEdit(history, before, edit.source));
    // Reaching other copper completes the connection; in open space the trace goes on.
    setTrace(item ? null : { start: point, net: segmentNet });
  };

  const activate = (at: BoardCursor) => {
    const item = pickItem(board, pickLayers, at.point, at.tolerance);
    setProblem(null);
    if (drawing) {
      placeTracePoint(activeLayer, at, item);
      return;
    }
    setSelection(item);
    setNetPreferred(item?.net || null);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // React also bubbles keys from the select popups, which render elsewhere in the page.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    const isUndo =
      event.key.toLowerCase() === "z" &&
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey;
    if (isUndo && canUndo) undo();
    else if (event.key === "Escape" && activeTrace) setTrace(null);
    else if (event.key === "Escape" && drawing) setDrawing(false);
    else if (event.key === "Escape" && (selection || netPreferred !== null)) {
      setSelection(null);
      setNetPreferred(null);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const toggleLayer = (layer: string) => {
    const next = new Set(hiddenLayers);
    if (!next.delete(layer)) next.add(layer);
    setHiddenLayers(next);
  };

  const widths = [...new Set([...TRACE_WIDTHS_MM, ...board.segments.map((track) => track.width)])]
    .toSorted((a, b) => a - b)
    .map((value) => ({ value, label: gt`${{ width: mm(value) }} mm wide` }));
  const grids = GRIDS_MM.map((value) => ({ value, label: gt`${{ size: mm(value) }} mm grid` }));
  const nets = [
    { value: "", label: gt`All nets` },
    ...board.nets
      .filter((name) => name !== "")
      .toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((name) => ({ value: name, label: name })),
  ];

  const boardSize = gt`${{ width: mm(board.bounds.maxX - board.bounds.minX) }} × ${{ height: mm(board.bounds.maxY - board.bounds.minY) }} mm`;
  const hint = !drawing
    ? boardSize
    : activeTrace
      ? gt`Click to place the trace. Esc stops.`
      : gt`Click a pad or track to start a trace.`;
  const described = drawing ? hovered : (selection ?? hovered);
  const announcement =
    problem ??
    (selection
      ? describe(selection)
      : cursor?.source === "keyboard"
        ? `${mm(cursor.point.x)}, ${mm(cursor.point.y)}${hovered ? ` · ${describe(hovered)}` : ""}`
        : "");
  const coordinates = target ?? cursor?.point ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={handleKeyDown}>
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-3 py-1">
        {readOnly ? (
          <span className="text-xs text-muted-foreground">
            <T>Read-only</T>
          </span>
        ) : (
          <>
            <ToggleGroup
              aria-label={gt`Board tool`}
              value={[drawing ? "draw" : "inspect"]}
              onValueChange={(next) => {
                if (next[0]) setDrawing(next[0] === "draw");
              }}
            >
              <Toggle value="inspect">
                <MousePointer2Icon className="size-3.5" />
                <T>Inspect</T>
              </Toggle>
              <Toggle value="draw" disabled={activeLayer === null}>
                <SplineIcon className="size-3.5" />
                <T context="verb, draws a copper trace">Draw</T>
              </Toggle>
            </ToggleGroup>
            <FileSurfaceAction
              label={gt`Undo trace`}
              disabled={!canUndo}
              focusableWhenDisabled
              onPress={undo}
            >
              <Undo2Icon className="size-3.5" />
            </FileSurfaceAction>
          </>
        )}
        <div className="ms-auto flex min-w-0 items-center gap-1.5">
          <Select
            items={nets}
            value={netPreferred ?? ""}
            onValueChange={(value) => {
              setNetPreferred(value || null);
              setSelection(null);
            }}
          >
            <SelectTrigger
              size="compact"
              variant="ghost"
              className="max-w-36 min-w-0"
              aria-label={gt`Highlight net`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {nets.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            type="button"
            size="compact"
            variant="outline"
            aria-disabled={drc.state.status === "running" || undefined}
            onClick={() => {
              if (drc.state.status !== "running") void drc.run(latestSource());
            }}
          >
            {drc.state.status === "running" ? <Spinner /> : <ListChecksIcon />}
            {drc.state.status === "running" ? <T>Checking…</T> : <T>Run DRC</T>}
          </Button>
        </div>
      </div>
      {drawing ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border/60 px-2 py-1">
          <Select
            value={activeLayer}
            onValueChange={(layer) => {
              setLayerPreferred(layer);
              setTrace(null);
            }}
          >
            <SelectTrigger size="compact" variant="ghost" aria-label={gt`Trace layer`}>
              <LayerSwatch layer={activeLayer} />
              <SelectValue />
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {layers.map((layer) => (
                <SelectItem key={layer} value={layer}>
                  <span className="flex items-center gap-2">
                    <LayerSwatch layer={layer} />
                    {layer}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <NumberSelect
            label={gt`Trace width`}
            options={widths}
            value={width}
            onChange={setWidth}
          />
          <NumberSelect label={gt`Grid`} options={grids} value={grid} onChange={setGrid} />
        </div>
      ) : null}
      <div
        className="relative flex min-h-0 flex-1"
        onContextMenu={(event) => {
          if (!activeTrace) return;
          event.preventDefault();
          setTrace(null);
        }}
      >
        <KicadViewport
          bounds={board.bounds}
          label={gt`Board ${{ name: relativePath }}`}
          instructions={gt`Arrow keys move the cursor and Shift with arrow keys pans. Enter selects or places a trace point. Plus and minus zoom, and 0 fits the board.`}
          grid={grid}
          drawing={drawing}
          crosshair={target ?? (cursor?.source === "keyboard" ? cursor.point : null)}
          onCursorChange={setCursor}
          onActivate={activate}
        >
          <KicadCopper
            board={board}
            hiddenLayers={hiddenLayers}
            activeLayer={drawing ? activeLayer : null}
            net={net}
          />
          {selection && !drawing ? (
            <path
              d={itemOutline(selection)}
              fill="none"
              stroke={BOARD_COLORS.overlay}
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          {activeTrace && activeLayer !== null ? (
            <path
              d={`M${activeTrace.start.x} ${activeTrace.start.y}L${(target ?? activeTrace.start).x} ${(target ?? activeTrace.start).y}`}
              stroke={layerColor(activeLayer)}
              strokeWidth={width}
              strokeLinecap="round"
              opacity={0.75}
            />
          ) : null}
        </KicadViewport>
        <ul
          aria-label={gt`Copper layers`}
          className="absolute top-2 left-2 max-h-[calc(100%-1rem)] overflow-y-auto rounded-lg border border-border/60 bg-background/90 p-0.5"
        >
          {layers.map((layer) => {
            const visible = !hiddenLayers.has(layer) || (drawing && layer === activeLayer);
            return (
              <li key={layer}>
                <button
                  type="button"
                  aria-pressed={visible}
                  aria-label={gt`Show layer ${{ layer }}`}
                  className={cn(
                    "flex h-6 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:h-9",
                    !visible && "text-muted-foreground line-through",
                  )}
                  onClick={() => toggleLayer(layer)}
                >
                  <LayerSwatch layer={layer} hollow={!visible} />
                  {layer}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      <div className="flex min-h-7 shrink-0 items-center gap-3 border-t border-border/60 px-3 text-2xs text-muted-foreground">
        <span
          aria-hidden={problem !== null || undefined}
          className={cn("min-w-0 flex-1 truncate", problem !== null && "text-destructive")}
        >
          {problem ?? (described ? describe(described) : hint)}
        </span>
        {coordinates ? (
          <span aria-hidden className="shrink-0 tabular-nums">
            {mm(coordinates.x)}, {mm(coordinates.y)}
          </span>
        ) : null}
        <span role="status" className="sr-only">
          {announcement}
        </span>
      </div>
      {drc.state.status === "failed" || drc.state.status === "done" ? (
        <KicadDrcPanel state={drc.state} source={contents} onDismiss={drc.dismiss} />
      ) : null}
    </div>
  );
}

function LayerSwatch(props: { readonly layer: string; readonly hollow?: boolean }) {
  const color = layerColor(props.layer);
  return (
    <span
      aria-hidden
      className="size-2.5 shrink-0 rounded-xs border"
      style={{ borderColor: color, backgroundColor: props.hollow ? "transparent" : color }}
    />
  );
}

function NumberSelect(props: {
  readonly label: string;
  readonly options: ReadonlyArray<{ readonly value: number; readonly label: string }>;
  readonly value: number;
  readonly onChange: (value: number) => void;
}) {
  return (
    <Select
      items={props.options}
      value={props.value}
      onValueChange={(value) => {
        if (value !== null) props.onChange(value);
      }}
    >
      <SelectTrigger size="compact" variant="ghost" aria-label={props.label}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {props.options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
