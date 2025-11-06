"use client";

import { JSX, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  CircleMarker,
  MapContainer,
  Popup,
  TileLayer,
  useMap,
} from "react-leaflet";
import "leaflet/dist/leaflet.css";
import * as L from "leaflet";

const API_BASE =
  process.env.NEXT_PUBLIC_CENTRAL_BASE_URL ?? "http://localhost:3112";

interface EdgeSummary {
  edgeId: string;
  name?: string;
  connected: boolean;
  lastSeen?: string;
  metadata?: Record<string, unknown>;
  config?: {
    version: number;
    payload: unknown;
  };
  pendingCommands: Array<{
    id: string;
    status: "queued" | "sent" | "acknowledged" | "failed";
  }>;
}

type ConnectionStatus = "online" | "offline";

type CameraPoint = {
  edgeId: string;
  name?: string;
  lat: number;
  lng: number;
  connected: ConnectionStatus;
  lastSeen?: string;
  metadata?: Record<string, unknown>;
  configVersion?: number;
  pendingCommands: number;
};

interface TelemetryEvent {
  ts: string;
  type: string;
  payload: unknown;
  raw: Record<string, unknown>;
}

const STATUS_COLORS: Record<ConnectionStatus, string> = {
  online: "#22c55e",
  offline: "#f97316",
};

const DEFAULT_CENTER: [number, number] = [3.139, 101.6869];

async function fetchEdges(): Promise<EdgeSummary[]> {
  const response = await fetch(`${API_BASE}/edges`, { cache: "no-store" });
  if (!response.ok) {
    const message = await response.text();
    throw new Error(
      message || `Failed to fetch edges (status ${response.status})`
    );
  }
  return (await response.json()) as EdgeSummary[];
}

async function fetchEdgeEvents(edgeId: string): Promise<TelemetryEvent[]> {
  const response = await fetch(
    `${API_BASE}/edges/${encodeURIComponent(edgeId)}/events`,
    { cache: "no-store" }
  );
  if (!response.ok) {
    const message = await response.text();
    throw new Error(
      message ||
        `Failed to fetch events for ${edgeId} (status ${response.status})`
    );
  }
  return (await response.json()) as TelemetryEvent[];
}

async function sendStreamCommand(
  edgeId: string,
  enable: boolean
): Promise<void> {
  try {
    await fetch(`${API_BASE}/edges/${encodeURIComponent(edgeId)}/commands`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ type: "stream_control", payload: { enable } }),
    });
  } catch (error) {
    if (process.env.NODE_ENV !== "production") {
      console.error("Failed to send stream command", error);
    }
  }
}

function parseNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function pick(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  return (obj as Record<string, unknown>)[key];
}

function metadataValue(
  metadata: Record<string, unknown> | undefined,
  key: string
): string | undefined {
  if (!metadata) return undefined;
  const value = metadata[key];
  if (typeof value === "string") return value;
  if (typeof value === "number") return value.toString();
  return undefined;
}

function extractLatLng(edge: EdgeSummary): { lat: number; lng: number } | null {
  const meta = edge.metadata ?? {};
  const payload =
    edge.config && typeof edge.config.payload === "object"
      ? (edge.config.payload as Record<string, unknown>)
      : undefined;

  const lat =
    parseNumber(pick(meta, "lat")) ??
    parseNumber(pick(meta, "latitude")) ??
    parseNumber(pick(pick(meta, "location"), "lat")) ??
    parseNumber(pick(pick(meta, "location"), "latitude")) ??
    parseNumber(pick(meta, "Lat")) ??
    parseNumber(pick(payload, "lat")) ??
    parseNumber(pick(payload, "latitude"));

  const lng =
    parseNumber(pick(meta, "lng")) ??
    parseNumber(pick(meta, "lon")) ??
    parseNumber(pick(meta, "long")) ??
    parseNumber(pick(meta, "longitude")) ??
    parseNumber(pick(pick(meta, "location"), "lng")) ??
    parseNumber(pick(pick(meta, "location"), "lon")) ??
    parseNumber(pick(pick(meta, "location"), "longitude")) ??
    parseNumber(pick(meta, "Lng")) ??
    parseNumber(pick(payload, "lng")) ??
    parseNumber(pick(payload, "lon")) ??
    parseNumber(pick(payload, "longitude"));

  if (lat !== undefined && lng !== undefined) {
    return { lat, lng };
  }
  return null;
}

function formatDate(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.toLocaleDateString()} ${date.toLocaleTimeString()}`;
}

function formatRelative(value?: string): string {
  if (!value) return "—";
  const ts = new Date(value).getTime();
  if (Number.isNaN(ts)) return value;
  const diffMs = Date.now() - ts;
  if (diffMs < 0) return "just now";
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function LegendControl({
  counts,
}: {
  counts: Record<ConnectionStatus, number>;
}) {
  const map = useMap();

  useEffect(() => {
    const legend = L.control({ position: "bottomright" });
    legend.onAdd = () => {
      const div = L.DomUtil.create("div", "leaflet-control legend-card");
      div.innerHTML = `
        <div class="legend-title">Edge status</div>
        <div class="legend-section">
          ${(["online", "offline"] as ConnectionStatus[])
            .map(
              (status) => `
              <div class="legend-row">
                <span class="legend-swatch" style="background:${
                  STATUS_COLORS[status]
                }"></span>
                <span class="legend-label">${status} (${
                counts[status] ?? 0
              })</span>
              </div>
            `
            )
            .join("")}
        </div>
      `;
      return div;
    };
    legend.addTo(map);
    return () => {
      legend.remove();
    };
  }, [counts, map]);

  return null;
}

function FitBounds({ points }: { points: CameraPoint[] }) {
  const map = useMap();

  useEffect(() => {
    if (!points.length) return;
    if (points.length === 1) {
      map.setView([points[0].lat, points[0].lng], 15);
      return;
    }
    const bounds = L.latLngBounds(points.map((p) => [p.lat, p.lng]));
    map.fitBounds(bounds, { padding: [48, 48] });
  }, [map, points]);

  return null;
}

export default function Home(): JSX.Element {
  const [edges, setEdges] = useState<EdgeSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isClient, setIsClient] = useState(true);
  const router = useRouter();
  const searchParams = useSearchParams();
  const activeEdgeId = searchParams.get("edge");

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const data = await fetchEdges();

        if (!cancelled) {
          setEdges(data);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    }
    void load();
    const interval = setInterval(load, 1000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  const points = useMemo<CameraPoint[]>(() => {
    return edges
      .map((edge) => {
        const coord = extractLatLng(edge);
        if (!coord) return null;
        return {
          edgeId: edge.edgeId,
          name: edge.name,
          lat: coord.lat,
          lng: coord.lng,
          connected: edge.connected ? "online" : "offline",
          lastSeen: edge.lastSeen,
          metadata: edge.metadata,
          configVersion: edge.config?.version,
          pendingCommands: edge.pendingCommands?.length ?? 0,
        };
      })
      .filter((item): item is CameraPoint => Boolean(item));
  }, [edges]);

  const counts = useMemo(
    () =>
      points.reduce(
        (acc, point) => {
          acc[point.connected] += 1;
          return acc;
        },
        { online: 0, offline: 0 } satisfies Record<ConnectionStatus, number>
      ),
    [points]
  );

  const summary = useMemo(
    () => ({
      total: edges.length,
      connected: edges.filter((edge) => edge.connected).length,
      withLocation: points.length,
    }),
    [edges, points]
  );

  const prevActiveEdgeRef = useRef<string | null>(null);

  const activeEdge = useMemo(
    () => edges.find((edge) => edge.edgeId === activeEdgeId) ?? null,
    [edges, activeEdgeId]
  );

  useEffect(() => {
    const previous = prevActiveEdgeRef.current;
    if (previous && previous !== activeEdgeId) {
      void sendStreamCommand(previous, false);
    }
    if (activeEdgeId) {
      void sendStreamCommand(activeEdgeId, true);
    }
    prevActiveEdgeRef.current = activeEdgeId;
    return () => {
      if (prevActiveEdgeRef.current) {
        void sendStreamCommand(prevActiveEdgeRef.current, false);
      }
    };
  }, [activeEdgeId]);

  const handleSelectEdge = (edgeId: string | null) => {
    if (edgeId) {
      router.push(`/?edge=${encodeURIComponent(edgeId)}`, { scroll: false });
    } else {
      router.push("/", { scroll: false });
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <div className="mx-auto max-w-6xl px-6 py-10 space-y-6">
        <header className="space-y-2">
          <p className="text-xs uppercase tracking-[0.35em] text-cyan-400">
            Central Service
          </p>
          <h1 className="text-2xl font-semibold text-white">
            Edge Camera Map Dashboard
          </h1>
          <p className="text-sm text-slate-300">
            Monitoring {summary.total} registered edges —{" "}
            <span className="text-emerald-300">{summary.connected} online</span>
            ,{" "}
            <span className="text-slate-200">
              {summary.withLocation} with GPS coordinates
            </span>
            .
          </p>
          <p className="text-xs font-mono text-slate-500">API: {API_BASE}</p>
          {error && (
            <p className="rounded-md border border-red-500/50 bg-red-500/10 px-3 py-2 text-xs text-red-200">
              {error}
            </p>
          )}
        </header>

        <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
          <section className="rounded-2xl border border-white/10 bg-slate-900/40 p-1">
            {isClient ? (
              points.length ? (
                <MapContainer
                  center={DEFAULT_CENTER}
                  zoom={12}
                  attributionControl={false}
                  style={{
                    height: 600,
                    width: "100%",
                    borderRadius: 14,
                    overflow: "hidden",
                  }}
                  whenCreated={(map) => {
                    // store map instance for debugging
                    (window as unknown as { __edgeMap?: L.Map }).__edgeMap =
                      map;
                  }}
                >
                  <TileLayer
                    attribution='Map data © <a href="https://openstreetmap.org">OpenStreetMap</a> contributors'
                    url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                  />
                  <FitBounds points={points} />
                  <LegendControl counts={counts} />
                  {points.map((point) => (
                    <CircleMarker
                      key={point.edgeId}
                      center={[point.lat, point.lng]}
                      radius={point.connected === "online" ? 12 : 8}
                      pathOptions={{
                        color: STATUS_COLORS[point.connected],
                        weight: 2,
                        fillOpacity: 0.85,
                        fillColor: STATUS_COLORS[point.connected],
                      }}
                    >
                      <Popup>
                        <div className="space-y-2 text-sm text-slate-900">
                          <div className="flex items-center justify-between">
                            <span className="text-base font-semibold">
                              {point.name ?? point.edgeId}
                            </span>
                            <span
                              className={`text-xs font-semibold uppercase ${
                                point.connected === "online"
                                  ? "text-emerald-600"
                                  : "text-amber-600"
                              }`}
                            >
                              {point.connected}
                            </span>
                          </div>
                          <table className="w-full text-xs">
                            <tbody className="[&>tr:nth-child(odd)]:bg-slate-100">
                              <tr>
                                <td className="px-2 py-1 text-slate-500">
                                  Edge ID
                                </td>
                                <td className="px-2 py-1 font-medium">
                                  {point.edgeId}
                                </td>
                              </tr>
                              <tr>
                                <td className="px-2 py-1 text-slate-500">
                                  Last seen
                                </td>
                                <td className="px-2 py-1 font-medium">
                                  {formatDate(point.lastSeen)}
                                </td>
                              </tr>
                              <tr>
                                <td className="px-2 py-1 text-slate-500">
                                  Relative
                                </td>
                                <td className="px-2 py-1 font-medium">
                                  {formatRelative(point.lastSeen)}
                                </td>
                              </tr>
                              <tr>
                                <td className="px-2 py-1 text-slate-500">
                                  Coordinates
                                </td>
                                <td className="px-2 py-1 font-medium">
                                  {point.lat.toFixed(5)}, {point.lng.toFixed(5)}
                                </td>
                              </tr>
                              <tr>
                                <td className="px-2 py-1 text-slate-500">
                                  Config version
                                </td>
                                <td className="px-2 py-1 font-medium">
                                  {point.configVersion ?? "—"}
                                </td>
                              </tr>
                              <tr>
                                <td className="px-2 py-1 text-slate-500">
                                  Pending commands
                                </td>
                                <td className="px-2 py-1 font-medium">
                                  {point.pendingCommands}
                                </td>
                              </tr>
                            </tbody>
                          </table>
                          {point.metadata && (
                            <details className="rounded-md border border-slate-200 bg-white/80 p-2">
                              <summary className="cursor-pointer text-xs font-semibold text-slate-600">
                                Metadata
                              </summary>
                              <pre className="mt-2 max-h-40 overflow-auto text-xs text-slate-700">
                                {JSON.stringify(point.metadata, null, 2)}
                              </pre>
                            </details>
                          )}
                        </div>
                      </Popup>
                    </CircleMarker>
                  ))}
                </MapContainer>
              ) : (
                <div className="flex h-[600px] flex-col items-center justify-center gap-3 rounded-2xl bg-slate-900/60 text-sm text-slate-300">
                  <p>No edges with latitude/longitude registered yet.</p>
                  <p className="text-xs text-slate-500">
                    Register an edge with `lat` and `lng` metadata to see it on
                    the map.
                  </p>
                </div>
              )
            ) : (
              <div className="flex h-[600px] items-center justify-center rounded-2xl bg-slate-900/60 text-sm text-slate-300">
                Loading map…
              </div>
            )}
          </section>

          <aside className="space-y-4 rounded-2xl border border-white/10 bg-slate-900/30 p-5">
            <h2 className="text-sm font-semibold uppercase text-slate-300">
              Edge roster
            </h2>
            <p className="text-xs text-slate-400">
              {edges.length
                ? "Live snapshot of all edge nodes registered with the central service."
                : "No edges registered yet. Start the dummy edge script or connect an edge node."}
            </p>
            <div className="space-y-3 max-h-[520px] overflow-auto pr-1">
              {edges
                .slice()
                .sort((a, b) =>
                  a.connected === b.connected ? 0 : a.connected ? -1 : 1
                )
                .map((edge) => {
                  const coords = extractLatLng(edge);
                  const isActive = edge.edgeId === activeEdgeId;
                  return (
                    <button
                      type="button"
                      key={edge.edgeId}
                      onClick={() =>
                        handleSelectEdge(isActive ? null : edge.edgeId)
                      }
                      className={`w-full space-y-2 rounded-xl border px-3 py-3 text-left transition ${
                        isActive
                          ? "border-cyan-400 bg-cyan-500/20 text-white"
                          : "border-white/10 bg-slate-950/60 text-slate-200 hover:border-cyan-400/60 hover:bg-slate-900/80"
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <h3 className="text-sm font-semibold text-white">
                            {edge.name ?? edge.edgeId}
                          </h3>
                          <p className="text-xs font-mono text-slate-500">
                            {edge.edgeId}
                          </p>
                        </div>
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-semibold uppercase ${
                            edge.connected
                              ? "bg-emerald-500/20 text-emerald-300"
                              : "bg-amber-500/20 text-amber-200"
                          }`}
                        >
                          {edge.connected ? "online" : "offline"}
                        </span>
                      </div>
                      <dl className="text-xs text-slate-300">
                        <div className="flex justify-between py-0.5">
                          <dt>Last seen</dt>
                          <dd className="font-medium">
                            {formatRelative(edge.lastSeen)}
                          </dd>
                        </div>
                        <div className="flex justify-between py-0.5">
                          <dt>Config version</dt>
                          <dd className="font-medium">
                            {edge.config?.version ?? "—"}
                          </dd>
                        </div>
                        <div className="flex justify-between py-0.5">
                          <dt>Pending cmds</dt>
                          <dd className="font-medium">
                            {edge.pendingCommands?.length ?? 0}
                          </dd>
                        </div>
                        <div className="flex justify-between py-0.5">
                          <dt>Geotagged</dt>
                          <dd className="font-medium">
                            {coords ? "yes" : "no"}
                          </dd>
                        </div>
                      </dl>
                    </button>
                  );
                })}
            </div>
            <div className="rounded-xl border border-cyan-500/30 bg-cyan-500/10 p-3 text-xs text-cyan-100">
              <p className="font-semibold text-cyan-200">Need full control?</p>
              <p className="mt-1 leading-relaxed">
                Use the REST API (`/edges`, `/edges/:id/commands`,
                `/edges/:id/config`) or the CLI scripts to register and
                orchestrate edge devices.
              </p>
            </div>
          </aside>
        </div>
      </div>
      {activeEdge && (
        <EdgeVideoPanel
          edge={activeEdge}
          onClose={() => handleSelectEdge(null)}
        />
      )}
    </div>
  );
}

type FrameSnapshot = {
  image: string;
  width?: number;
  height?: number;
  fps?: number;
  ts?: string;
};

function extractLatestFrame(events: TelemetryEvent[]): FrameSnapshot | null {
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
    if (!image) {
      continue;
    }
    const width = typeof payload.width === "number" ? payload.width : undefined;
    const height =
      typeof payload.height === "number" ? payload.height : undefined;
    const fps = typeof payload.fps === "number" ? payload.fps : undefined;
    return {
      image,
      width,
      height,
      fps,
      ts: event.ts,
    };
  }
  return null;
}

function EdgeVideoPanel({
  edge,
  onClose,
}: {
  edge: EdgeSummary;
  onClose: () => void;
}): JSX.Element {
  const [frame, setFrame] = useState<FrameSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function load(reapplyLoading: boolean) {
      try {
        if (reapplyLoading) {
          setLoading(true);
        }
        const events = await fetchEdgeEvents(edge.edgeId);
        if (!cancelled) {
          setFrame(extractLatestFrame(events));
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    void load(true);
    const interval = setInterval(() => {
      void load(false);
    }, 1000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [edge.edgeId]);

  const coords = extractLatLng(edge);

  return (
    <section className="mx-auto max-w-6xl px-6 pb-10">
      <div className="rounded-2xl border border-white/10 bg-slate-900/50 p-6 shadow-lg shadow-cyan-500/10">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-xl font-semibold text-white">
              {edge.name ?? edge.edgeId}
            </h2>
            <p className="text-xs font-mono text-slate-500">
              Edge ID: {edge.edgeId}
            </p>
            <p className="text-xs text-slate-400">
              Last seen {formatRelative(edge.lastSeen)} &middot;{" "}
              {edge.connected ? (
                <span className="text-emerald-300">online</span>
              ) : (
                <span className="text-amber-200">offline</span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Link
              href={`/edge?edge=${encodeURIComponent(edge.edgeId)}`}
              className="rounded-md border border-white/10 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-cyan-200 transition hover:border-cyan-400 hover:text-white"
            >
              Open in Edge Control
            </Link>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-white/10 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-slate-200 transition hover:border-cyan-400 hover:text-cyan-200"
            >
              Close viewer
            </button>
          </div>
        </div>

        <div className="mt-6 grid gap-6 lg:grid-cols-[2fr_1fr]">
          <div className="flex min-h-[360px] items-center justify-center rounded-xl border border-white/10 bg-slate-950/70 p-4">
            {loading && !frame ? (
              <p className="text-sm text-slate-400">Loading frame…</p>
            ) : frame?.image ? (
              <img
                src={frame.image}
                alt={`Latest frame from ${edge.name ?? edge.edgeId}`}
                className="max-h-[420px] w-full rounded-lg border border-white/5 bg-black object-contain"
              />
            ) : (
              <p className="text-sm text-slate-400">
                No video frame received yet.
              </p>
            )}
          </div>

          <div className="space-y-4">
            {error && (
              <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                {error}
              </p>
            )}
            <div className="rounded-xl border border-white/10 bg-slate-950/70 p-4 text-xs text-slate-200">
              <h3 className="text-sm font-semibold text-white">
                Stream metadata
              </h3>
              <div className="mt-2 space-y-2">
                <div className="flex justify-between">
                  <span>Frame time</span>
                  <span className="font-medium">
                    {frame?.ts ? formatDate(frame.ts) : "—"}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Resolution</span>
                  <span className="font-medium">
                    {frame?.width && frame?.height
                      ? `${frame.width}×${frame.height}`
                      : "—"}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>FPS</span>
                  <span className="font-medium">
                    {frame?.fps ? frame.fps.toFixed(2) : "—"}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Config version</span>
                  <span className="font-medium">
                    {edge.config?.version ?? "—"}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Pending commands</span>
                  <span className="font-medium">
                    {edge.pendingCommands?.length ?? 0}
                  </span>
                </div>
              </div>
            </div>
            <div className="rounded-xl border border-white/10 bg-slate-950/70 p-4 text-xs text-slate-200">
              <h3 className="text-sm font-semibold text-white">Edge details</h3>
              <div className="mt-2 space-y-2">
                <div className="flex justify-between">
                  <span>Coordinates</span>
                  <span className="font-medium">
                    {coords
                      ? `${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`
                      : "—"}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Device</span>
                  <span className="font-medium">
                    {metadataValue(edge.metadata, "device") ?? "—"}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Model</span>
                  <span className="font-medium">
                    {metadataValue(edge.metadata, "model") ?? "—"}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
