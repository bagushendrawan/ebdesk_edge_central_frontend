"use client";

import { JSX, useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";

const ReactECharts = dynamic(() => import("echarts-for-react"), {
  ssr: false,
  loading: () => (
    <p className="text-xs text-slate-500">Preparing detections chart…</p>
  ),
});

const API_BASE = "http://localhost:3112";

type FilterState = {
  edgeId?: string;
  className?: string;
  from?: string;
  to?: string;
};

type FilterFormState = {
  edgeId: string;
  className: string;
  from: string;
  to: string;
};

type RawDetection = {
  id?: number | string;
  edgeId: string;
  className: string;
  trackId?: number | null;
  bbox: number[];
  createdAt?: string;
  timestamp?: string;
  ts?: string;
  metadata?: Record<string, unknown>;
  width?: number;
  height: number;
};

type DetectionPoint = {
  id: string;
  edgeId: string;
  className: string;
  trackId?: number | null;
  ts: number;
  x: number;
  y: number;
  frame_height: number;
  frame_width: number;
};

type TrailPoint = DetectionPoint & { age: number };

const COLOR_PALETTE = [
  "#22d3ee",
  "#f97316",
  "#facc15",
  "#a855f7",
  "#38bdf8",
  "#fb7185",
  "#4ade80",
  "#fbbf24",
  "#60a5fa",
  "#f472b6",
];

const TRAIL_WINDOW_MS = 60_000;
const DEFAULT_STEP_MS = 750;

async function fetchDetections(
  filters: FilterState,
  signal?: AbortSignal
): Promise<DetectionPoint[]> {
  const params = new URLSearchParams();
  if (filters.edgeId) params.set("edgeId", filters.edgeId);
  if (filters.className) params.set("className", filters.className);
  if (filters.from) params.set("from", filters.from);
  if (filters.to) params.set("to", filters.to);

  const url = `${API_BASE}/detections${
    params.size ? `?${params.toString()}` : ""
  }`;
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok) {
    const message = await response.text();
    throw new Error(
      message || `Failed to fetch detections (${response.status})`
    );
  }
  const json = (await response.json()) as RawDetection[];

  return json
    .map((item) => {
      if (!Array.isArray(item.bbox) || item.bbox.length < 4) {
        return null;
      }
      const [x1, y1, x2, y2] = item.bbox.map((value) =>
        Number.isFinite(Number(value)) ? Number(value) : NaN
      );
      if ([x1, y1, x2, y2].some((value) => Number.isNaN(value))) {
        return null;
      }
      const centreX = (x1 + x2) / 2;
      const centreY = (y1 + y2) / 2;
      const tsSource =
        item.createdAt ?? item.timestamp ?? item.ts ?? item.metadata?.ts;
      const ts = typeof tsSource === "string" ? Date.parse(tsSource) : NaN;
      if (!Number.isFinite(ts)) {
        return null;
      }
      const identifier =
        typeof item.id === "number" || typeof item.id === "string"
          ? String(item.id)
          : `${item.edgeId}-${item.trackId ?? "na"}-${ts}`;
      return {
        id: identifier,
        edgeId: item.edgeId,
        className: item.className,
        trackId:
          typeof item.trackId === "number" || item.trackId === null
            ? item.trackId
            : undefined,
        ts,
        x: centreX,
        y: centreY,
        frame_width: item.width ? item.width : 0,
        frame_height: item.height ? item.height : 0,
      } satisfies DetectionPoint;
    })
    .filter((value): value is DetectionPoint => Boolean(value))
    .sort((a, b) => a.ts - b.ts);
}

function normaliseFormToFilters(form: FilterFormState): FilterState {
  const edgeId = form.edgeId.trim();
  const className = form.className.trim();
  const from = form.from ? new Date(form.from).toISOString() : undefined;
  const to = form.to ? new Date(form.to).toISOString() : undefined;
  return {
    edgeId: edgeId.length ? edgeId : undefined,
    className: className.length ? className : undefined,
    from,
    to,
  };
}

const speedOptions = [
  { value: 0.5, label: "0.5×" },
  { value: 1, label: "1×" },
  { value: 2, label: "2×" },
  { value: 4, label: "4×" },
];

type TelemetryEvent = {
  ts: string;
  type: string;
  payload: unknown;
  raw?: Record<string, unknown>;
};

async function fetchEdgeEvents(edgeId: string, signal?: AbortSignal) {
  const response = await fetch(
    `${API_BASE}/edges/${encodeURIComponent(edgeId)}/events`,
    { cache: "no-store", signal }
  );
  if (!response.ok) {
    const message = await response.text();
    throw new Error(
      message || `Failed to fetch events for ${edgeId} (${response.status})`
    );
  }
  return (await response.json()) as TelemetryEvent[];
}

async function sendStreamCommand(
  edgeId: string,
  enable: boolean
): Promise<void> {
  try {
    console.log("sending command...");
    await fetch(`${API_BASE}/edges/${encodeURIComponent(edgeId)}/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "stream_control", payload: { enable } }),
    });
  } catch (error) {
    if (process.env.NODE_ENV !== "production") {
      console.error("Failed to send stream command", error);
    }
  }
}

function extractLatestFrame(
  events: TelemetryEvent[]
): { image: string; width?: number; height?: number } | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (
      event.type !== "frame" ||
      !event.payload ||
      typeof event.payload !== "object"
    ) {
      continue;
    }
    const payload = event.payload as Record<string, unknown>;
    const image = typeof payload.image === "string" ? payload.image : undefined;
    if (!image) continue;
    return {
      image,
      width: typeof payload.width === "number" ? payload.width : undefined,
      height: typeof payload.height === "number" ? payload.height : undefined,
    };
  }
  return null;
}

export default function DetectionsPage(): JSX.Element {
  const [formState, setFormState] = useState<FilterFormState>({
    edgeId: "",
    className: "",
    from: "",
    to: "",
  });
  const [filters, setFilters] = useState<FilterState>({});
  const [detections, setDetections] = useState<DetectionPoint[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [currentTime, setCurrentTime] = useState<number | null>(null);
  const previousExtentRef = useRef<{ min: number; max: number } | null>(null);

  const [frameWidthInput, setFrameWidthInput] = useState("");
  const [frameHeightInput, setFrameHeightInput] = useState("");
  const [trailWindowMs, setTrailWindowMs] = useState(60_000); // 60 seconds default
  const [showBackground, setShowBackground] = useState(false);
  const [backgroundUrl, setBackgroundUrl] = useState("");

  useEffect(() => {
    const abortController = new AbortController();

    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const next = await fetchDetections(filters, abortController.signal);
        setDetections(next);

        let snapshot: ReturnType<typeof extractLatestFrame> | null = null;
        if (filters.edgeId) {
          await sendStreamCommand(filters.edgeId, true);
          const events = await fetchEdgeEvents(
            filters.edgeId,
            abortController.signal
          );
          snapshot = extractLatestFrame(events);
        }
        setBackgroundUrl(snapshot?.image ?? "");

        if (next.length) {
          const sample = next[0];
          setFrameWidthInput(
            Number.isFinite(sample.frame_width) && sample.frame_width > 0
              ? String(Math.round(sample.frame_width))
              : ""
          );
          setFrameHeightInput(
            Number.isFinite(sample.frame_height) && sample.frame_height > 0
              ? String(Math.round(sample.frame_height))
              : ""
          );

          const min = next[0].ts;
          const max = next[next.length - 1].ts;
          previousExtentRef.current = { min, max };
          setCurrentTime((prev) => {
            if (prev === null || prev < min || prev > max) return max;
            return prev;
          });
        } else {
          previousExtentRef.current = null;
          setCurrentTime(null);
          setFrameWidthInput("");
          setFrameHeightInput("");
        }
      } catch (err) {
        if (!abortController.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!abortController.signal.aborted) {
          setLoading(false);
        }
      }
    };

    void load();

    return () => {
      abortController.abort();
      if (filters.edgeId) {
        void sendStreamCommand(filters.edgeId, false);
      }
    };
  }, [filters]);

  const axisBounds = useMemo(() => {
    const widthOverride = Number(frameWidthInput);
    const heightOverride = Number(frameHeightInput);

    if (Number.isFinite(widthOverride) && Number.isFinite(heightOverride)) {
      return { minX: 0, maxX: widthOverride, minY: 0, maxY: heightOverride };
    }

    return { minX: 0, maxX: 1920, minY: 0, maxY: 1080 };
  }, [frameWidthInput, frameHeightInput]);

  const extent = useMemo(() => {
    if (!detections.length) {
      return previousExtentRef.current;
    }
    return {
      min: detections[0].ts,
      max: detections[detections.length - 1].ts,
    };
  }, [detections]);

  useEffect(() => {
    if (!isPlaying) {
      return;
    }
    if (!extent || currentTime === null) {
      return;
    }
    let frame: number;
    let last = performance.now();
    const tick = (now: number) => {
      const deltaMs = (now - last) * speed;
      last = now;
      setCurrentTime((prev) => {
        if (prev === null) {
          return extent.max;
        }
        const next = prev + deltaMs;
        if (next >= extent.max) {
          setIsPlaying(false);
          return extent.max;
        }
        return next;
      });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [isPlaying, speed, extent, currentTime]);

  const classPalette = useMemo(() => {
    const entries: Record<string, string> = {};
    let paletteIndex = 0;
    for (const item of detections) {
      if (entries[item.className]) continue;
      entries[item.className] =
        COLOR_PALETTE[paletteIndex % COLOR_PALETTE.length];
      paletteIndex += 1;
    }
    return entries;
  }, [detections]);

  const trailPoints = useMemo(() => {
    if (!detections.length || currentTime === null) {
      return [] as TrailPoint[];
    }
    const cutoff = currentTime - trailWindowMs;
    const resultTrail: TrailPoint[] = [];
    for (const point of detections) {
      if (point.ts > currentTime) break;
      if (point.ts >= cutoff) {
        resultTrail.push({ ...point, age: currentTime - point.ts });
      }
    }
    return resultTrail;
  }, [detections, currentTime]);

  const sliderValue = useMemo(() => {
    if (!extent || currentTime === null) return 0;
    if (extent.max === extent.min) return 100;
    return Math.min(
      100,
      Math.max(
        0,
        ((currentTime - extent.min) / (extent.max - extent.min)) * 100
      )
    );
  }, [extent, currentTime]);

  const handleSliderChange = useCallback(
    (value: number) => {
      if (!extent) return;
      if (extent.max === extent.min) {
        setCurrentTime(extent.max);
        return;
      }
      const ratio = value / 100;
      const next = extent.min + ratio * (extent.max - extent.min);
      setCurrentTime(next);
    },
    [extent]
  );

  const option = useMemo((): Record<string, unknown> => {
    return {
      animation: false,
      backgroundColor: "transparent",
      grid: { top: 24, left: 48, right: 16, bottom: 48 },
      xAxis: {
        type: "value",
        name: "X",
        min: axisBounds.minX,
        max: axisBounds.maxX,
        axisLine: { lineStyle: { color: "#64748b" } },
        axisLabel: { color: "#94a3b8" },
      },
      yAxis: {
        type: "value",
        name: "Y",
        min: axisBounds.minY,
        max: axisBounds.maxY,
        inverse: true,
        axisLine: { lineStyle: { color: "#64748b" } },
        axisLabel: { color: "#94a3b8" },
      },
      tooltip: {
        trigger: "item",
        formatter: (params: any) => {
          const data = params.data as {
            edgeId: string;
            className: string;
            trackId?: number | null;
            ts: number;
          };
          const dateLabel = new Date(data.ts).toLocaleString();
          return [
            `<div class="text-xs">`,
            `<div><strong>${data.className}</strong></div>`,
            `<div>Edge: ${data.edgeId}</div>`,
            data.trackId !== undefined && data.trackId !== null
              ? `<div>Track: ${data.trackId}</div>`
              : "",
            `<div>${dateLabel}</div>`,
            `</div>`,
          ]
            .filter(Boolean)
            .join("");
        },
      },
      series: [
        {
          name: "Trail",
          type: "scatter",
          symbolSize: 6,
          data: trailPoints.map((point) => ({
            value: [point.x, point.y],
            edgeId: point.edgeId,
            className: point.className,
            ts: point.ts,
            trackId: point.trackId ?? undefined,
            itemStyle: {
              color: classPalette[point.className] ?? "#38bdf8",
              opacity: Math.max(0.05, 1 - point.age / trailWindowMs),
            },
          })),
        },
      ],
    };
  }, [axisBounds, trailPoints, classPalette]);

  const chartContainerStyle = useMemo<React.CSSProperties>(() => {
    const width = Number(frameWidthInput);
    const height = Number(frameHeightInput);
    if (
      Number.isFinite(width) &&
      width > 0 &&
      Number.isFinite(height) &&
      height > 0
    ) {
      return {
        width: "100%",
        aspectRatio: `${width} / ${height}`,
      };
    }
    return {
      width: "100%",
      minHeight: 480,
    };
  }, [frameWidthInput, frameHeightInput]);

  const applyFilters = useCallback(() => {
    setFilters(normaliseFormToFilters(formState));
  }, [formState]);

  const resetFilters = useCallback(() => {
    const emptyForm: FilterFormState = {
      edgeId: "",
      className: "",
      from: "",
      to: "",
    };
    setFormState(emptyForm);
    setFilters({});
  }, []);

  const handlePlayToggle = useCallback(() => {
    if (!extent) return;
    if (currentTime === null) {
      setCurrentTime(extent.min);
    }
    setIsPlaying((prev) => !prev);
  }, [extent, currentTime]);

  const handleStepForward = useCallback(() => {
    if (!extent) return;
    setIsPlaying(false);
    setCurrentTime((prev) => {
      if (prev === null) return extent.min;
      const next = prev + DEFAULT_STEP_MS;
      return Math.min(next, extent.max);
    });
  }, [extent]);

  const handleStepBackward = useCallback(() => {
    if (!extent) return;
    setIsPlaying(false);
    setCurrentTime((prev) => {
      if (prev === null) return extent.min;
      const next = prev - DEFAULT_STEP_MS;
      return Math.max(next, extent.min);
    });
  }, [extent]);

  const cutoff = currentTime ? currentTime : 0 - trailWindowMs;

  const backgroundStyle =
    showBackground && backgroundUrl
      ? {
          backgroundImage: `url(${backgroundUrl})`,
          backgroundSize: "100% 100%",
          backgroundPosition: "top left",
          backgroundRepeat: "no-repeat",
        }
      : undefined;

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-slate-800/60 bg-slate-950/50 p-4 shadow">
        <h1 className="text-lg font-semibold text-slate-100">
          Detection Explorer
        </h1>
        <p className="text-xs text-slate-400">
          Playback detection streams with per-edge and per-class filters. Trails
          fade over one minute to highlight recent motion.
        </p>
        <div className="mt-4 grid gap-3 md:grid-cols-4">
          <label className="flex flex-col text-xs text-slate-300">
            Edge ID
            <input
              value={formState.edgeId}
              onChange={(event) =>
                setFormState((prev) => ({
                  ...prev,
                  edgeId: event.target.value,
                }))
              }
              className="mt-1 rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-slate-100 focus:border-cyan-400 focus:outline-none"
              placeholder="cam1"
            />
          </label>
          <label className="flex flex-col text-xs text-slate-300">
            Class
            <input
              value={formState.className}
              onChange={(event) =>
                setFormState((prev) => ({
                  ...prev,
                  className: event.target.value,
                }))
              }
              className="mt-1 rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-slate-100 focus:border-cyan-400 focus:outline-none"
              placeholder="vehicle"
            />
          </label>
          <label className="flex flex-col text-xs text-slate-300">
            From
            <input
              type="datetime-local"
              value={formState.from}
              onChange={(event) =>
                setFormState((prev) => ({
                  ...prev,
                  from: event.target.value,
                }))
              }
              className="mt-1 rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-slate-100 focus:border-cyan-400 focus:outline-none"
            />
          </label>
          <label className="flex flex-col text-xs text-slate-300">
            To
            <input
              type="datetime-local"
              value={formState.to}
              onChange={(event) =>
                setFormState((prev) => ({
                  ...prev,
                  to: event.target.value,
                }))
              }
              className="mt-1 rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-slate-100 focus:border-cyan-400 focus:outline-none"
            />
          </label>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={applyFilters}
            className="rounded-lg bg-cyan-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-cyan-400"
          >
            Apply
          </button>
          <button
            type="button"
            onClick={resetFilters}
            className="rounded-lg border border-slate-700 px-4 py-2 text-sm text-slate-300 hover:border-slate-500"
          >
            Reset
          </button>
          {loading ? (
            <span className="text-xs text-slate-400">Loading…</span>
          ) : null}
          {error ? (
            <span className="text-xs text-rose-400">Error: {error}</span>
          ) : null}
        </div>
      </div>

      <div className="rounded-xl border border-slate-800/60 bg-slate-950/50 p-4 shadow">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex flex-col text-xs text-slate-300">
            Trail window
            <select
              value={trailWindowMs}
              onChange={(event) => setTrailWindowMs(Number(event.target.value))}
              className="mt-1 rounded-lg border border-slate-800 bg-slate-900 px-2 py-1 text-sm text-slate-100"
            >
              {[10_000, 30_000, 60_000, 120_000, 180_000, 180_000_000].map(
                (ms) => (
                  <option key={ms} value={ms}>
                    {ms / 1000}s
                  </option>
                )
              )}
            </select>
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={showBackground}
              onChange={(event) => setShowBackground(event.target.checked)}
              className="h-4 w-4 accent-cyan-500"
            />
            Show background image
          </label>

          <input
            value={backgroundUrl}
            onChange={(event) => setBackgroundUrl(event.target.value)}
            placeholder="https://example/frame.png"
            className="flex-1 rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-slate-100"
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleStepBackward}
              className="rounded-full border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:border-slate-500"
            >
              ◀
            </button>
            <button
              type="button"
              onClick={handlePlayToggle}
              className="rounded-full bg-cyan-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-cyan-400"
            >
              {isPlaying ? "Pause" : "Play"}
            </button>
            <button
              type="button"
              onClick={handleStepForward}
              className="rounded-full border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:border-slate-500"
            >
              ▶
            </button>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            Speed
            <select
              value={speed}
              onChange={(event) => setSpeed(Number(event.target.value))}
              className="rounded-lg border border-slate-800 bg-slate-900 px-2 py-1 text-sm text-slate-100 focus:border-cyan-400 focus:outline-none"
            >
              {speedOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <div className="flex-1" />
          <span className="text-xs text-slate-400">
            {currentTime ? new Date(currentTime).toLocaleString() : "No data"}
          </span>
        </div>
        <div className="mt-4 flex items-center gap-3">
          <input
            type="range"
            min={0}
            max={100}
            value={sliderValue}
            onChange={(event) => handleSliderChange(Number(event.target.value))}
            className="h-2 flex-1 cursor-pointer accent-cyan-500"
          />
        </div>
        <div
          className="mt-4 w-full rounded-lg border border-slate-900 bg-slate-950"
          style={
            backgroundStyle
              ? { ...chartContainerStyle, ...backgroundStyle }
              : chartContainerStyle
          }
        >
          <ReactECharts
            option={option}
            notMerge
            lazyUpdate
            style={{ width: "100%", height: "100%" }}
          />
        </div>
      </div>
    </div>
  );
}
