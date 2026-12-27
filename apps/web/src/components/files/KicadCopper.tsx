import type { KicadBoard } from "@t3tools/shared/kicadBoard";

import {
  BOARD_COLORS,
  copperLayers,
  edgePath,
  layerColor,
  layerPaths,
  throughPaths,
} from "./kicadBoardView";

const DIMMED = 0.3;
/** Other nets on the layer being drawn on stay readable, since they are what a trace must avoid. */
const OBSTACLE = 0.6;

function CopperLayer(props: {
  readonly board: KicadBoard;
  readonly layer: string;
  readonly net: string | null;
  readonly opacity: number;
}) {
  const { tracks, pads } = layerPaths(props.board, props.layer, props.net);
  const color = layerColor(props.layer);
  return (
    <g opacity={props.opacity}>
      {tracks.map(({ width, d }) => (
        <path key={width} d={d} stroke={color} strokeWidth={width} strokeLinecap="round" />
      ))}
      <path d={pads} fill={color} />
    </g>
  );
}

function ThroughCopper(props: {
  readonly board: KicadBoard;
  readonly net: string | null;
  readonly opacity: number;
}) {
  const { copper, drills } = throughPaths(props.board, props.net);
  return (
    <g opacity={props.opacity}>
      <path d={copper} fill={BOARD_COLORS.through} />
      <path d={drills} fill={BOARD_COLORS.background} />
    </g>
  );
}

/** The board itself. Rendering it apart from the viewport keeps pan and hover from rebuilding it. */
export function KicadCopper(props: {
  readonly board: KicadBoard;
  readonly hiddenLayers: ReadonlySet<string>;
  /** Drawn on top, with every other layer dimmed. */
  readonly activeLayer: string | null;
  /** Shown at full strength, with all other copper dimmed. */
  readonly net: string | null;
}) {
  const { board, activeLayer, net } = props;
  const layers = copperLayers(board)
    .filter((layer) => !props.hiddenLayers.has(layer) && layer !== activeLayer)
    .toReversed();
  if (activeLayer !== null) layers.push(activeLayer);
  return (
    <g fill="none">
      {layers.map((layer) => (
        <CopperLayer
          key={layer}
          board={board}
          layer={layer}
          net={null}
          opacity={
            activeLayer !== null && layer !== activeLayer
              ? DIMMED
              : net === null
                ? 1
                : activeLayer === null
                  ? DIMMED
                  : OBSTACLE
          }
        />
      ))}
      {layers.length > 0 ? (
        <ThroughCopper
          board={board}
          net={null}
          opacity={net === null ? 1 : activeLayer === null ? DIMMED : OBSTACLE}
        />
      ) : null}
      {net !== null
        ? layers.map((layer) => (
            <CopperLayer key={layer} board={board} layer={layer} net={net} opacity={1} />
          ))
        : null}
      {net !== null && layers.length > 0 ? (
        <ThroughCopper board={board} net={net} opacity={1} />
      ) : null}
      <path
        d={board.edges.map(edgePath).join("")}
        stroke={BOARD_COLORS.edge}
        strokeWidth={1.5}
        vectorEffect="non-scaling-stroke"
      />
    </g>
  );
}
