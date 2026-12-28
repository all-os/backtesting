# Indicator Contract: Separate Calculation Outputs and Visuals

## Goal

Make an indicator contract return both:

1. **Semantic calculation outputs** that a backtesting engine can consume.
2. **A visual document** that a chart UI can render.

The backtesting engine must not need to infer indicator outputs from chart primitives or their IDs. An output may have no corresponding visual primitive.

This is a clean break: contracts that return only `generator.build()` are no longer valid.

## Proposed contract result

Keep `ChartGenerator.build()` as the way to produce a `ChartDocument`, but wrap it in a new contract result:

```ts
interface IndicatorContractResult {
  schemaVersion: 1;
  outputs: Record<string, IndicatorSeriesOutput>;
  visual: ChartDocument | null;
}

interface IndicatorSeriesOutput {
  kind: "series";
  values: readonly (number | null)[];
}
```

### Schema version scope

`schemaVersion` versions the `IndicatorContractResult` format and its validation rules. It does not version an indicator's implementation, formula, or parameters. Incompatible changes to the result shape or shared output semantics must increment `schemaVersion`. Consumers must reject unsupported versions; no fallback or implicit downgrade is allowed. Changes to an individual indicator's calculation semantics without a result-schema change require separate indicator or contract versioning.

Example:

```ts
return {
  schemaVersion: 1,
  outputs: {
    rsi: {
      kind: "series",
      values: rsi,
    },
  },
  visual: generator.build(),
};
```

`outputs` is a named map because indicators may expose multiple outputs, as MACD does. Names such as `rsi` and `macd` are stable semantic keys for strategies. They are distinct from chart and primitive IDs such as `rsi_pane` and `rsi_line`.
Output keys must be identifiers matching `^[A-Za-z][A-Za-z0-9_]*$`; they begin with an ASCII letter and contain only ASCII letters, digits, or underscores.

The initial output kind covers per-bar numeric series. If the system needs scalar, event, or other output forms, add explicit tagged variants to the output schema; do not represent them indirectly as chart primitives.

## Output semantics

- Each series' `values[i]` corresponds to `ohlcvData[i]`.
- A series must have exactly the same length as the input bars.
- `null` represents warm-up periods and calculation gaps where the indicator contract specifies them.
- Non-finite numbers are invalid output values; contracts must return `null` where appropriate rather than relying on JSON serialization to convert `NaN` or infinity.
- Output names and meanings come from the indicator's calculation contract, not from its visual configuration.
- Visuals may display an output, display only some outputs, or include supporting elements that are not outputs.
- `visual: null` represents a contract with no chart document. When present, `visual` is a normal `ChartDocument`.

For the RSI example, `outputs.rsi` is the calculated series. The 30 and 70 `priceLine` primitives are visual reference levels, not RSI output series. A strategy may use those levels as its own parameters or thresholds; it must not treat `ref_level_30` or `ref_level_70` as calculation outputs.

## Runtime and compiler changes

1. Define and export the composite result and output types in the indicator-lab contract API.
2. Change the required `run(context)` return type from `ChartDocument` to `IndicatorContractResult`.
3. Replace chart-document-only validation with strict composite-result validation:
   - Require the new schema version, an outputs map, and a `visual` field.
   - Validate output keys using the identifier rule above, supported output kinds, numeric/null values, and alignment with `ohlcvData`.
   - Validate `visual` as `null` or a valid `ChartDocument`, including its existing series and timeline checks.
4. Update the compiler success response to return the composite result, for example:

   ```ts
   { ok: true, result: IndicatorContractResult }
   ```

5. Reject a bare `ChartDocument`. Do not add a fallback or adapter for old contract returns.
6. Preserve `ChartDocument` as the chart-rendering model in `open-charts`; calculation outputs belong to the indicator contract, not the chart library.

## Repository changes

### Compiler and sample contract

- `bin/indicator-lab/compiler/core/types.ts`
  - Add the result/output types.
  - Change the successful compile response from `document` to `result`.
- `bin/indicator-lab/compiler/core/compiler.ts`
  - Type `run()` to return the composite result.
  - Validate outputs and the optional visual document.
  - Keep chart timeline validation for `result.visual`.
- `bin/indicator-lab/compiler/index.ts`
  - Update the default MACD contract to return named calculation outputs plus its chart document.
- `bin/indicator-lab/compiler/examples.ts`
  - Update contract examples and exported types to demonstrate the new API.
- `bin/indicator-lab/compiler/server.ts`
  - Update success logging and response typing/documentation to refer to the composite result.

### Agent prompts and validation

- `bin/indicator-lab/agent/src/prototype/subagents/contract_builder/prompt.md`
  - Require the composite result and semantic output keys.
  - Make clear that visual IDs are not output IDs and that outputs need not be plotted.
- `bin/indicator-lab/agent/src/prototype/subagents/spec_indicator/prompt.md`
  - Remove the requirement that every declared output map to a visual primitive.
  - Keep visual bindings explicit where they exist, and distinguish supporting visual primitives from calculation outputs.
- `bin/indicator-lab/agent/src/prototype/subagents/spec_builder/prompt.md`
  - Ensure implementation outputs and visual bindings remain separate when they are combined into a contract.
- `bin/indicator-lab/agent/src/contract_validation.rs`
  - Read the compiler's new `result` field and validate the composite result instead of requiring a chart document at the response root.

### UI and backtesting consumer

- `bin/indicator-lab/ui/src/components/EditorWorkspace.vue`
  - Update the compile-response type and retain the composite result.
  - Pass only `result.visual` to the chart preview.
- `bin/indicator-lab/ui/src/components/PreviewPane.vue`
  - Keep its rendering boundary as `ChartDocument`; it should not need to understand calculation outputs.
- The backtesting engine and strategy interface
  - Read calculation series by semantic output key, for example `outputs.rsi`.
  - Do not search chart or primitive IDs for strategy inputs.
  - Ignore `visual` when running a backtest; use it only when rendering is needed.

### Documentation and tests

- Update `bin/indicator-lab/ui/README.md` and `bin/indicator-lab/agent/README.md` to document the new return shape and the absence of a legacy return path.
- Update `bin/indicator-lab/compiler/core/compiler.test.ts` to cover:
  - A valid result with multiple outputs and a visual document.
  - Valid outputs with `visual: null`.
  - Output alignment, `null` values, and rejection of non-finite values.
  - Malformed output entries and malformed visual documents.
  - Rejection of a bare `ChartDocument`.
- Update the Rust tests in `agent/src/contract_validation.rs` for the composite success response, and verify that chart-only responses are rejected.
- Test that the UI renders `result.visual` and that output-only strategy access does not depend on visual series IDs.

## Migration policy

There is no compatibility window or dual-shape validation. Update the default contract, examples, generated-contract prompts, compiler, UI, agent validator, and backtesting consumer as one coordinated change. A contract returning only `generator.build()` fails compilation after this change.
