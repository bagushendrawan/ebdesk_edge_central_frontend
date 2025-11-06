"use client";

import {
  FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

const ReactECharts = dynamic(() => import("echarts-for-react"), {
  ssr: false,
  loading: () => <p className="text-xs text-slate-500">Preparing chart…</p>,
});

const API_BASE =
  process.env.NEXT_PUBLIC_CENTRAL_BASE_URL ?? "http://localhost:3112";

type CommandStatus = "queued" | "sent" | "acknowledged" | "failed";

interface EdgeCommand {
  id: string;
  type: string;
  status: CommandStatus;
  createdAt: string;
  updatedAt: string;
}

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
  pendingCommands: EdgeCommand[];
}

interface EdgeConfigSnapshot {
  version: number;
  payload: unknown;
}

interface TelemetryEvent {
  ts: string;
  type: string;
  payload: unknown;
  raw: Record<string, unknown>;
}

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

async function fetchEdgeConfig(
  edgeId: string
): Promise<EdgeConfigSnapshot | null> {
  const response = await fetch(
    `${API_BASE}/edges/${encodeURIComponent(edgeId)}/config`,
    { cache: "no-store" }
  );
  if (response.status === 204) {
    return null;
  }
  if (!response.ok) {
    const message = await response.text();
    throw new Error(
      message ||
        `Failed to fetch config for ${edgeId} (status ${response.status})`
    );
  }
  return (await response.json()) as EdgeConfigSnapshot;
}

async function updateEdgeConfig(
  edgeId: string,
  payload: unknown
): Promise<EdgeConfigSnapshot> {
  const response = await fetch(
    `${API_BASE}/edges/${encodeURIComponent(edgeId)}/config`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ payload }),
    }
  );
  if (!response.ok) {
    const message = await response.text();
    throw new Error(
      message ||
        `Failed to update config for ${edgeId} (status ${response.status})`
    );
  }
  return (await response.json()) as EdgeConfigSnapshot;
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

function parseJson(value: string): unknown {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw new Error("Invalid JSON payload");
  }
}

type FrameSnapshot = {
  image: string;
  width?: number;
  height?: number;
  fps?: number;
  ts?: string;
};

type RegionLogic = "region_counting" | "line_counting" | "region_occupancy";

type ChartSeries = {
  name: string;
  values: number[];
  color?: string;
  areaOpacity?: number;
};

type AreaChartProps = {
  categories: string[];
  series: ChartSeries[];
  height?: number;
  emptyLabel?: string;
};

type RegionCountHistory = {
  label: string;
  logic: RegionLogic;
  points: { minute: string; inTotal: number; outTotal: number }[];
};

type OccupancyHistory = {
  label: string;
  logic: RegionLogic;
  points: { minute: string; total: number }[];
  latestClasswise: Record<string, number>;
};

type RegionDraft = {
  id: string;
  label: string;
  logic: RegionLogic;
  color: string;
  allowedClasses: string[];
  points: { x: number; y: number }[];
};

type RegionFormState = {
  id: string;
  label: string;
  logic: RegionLogic;
  color: string;
  allowedClasses: string;
  points: string;
};

const REGION_LOGIC_OPTIONS: { value: RegionLogic; label: string }[] = [
  { value: "region_counting", label: "Polygon counting (IN / OUT)" },
  { value: "line_counting", label: "Line crossing (IN / OUT)" },
  { value: "region_occupancy", label: "Region occupancy" },
];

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
    return {
      image,
      width: typeof payload.width === "number" ? payload.width : undefined,
      height: typeof payload.height === "number" ? payload.height : undefined,
      fps: typeof payload.fps === "number" ? payload.fps : undefined,
      ts: event.ts,
    };
  }
  return null;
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

export default function EdgePage(): JSX.Element {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const queryEdgeId = searchParams.get("edge");

  const [edges, setEdges] = useState<EdgeSummary[]>([]);
  const [edgesError, setEdgesError] = useState<string | null>(null);

  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);

  const [events, setEvents] = useState<TelemetryEvent[]>([]);
  const [eventsError, setEventsError] = useState<string | null>(null);

  const [configSnapshot, setConfigSnapshot] =
    useState<EdgeConfigSnapshot | null>(null);
  const [configText, setConfigText] = useState<string>("{}");
  const [configError, setConfigError] = useState<string | null>(null);
  const [configStatus, setConfigStatus] = useState<string | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);

  const [regionsDraft, setRegionsDraft] = useState<RegionDraft[]>([]);
  const [regionForm, setRegionForm] = useState<RegionFormState>({
    id: "",
    label: "",
    logic: "region_counting",
    color: "#22d3ee",
    allowedClasses: "",
    points: "",
  });
  const [regionFormError, setRegionFormError] = useState<string | null>(null);

  const [frameSnapshot, setFrameSnapshot] = useState<FrameSnapshot | null>(
    null
  );
  const [loadingFrame, setLoadingFrame] = useState(false);
  const prevSelectedEdgeRef = useRef<string | null>(null);
  const configTextRef = useRef(configText);
  const persistentRegionHistoryRef = useRef<
    Map<string, RegionCountHistory>
  >(new Map());
  const persistentOccupancyRef = useRef<
    Map<string, OccupancyHistory>
  >(new Map());
  const [regionHistoryVersion, setRegionHistoryVersion] = useState(0);
  const [occupancyHistoryVersion, setOccupancyHistoryVersion] = useState(0);

  useEffect(() => {
    configTextRef.current = configText;
  }, [configText]);

  const applyRegionsToConfig = useCallback((regions: RegionDraft[]) => {
    let parsedOk = true;
    let base: Record<string, unknown> = {};
    try {
      const current = configTextRef.current || "{}";
      const parsed = JSON.parse(current);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      } else {
        parsedOk = false;
      }
    } catch (error) {
      parsedOk = false;
    }
    if (!parsedOk) {
      base = {};
    }
    const nextPayload = {
      ...base,
      regions: regions.map(regionDraftToPayload),
    };
    setConfigText(JSON.stringify(nextPayload, null, 2));
    setRegionFormError(
      parsedOk
        ? null
        : "Existing config JSON was invalid. Rebuilt payload using only the region builder output."
    );
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function loadEdges() {
      try {
        const data = await fetchEdges();
        if (!cancelled) {
          setEdges(data);
          setEdgesError(null);
        }
      } catch (error) {
        if (!cancelled) {
          setEdgesError(error instanceof Error ? error.message : String(error));
        }
      }
    }
    void loadEdges();
    const interval = setInterval(loadEdges, 5000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    const historyMap = persistentRegionHistoryRef.current;
    const occupancyMap = persistentOccupancyRef.current;
    let regionUpdated = false;
    let occupancyUpdated = false;

    const sortedEvents = events
      .slice()
      .sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());

    for (const event of sortedEvents) {
      const raw = event.raw ?? {};
      const regionIdRaw = (raw as Record<string, unknown>).region_id;
      const regionId =
        typeof regionIdRaw === "string"
          ? regionIdRaw
          : regionIdRaw != null
          ? String(regionIdRaw)
          : undefined;
      if (!regionId) {
        continue;
      }

      const labelRaw = (raw as Record<string, unknown>).region_label;
      const label = typeof labelRaw === "string" ? labelRaw : regionId;
      const logicRaw = (raw as Record<string, unknown>).region_logic;
      const logic = isValidRegionLogic(
        typeof logicRaw === "string" ? logicRaw : ""
      )
        ? (logicRaw as RegionLogic)
        : "region_counting";
      const minuteKey = normaliseMinuteIso(event.ts);

      if (
        event.type === "count_delta" &&
        event.payload &&
        typeof event.payload === "object"
      ) {
        const totalsRaw = (event.payload as Record<string, unknown>).totals;
        if (!totalsRaw || typeof totalsRaw !== "object") {
          continue;
        }
        const totals = totalsRaw as Record<string, unknown>;
        const totalIn = Number(totals.IN ?? totals.in ?? 0) || 0;
        const totalOut = Number(totals.OUT ?? totals.out ?? 0) || 0;
        let entry = historyMap.get(regionId);
        if (!entry) {
          entry = { label, logic, points: [] };
          historyMap.set(regionId, entry);
        }
        entry.label = label;
        entry.logic = logic === "region_occupancy" ? "region_counting" : logic;
        const points = entry.points;
        const last = points.at(-1);
        if (
          !last ||
          last.minute !== minuteKey ||
          last.inTotal !== totalIn ||
          last.outTotal !== totalOut
        ) {
          points.push({ minute: minuteKey, inTotal: totalIn, outTotal: totalOut });
          if (points.length > 720) {
            points.splice(0, points.length - 720);
          }
          regionUpdated = true;
        }
      }

      if (
        event.type === "occupancy" &&
        event.payload &&
        typeof event.payload === "object"
      ) {
        const total = Number(
          (event.payload as Record<string, unknown>).total ?? 0
        );
        const classwiseRaw = (event.payload as Record<string, unknown>).classwise;
        const classwise: Record<string, number> = {};
        if (classwiseRaw && typeof classwiseRaw === "object") {
          for (const [name, value] of Object.entries(
            classwiseRaw as Record<string, unknown>
          )) {
            const numeric = Number(value);
            if (Number.isFinite(numeric)) {
              classwise[name] = numeric;
            }
          }
        }
        let entry = occupancyMap.get(regionId);
        if (!entry) {
          entry = { label, logic, points: [], latestClasswise: {} };
          occupancyMap.set(regionId, entry);
        }
        entry.label = label;
        entry.logic = logic;
        entry.latestClasswise = classwise;
        const points = entry.points;
        const last = points.at(-1);
        if (!last || last.minute !== minuteKey || last.total !== total) {
          points.push({ minute: minuteKey, total });
          if (points.length > 720) {
            points.splice(0, points.length - 720);
          }
          occupancyUpdated = true;
        }
      }
    }

    if (regionUpdated) {
      setRegionHistoryVersion((prev) => prev + 1);
    }
    if (occupancyUpdated) {
      setOccupancyHistoryVersion((prev) => prev + 1);
    }
  }, [events]);

  useEffect(() => {
    if (!edges.length) {
      return;
    }
    if (queryEdgeId) {
      setSelectedEdgeId(queryEdgeId);
      return;
    }
    const fallback = edges[0]?.edgeId;
    if (fallback) {
      router.replace(`${pathname}?edge=${encodeURIComponent(fallback)}`, {
        scroll: false,
      });
      setSelectedEdgeId(fallback);
    }
  }, [edges, queryEdgeId, router, pathname]);

  useEffect(() => {
    const previous = prevSelectedEdgeRef.current;
    if (previous && previous !== selectedEdgeId) {
      void sendStreamCommand(previous, false);
    }
    if (selectedEdgeId) {
      void sendStreamCommand(selectedEdgeId, true);
    }
    prevSelectedEdgeRef.current = selectedEdgeId;
    return () => {
      if (prevSelectedEdgeRef.current) {
        void sendStreamCommand(prevSelectedEdgeRef.current, false);
      }
    };
  }, [selectedEdgeId]);

  useEffect(() => {
    if (!selectedEdgeId) {
      return;
    }
    let cancelled = false;

    async function loadConfig() {
      try {
        const snapshot = await fetchEdgeConfig(selectedEdgeId);
        if (!cancelled) {
          setConfigSnapshot(snapshot);
          setConfigError(null);
          if (snapshot?.payload !== undefined) {
            setConfigText(JSON.stringify(snapshot.payload, null, 2));
          } else {
            setConfigText("{}");
          }
        }
      } catch (error) {
        if (!cancelled) {
          setConfigError(
            error instanceof Error ? error.message : String(error)
          );
        }
      }
    }

    async function loadEvents() {
      try {
        const data = await fetchEdgeEvents(selectedEdgeId);
        if (!cancelled) {
          setEvents(data);
          setEventsError(null);
          setFrameSnapshot(extractLatestFrame(data));
        }
      } catch (error) {
        if (!cancelled) {
          setEventsError(
            error instanceof Error ? error.message : String(error)
          );
        }
      } finally {
        if (!cancelled) {
          setLoadingFrame(false);
        }
      }
    }

    setLoadingFrame(true);
    void loadConfig();
    void loadEvents();
    const interval = setInterval(loadEvents, 500);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [selectedEdgeId]);

  useEffect(() => {
    if (!configSnapshot?.payload) {
      setRegionsDraft([]);
      return;
    }
    const parsed = extractRegionsFromPayload(configSnapshot.payload);
    setRegionsDraft(parsed);
  }, [configSnapshot]);

  const selectedEdge = useMemo(
    () => edges.find((edge) => edge.edgeId === selectedEdgeId) ?? null,
    [edges, selectedEdgeId]
  );

  const {
    perRegionClassSeries,
    regionLabels,
  }: {
    perRegionClassSeries: Record<
      string,
      Record<string, { minute: string; count: number }[]>
    >;
    regionLabels: Record<string, string>;
  } = useMemo(() => {
    const empty = {
      perRegionClassSeries: {} as Record<
        string,
        Record<string, { minute: string; count: number }[]>
      >,
      regionLabels: {} as Record<string, string>,
    };
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (
        event.type !== "analytics" ||
        typeof event.payload !== "object" ||
        event.payload === null
      ) {
        continue;
      }
      const payload = event.payload as Record<string, unknown>;
      const perRegionRaw = payload.per_region_class_series;
      const parsedPerRegion: Record<
        string,
        Record<string, { minute: string; count: number }[]>
      > = {};
      if (perRegionRaw && typeof perRegionRaw === "object") {
        for (const [regionId, classes] of Object.entries(
          perRegionRaw as Record<string, unknown>
        )) {
          const classSeries: Record<
            string,
            { minute: string; count: number }[]
          > = {};
          if (classes && typeof classes === "object") {
            for (const [className, points] of Object.entries(
              classes as Record<string, unknown>
            )) {
              if (!Array.isArray(points)) {
                continue;
              }
              const parsedPoints = points
                .map((point) => {
                  if (!point || typeof point !== "object") {
                    return null;
                  }
                  const minute = (point as Record<string, unknown>).minute;
                  const count = Number(
                    (point as Record<string, unknown>).count
                  );
                  if (typeof minute !== "string" || !Number.isFinite(count)) {
                    return null;
                  }
                  return { minute, count };
                })
                .filter((entry): entry is { minute: string; count: number } =>
                  Boolean(entry)
                );
              if (parsedPoints.length) {
                classSeries[className] = parsedPoints;
              }
            }
          }
          if (Object.keys(classSeries).length) {
            parsedPerRegion[regionId] = classSeries;
          }
        }
      }

      const regionLabelsRaw = payload.region_labels;
      const parsedLabels: Record<string, string> = {};
      if (regionLabelsRaw && typeof regionLabelsRaw === "object") {
        for (const [regionId, label] of Object.entries(
          regionLabelsRaw as Record<string, unknown>
        )) {
          parsedLabels[regionId] = typeof label === "string" ? label : regionId;
        }
      }
      if (Object.keys(parsedPerRegion).length) {
        return {
          perRegionClassSeries: parsedPerRegion,
          regionLabels: parsedLabels,
        };
      }
    }
    return empty;
  }, [events]);

  const analyticsInOut = useMemo(() => {
    const buckets = new Map<number, { in: number; out: number }>();

    for (const event of events) {
      if (
        event.type !== "count_delta" ||
        !event.payload ||
        typeof event.payload !== "object"
      ) {
        continue;
      }

      const timeSource =
        event.ts ||
        (typeof event.raw?.ts === "string" ? event.raw.ts : undefined);
      const eventDate = timeSource ? new Date(timeSource) : null;
      if (!eventDate || Number.isNaN(eventDate.getTime())) {
        continue;
      }
      eventDate.setSeconds(0, 0);
      const bucketKey = eventDate.getTime();

      const deltaRaw = (event.payload as Record<string, unknown>).delta;
      if (!deltaRaw || typeof deltaRaw !== "object") {
        continue;
      }
      const delta = deltaRaw as Record<string, unknown>;
      const deltaIn = Number(delta.IN ?? delta.in ?? 0) || 0;
      const deltaOut = Number(delta.OUT ?? delta.out ?? 0) || 0;
      if (!deltaIn && !deltaOut) {
        continue;
      }

      const bucket = buckets.get(bucketKey) ?? { in: 0, out: 0 };
      bucket.in += deltaIn;
      bucket.out += deltaOut;
      buckets.set(bucketKey, bucket);
    }

    const timestamps = Array.from(buckets.keys()).sort((a, b) => a - b);
    const limitedTimestamps = timestamps.slice(-120);
    const categories = limitedTimestamps.map((ts) =>
      formatMinuteLabel(new Date(ts))
    );
    const inValues = limitedTimestamps.map((ts) => buckets.get(ts)?.in ?? 0);
    const outValues = limitedTimestamps.map((ts) => buckets.get(ts)?.out ?? 0);

    const seriesData: ChartSeries[] = [
      { name: "IN", values: inValues, color: "#22d3ee" },
      { name: "OUT", values: outValues, color: "#fb7185" },
    ];

    return {
      categories,
      series: seriesData,
      totals: {
        in: inValues.reduce((acc, value) => acc + value, 0),
        out: outValues.reduce((acc, value) => acc + value, 0),
        latestIn: inValues.at(-1) ?? 0,
        latestOut: outValues.at(-1) ?? 0,
      },
    };
  }, [events]);

  const regionHistoryEntries = useMemo(() => {
    return Array.from(persistentRegionHistoryRef.current.entries()).map(
      ([regionId, entry]) => ({
        regionId,
        label: entry.label,
        logic: entry.logic,
        points: entry.points.slice(),
      })
    );
  }, [regionHistoryVersion]);

  const occupancyHistoryEntries = useMemo(() => {
    return Array.from(persistentOccupancyRef.current.entries()).map(
      ([regionId, entry]) => ({
        regionId,
        label: entry.label,
        logic: entry.logic,
        points: entry.points.slice(),
        latestClasswise: { ...entry.latestClasswise },
      })
    );
  }, [occupancyHistoryVersion]);

  const polygonRegionsHistory = useMemo(
    () =>
      regionHistoryEntries.filter((entry) => entry.logic === "region_counting"),
    [regionHistoryEntries]
  );

  const lineRegionsHistory = useMemo(
    () =>
      regionHistoryEntries.filter((entry) => entry.logic === "line_counting"),
    [regionHistoryEntries]
  );

  const occupancyRegionsHistory = useMemo(
    () =>
      occupancyHistoryEntries.filter(
        (entry) => entry.logic === "region_occupancy"
      ),
    [occupancyHistoryEntries]
  );

  const latestAnalyticsIn = analyticsInOut.totals.latestIn;
  const latestAnalyticsOut = analyticsInOut.totals.latestOut;
  const analyticsTotalIn = analyticsInOut.totals.in;
  const analyticsTotalOut = analyticsInOut.totals.out;

  const handleEdgeChange = (edgeId: string) => {
    setSelectedEdgeId(edgeId);
    router.push(`${pathname}?edge=${encodeURIComponent(edgeId)}`, {
      scroll: false,
    });
  };

  const handleSyncBuilderFromConfig = useCallback(() => {
    try {
      const parsed = JSON.parse(configText || "{}");
      if (!parsed || typeof parsed !== "object") {
        setRegionFormError("Config JSON must be an object to sync regions.");
        return;
      }
      const extracted = extractRegionsFromPayload(parsed);
      setRegionsDraft(extracted);
      setRegionFormError(null);
    } catch (error) {
      setRegionFormError("Failed to parse config JSON for syncing.");
    }
  }, [configText]);

  const updateRegionForm = useCallback(
    (field: keyof RegionFormState, value: string) => {
      setRegionForm((prev) => ({ ...prev, [field]: value }));
    },
    []
  );

  const handleRegionSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const generatedId = `region_${regionsDraft.length + 1}`;
      const id = (regionForm.id || generatedId).trim();
      if (!id) {
        setRegionFormError("Region ID is required.");
        return;
      }
      const logic = isValidRegionLogic(regionForm.logic)
        ? regionForm.logic
        : "region_counting";
      const parsedPoints = parsePointsText(regionForm.points);
      if (!parsedPoints.length) {
        setRegionFormError("Provide at least two coordinate pairs.");
        return;
      }
      if (logic === "line_counting" && parsedPoints.length !== 2) {
        setRegionFormError(
          "Line counting regions must have exactly two points."
        );
        return;
      }
      if (logic !== "line_counting" && parsedPoints.length < 3) {
        setRegionFormError(
          "Polygon/occupancy regions require at least three points."
        );
        return;
      }
      const label = (regionForm.label || id).trim();
      const allowedClasses = regionForm.allowedClasses
        .split(",")
        .map((cls) => cls.trim())
        .filter(Boolean);
      const newRegion: RegionDraft = {
        id,
        label,
        logic,
        color: regionForm.color || "#22d3ee",
        allowedClasses,
        points: parsedPoints,
      };
      setRegionsDraft((prev) => {
        const filtered = prev.filter((region) => region.id !== id);
        const next = [...filtered, newRegion];
        applyRegionsToConfig(next);
        return next;
      });
      setRegionForm((prev) => ({
        ...prev,
        id: "",
        label: "",
        allowedClasses: "",
        points: "",
      }));
      setRegionFormError(null);
    },
    [regionsDraft.length, regionForm, applyRegionsToConfig]
  );

  const handleRemoveRegion = useCallback(
    (regionId: string) => {
      setRegionsDraft((prev) => {
        const next = prev.filter((region) => region.id !== regionId);
        applyRegionsToConfig(next);
        return next;
      });
    },
    [applyRegionsToConfig]
  );

  const handleConfigSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedEdgeId) {
      return;
    }
    setConfigError(null);
    setConfigStatus(null);
    let payload: unknown;
    try {
      payload = parseJson(configText);
      if (payload === undefined) {
        setConfigError("Config payload cannot be empty.");
        return;
      }
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : String(error));
      return;
    }

    setSavingConfig(true);
    try {
      const snapshot = await updateEdgeConfig(selectedEdgeId, payload);
      setConfigSnapshot(snapshot);
      setConfigStatus(`Config updated (version ${snapshot.version})`);
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingConfig(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <div className="mx-auto max-w-7xl px-6 py-10 space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs uppercase tracking-[0.35em] text-cyan-400">
              Central Service
            </p>
            <h1 className="text-2xl font-semibold text-white">
              Edge Control &amp; Analytics
            </h1>
            <p className="text-xs font-mono text-slate-500">
              API base: {API_BASE}
            </p>
          </div>
          <Link
            href="/"
            className="rounded-md border border-white/10 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-slate-200 transition hover:border-cyan-400 hover:text-cyan-200"
          >
            Back to Dashboard
          </Link>
        </header>

        <div className="grid gap-6 lg:grid-cols-[260px_1fr]">
          <aside className="space-y-3 rounded-2xl border border-white/10 bg-slate-900/40 p-4">
            <h2 className="text-sm font-semibold uppercase text-slate-300">
              Edges
            </h2>
            {edgesError && (
              <p className="rounded-md border border-red-500/40 bg-red-500/10 px-2 py-1 text-xs text-red-200">
                {edgesError}
              </p>
            )}
            <div className="space-y-2 max-h-[520px] overflow-auto pr-1">
              {edges.map((edge) => {
                const active = edge.edgeId === selectedEdgeId;
                return (
                  <button
                    type="button"
                    key={edge.edgeId}
                    onClick={() => handleEdgeChange(edge.edgeId)}
                    className={`w-full rounded-md border px-3 py-2 text-left text-sm transition ${
                      active
                        ? "border-cyan-400 bg-cyan-500/20 text-white"
                        : "border-white/10 bg-slate-950/60 text-slate-200 hover:border-cyan-400/60 hover:bg-slate-900/80"
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-semibold">
                        {edge.name ?? edge.edgeId}
                      </span>
                      <span
                        className={`text-xs ${
                          edge.connected ? "text-emerald-300" : "text-amber-200"
                        }`}
                      >
                        {edge.connected ? "online" : "offline"}
                      </span>
                    </div>
                    <p className="mt-1 text-xs font-mono text-slate-500">
                      {edge.edgeId}
                    </p>
                    <p className="mt-1 text-xs text-slate-400">
                      Last seen {formatRelative(edge.lastSeen)}
                    </p>
                  </button>
                );
              })}
              {!edges.length && (
                <p className="rounded-md border border-dashed border-white/10 px-3 py-6 text-center text-xs text-slate-500">
                  No edges registered yet.
                </p>
              )}
            </div>
          </aside>

          <main className="space-y-6 max-w-5xl">
            {selectedEdge && (
              <>
                <section className="rounded-2xl border border-white/10 bg-slate-900/40 p-6 shadow-lg shadow-cyan-500/10">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div>
                      <h2 className="text-xl font-semibold text-white">
                        {selectedEdge.name ?? selectedEdge.edgeId}
                      </h2>
                      <p className="text-xs font-mono text-slate-500">
                        Edge ID: {selectedEdge.edgeId}
                      </p>
                      <p className="text-xs text-slate-400">
                        Last seen {formatRelative(selectedEdge.lastSeen)}{" "}
                        &middot;{" "}
                        {selectedEdge.connected ? (
                          <span className="text-emerald-300">online</span>
                        ) : (
                          <span className="text-amber-200">offline</span>
                        )}
                      </p>
                    </div>
                    <div className="text-xs text-slate-400">
                      <div>
                        Config version: {selectedEdge.config?.version ?? "—"}
                      </div>
                      <div>
                        Pending commands:{" "}
                        {selectedEdge.pendingCommands?.length ?? 0}
                      </div>
                    </div>
                  </div>

                  <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    <InfoTile
                      label="Device"
                      value={
                        metadataValue(selectedEdge.metadata, "device") ?? "—"
                      }
                    />
                    <InfoTile
                      label="Model"
                      value={
                        metadataValue(selectedEdge.metadata, "model") ?? "—"
                      }
                    />
                    <InfoTile
                      label="Coordinates"
                      value={
                        selectedEdge.metadata?.lat && selectedEdge.metadata?.lng
                          ? `${selectedEdge.metadata.lat}, ${selectedEdge.metadata.lng}`
                          : "—"
                      }
                    />
                    <InfoTile label="API base" value={API_BASE} />
                  </div>
                </section>

                <section className="rounded-2xl border border-white/10 bg-slate-900/40 p-6 shadow-lg shadow-cyan-500/10">
                  <div className="space-y-3">
                    <div className="rounded-xl border border-white/10 bg-slate-950/70 p-4 text-xs text-slate-200">
                      <h3 className="text-sm font-semibold text-white">
                        Frame metadata
                      </h3>
                      <div className="mt-2 space-y-2">
                        <DetailRow
                          label="Captured at"
                          value={
                            frameSnapshot?.ts
                              ? formatDate(frameSnapshot.ts)
                              : "—"
                          }
                        />
                        <DetailRow
                          label="Resolution"
                          value={
                            frameSnapshot?.width && frameSnapshot?.height
                              ? `${frameSnapshot.width}×${frameSnapshot.height}`
                              : "—"
                          }
                        />
                        <DetailRow
                          label="FPS"
                          value={
                            frameSnapshot?.fps
                              ? frameSnapshot.fps.toFixed(2)
                              : "—"
                          }
                        />
                      </div>
                    </div>

                    <div className="flex min-h-[320px] items-center justify-center rounded-xl border border-white/10 bg-slate-950/70 p-4">
                      {loadingFrame && !frameSnapshot ? (
                        <p className="text-sm text-slate-400">Loading frame…</p>
                      ) : frameSnapshot?.image ? (
                        <img
                          src={frameSnapshot.image}
                          alt={`Latest frame from ${
                            selectedEdge.name ?? selectedEdge.edgeId
                          }`}
                          className="max-h-[420px] w-full rounded-lg border border-white/5 bg-black object-contain"
                        />
                      ) : (
                        <p className="text-sm text-slate-400">
                          No video frame received yet.
                        </p>
                      )}
                    </div>
                  </div>
                </section>

                {polygonRegionsHistory.length > 0 && (
                  <section className="rounded-2xl border border-white/10 bg-slate-900/40 p-6 shadow-lg shadow-cyan-500/10">
                    <h3 className="text-sm font-semibold uppercase text-slate-300">
                      Polygon counting history
                    </h3>
                    <div className="mt-4 space-y-4">
                      {polygonRegionsHistory.map((entry) => {
                        const categories = entry.points.map((point) =>
                          formatMinuteString(point.minute)
                        );
                        const inValues = entry.points.map((point) => point.inTotal);
                        const outValues = entry.points.map((point) => point.outTotal);
                        const latest = entry.points.at(-1);
                        const latestIn = latest?.inTotal ?? 0;
                        const latestOut = latest?.outTotal ?? 0;
                        return (
                          <div
                            key={entry.regionId}
                            className="rounded-xl border border-white/10 bg-slate-950/50 p-4"
                          >
                            <div className="flex items-start justify-between gap-3 text-xs uppercase tracking-wide text-slate-400">
                              <div>
                                <p className="text-sm font-semibold text-white">
                                  {entry.label}
                                </p>
                                <p className="text-[11px] text-slate-500">
                                  {entry.regionId}
                                </p>
                              </div>
                              <div className="text-right">
                                <p>Latest IN</p>
                                <p className="font-mono text-cyan-200">
                                  {latestIn.toLocaleString()}
                                </p>
                                <p className="mt-1">Latest OUT</p>
                                <p className="font-mono text-rose-200">
                                  {latestOut.toLocaleString()}
                                </p>
                              </div>
                            </div>
                            <AreaChart
                              categories={categories}
                              series={[
                                {
                                  name: "IN total",
                                  values: inValues,
                                  color: "#22d3ee",
                                  areaOpacity: 0.25,
                                },
                                {
                                  name: "OUT total",
                                  values: outValues,
                                  color: "#fb7185",
                                  areaOpacity: 0.2,
                                },
                              ]}
                              emptyLabel="Waiting for polygon counts…"
                            />
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                {lineRegionsHistory.length > 0 && (
                  <section className="rounded-2xl border border-white/10 bg-slate-900/40 p-6 shadow-lg shadow-cyan-500/10">
                    <h3 className="text-sm font-semibold uppercase text-slate-300">
                      Line counting history
                    </h3>
                    <div className="mt-4 space-y-4">
                      {lineRegionsHistory.map((entry) => {
                        const categories = entry.points.map((point) =>
                          formatMinuteString(point.minute)
                        );
                        const inValues = entry.points.map((point) => point.inTotal);
                        const outValues = entry.points.map((point) => point.outTotal);
                        const latest = entry.points.at(-1);
                        const latestIn = latest?.inTotal ?? 0;
                        const latestOut = latest?.outTotal ?? 0;
                        return (
                          <div
                            key={entry.regionId}
                            className="rounded-xl border border-white/10 bg-slate-950/50 p-4"
                          >
                            <div className="flex items-start justify-between gap-3 text-xs uppercase tracking-wide text-slate-400">
                              <div>
                                <p className="text-sm font-semibold text-white">
                                  {entry.label}
                                </p>
                                <p className="text-[11px] text-slate-500">
                                  {entry.regionId}
                                </p>
                              </div>
                              <div className="text-right">
                                <p>Latest IN</p>
                                <p className="font-mono text-cyan-200">
                                  {latestIn.toLocaleString()}
                                </p>
                                <p className="mt-1">Latest OUT</p>
                                <p className="font-mono text-rose-200">
                                  {latestOut.toLocaleString()}
                                </p>
                              </div>
                            </div>
                            <AreaChart
                              categories={categories}
                              series={[
                                {
                                  name: "IN total",
                                  values: inValues,
                                  color: "#60a5fa",
                                  areaOpacity: 0.25,
                                },
                                {
                                  name: "OUT total",
                                  values: outValues,
                                  color: "#fbbf24",
                                  areaOpacity: 0.2,
                                },
                              ]}
                              emptyLabel="Waiting for line counts…"
                            />
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                <section className="rounded-2xl border border-white/10 bg-slate-900/40 p-6 shadow-lg shadow-cyan-500/10">
                  <h3 className="text-sm font-semibold uppercase text-slate-300">
                    Classwise counts by region
                  </h3>
                  <div className="mt-4 space-y-4">
                    {Object.entries(perRegionClassSeries).map(
                      ([regionId, classSeries]) => (
                        <div
                          key={regionId}
                          className="rounded-xl border border-white/10 bg-slate-950/50 p-4"
                        >
                          <div className="mb-3 flex items-center justify-between text-xs uppercase tracking-wide text-slate-400">
                            <span className="font-semibold text-slate-100">
                              {regionLabels[regionId] ?? regionId}
                            </span>
                            <span className="text-slate-500">
                              {Object.keys(classSeries).length}{" "}
                              {Object.keys(classSeries).length === 1
                                ? "class"
                                : "classes"}
                            </span>
                          </div>
                          <div className="grid gap-4 md:grid-cols-2">
                            {Object.entries(classSeries).map(
                              ([className, series]) => (
                                <div key={className}>
                                  <div className="flex items-center justify-between text-[11px] uppercase tracking-wide text-slate-400">
                                    <span className="font-medium text-slate-200">
                                      {className}
                                    </span>
                                    <span className="text-slate-500">
                                      Total{" "}
                                      {series
                                        .reduce(
                                          (acc, point) => acc + point.count,
                                          0
                                        )
                                        .toLocaleString()}
                                    </span>
                                  </div>
                                  <AreaChart
                                    categories={series.map((point) =>
                                      formatMinuteString(point.minute)
                                    )}
                                    series={[
                                      {
                                        name: `${className} IN`,
                                        values: series.map(
                                          (point) => point.count
                                        ),
                                        color: getColorForKey(className),
                                      },
                                    ]}
                                    emptyLabel="Waiting for class counts…"
                                  />
                                </div>
                              )
                            )}
                          </div>
                        </div>
                      )
                    )}
                  </div>
                </section>

                {occupancyRegionsHistory.length > 0 && (
                  <section className="rounded-2xl border border-white/10 bg-slate-900/40 p-6 shadow-lg shadow-cyan-500/10">
                    <h3 className="text-sm font-semibold uppercase text-slate-300">
                      Region occupancy (latest totals)
                    </h3>
                    <div className="mt-4 grid gap-4 xl:grid-cols-2">
                      {occupancyRegionsHistory.map((entry) => {
                        const latestTotal = entry.points.at(-1)?.total ?? 0;
                        return (
                          <div
                            key={entry.regionId}
                            className="space-y-3 rounded-xl border border-white/10 bg-slate-950/50 p-4"
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div>
                                <p className="text-sm font-semibold text-white">
                                  {entry.label}
                                </p>
                                <p className="text-[11px] uppercase tracking-wide text-slate-500">
                                  {entry.regionId}
                                </p>
                              </div>
                              <div className="text-right text-[11px] uppercase tracking-wide text-slate-400">
                                <p>{logicLabel(entry.logic)}</p>
                                <p className="text-sm font-semibold text-cyan-200">
                                  {latestTotal.toLocaleString()}
                                </p>
                              </div>
                            </div>
                            <AreaChart
                              categories={entry.points.map((point) =>
                                formatMinuteString(point.minute)
                              )}
                              series={[
                                {
                                  name: "Occupancy",
                                  values: entry.points.map((point) => point.total),
                                  color: getColorForKey(
                                    `${entry.regionId}-occupancy`
                                  ),
                                  areaOpacity: 0.25,
                                },
                              ]}
                              emptyLabel="Waiting for occupancy data…"
                            />
                            <div className="rounded-lg border border-white/10 bg-slate-950/60 p-3 text-[11px] text-slate-300">
                              <p className="uppercase tracking-wide text-slate-500">
                                Classwise
                              </p>
                              {Object.keys(entry.latestClasswise).length > 0 ? (
                                <div className="mt-2 space-y-1">
                                  {Object.entries(entry.latestClasswise)
                                    .sort(([a], [b]) => a.localeCompare(b))
                                    .map(([className, count]) => (
                                      <div
                                        key={className}
                                        className="flex justify-between"
                                      >
                                        <span className="text-slate-400">
                                          {className}
                                        </span>
                                        <span className="font-mono text-slate-100">
                                          {count.toLocaleString()}
                                        </span>
                                      </div>
                                    ))}
                                </div>
                              ) : (
                                <p className="mt-2 text-slate-500">
                                  No class breakdown available.
                                </p>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                <section className="rounded-2xl border border-white/10 bg-slate-900/40 p-6 shadow-lg shadow-cyan-500/10">
                  <h3 className="text-sm font-semibold uppercase text-slate-300">
                    Desired configuration
                  </h3>
                  <p className="mt-1 text-xs text-slate-400">
                    Edit and push the runtime config for this edge. The change
                    will be available the next time the device polls for
                    updates.
                  </p>
                  <form
                    className="mt-4 space-y-4"
                    onSubmit={handleConfigSubmit}
                  >
                    <textarea
                      className="h-64 w-full rounded-md border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white focus:border-cyan-400 focus:outline-none"
                      value={configText}
                      onChange={(event) => setConfigText(event.target.value)}
                      spellCheck={false}
                    />
                    <div className="flex items-center justify-between">
                      <div className="text-xs">
                        {configStatus && (
                          <p className="text-emerald-300">{configStatus}</p>
                        )}
                        {configError && (
                          <p className="text-red-400">{configError}</p>
                        )}
                      </div>
                      <button
                        type="submit"
                        className="rounded-md bg-cyan-500 px-4 py-2 text-sm font-semibold text-cyan-950 transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:bg-cyan-500/60"
                        disabled={savingConfig}
                      >
                        {savingConfig ? "Saving…" : "Save config"}
                      </button>
                    </div>
                  </form>
                </section>

                <section className="rounded-2xl border border-white/10 bg-slate-900/40 p-6 shadow-lg shadow-cyan-500/10">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div>
                      <h3 className="text-sm font-semibold uppercase text-slate-300">
                        Region builder
                      </h3>
                      <p className="mt-1 text-xs text-slate-400">
                        Define polygon or line regions. Builder changes sync
                        directly into the config JSON above.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleSyncBuilderFromConfig}
                      className="rounded-md border border-white/10 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-slate-200 transition hover:border-cyan-400 hover:text-cyan-200"
                    >
                      Sync from config JSON
                    </button>
                  </div>
                  <div className="mt-6 grid gap-6 lg:grid-cols-[1.1fr_1fr]">
                    <form
                      onSubmit={handleRegionSubmit}
                      className="space-y-4 rounded-xl border border-white/10 bg-slate-950/40 p-4"
                    >
                      <div className="grid gap-3 md:grid-cols-2">
                        <label className="space-y-1 text-xs uppercase tracking-wide text-slate-400">
                          <span>Region ID</span>
                          <input
                            className="w-full rounded-md border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white focus:border-cyan-400 focus:outline-none"
                            value={regionForm.id}
                            onChange={(event) =>
                              updateRegionForm("id", event.target.value)
                            }
                            placeholder="region_a"
                          />
                        </label>
                        <label className="space-y-1 text-xs uppercase tracking-wide text-slate-400">
                          <span>Label</span>
                          <input
                            className="w-full rounded-md border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white focus:border-cyan-400 focus:outline-none"
                            value={regionForm.label}
                            onChange={(event) =>
                              updateRegionForm("label", event.target.value)
                            }
                            placeholder="Entrance"
                          />
                        </label>
                        <label className="space-y-1 text-xs uppercase tracking-wide text-slate-400">
                          <span>Logic</span>
                          <select
                            className="w-full rounded-md border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white focus:border-cyan-400 focus:outline-none"
                            value={regionForm.logic}
                            onChange={(event) =>
                              updateRegionForm(
                                "logic",
                                event.target.value as RegionLogic
                              )
                            }
                          >
                            {REGION_LOGIC_OPTIONS.map((option) => (
                              <option key={option.value} value={option.value}>
                                {option.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="space-y-1 text-xs uppercase tracking-wide text-slate-400">
                          <span>Color</span>
                          <input
                            type="color"
                            className="h-10 w-full rounded-md border border-white/10 bg-slate-950 text-sm text-white focus:border-cyan-400 focus:outline-none"
                            value={regionForm.color}
                            onChange={(event) =>
                              updateRegionForm("color", event.target.value)
                            }
                          />
                        </label>
                      </div>
                      <label className="space-y-1 text-xs uppercase tracking-wide text-slate-400">
                        <span>Allowed classes (comma separated, optional)</span>
                        <input
                          className="w-full rounded-md border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white focus:border-cyan-400 focus:outline-none"
                          value={regionForm.allowedClasses}
                          onChange={(event) =>
                            updateRegionForm(
                              "allowedClasses",
                              event.target.value
                            )
                          }
                          placeholder="person, bicycle"
                        />
                      </label>
                      <label className="space-y-1 text-xs uppercase tracking-wide text-slate-400">
                        <span>Points (x,y per line)</span>
                        <textarea
                          className="h-32 w-full rounded-md border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white focus:border-cyan-400 focus:outline-none"
                          value={regionForm.points}
                          onChange={(event) =>
                            updateRegionForm("points", event.target.value)
                          }
                          placeholder={"120,45\n360,60\n380,200"}
                          spellCheck={false}
                        />
                      </label>
                      <p className="text-[11px] text-slate-500">
                        Use absolute pixel coordinates from the latest frame.
                        Lines need exactly two points; polygons/occupancy
                        regions need three or more.
                      </p>
                      <div className="flex items-center justify-between">
                        <div className="text-xs text-red-400">
                          {regionFormError}
                        </div>
                        <button
                          type="submit"
                          className="rounded-md bg-cyan-500 px-4 py-2 text-sm font-semibold text-cyan-950 transition hover:bg-cyan-400"
                        >
                          Add / update region
                        </button>
                      </div>
                    </form>
                    <div className="rounded-xl border border-white/10 bg-slate-950/40 p-4">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span>
                          {regionsDraft.length}{" "}
                          {regionsDraft.length === 1
                            ? "region configured"
                            : "regions configured"}
                        </span>
                      </div>
                      <div className="mt-3 space-y-3 max-h-[420px] overflow-auto pr-1">
                        {regionsDraft.length === 0 && (
                          <p className="text-xs text-slate-500">
                            No regions yet. Add one using the form to the left.
                          </p>
                        )}
                        {regionsDraft.map((region) => (
                          <div
                            key={region.id}
                            className="space-y-2 rounded-lg border border-white/10 bg-slate-950/70 p-3"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div>
                                <p className="text-sm font-semibold text-white">
                                  {region.label}
                                </p>
                                <p className="text-[11px] text-slate-400">
                                  {region.id}
                                </p>
                              </div>
                              <button
                                type="button"
                                onClick={() => handleRemoveRegion(region.id)}
                                className="text-[11px] uppercase tracking-wide text-red-300 transition hover:text-red-200"
                              >
                                Remove
                              </button>
                            </div>
                            <dl className="space-y-1 text-[11px] text-slate-300">
                              <div className="flex justify-between">
                                <span>Logic</span>
                                <span className="font-mono text-slate-100">
                                  {logicLabel(region.logic)}
                                </span>
                              </div>
                              <div className="flex items-center justify-between">
                                <span>Color</span>
                                <span className="flex items-center gap-2">
                                  <span
                                    className="h-3 w-8 rounded"
                                    style={{ backgroundColor: region.color }}
                                  />
                                  <span className="font-mono text-slate-100">
                                    {region.color}
                                  </span>
                                </span>
                              </div>
                              <div className="flex justify-between">
                                <span>Allowed</span>
                                <span className="text-right text-slate-100">
                                  {region.allowedClasses.length
                                    ? region.allowedClasses.join(", ")
                                    : "All classes"}
                                </span>
                              </div>
                              <div className="flex justify-between">
                                <span>Points</span>
                                <span className="text-slate-100">
                                  {region.points.length}
                                </span>
                              </div>
                            </dl>
                            <pre className="max-h-24 overflow-auto rounded bg-slate-900/80 p-2 text-[10px] text-slate-200">
                              {formatPointsText(region.points)}
                            </pre>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>

                <section className="rounded-2xl border border-white/10 bg-slate-900/40 p-6 shadow-lg shadow-cyan-500/10">
                  <h3 className="text-sm font-semibold uppercase text-slate-300">
                    Recent telemetry events
                  </h3>
                  {eventsError && (
                    <p className="mt-2 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                      {eventsError}
                    </p>
                  )}
                  <div className="mt-3 max-h-[360px] overflow-auto rounded-md border border-white/10">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-900/80 uppercase text-slate-400">
                        <tr>
                          <th className="px-3 py-2">Type</th>
                          <th className="px-3 py-2">Timestamp</th>
                          <th className="px-3 py-2">Payload</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5 text-slate-200">
                        {events
                          .slice()
                          .reverse()
                          .slice(0, 50)
                          .map((event, index) => (
                            <tr key={`${event.ts}-${index}`}>
                              <td className="px-3 py-2 font-semibold text-cyan-200">
                                {event.type}
                              </td>
                              <td className="px-3 py-2">
                                {formatDate(event.ts)}
                              </td>
                              <td className="px-3 py-2">
                                <pre className="max-h-32 overflow-auto rounded bg-slate-950/60 p-2 text-[11px] text-slate-100">
                                  {JSON.stringify(event.payload, null, 2)}
                                </pre>
                              </td>
                            </tr>
                          ))}
                        {!events.length && (
                          <tr>
                            <td
                              className="px-3 py-4 text-center text-xs text-slate-400"
                              colSpan={3}
                            >
                              No events recorded yet.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              </>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}

function AreaChart({
  categories,
  series,
  height = 160,
  emptyLabel = "Waiting for data…",
}: AreaChartProps) {
  const hasCategories = categories.length > 0;
  const hasValues = series.some((serie) => serie.values.length > 0);

  if (!hasCategories || !hasValues) {
    return <p className="mt-3 text-xs text-slate-500">{emptyLabel}</p>;
  }

  const option = {
    color: series.map((serie) => serie.color ?? "#22d3ee"),
    tooltip: {
      trigger: "axis" as const,
      axisPointer: { type: "line" as const },
    },
    legend: {
      data: series.map((serie) => serie.name),
      textStyle: {
        color: "#94a3b8",
        fontSize: 11,
      },
    },
    grid: { left: 40, right: 16, top: 36, bottom: 28 },
    xAxis: {
      type: "category",
      boundaryGap: false,
      data: categories,
      axisLabel: { color: "#94a3b8", fontSize: 11 },
      axisLine: { lineStyle: { color: "rgba(148,163,184,0.4)" } },
    },
    yAxis: {
      type: "value",
      min: 0,
      axisLabel: { color: "#94a3b8", fontSize: 11 },
      splitLine: { lineStyle: { color: "rgba(148,163,184,0.1)" } },
    },
    series: series.map((serie) => ({
      name: serie.name,
      type: "line",
      smooth: true,
      showSymbol: false,
      symbolSize: 6,
      areaStyle: { opacity: serie.areaOpacity ?? 0.2 },
      lineStyle: { width: 2 },
      data: serie.values,
    })),
    animation: false,
  };

  return (
    <div className="mt-3">
      <ReactECharts
        option={option}
        notMerge
        lazyUpdate
        style={{ height: `${height}px` }}
      />
    </div>
  );
}

function InfoTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-white/10 bg-slate-950/60 px-3 py-4 text-xs text-slate-300">
      <dt className="uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className="mt-1 text-sm font-medium text-white">{value}</dd>
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between text-xs text-slate-300">
      <span>{label}</span>
      <span className="font-medium text-slate-100">{value}</span>
    </div>
  );
}

function formatMinuteLabel(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatMinuteString(minute: string): string {
  const parsed = new Date(minute);
  if (Number.isNaN(parsed.getTime())) {
    return minute;
  }
  return formatMinuteLabel(parsed);
}

function normaliseMinuteIso(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  parsed.setSeconds(0, 0);
  return parsed.toISOString();
}

function logicLabel(value: RegionLogic): string {
  const found = REGION_LOGIC_OPTIONS.find((option) => option.value === value);
  return found?.label ?? value;
}

const COLOR_PALETTE = [
  "#22d3ee",
  "#a855f7",
  "#f97316",
  "#4ade80",
  "#facc15",
  "#fb7185",
  "#60a5fa",
  "#f472b6",
];

function getColorForKey(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return COLOR_PALETTE[hash % COLOR_PALETTE.length];
}

function regionDraftToPayload(region: RegionDraft): Record<string, unknown> {
  return {
    id: region.id,
    label: region.label,
    logic: region.logic,
    color: region.color,
    allowed_classes: region.allowedClasses,
    points: region.points.map((point) => [point.x, point.y]),
  };
}

function extractRegionsFromPayload(payload: unknown): RegionDraft[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }
  const container = (payload as Record<string, unknown>).regions;
  if (!Array.isArray(container)) {
    return [];
  }
  const drafts: RegionDraft[] = [];
  for (const entry of container) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const region = entry as Record<string, unknown>;
    const idValue = region.id;
    const id =
      typeof idValue === "string"
        ? idValue
        : idValue != null
        ? String(idValue)
        : "";
    if (!id) {
      continue;
    }
    const labelValue = region.label;
    const label = typeof labelValue === "string" ? labelValue : id;
    const logicCandidate =
      typeof region.logic === "string" ? region.logic : "region_counting";
    const logic = isValidRegionLogic(logicCandidate)
      ? logicCandidate
      : "region_counting";
    const allowedRaw = (region.allowed_classes ??
      region.allowedClasses) as unknown;
    const allowedClasses = Array.isArray(allowedRaw)
      ? allowedRaw
          .map((cls) =>
            typeof cls === "number"
              ? cls.toString()
              : typeof cls === "string"
              ? cls.trim()
              : null
          )
          .filter((cls): cls is string => Boolean(cls))
      : [];
    drafts.push({
      id,
      label,
      logic,
      color: colorToHexFromValue(region.color),
      allowedClasses,
      points: parsePointsArray(region.points),
    });
  }
  return drafts;
}

function parsePointsArray(value: unknown): { x: number; y: number }[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const points: { x: number; y: number }[] = [];
  for (const entry of value) {
    let x: number | null = null;
    let y: number | null = null;
    if (Array.isArray(entry) && entry.length >= 2) {
      const xn = Number(entry[0]);
      const yn = Number(entry[1]);
      if (Number.isFinite(xn) && Number.isFinite(yn)) {
        x = xn;
        y = yn;
      }
    } else if (entry && typeof entry === "object") {
      const obj = entry as Record<string, unknown>;
      const xn = obj.x;
      const yn = obj.y;
      if (typeof xn === "number" && typeof yn === "number") {
        x = xn;
        y = yn;
      } else if (typeof xn === "string" && typeof yn === "string") {
        const parsedX = Number(xn);
        const parsedY = Number(yn);
        if (Number.isFinite(parsedX) && Number.isFinite(parsedY)) {
          x = parsedX;
          y = parsedY;
        }
      }
    }
    if (x == null || y == null) {
      continue;
    }
    points.push({ x: Math.round(x), y: Math.round(y) });
  }
  return points;
}

function parsePointsText(value: string): { x: number; y: number }[] {
  return value
    .split(/\n|;/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/[,\s]+/).filter(Boolean);
      if (parts.length < 2) {
        return null;
      }
      const x = Number(parts[0]);
      const y = Number(parts[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return null;
      }
      return { x: Math.round(x), y: Math.round(y) };
    })
    .filter((point): point is { x: number; y: number } => Boolean(point));
}

function formatPointsText(points: { x: number; y: number }[]): string {
  if (!points.length) {
    return "";
  }
  return points.map((point) => `${point.x},${point.y}`).join("\n");
}

function isValidRegionLogic(value: string): value is RegionLogic {
  return REGION_LOGIC_OPTIONS.some((option) => option.value === value);
}

function colorToHexFromValue(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^#([0-9a-fA-F]{6})$/.test(trimmed)) {
      return trimmed;
    }
    const rgbMatch = trimmed.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/i);
    if (rgbMatch) {
      return rgbToHex(
        Number(rgbMatch[1]),
        Number(rgbMatch[2]),
        Number(rgbMatch[3])
      );
    }
  }
  if (Array.isArray(value) && value.length >= 3) {
    const [b, g, r] = value;
    if ([b, g, r].every((channel) => Number.isFinite(Number(channel)))) {
      return rgbToHex(Number(r), Number(g), Number(b));
    }
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const r = Number(obj.r);
    const g = Number(obj.g);
    const b = Number(obj.b);
    if ([r, g, b].every((channel) => Number.isFinite(channel))) {
      return rgbToHex(r, g, b);
    }
  }
  return "#22d3ee";
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (channel: number) =>
    Math.max(0, Math.min(255, Math.round(channel)))
      .toString(16)
      .padStart(2, "0");
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}
