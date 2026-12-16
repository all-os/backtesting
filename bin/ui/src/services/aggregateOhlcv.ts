import type { OhlcvBar } from "@/types/market";

export interface AggregatedOhlcvBar {
  /** Source cursor at which the engine emitted this completed bar. */
  completedAtIndex: number;
  bar: OhlcvBar;
}
