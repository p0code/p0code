import type { Ref } from "react";

const CARD_WIDTH = 1080;
const CARD_HEIGHT = 1350;

// The card becomes a standalone image, so it carries literal colors and system fonts: page CSS,
// theme variables, and web fonts do not reach an SVG drawn through <img>.
const PALETTES = {
  dark: {
    background: "#0b0d12",
    panel: "#161a23",
    text: "#f5f6f8",
    muted: "#8b93a7",
    accent: "#7383ff",
    late: "#ff9566",
  },
  light: {
    background: "#f6f6f2",
    panel: "#ffffff",
    text: "#14161b",
    muted: "#5f6777",
    accent: "#3f4fe0",
    late: "#dc5a26",
  },
} as const;

const FONT = `-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "Noto Sans", sans-serif`;
const MONO = `ui-monospace, "SF Mono", Menlo, Consolas, monospace`;

export interface YearReviewCardTile {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}

export interface YearReviewCardContent {
  readonly year: number;
  readonly kicker: string;
  readonly title: string;
  readonly subtitle: string;
  readonly tiles: ReadonlyArray<YearReviewCardTile>;
  readonly promptsByHour: ReadonlyArray<number>;
  readonly footer: string;
  readonly topProject: string | null;
}

/** Greedy wrap by words, or by characters for scripts written without spaces. */
function wrapLines(text: string, maxChars: number, maxLines: number): string[] {
  const spaced = text.includes(" ");
  const units = spaced ? text.split(/\s+/) : [...text];
  const lines: string[] = [];
  let line = "";
  const budget = spaced ? maxChars : Math.ceil(maxChars / 1.8);
  for (const unit of units) {
    const next = line === "" ? unit : spaced ? `${line} ${unit}` : line + unit;
    if ([...next].length > budget && line !== "") {
      lines.push(line);
      line = unit;
    } else {
      line = next;
    }
  }
  if (line !== "") lines.push(line);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = `${kept[maxLines - 1]!.replace(/.$/u, "")}…`;
  return kept;
}

/** A ring of 24 spokes, one per hour, long where the prompts were. */
function HourRing(props: {
  readonly counts: ReadonlyArray<number>;
  readonly cx: number;
  readonly cy: number;
  readonly palette: (typeof PALETTES)[keyof typeof PALETTES];
}) {
  const max = Math.max(1, ...props.counts);
  const inner = 60;
  const span = 100;
  return (
    <g>
      <circle
        cx={props.cx}
        cy={props.cy}
        r={inner - 14}
        fill="none"
        stroke={props.palette.muted}
        strokeOpacity={0.35}
        strokeWidth={2}
      />
      {props.counts.map((count, hour) => {
        const angle = (hour / 24) * Math.PI * 2 - Math.PI / 2;
        const length = 10 + (count / max) * span;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        return (
          <line
            // oxlint-disable-next-line react/no-array-index-key -- the hour is the identity
            key={hour}
            x1={props.cx + cos * inner}
            y1={props.cy + sin * inner}
            x2={props.cx + cos * (inner + length)}
            y2={props.cy + sin * (inner + length)}
            stroke={hour < 5 ? props.palette.late : props.palette.accent}
            strokeOpacity={count === 0 ? 0.25 : 1}
            strokeWidth={14}
            strokeLinecap="round"
          />
        );
      })}
    </g>
  );
}

export function YearReviewShareCard({
  content,
  appearance,
  svgRef,
  className,
}: {
  readonly content: YearReviewCardContent;
  readonly appearance: "light" | "dark";
  readonly svgRef?: Ref<SVGSVGElement>;
  readonly className?: string;
}) {
  const palette = PALETTES[appearance];
  const titleTop = 500;
  const titleLines = wrapLines(content.title, 16, 2).map((line, index) => ({
    line,
    y: titleTop + index * 100,
  }));
  const subtitleTop = titleTop + titleLines.length * 100 - 20;
  const subtitleLines = wrapLines(content.subtitle, 40, 2).map((line, index) => ({
    line,
    y: subtitleTop + index * 48,
  }));
  const tilesTop = 770;
  const tileWidth = 470;
  const tileHeight = 140;
  return (
    <svg
      ref={svgRef}
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${CARD_WIDTH} ${CARD_HEIGHT}`}
      width={CARD_WIDTH}
      height={CARD_HEIGHT}
      className={className}
      role="img"
      aria-label={`${content.kicker}. ${content.title}. ${content.subtitle}`}
      fontFamily={FONT}
    >
      <rect width={CARD_WIDTH} height={CARD_HEIGHT} rx={44} fill={palette.background} />
      <HourRing counts={content.promptsByHour} cx={830} cy={240} palette={palette} />
      <g transform="translate(70 80) scale(0.9)">
        <path
          d="M10 22V64M10 37a15 15 0 1 0 30 0a15 15 0 1 0-30 0M53 30a15 22 0 1 0 30 0a15 22 0 1 0-30 0"
          fill="none"
          stroke={palette.text}
          strokeWidth={10}
          transform="translate(-5 -3)"
        />
      </g>
      <text x={160} y={128} fill={palette.text} fontSize={40} fontWeight={700}>
        {content.kicker}
      </text>
      <text x={70} y={250} fill={palette.accent} fontSize={120} fontWeight={800}>
        {content.year}
      </text>
      {titleLines.map(({ line, y }) => (
        <text
          key={y}
          x={70}
          y={y}
          fill={palette.text}
          fontSize={92}
          fontWeight={800}
          letterSpacing={-2}
        >
          {line}
        </text>
      ))}
      {subtitleLines.map(({ line, y }) => (
        <text key={y} x={70} y={y} fill={palette.muted} fontSize={36}>
          {line}
        </text>
      ))}
      {content.tiles.slice(0, 6).map((tile, index) => {
        const x = 70 + (index % 2) * tileWidth;
        const y = tilesTop + Math.floor(index / 2) * (tileHeight + 14);
        return (
          <g key={tile.label}>
            <rect
              x={x}
              y={y}
              width={tileWidth - 14}
              height={tileHeight}
              rx={28}
              fill={palette.panel}
            />
            <text x={x + 32} y={y + 50} fill={palette.muted} fontSize={28}>
              {tile.label}
            </text>
            <text
              x={x + 32}
              y={y + 110}
              fill={palette.text}
              fontSize={tile.mono ? 40 : 58}
              fontWeight={750}
              fontFamily={tile.mono ? MONO : FONT}
            >
              {tile.value}
            </text>
          </g>
        );
      })}
      <text x={70} y={CARD_HEIGHT - 52} fill={palette.muted} fontSize={28}>
        {content.footer}
      </text>
      {content.topProject === null ? null : (
        <text
          x={CARD_WIDTH - 70}
          y={CARD_HEIGHT - 52}
          fill={palette.muted}
          fontSize={28}
          textAnchor="end"
        >
          {content.topProject}
        </text>
      )}
    </svg>
  );
}

/** Rasterizes the rendered card at its full size. */
export async function renderCardPng(svg: SVGSVGElement): Promise<Blob> {
  const markup = new XMLSerializer().serializeToString(svg);
  const url = URL.createObjectURL(new Blob([markup], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = CARD_WIDTH;
    canvas.height = CARD_HEIGHT;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("Canvas is unavailable.");
    context.drawImage(image, 0, 0, CARD_WIDTH, CARD_HEIGHT);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (png) => (png ? resolve(png) : reject(new Error("PNG encoding failed."))),
        "image/png",
      ),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}
