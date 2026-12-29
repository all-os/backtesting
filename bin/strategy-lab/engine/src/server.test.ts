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
  const configFile = join(root, "config.json");
  await mkdir(datasetDir);
  return { root, datasetDir, configFile };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("discoverDatasets", () => {
  test("lists parquet files and includes the configured selection", async () => {
    const { datasetDir, configFile } = await createFixture();
    await writeFile(join(datasetDir, "z-dataset.parquet"), "");
    await writeFile(join(datasetDir, "a-dataset.PARQUET"), "");
    await writeFile(join(datasetDir, "ignore.csv"), "");
    await mkdir(join(datasetDir, "folder.parquet"));
    await writeFile(configFile, JSON.stringify({ dataset: "configured-dataset" }));

    await expect(discoverDatasets(datasetDir, configFile)).resolves.toEqual({
      datasets: ["a-dataset", "configured-dataset", "z-dataset"],
      selected: "configured-dataset",
    });
  });

  test("uses the configured dataset when the dataset directory does not exist", async () => {
    const { root, configFile } = await createFixture();
    await rm(join(root, "dataset"), { recursive: true });
    await writeFile(configFile, JSON.stringify({ dataset: "binance-futures-BTCUSDT-1m" }));

    await expect(discoverDatasets(join(root, "dataset"), configFile)).resolves.toEqual({
      datasets: ["binance-futures-BTCUSDT-1m"],
      selected: "binance-futures-BTCUSDT-1m",
    });
  });

  test("ignores an invalid configured dataset identifier", async () => {
    const { datasetDir, configFile } = await createFixture();
    await writeFile(configFile, JSON.stringify({ dataset: "../outside.parquet" }));

    await expect(discoverDatasets(datasetDir, configFile)).resolves.toEqual({
      datasets: [],
      selected: null,
    });
  });

  test("serves the dataset catalog over the local API", async () => {
    const { datasetDir, configFile } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    await writeFile(configFile, JSON.stringify({ dataset: "market-data" }));
    const server = createApiServer({ port: 0, datasetDir, configFile });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/datasets`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        datasets: ["market-data"],
        selected: "market-data",
      });
    } finally {
      server.stop(true);
    }
  });
});
