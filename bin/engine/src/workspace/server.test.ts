import assert from "node:assert/strict";
import test from "node:test";

import {
  createDefaultIndicatorSource,
  createDefaultStrategySource,
  migrateLegacyDefaultIndicatorSource,
  migrateLegacyIndicatorVisualExample,
  migrateLegacyStarterIndicatorNames,
  migrateLegacyStarterStrategyNames,
  validateSources,
} from "./server.js";

const validIndicators = `export function createIndicators(): BacktestIndicatorCalculator[] {
  return [];
}`;

const validStrategy = `export function createStrategy(): BacktestStrategy {
  return {
    update: () => [],
    applyOldState: () => {},
    getOldState: () => null,
  };
}`;

test("workspace validates the typed indicator and strategy contracts", async () => {
  assert.deepEqual(
    await validateSources(validIndicators, validStrategy),
    [],
  );
});

test("workspace validates declarative indicator visual options", async () => {
  const indicators = `export function createIndicators(): BacktestIndicatorCalculator[] {
    return [{
      name: "ema-20",
      timeframe: "5m",
      visual: {
        kind: "step",
        color: "#f59e0b",
        lineWidth: 2,
        layer: "foreground",
      },
      update: (bar) => ({ value: bar.close, state: null }),
    }];
  }`;

  assert.deepEqual(await validateSources(indicators, validStrategy), []);

  const invalidVisual = indicators.replace('kind: "step"', 'kind: "canvas"');
  const errors = await validateSources(invalidVisual, validStrategy);
  assert.ok(errors.length > 0);
  assert.match(errors.join("\n"), /BacktestIndicatorVisualKind/);
});

test("workspace limits indicator timeframes to the selected aggregator frames", async () => {
  const errors = await validateSources(
    `export function createIndicators(): BacktestIndicatorCalculator[] {
      return [{
        name: "ema-20",
        timeframe: "4h",
        update: (bar) => ({ value: bar.close, state: null }),
      }];
    }`,
    validStrategy,
    [30],
  );

  assert.ok(errors.length > 0);
  assert.match(errors.join("\n"), /not assignable/);
});

test("new indicator drafts start without selected chart indicators", async () => {
  const indicators = createDefaultIndicatorSource([30, 240]);
  const strategy = createDefaultStrategySource([30, 240]);

  assert.match(indicators, /return \[\];/);
  assert.doesNotMatch(indicators, /BACKTEST_CHART_INDICATORS/);
  assert.doesNotMatch(indicators, /name:\s*"/);
  assert.doesNotMatch(indicators, /exampleIndicators/);
  assert.match(strategy, /ema-cross-55-200/);
  assert.match(strategy, /STOP_LOSS_PERCENT = -1/);
  assert.match(strategy, /stopLossPercent/);
  assert.match(strategy, /sourceLow <= entryPrice/);
  assert.match(strategy, /TRIGGER_TIMEFRAME = "30m"/);
  assert.deepEqual(await validateSources(indicators, strategy, [30, 240]), []);
});

test("migrates the generated EMA starter but leaves customized drafts alone", () => {
  const legacyStarter = `// Indicadores del starter EMA 55/200 y precios auxiliares para el stop-loss.
const starterIndicators: BacktestIndicatorCalculator[] = [
  { name: "starter-ema-55" },
  { name: "starter-ema-200" },
  { name: "starter-close-price" },
  { name: "starter-source-low" },
];
export function createIndicators(): BacktestIndicatorCalculator[] {
  return starterIndicators;
}`;

  assert.equal(
    migrateLegacyDefaultIndicatorSource(legacyStarter),
    createDefaultIndicatorSource([]),
  );
  assert.equal(
    migrateLegacyDefaultIndicatorSource(
      legacyStarter.replace(
        'name: "starter-close-price"',
        'name: "custom-close-price"',
      ),
    ),
    legacyStarter.replace(
      'name: "starter-close-price"',
      'name: "custom-close-price"',
    ),
  );
});

test("removes old inactive EMA examples from saved editor drafts", () => {
  const legacyExample = `// Sin indicadores activos por defecto: el gráfico muestra OHLC.
// Ejemplo EMA 20 por timeframe.
const exampleIndicators: BacktestIndicatorCalculator[] = [
  { name: "ema-20", timeframe: "5m" },
];
export function createIndicators(): BacktestIndicatorCalculator[] {
  return [];
  // Para usar el ejemplo: return exampleIndicators;
}`;

  assert.equal(
    migrateLegacyDefaultIndicatorSource(legacyExample),
    createDefaultIndicatorSource([]),
  );
});

test("clears the persisted mixed EMA 20/55 starter shown by the editor", () => {
  const legacyMixedStarter = `// EMA 20 y EMA 55 activas para los timeframes seleccionados.
const exampleIndicators: BacktestIndicatorCalculator[] = [
  {
    name: "ema-20",
    timeframe: "30m",
    visual: { kind: "line", color: "#f59e0b", lineWidth: 2 },
    update(bar, previousState) {
      const alpha = 2 / (20 + 1);
      const previous =
        typeof previousState === "number" && Number.isFinite(previousState)
          ? previousState
          : null;
      const value =
        previous === null
          ? bar.close
          : alpha * bar.close + (1 - alpha) * previous;
      return { value, state: value };
    },
  },
  {
    name: "starter-ema-55",
    timeframe: "30m",
    visual: { kind: "line", color: "#f59e0b", lineWidth: 2 },
    update(bar, previousState) {
      const alpha = 2 / (55 + 1);
      const previous =
        typeof previousState === "number" && Number.isFinite(previousState)
          ? previousState
          : null;
      const value =
        previous === null
          ? bar.close
          : alpha * bar.close + (1 - alpha) * previous;
      return { value, state: value };
    },
  }
];

export function createIndicators(): BacktestIndicatorCalculator[] {
  return exampleIndicators;
}`;

  assert.equal(
    migrateLegacyDefaultIndicatorSource(legacyMixedStarter),
    createDefaultIndicatorSource([]),
  );
});

test("migrates only the legacy generated EMA example with visual metadata", () => {
  const legacy = `const exampleIndicators: BacktestIndicatorCalculator[] = [
  {
    name: "ema-20",
    timeframe: "30m",
    update(bar, previousState) { return { value: bar.close, state: null }; },
  },
  {
    name: "ema-20",
    timeframe: "4h",
    update(bar, previousState) { return { value: bar.close, state: null }; },
  },
];`;
  const migrated = migrateLegacyIndicatorVisualExample(legacy);

  assert.equal(
    (migrated.match(/visual: \{ kind: "line"/g) ?? []).length,
    2,
  );
  assert.equal(migrateLegacyIndicatorVisualExample(migrated), migrated);

  const custom = `export function createIndicators() {
  return [{ name: "custom", timeframe: "5m", update() {} }];
}`;
  assert.equal(migrateLegacyIndicatorVisualExample(custom), custom);
});

test("renames the legacy starter EMA 55 in the saved draft and strategy", () => {
  const legacyIndicators = `const exampleIndicators: BacktestIndicatorCalculator[] = [
  {
    name: "ema-55",
    timeframe: "30m",
    update(bar, previousState) { return { value: bar.close, state: null }; },
  },
 ];
export function createIndicators(): BacktestIndicatorCalculator[] {
  return exampleIndicators;
}`;
  const legacyStrategy = `// Estrategia básica: compra cruce EMA 20 sobre EMA 55.
export function createStrategy(): BacktestStrategy {
  return {
    update(values) {
      for (const value of values) {
        if (value.name === "ema-55") {
          return [{
            id: "ema-cross:1:buy",
            strategy: "ema-crossover-basic",
            action: "buy",
            timeframe: "30m",
            completedAtIndex: 1,
            fastValue: 1,
            slowValue: 1,
          }];
        }
      }
      return [];
    },
    applyOldState: () => {},
    getOldState: () => null,
  };
}`;

  const migratedIndicators =
    migrateLegacyStarterIndicatorNames(legacyIndicators);
  const migratedStrategy = migrateLegacyStarterStrategyNames(legacyStrategy);
  assert.match(migratedIndicators, /name: "starter-ema-55"/);
  assert.match(migratedStrategy, /value\.name === "starter-ema-55"/);
  assert.equal(
    migrateLegacyStarterIndicatorNames(migratedIndicators),
    migratedIndicators,
  );

  const custom = `export function createIndicators() {
  return [{ name: "ema-55", update() {} }];
}`;
  assert.equal(migrateLegacyStarterIndicatorNames(custom), custom);
});

test("workspace requires a strategy to be defined by the user", async () => {
  const errors = await validateSources(validIndicators, "");

  assert.ok(
    errors.some((error) =>
      error.includes("export the required createStrategy() function"),
    ),
  );
});

test("workspace returns compiler diagnostics for invalid user source", async () => {
  const errors = await validateSources(
    `export function createIndicators(): BacktestIndicatorCalculator[] {
  return [{ name: 7, update: () => ({ value: "bad", state: null }) }];
}`,
    validStrategy,
  );

  assert.ok(errors.length > 0);
  assert.match(errors.join("\n"), /TypeScript/);
});

test("workspace rejects imports so revisions remain self-contained", async () => {
  const errors = await validateSources(
    `import fs from "node:fs";
export function createIndicators(): BacktestIndicatorCalculator[] { return []; }`,
    validStrategy,
  );

  assert.match(errors.join("\n"), /runtime imports\/re-exports are not supported/);
});
