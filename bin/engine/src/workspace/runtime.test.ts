import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transform } from "esbuild";

import {
  createDefaultIndicatorSource,
  createDefaultStrategySource,
} from "./server.js";
import {
  hashUserSources,
  loadUserRuntimeAt,
  normalizeAggregatorTimeframes,
} from "./runtime.js";

test("normalizes and validates aggregator timeframe choices", () => {
  assert.deepEqual(normalizeAggregatorTimeframes([60, 5, 15]), [5, 15, 60]);
  assert.throws(
    () => normalizeAggregatorTimeframes([5, 5]),
    /must be unique/,
  );
  assert.throws(
    () => normalizeAggregatorTimeframes([1]),
    /greater than 1/,
  );
  assert.notEqual(
    hashUserSources("indicators", "strategy", [5, 15]),
    hashUserSources("indicators", "strategy", [5, 60]),
  );
});

test("rejects invalid execution and pyramiding settings in a revision", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-pyramiding-config-"));
  const revisionId = "f".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(join(revisionDirectory, "indicators.mjs"), `export function createIndicators() { return []; }`),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return {
            execution: { pyramiding: { enabled: true, maxEntries: 0 } },
            update: () => [],
            applyOldState: () => {},
            getOldState: () => null,
          };
        }`,
      ),
    ]);

    await assert.rejects(
      loadUserRuntimeAt(revisionId, workspace),
      /maxEntries must be an integer/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("loads immutable user modules by revision and checks their contract", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "b".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "custom",
            visual: {
              kind: "dots",
              color: "#f59e0b",
              lineWidth: 3,
              paneId: "macd",
            },
            update: (bar) => ({
              value: bar.close,
              state: bar.close,
              markers: [{
                position: "atPrice",
                price: bar.close,
                shape: "diamond",
                color: "#f59e0b",
                label: "Peak",
              }],
            }),
          }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return {
            update: () => [],
            applyOldState: () => {},
            getOldState: () => ({}),
          };
        }`,
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.ok(runtime);
    assert.equal(runtime.revisionId, revisionId);
    assert.deepEqual(runtime.indicators.map(({ name }) => name), ["custom"]);
    assert.equal(runtime.indicators[0]?.timeframe, "5m");
    assert.deepEqual(
      runtime.indicators[0]?.update(
        { time: 0, open: 100, high: 101, low: 99, close: 100, volume: 1 },
        null,
      ).markers,
      [{
        position: "atPrice",
        price: 100,
        shape: "diamond",
        color: "#f59e0b",
        label: "Peak",
      }],
    );
    assert.deepEqual(runtime.indicatorVisuals, [{
      name: "custom",
      timeframe: "5m",
      visual: {
        kind: "dots",
        color: "#f59e0b",
        lineWidth: 3,
        paneId: "macd",
      },
    }]);
    assert.deepEqual(runtime.strategy.getOldState(), {});
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("loads a new default revision without chart indicators", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-starter-runtime-"));
  const revisionId = "e".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    const [indicators, strategy] = await Promise.all([
      transform(createDefaultIndicatorSource(), {
        loader: "ts",
        format: "esm",
      }),
      transform(createDefaultStrategySource(), {
        loader: "ts",
        format: "esm",
      }),
    ]);
    await Promise.all([
      writeFile(join(revisionDirectory, "indicators.mjs"), indicators.code),
      writeFile(join(revisionDirectory, "strategy.mjs"), strategy.code),
      writeFile(
        join(revisionDirectory, "aggregator.json"),
        JSON.stringify({ timeframes: [5] }),
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.ok(runtime);
    assert.deepEqual(runtime.indicators, []);
    assert.deepEqual(runtime.indicatorVisuals, []);
    assert.deepEqual(runtime.strategy.update([]), []);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("rejects unsupported declarative visual options in a revision", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "a".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "custom",
            visual: { kind: "custom-canvas" },
            update: () => ({ value: 1, state: 1 }),
          }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
    ]);

    await assert.rejects(
      loadUserRuntimeAt(revisionId, workspace),
      /visual kind must be line, step, dots, bars or area/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("validates area fill references within the indicator timeframe", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "7".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "upper",
            timeframe: "5m",
            visual: { kind: "area", fillBetween: "lower", paneId: "bands" },
            update: (bar) => ({ value: bar.high, state: null }),
          }, {
            name: "lower",
            timeframe: "5m",
            visual: { kind: "line", paneId: "bands" },
            update: (bar) => ({ value: bar.low, state: null }),
          }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.equal(runtime?.indicatorVisuals[0]?.visual.fillBetween, "lower");

    const invalidRevisionId = "6".repeat(64);
    const invalidRevisionDirectory = join(
      workspace,
      "revisions",
      invalidRevisionId,
    );
    await mkdir(invalidRevisionDirectory, { recursive: true });
    await writeFile(
      join(invalidRevisionDirectory, "indicators.mjs"),
      `export function createIndicators() {
        return [{
          name: "upper",
          timeframe: "5m",
          visual: { kind: "area", fillBetween: "missing", paneId: "bands" },
          update: (bar) => ({ value: bar.high, state: null }),
        }];
      }`,
    );
    await writeFile(
      join(invalidRevisionDirectory, "strategy.mjs"),
      `export function createStrategy() {
        return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
      }`,
    );
    await assert.rejects(
      loadUserRuntimeAt(invalidRevisionId, workspace),
      /fills against unknown indicator 'missing' for timeframe '5m'/,
    );

    const mismatchedPaneRevisionId = "5".repeat(64);
    const mismatchedPaneDirectory = join(
      workspace,
      "revisions",
      mismatchedPaneRevisionId,
    );
    await mkdir(mismatchedPaneDirectory, { recursive: true });
    await Promise.all([
      writeFile(
        join(mismatchedPaneDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "upper",
            timeframe: "5m",
            visual: { kind: "area", fillBetween: "lower", paneId: "bands" },
            update: (bar) => ({ value: bar.high, state: null }),
          }, {
            name: "lower",
            timeframe: "5m",
            visual: { kind: "line", paneId: "price" },
            update: (bar) => ({ value: bar.low, state: null }),
          }];
        }`,
      ),
      writeFile(
        join(mismatchedPaneDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
    ]);
    await assert.rejects(
      loadUserRuntimeAt(mismatchedPaneRevisionId, workspace),
      /must use the same pane/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("rejects invalid indicator pane ids in a revision", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "d".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "custom",
            visual: { paneId: "macd pane" },
            update: () => ({ value: 1, state: 1 }),
          }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
    ]);

    await assert.rejects(
      loadUserRuntimeAt(revisionId, workspace),
      /visual paneId must start with a letter/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("loads indicators without relying on a built-in calculator catalog", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "c".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{ name: "custom", update: () => ({ value: 1, state: 1 }) }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.deepEqual(runtime?.indicators.map(({ name }) => name), ["custom"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("loads the aggregator timeframes stored in a user revision", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "d".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() { return []; }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
      writeFile(
        join(revisionDirectory, "aggregator.json"),
        JSON.stringify({ timeframes: [3, 30, 60] }),
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.deepEqual(runtime?.aggregatorTimeframes, [3, 30, 60]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("binds a user indicator to its configured timeframe", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "f".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "timeframe-close",
            timeframe: "2m",
            update: (bar) => ({ value: bar.close, state: bar.close }),
          }, {
            name: "timeframe-close",
            timeframe: "3m",
            update: (bar) => ({ value: bar.close, state: bar.close }),
          }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
      writeFile(
        join(revisionDirectory, "aggregator.json"),
        JSON.stringify({ timeframes: [2, 3] }),
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.deepEqual(
      runtime?.indicators.map(({ name, timeframe }) => `${name}:${timeframe}`),
      ["timeframe-close:2m", "timeframe-close:3m"],
    );

    await writeFile(
      join(revisionDirectory, "aggregator.json"),
      JSON.stringify({ timeframes: [5] }),
    );
    await assert.rejects(
      loadUserRuntimeAt(revisionId, workspace),
      /uses unconfigured timeframe '2m'/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
