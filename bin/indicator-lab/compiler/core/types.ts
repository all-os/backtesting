import type { ChartDocument, OHLCV } from "open-charts";

export interface ContractContext {
  readonly ChartGenerator: typeof import("open-charts").ChartGenerator;
  readonly ohlcvData: readonly OHLCV[];
}

export interface IndicatorSeriesOutput {
  readonly kind: "series";
  readonly values: readonly (number | null)[];
}

export interface IndicatorContractResult {
  readonly schemaVersion: 1;
  readonly outputs: Readonly<Record<string, IndicatorSeriesOutput>>;
  readonly visual: ChartDocument | null;
}

export interface CompileSuccess {
  ok: true;
  result: IndicatorContractResult;
}

export interface CompileFailure {
  ok: false;
  errors: string[];
}

export type CompileResponse = CompileSuccess | CompileFailure;

export interface SourceValidationSuccess {
  ok: true;
}

export interface SourceValidationFailure {
  ok: false;
  errors: string[];
}

export type SourceValidationResponse =
  | SourceValidationSuccess
  | SourceValidationFailure;
