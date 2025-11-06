"use client";

import { FormEvent, useState } from "react";

const API_BASE =
  process.env.NEXT_PUBLIC_CENTRAL_BASE_URL ?? "http://localhost:3112";

interface EdgeResponse {
  edgeId: string;
  name?: string;
  metadata?: Record<string, unknown>;
}

async function registerEdge(payload: Record<string, unknown>): Promise<EdgeResponse> {
  const response = await fetch(`${API_BASE}/edges/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const message = await response.text();
    throw new Error(message || `Failed to register edge (${response.status})`);
  }
  return (await response.json()) as EdgeResponse;
}

function parseJson(value: string): unknown {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw new Error("Metadata must be valid JSON");
  }
}

export default function RegisterEdgePage(): JSX.Element {
  const [edgeId, setEdgeId] = useState("");
  const [edgeName, setEdgeName] = useState("");
  const [metadataText, setMetadataText] = useState(
    JSON.stringify(
      {
        lat: 3.13695,
        lng: 101.62225,
        notes: "Sample metadata",
      },
      null,
      2,
    ),
  );

  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setStatus(null);
    setError(null);

    if (!edgeId.trim()) {
      setError("Edge ID is required.");
      return;
    }

    let metadata: unknown;
    try {
      metadata = parseJson(metadataText);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }

    const payload: Record<string, unknown> = {
      edgeId: edgeId.trim(),
    };
    if (edgeName.trim()) {
      payload.name = edgeName.trim();
    }
    if (metadata !== undefined) {
      payload.metadata = metadata;
    }

    setSubmitting(true);
    try {
      const result = await registerEdge(payload);
      setStatus(`Registered edge ${result.edgeId}`);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <div className="mx-auto flex min-h-screen max-w-3xl flex-col gap-8 px-6 py-12">
        <header className="space-y-2">
          <p className="text-xs uppercase tracking-[0.35em] text-cyan-400">
            Central Service
          </p>
          <h1 className="text-3xl font-semibold text-white">Register Edge</h1>
          <p className="text-sm text-slate-300">
            Submit a new edge node to the central service. Provide optional metadata
            such as lat/lng coordinates so it appears on the map dashboard.
          </p>
          <p className="text-xs font-mono text-slate-500">
            API endpoint: <span>{API_BASE}/edges/register</span>
          </p>
        </header>

        <main className="rounded-2xl border border-white/10 bg-slate-900/40 p-6 shadow-lg shadow-cyan-500/5">
          <form className="space-y-5" onSubmit={handleSubmit}>
            <div className="space-y-2">
              <label className="text-sm font-semibold text-slate-200">
                Edge ID <span className="text-red-400">*</span>
              </label>
              <input
                className="w-full rounded-md border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white focus:border-cyan-400 focus:outline-none"
                placeholder="edge-01"
                value={edgeId}
                onChange={(event) => setEdgeId(event.target.value)}
              />
            </div>

            <div className="space-y-2">
              <label className="text-sm font-semibold text-slate-200">Name</label>
              <input
                className="w-full rounded-md border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white focus:border-cyan-400 focus:outline-none"
                placeholder="Warehouse Camera"
                value={edgeName}
                onChange={(event) => setEdgeName(event.target.value)}
              />
            </div>

            <div className="space-y-2">
              <label className="text-sm font-semibold text-slate-200">
                Metadata (JSON)
              </label>
              <textarea
                className="h-48 w-full rounded-md border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white focus:border-cyan-400 focus:outline-none"
                value={metadataText}
                onChange={(event) => setMetadataText(event.target.value)}
                spellCheck={false}
              />
              <p className="text-xs text-slate-400">
                Include fields such as <code>lat</code>, <code>lng</code>,{" "}
                <code>model</code>, <code>device</code>, etc. Leave blank to skip.
              </p>
            </div>

            <div className="flex items-center justify-between">
              <div className="space-y-1 text-xs">
                {status && <p className="text-emerald-300">{status}</p>}
                {error && <p className="text-red-400">{error}</p>}
              </div>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-md bg-cyan-500 px-4 py-2 text-sm font-semibold text-cyan-950 transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:bg-cyan-500/60"
              >
                {submitting ? "Registering…" : "Register Edge"}
              </button>
            </div>
          </form>
        </main>

        <footer className="text-xs text-slate-500">
          Need test footage? Launch the dummy edge script in{" "}
          <code className="font-mono">central/edge_node/run_dummy_edges.sh</code>.
        </footer>
      </div>
    </div>
  );
}
