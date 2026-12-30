import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createApiServer, discoverDatasets } from "../server.ts";

const temporaryDirectories: string[] = [];

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "strategy-lab-datasets-"));
  temporaryDirectories.push(root);
  const datasetDir = join(root, "dataset");
  await mkdir(datasetDir);
  return { root, datasetDir };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("discoverDatasets", () => {
  test("lists parquet files and reads matching metadata sidecars", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "z-dataset.parquet"), "");
    await writeFile(join(datasetDir, "a-dataset.PARQUET"), "");
    await writeFile(join(datasetDir, "ignore.csv"), "");
    await mkdir(join(datasetDir, "folder.parquet"));
    await writeFile(
      join(datasetDir, "a-dataset.json"),
      JSON.stringify({
        name: "a-dataset",
        symbol: "TESTUSDT",
        granularity: "1m",
        source: "Test Exchange",
      }),
    );
    await writeFile(
      join(datasetDir, "orphan.json"),
      JSON.stringify({
        name: "orphan",
        symbol: "ORPHANUSDT",
        granularity: "1m",
        source: "Test Exchange",
      }),
    );

    await expect(discoverDatasets(datasetDir)).resolves.toEqual({
      datasets: ["a-dataset", "z-dataset"],
      metadata: {
        "a-dataset": {
          name: "a-dataset",
          symbol: "TESTUSDT",
          granularity: "1m",
          source: "Test Exchange",
        },
      },
    });
  });

  test("returns empty data when the dataset directory does not exist", async () => {
    const { root } = await createFixture();
    await rm(join(root, "dataset"), { recursive: true });

    await expect(discoverDatasets(join(root, "dataset"))).resolves.toEqual({
      datasets: [],
      metadata: {},
    });
  });

  test("serves the dataset catalog over the local API", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    await writeFile(
      join(datasetDir, "market-data.json"),
      JSON.stringify({
        name: "market-data",
        symbol: "BTCUSDT",
        granularity: "1m",
        source: "Test Exchange",
      }),
    );
    const server = createApiServer({ port: 0, datasetDir });

    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/datasets`,
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        datasets: ["market-data"],
        metadata: {
          "market-data": {
            name: "market-data",
            symbol: "BTCUSDT",
            granularity: "1m",
            source: "Test Exchange",
          },
        },
      });

      const oldRouteResponse = await fetch(`http://127.0.0.1:${server.port}/api/datasets`);
      expect(oldRouteResponse.status).toBe(404);
    } finally {
      server.stop(true);
    }
  });

  test("rejects malformed metadata sidecars", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    await writeFile(
      join(datasetDir, "market-data.json"),
      JSON.stringify({
        name: "market-data",
        symbol: "",
        granularity: "1m",
        source: "Test Exchange",
      }),
    );

    await expect(discoverDatasets(datasetDir)).rejects.toThrow("Invalid dataset metadata");
  });
});
