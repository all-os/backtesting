import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compileContract,
  validateCalculationModule,
} from "./compiler.js";
import { createCompilerServer } from "../server.js";
import { exampleContractSource } from "../examples.js";

test("runs a contract and returns calculation outputs with a visual document", async () => {
  const logs: string[] = [];
  const result = await compileContract(`
    export function run({ ChartGenerator, ohlcvData }) {
      const chart = new ChartGenerator();
      chart.createChart({ id: "price", title: "Price" }).candles(ohlcvData);
      return {
        schemaVersion: 1,
        outputs: {
          close: {
            kind: "series",
            values: ohlcvData.map((bar) => bar.close),
          },
          closeOffset: {
            kind: "series",
            values: ohlcvData.map((bar, index) =>
              index === 0 ? null : bar.close - ohlcvData[index - 1]!.close,
            ),
          },
        },
        visual: chart.build(),
      };
    }
  `, { log: (message) => logs.push(message) });

  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.result.schemaVersion, 1);
  assert.equal(result.result.outputs.close?.kind, "series");
  assert.equal(result.result.outputs.close?.values.length, 1_000);
  assert.equal(result.result.outputs.closeOffset?.values[0], null);
  assert.equal(result.result.outputs.closeOffset?.values.length, 1_000);
  assert.equal(result.result.visual?.charts.length, 1);
  assert.equal(result.result.visual?.charts[0]?.series[0]?.type, "candles");
  assert.ok(logs.some((message) => message.includes("Executing run(context)")));
  assert.ok(logs.some((message) => message.includes("Validation succeeded")));
});

test("the compiler example is valid and returns the composite result", async () => {
  const result = await compileContract(exampleContractSource);

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
  if (!result.ok) return;

  assert.equal(result.result.schemaVersion, 1);
  assert.equal(result.result.outputs.sma20?.values.length, 1_000);
  assert.equal(result.result.outputs.sma20?.values[0], null);
  assert.notEqual(result.result.outputs.sma20?.values[19], null);
  assert.equal(result.result.visual?.charts[0]?.series[0]?.type, "line");
  assert.equal(result.result.visual?.charts[0]?.series[0]?.data.length, 1_000);
});

test("compiles and validates every public ChartBuilder primitive", async () => {
  const result = await compileContract(`
    export function run({ ChartGenerator, ohlcvData }) {
      const bars = ohlcvData.slice(0, 3);
      const timeline = bars.map((bar) => bar.time);
      const generator = new ChartGenerator();
      const chart = generator.createChart({
        id: "all-primitives",
        title: "All primitives",
        timeline,
      });

      chart.bars(bars, { id: "bars" });
      chart.line([1, 2, 3], { id: "line" });
      chart.step([1, 2, 3], { id: "step" });
      chart.dots([1, 2, 3], { id: "dots" });
      chart.area([1, 2, 3], { id: "area" });
      chart.histogram([1, -2, 3], { id: "histogram" });
      chart.band([3, 4, 5], [1, 2, 3], { id: "band" });
      chart.profile([{
        id: "profile-instance",
        bins: [{ low: 1, high: 2, value: 3 }],
        placement: { type: "edge", side: "right" },
      }], { id: "profile" });
      chart.priceLine(2, { id: "price-line" });
      chart.timeLine(timeline[1]!, { id: "time-line" });
      chart.custom([1, 2, 3], { id: "custom" }, (context) => {
        context.line(context.data.map((value, index) =>
          value === null ? null : { time: context.times[index]!, value },
        ));
      });

      return { schemaVersion: 1, outputs: {}, visual: generator.build() };
    }
  `);

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
  if (!result.ok) return;
  assert.equal(result.result.visual?.charts[0]?.series.length, 11);
});

test("reports syntax errors without executing a contract", async () => {
  const result = await compileContract("export function run( {");

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors[0] ?? "", /Declaration|expected|'}'/i);
});

test("strictly type-checks ChartGenerator primitives before execution", async () => {
  const result = await compileContract(`
    export function run({ ChartGenerator }) {
      const chart = new ChartGenerator();
      chart.createChart({ id: "price", title: "Price" }).line([1, 2], {
        id: "close",
        unsupportedOption: true,
      });
      return { schemaVersion: 1, outputs: {}, visual: chart.build() };
    }
  `);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors.join("\n"), /unsupportedOption|does not exist/i);
});

test("compiles calculation and visual code together with the compiler-provided Zod dependency", async () => {
  const result = await compileContract(`
    import { z } from "zod";

    const InputSchema = z.object({
      C: z.array(z.number().finite()).readonly(),
    }).strict();

    function calculate(input: unknown): (number | null)[] {
      const { C } = InputSchema.parse(input);
      return C.map((value) => value * 2);
    }

    export function run({ ChartGenerator, ohlcvData }) {
      const values = calculate({
        C: ohlcvData.map((bar) => bar.close),
      });
      const chart = new ChartGenerator();
      chart.createChart({
        id: "calculation-and-visual",
        title: "Calculation and visual",
        timeline: ohlcvData.map((bar) => bar.time),
      }).line(values, { id: "doubled-close", label: "Doubled close" });
      return {
        schemaVersion: 1,
        outputs: {
          doubledClose: {
            kind: "series",
            values: values.map((value) =>
              value === null || Number.isFinite(value) ? value : null,
            ),
          },
        },
        visual: chart.build(),
      };
    }
  `);

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
  if (!result.ok) return;
  assert.equal(result.result.outputs.doubledClose?.values.length, 1_000);
  assert.equal(result.result.visual?.charts[0]?.series[0]?.data.length, 1_000);
});

test("accepts output-only contracts with a null visual", async () => {
  const result = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 1,
        outputs: {
          close: {
            kind: "series",
            values: ohlcvData.map((bar) => bar.close),
          },
        },
        visual: null,
      };
    }
  `);

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
  if (!result.ok) return;
  assert.equal(result.result.visual, null);
  assert.equal(result.result.outputs.close?.values.length, 1_000);
});

test("strictly validates a calculation-only module without requiring a visual run export", () => {
  const result = validateCalculationModule(`
    import { z } from "zod";

    const InputSchema = z.object({
      C: z.array(z.number().finite()).readonly(),
    }).strict();

    export function calculate(input: unknown): (number | null)[] {
      const { C } = InputSchema.parse(input);
      return C.map((value) => value * 2);
    }
  `);

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
});

test("calculation validation rejects missing exports and unsupported imports", () => {
  const missingCalculate = validateCalculationModule("export const answer = 42;");
  assert.equal(missingCalculate.ok, false);
  if (missingCalculate.ok) return;
  assert.match(missingCalculate.errors.join("\n"), /export a calculate function/);

  const unsupportedImport = validateCalculationModule(`
    import { ChartGenerator } from "open-charts";
    export function calculate() { return []; }
  `);
  assert.equal(unsupportedImport.ok, false);
  if (unsupportedImport.ok) return;
  assert.match(unsupportedImport.errors.join("\n"), /Only.*zod/);
});

test("calculation validation catches strict TypeScript errors", () => {
  const result = validateCalculationModule(`
    export function calculate(input: readonly number[]) {
      return input.map((value) => value.toUpperCase());
    }
  `);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors.join("\n"), /toUpperCase/);
});

test("requires a run(context) export", async () => {
  const result = await compileContract("export const answer = 42;");

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors[0] ?? "", /export a run/);
});

test("rejects dynamically imported contract dependencies", async () => {
  const result = await compileContract(`
    export async function run({ ChartGenerator }) {
      await import("node:fs");
      return {
        schemaVersion: 1,
        outputs: {},
        visual: new ChartGenerator().build(),
      };
    }
  `);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors[0] ?? "", /Dynamic imports are not allowed/);
});

test("rejects malformed visual documents", async () => {
  const result = await compileContract(`
    export function run({}) {
      return {
        schemaVersion: 1,
        outputs: {},
        visual: { schemaVersion: 1, charts: [{ id: "broken" }] },
      } as unknown as import("./types.js").IndicatorContractResult;
    }
  `);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors[0] ?? "", /id, title, and series array/);
});

test("requires a meaningful visual with aligned, increasing series data", async () => {
  const noCharts = await compileContract(`
    export function run({}) {
      return {
        schemaVersion: 1,
        outputs: {},
        visual: { schemaVersion: 1, charts: [] },
      } as unknown as import("./types.js").IndicatorContractResult;
    }
  `);
  assert.equal(noCharts.ok, false);
  if (noCharts.ok) return;
  assert.match(noCharts.errors[0] ?? "", /at least one chart/);

  const unaligned = await compileContract(`
    export function run({}) {
      return {
        schemaVersion: 1,
        outputs: {},
        visual: {
          schemaVersion: 1,
          charts: [{
            id: "indicator",
            title: "Indicator",
            series: [
              { id: "one", label: "One", color: "white", type: "line", data: [{ time: 1, value: 1 }] },
              { id: "two", label: "Two", color: "yellow", type: "line", data: [{ time: 2, value: 2 }] },
            ],
          }],
        },
      } as unknown as import("./types.js").IndicatorContractResult;
    }
  `);
  assert.equal(unaligned.ok, false);
  if (unaligned.ok) return;
  assert.match(unaligned.errors[0] ?? "", /not aligned with the chart timeline/);
});

test("rejects bare ChartDocument returns without a legacy adapter", async () => {
  const result = await compileContract(`
    export function run({ ChartGenerator }) {
      return new ChartGenerator().build();
    }
  `);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(
    result.errors.join("\n"),
    /IndicatorContractResult|schemaVersion|outputs|visual/i,
  );
});

test("rejects output series that are unaligned, malformed, or non-finite", async () => {
  const unaligned = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 1,
        outputs: {
          short: { kind: "series", values: ohlcvData.slice(1).map(() => null) },
        },
        visual: null,
      };
    }
  `);
  assert.equal(unaligned.ok, false);
  if (unaligned.ok) return;
  assert.match(unaligned.errors.join("\n"), /expected 1000 values/);

  const malformed = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 1,
        outputs: {
          invalid: { kind: "scalar", values: ohlcvData.map(() => null) },
        },
        visual: null,
      };
    }
  `);
  assert.equal(malformed.ok, false);
  if (malformed.ok) return;
  assert.match(malformed.errors.join("\n"), /series output/);

  const invalidKey = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 1,
        outputs: {
          "macd-line": { kind: "series", values: ohlcvData.map(() => null) },
        },
        visual: null,
      };
    }
  `);
  assert.equal(invalidKey.ok, false);
  if (invalidKey.ok) return;
  assert.match(invalidKey.errors.join("\n"), /Output key.*invalid/);

  const nonFinite = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 1,
        outputs: {
          invalid: {
            kind: "series",
            values: ohlcvData.map((_, index) => index === 0 ? NaN : null),
          },
        },
        visual: null,
      };
    }
  `);
  assert.equal(nonFinite.ok, false);
  if (nonFinite.ok) return;
  assert.match(nonFinite.errors.join("\n"), /non-finite or invalid value/);
});

test("rejects static imports because the runtime supplies its dependencies", async () => {
  const result = await compileContract(`
    import { ChartGenerator } from "open-charts";
    export function run() {
      return {
        schemaVersion: 1,
        outputs: {},
        visual: new ChartGenerator().build(),
      };
    }
  `);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors[0] ?? "", /Only.*zod/);
});

test("serves and compiles the contract from index.ts", async () => {
  const server = createCompilerServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const contractResponse = await fetch(`${baseUrl}/api/contract`);
    assert.equal(contractResponse.status, 200);
    const { source } = (await contractResponse.json()) as { source: string };
    assert.match(source, /export function run/);
    assert.doesNotMatch(source, /CONTRACT START|CONTRACT END/);

    const compileResponse = await fetch(`${baseUrl}/api/compile`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source }),
    });
    assert.equal(compileResponse.status, 200);
    const result = (await compileResponse.json()) as
      | {
          ok: true;
          result: {
            outputs: Record<string, unknown>;
            visual: { charts: unknown[] } | null;
          };
        }
      | { ok: false; errors: string[] };

    assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
    if (result.ok) assert.equal(result.result.visual?.charts.length, 1);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
