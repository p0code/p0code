import { useEffect, useRef, useState } from "react";

import type { Sample } from "./api";
import { clock } from "./format";

export interface Series {
  label: string;
  color: "var(--accent)" | "var(--series-2)";
  value: (sample: Sample) => number;
}

const HEIGHT = 150;

/** A time series on one axis, with a crosshair that reads every series at once. */
export function Chart({
  samples,
  series,
  format,
  max,
}: {
  samples: Sample[];
  series: Series[];
  format: (value: number) => string;
  max?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number>();

  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const observer = new ResizeObserver(() => setWidth(node.clientWidth));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const first = samples[0];
  const last = samples.at(-1);
  const ready = samples.length > 1 && first && last;
  const start = first ? Date.parse(first.at) : 0;
  const span = last ? Math.max(Date.parse(last.at) - start, 1) : 1;
  const top =
    max ?? Math.max(1, ...samples.flatMap((s) => series.map((line) => line.value(s)))) * 1.15;
  const x = (sample: Sample) => ((Date.parse(sample.at) - start) / span) * width;
  const y = (value: number) => HEIGHT - 2 - (Math.min(value, top) / top) * (HEIGHT - 6);
  const path = (line: Series) =>
    samples
      .map((s, i) => `${i ? "L" : "M"}${x(s).toFixed(1)},${y(line.value(s)).toFixed(1)}`)
      .join("");
  const hovered = hover === undefined ? undefined : samples[hover];

  return (
    <div className="px-4 pt-3 pb-2">
      {series.length > 1 ? (
        <div className="mb-1 flex gap-4 text-xs text-muted">
          {series.map((line) => (
            <span key={line.label} className="inline-flex items-center gap-1.5">
              <span className="h-0.5 w-3 rounded" style={{ background: line.color }} />
              {line.label}
            </span>
          ))}
        </div>
      ) : null}
      <div className="flex justify-between text-[11px] text-muted tabular-nums">
        <span>{format(top)}</span>
      </div>
      <div
        ref={box}
        className="relative"
        style={{ height: HEIGHT }}
        onPointerLeave={() => setHover(undefined)}
        onPointerMove={(event) => {
          if (!ready) return;
          const at = event.clientX - event.currentTarget.getBoundingClientRect().left;
          let nearest = 0;
          samples.forEach((s, i) => {
            if (Math.abs(x(s) - at) < Math.abs(x(samples[nearest]!) - at)) nearest = i;
          });
          setHover(nearest);
        }}
      >
        {ready ? (
          <svg width={width} height={HEIGHT} className="absolute inset-0 overflow-visible">
            {[0, 0.5, 1].map((share) => (
              <line
                key={share}
                x1={0}
                x2={width}
                y1={y(top * share)}
                y2={y(top * share)}
                stroke="var(--line)"
              />
            ))}
            {series.length === 1 ? (
              <path
                d={`${path(series[0]!)}L${width},${y(0)}L0,${y(0)}Z`}
                fill={series[0]!.color}
                opacity={0.12}
              />
            ) : null}
            {series.map((line) => (
              <path
                key={line.label}
                d={path(line)}
                fill="none"
                stroke={line.color}
                strokeWidth={2}
                strokeLinejoin="round"
              />
            ))}
            {hovered ? (
              <>
                <line
                  x1={x(hovered)}
                  x2={x(hovered)}
                  y1={0}
                  y2={HEIGHT}
                  stroke="var(--muted)"
                  strokeDasharray="3 3"
                />
                {series.map((line) => (
                  <circle
                    key={line.label}
                    cx={x(hovered)}
                    cy={y(line.value(hovered))}
                    r={4}
                    fill={line.color}
                    stroke="var(--panel)"
                    strokeWidth={2}
                  />
                ))}
              </>
            ) : null}
          </svg>
        ) : (
          <p className="grid h-full place-items-center text-muted">Collecting data…</p>
        )}
        {hovered ? (
          <div
            className="pointer-events-none absolute top-1 z-10 rounded-lg border border-line bg-panel px-2.5 py-1.5 text-xs whitespace-nowrap shadow-lg"
            style={
              x(hovered) > width / 2 ? { right: width - x(hovered) + 8 } : { left: x(hovered) + 8 }
            }
          >
            <div className="text-muted">{clock(hovered.at)}</div>
            {series.map((line) => (
              <div key={line.label} className="flex justify-between gap-3 tabular-nums">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full" style={{ background: line.color }} />
                  {line.label}
                </span>
                <span className="font-medium">{format(line.value(hovered))}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-muted tabular-nums">
        <span>{ready ? clock(first.at) : ""}</span>
        <span>{ready ? clock(last.at) : ""}</span>
      </div>
    </div>
  );
}
