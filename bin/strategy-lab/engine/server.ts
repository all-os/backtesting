import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { extname, basename, resolve } from "node:path";

const CONFIG_FILE = resolve(import.meta.dir, "config.json");
const DATASET_DIR = resolve(import.meta.dir, "dataset");
const DATASET_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export type DatasetCatalog = {
  datasets: string[];
  selected: string | null;
};

type ApiServerOptions = {
  hostname?: string;
  port?: number;
  datasetDir?: string;
  configFile?: string;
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

async function readSelectedDataset(configFile: string): Promise<string | null> {
  try {
    const config: unknown = await Bun.file(configFile).json();
    if (!config || typeof config !== "object" || Array.isArray(config)) return null;

    const dataset = (config as Record<string, unknown>).dataset;
    return isDatasetId(dataset) ? dataset : null;
  } catch (error) {
    if (isMissingPath(error)) return null;
    throw error;
  }
}

export async function discoverDatasets(
  datasetDir = DATASET_DIR,
  configFile = CONFIG_FILE,
): Promise<DatasetCatalog> {
  let entries: Dirent[];
  try {
    entries = await readdir(datasetDir, { withFileTypes: true });
  } catch (error) {
    if (!isMissingPath(error)) throw error;
    entries = [];
  }

  const datasets = new Set(
    entries
      .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === ".parquet")
      .map((entry) => basename(entry.name, extname(entry.name)))
      .filter(isDatasetId),
  );

  const selected = await readSelectedDataset(configFile);
  if (selected) datasets.add(selected);

  return {
    datasets: [...datasets].sort((left, right) => left.localeCompare(right)),
    selected,
  };
}

export function createApiServer(options: ApiServerOptions = {}) {
  const datasetDir = options.datasetDir ?? DATASET_DIR;
  const configFile = options.configFile ?? CONFIG_FILE;

  return Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 8787,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname !== "/api/datasets") {
        return Response.json({ error: "Not found" }, { status: 404 });
      }
      if (request.method !== "GET") {
        return Response.json({ error: "Method not allowed" }, { status: 405 });
      }

      try {
        return Response.json(await discoverDatasets(datasetDir, configFile), {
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
