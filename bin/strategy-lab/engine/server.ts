import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { extname, basename, join, resolve } from "node:path";

const DATASET_DIR = resolve(import.meta.dir, "dataset");
const DATASET_CATALOG_PATH = "/api/strategy-lab/engine/datasets";
const DATASET_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export type DatasetMetadata = {
  name: string;
  symbol: string;
  granularity: string;
  source: string;
};

export type DatasetCatalog = {
  datasets: string[];
  metadata: Record<string, DatasetMetadata>;
};

type ApiServerOptions = {
  hostname?: string;
  port?: number;
  datasetDir?: string;
};

function isMissingPath(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function isDatasetId(value: unknown): value is string {
  return typeof value === "string" && DATASET_ID_PATTERN.test(value);
}

function isDatasetMetadata(value: unknown, dataset: string): value is DatasetMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const metadata = value as Record<string, unknown>;
  return (
    metadata.name === dataset &&
    typeof metadata.symbol === "string" &&
    metadata.symbol.trim().length > 0 &&
    typeof metadata.granularity === "string" &&
    metadata.granularity.trim().length > 0 &&
    typeof metadata.source === "string" &&
    metadata.source.trim().length > 0
  );
}

export async function discoverDatasets(datasetDir = DATASET_DIR): Promise<DatasetCatalog> {
  let entries: Dirent[];
  try {
    entries = await readdir(datasetDir, { withFileTypes: true });
  } catch (error) {
    if (!isMissingPath(error)) throw error;
    entries = [];
  }

  const datasets = [
    ...new Set(
      entries
        .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === ".parquet")
        .map((entry) => basename(entry.name, extname(entry.name)))
        .filter(isDatasetId),
    ),
  ].sort((left, right) => left.localeCompare(right));
  const sidecars = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  const metadata: Record<string, DatasetMetadata> = {};

  for (const dataset of datasets) {
    const sidecar = `${dataset}.json`;
    if (!sidecars.has(sidecar)) continue;

    const value: unknown = await Bun.file(join(datasetDir, sidecar)).json();
    if (!isDatasetMetadata(value, dataset)) {
      throw new TypeError(
        `Invalid dataset metadata '${sidecar}': expected name to match the dataset and non-empty symbol, granularity, and source strings.`,
      );
    }
    metadata[dataset] = value;
  }

  return { datasets, metadata };
}

export function createApiServer(options: ApiServerOptions = {}) {
  const datasetDir = options.datasetDir ?? DATASET_DIR;

  return Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 8787,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname !== DATASET_CATALOG_PATH) {
        return Response.json({ error: "Not found" }, { status: 404 });
      }
      if (request.method !== "GET") {
        return Response.json({ error: "Method not allowed" }, { status: 405 });
      }

      try {
        return Response.json(await discoverDatasets(datasetDir), {
          headers: { "Cache-Control": "no-store" },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("Failed to load dataset catalog:", message);
        return Response.json({ error: "Failed to load dataset catalog" }, { status: 500 });
      }
    },
  });
}

if (import.meta.main) {
  const server = createApiServer();
  console.log(`Strategy Lab engine API listening on http://${server.hostname}:${server.port}`);
}
