import { evaluateRsiStrategy } from "./strategy";
import type {
  AvailableIndicatorFrame,
  StrategyInput,
} from "./strategy";
import type {
  BacktestResult,
  BacktestTrade,
  DatasetReference,
  EngineConfig,
  EquityPoint,
  IndicatorOutputRecord,
  IndicatorTaskResult,
  LedgerEvent,
  MarketData,
  ResampledSeries,
} from "./types";

const ENGINE_VERSION = "1.0.0";

interface Position {
  entryTime: number;
  entryIndex: number;
  entryPrice: number;
  quantity: number;
  stopPrice: number;
  entryFee: number;
}

interface PendingOrder {
  orderId: string;
  side: "BUY" | "SELL";
  reason: string;
}

type NewLedgerEvent<T = LedgerEvent> = T extends LedgerEvent
  ? Omit<T, "sequence">
  : never;

interface LatestFrameState {
  series: ResampledSeries;
  pointer: number;
  indicatorResults: Map<string, IndicatorTaskResult>;
}

function outputRecords(
  indicatorResults: readonly IndicatorTaskResult[],
): IndicatorOutputRecord[] {
  return indicatorResults.map(({ timeframe, indicatorId, result }) => ({
    timeframe,
    indicatorId,
    outputs: result.outputs,
    ...(Object.hasOwn(result, "visual") ? { visual: result.visual } : {}),
  }));
}

function availableFrames(
  latest: ReadonlyMap<string, {
    time: number;
    indicators: Record<string, Record<string, number | null>>;
  } | null>,
): Record<string, AvailableIndicatorFrame | null> {
  const result: Record<string, AvailableIndicatorFrame | null> = {};
  for (const [timeframe, frame] of latest) {
    result[timeframe] = frame;
  }
  return result;
}

export function runBacktest(input: {
  runId: string;
  config: EngineConfig;
  dataset: DatasetReference;
  data: MarketData;
  seriesByTimeframe: ReadonlyMap<string, ResampledSeries>;
  indicatorResults: readonly IndicatorTaskResult[];
}): BacktestResult {
  const { config, data } = input;
  const execution = config.execution;
  const resultsByTimeframe = new Map<string, Map<string, IndicatorTaskResult>>();
  for (const result of input.indicatorResults) {
    const indicators = resultsByTimeframe.get(result.timeframe) ?? new Map();
    indicators.set(result.indicatorId, result);
    resultsByTimeframe.set(result.timeframe, indicators);
  }

  const latestFrames = new Map<string, LatestFrameState>();
  for (const [timeframe, series] of input.seriesByTimeframe) {
    latestFrames.set(timeframe, {
      series,
      pointer: 0,
      indicatorResults: resultsByTimeframe.get(timeframe) ?? new Map(),
    });
  }
  const primaryState = latestFrames.get(config.primaryTimeframe);
  if (!primaryState) {
    throw new Error(`primary timeframe ${config.primaryTimeframe} was not resampled`);
  }

  let cash = execution.initialCapital;
  let position: Position | null = null;
  let pendingOrder: PendingOrder | null = null;
  let orderCounter = 0;
  let eventSequence = 0;
  let totalFees = 0;
  let peakEquity = execution.initialCapital;
  let maxDrawdown = 0;
  const ledger: LedgerEvent[] = [];
  const trades: BacktestTrade[] = [];
  const equity: EquityPoint[] = [];

  const recordEvent = (event: NewLedgerEvent): void => {
    eventSequence += 1;
    ledger.push({ ...event, sequence: eventSequence } as LedgerEvent);
  };

  const closePosition = (
    index: number,
    fillPrice: number,
    reason: "signal" | "stop",
    orderId: string,
  ): void => {
    if (!position) throw new Error("cannot close a position that is not open");
    const current = position;
    const fee = fillPrice * current.quantity * execution.commissionRate;
    const proceeds = fillPrice * current.quantity - fee;
    cash += proceeds;
    totalFees += fee;
    const grossPnl = (fillPrice - current.entryPrice) * current.quantity;
    const netPnl = grossPnl - current.entryFee - fee;
    const entryCost = current.entryPrice * current.quantity + current.entryFee;
    trades.push({
      entryTime: current.entryTime,
      exitTime: data.time[index]!,
      entryIndex: current.entryIndex,
      exitIndex: index,
      entryPrice: current.entryPrice,
      exitPrice: fillPrice,
      quantity: current.quantity,
      entryFee: current.entryFee,
      exitFee: fee,
      grossPnl,
      netPnl,
      returnFraction: entryCost === 0 ? 0 : netPnl / entryCost,
      exitReason: reason,
    });
    recordEvent({
      type: "fill",
      index,
      time: data.time[index]!,
      orderId,
      side: "SELL",
      price: fillPrice,
      quantity: current.quantity,
      fee,
      reason,
    });
    position = null;
  };

  for (let index = 0; index < data.time.length; index += 1) {
    const time = data.time[index]!;
    let stopTriggered = false;

    // A protective stop wins over a queued market exit on the same candle.
    if (position && index > position.entryIndex) {
      const candleOpen = data.open[index]!;
      const candleLow = data.low[index]!;
      if (candleOpen <= position.stopPrice || candleLow <= position.stopPrice) {
        const stopReferencePrice =
          candleOpen <= position.stopPrice ? candleOpen : position.stopPrice;
        const stopFillPrice = stopReferencePrice * (1 - execution.slippageRate);
        const stopOrderId = `stop-${trades.length + 1}`;
        recordEvent({
          type: "order",
          index,
          time,
          orderId: stopOrderId,
          side: "SELL",
          status: "submitted",
          reason: "protective stop triggered",
        });
        closePosition(index, stopFillPrice, "stop", stopOrderId);
        recordEvent({
          type: "order",
          index,
          time,
          orderId: stopOrderId,
          side: "SELL",
          status: "filled",
          reason: "protective stop",
        });
        stopTriggered = true;
        if (pendingOrder?.side === "SELL") {
          recordEvent({
            type: "order",
            index,
            time,
            orderId: pendingOrder.orderId,
            side: "SELL",
            status: "cancelled",
            reason: "position was already closed by the protective stop",
          });
          pendingOrder = null;
        }
      }
    }

    if (pendingOrder) {
      const order = pendingOrder;
      pendingOrder = null;
      if (order.side === "BUY" && !position) {
        const fillPrice = data.open[index]! * (1 + execution.slippageRate);
        const targetSpend = cash * execution.positionSizeFraction;
        const quantity =
          targetSpend / (fillPrice * (1 + execution.commissionRate));
        if (!Number.isFinite(quantity) || quantity <= 0) {
          throw new RangeError(`invalid position size while filling ${order.orderId}`);
        }
        const fee = fillPrice * quantity * execution.commissionRate;
        cash -= fillPrice * quantity + fee;
        totalFees += fee;
        position = {
          entryTime: time,
          entryIndex: index,
          entryPrice: fillPrice,
          quantity,
          stopPrice: fillPrice * (1 - execution.stopLossFraction),
          entryFee: fee,
        };
        recordEvent({
          type: "fill",
          index,
          time,
          orderId: order.orderId,
          side: "BUY",
          price: fillPrice,
          quantity,
          fee,
          reason: "signal",
        });
        recordEvent({
          type: "order",
          index,
          time,
          orderId: order.orderId,
          side: "BUY",
          status: "filled",
          reason: order.reason,
        });
      } else if (order.side === "SELL" && position && !stopTriggered) {
        const fillPrice = data.open[index]! * (1 - execution.slippageRate);
        closePosition(index, fillPrice, "signal", order.orderId);
        recordEvent({
          type: "order",
          index,
          time,
          orderId: order.orderId,
          side: "SELL",
          status: "filled",
          reason: order.reason,
        });
      } else if (order.side === "SELL" && !position) {
        recordEvent({
          type: "order",
          index,
          time,
          orderId: order.orderId,
          side: "SELL",
          status: "cancelled",
          reason: "there is no open position to close",
        });
      }
    }

    // Advance every timeframe only when its completion index is reached. The
    // strategy can never see an unfinished higher-timeframe candle.
    const latest = new Map<string, {
      time: number;
      indicators: Record<string, Record<string, number | null>>;
    } | null>();
    for (const [timeframe, state] of latestFrames) {
      while (
        state.pointer < state.series.completedAtIndex.length &&
        state.series.completedAtIndex[state.pointer]! <= index
      ) {
        state.pointer += 1;
      }
      const barIndex = state.pointer - 1;
      if (barIndex < 0) {
        latest.set(timeframe, null);
        continue;
      }
      const valuesByIndicator: Record<string, Record<string, number | null>> = {};
      for (const [indicatorId, taskResult] of state.indicatorResults) {
        const values: Record<string, number | null> = {};
        for (const [outputName, output] of Object.entries(taskResult.result.outputs)) {
          values[outputName] = output.values[barIndex] ?? null;
        }
        valuesByIndicator[indicatorId] = values;
      }
      latest.set(timeframe, {
        time: state.series.bars[barIndex]!.time,
        indicators: valuesByIndicator,
      });
    }

    const currentEquity = cash + (position ? position.quantity * data.close[index]! : 0);
    const marketValue = position ? position.quantity * data.close[index]! : 0;
    equity.push({ time, cash, marketValue, equity: currentEquity });
    peakEquity = Math.max(peakEquity, currentEquity);
    if (peakEquity > 0) {
      maxDrawdown = Math.max(maxDrawdown, (peakEquity - currentEquity) / peakEquity);
    }

    const primaryCompleted =
      primaryState.series.completedAtIndex[primaryState.pointer - 1] === index;
    if (!primaryCompleted) continue;

    const frames = availableFrames(latest);
    const strategyInput: StrategyInput = {
      time,
      primaryTimeframe: config.primaryTimeframe,
      available: frames,
      position: { isOpen: position !== null },
      config: config.strategy,
    };
    const decision = evaluateRsiStrategy(strategyInput);
    recordEvent({
      type: "decision",
      index,
      time,
      action: decision.action,
      reason: decision.reason,
      rsi: decision.rsi,
      positionOpen: position !== null,
    });

    if (decision.action === "HOLD") continue;
    if ((decision.action === "BUY" && position) || (decision.action === "SELL" && !position)) {
      continue;
    }
    orderCounter += 1;
    const order: PendingOrder = {
      orderId: `order-${orderCounter}`,
      side: decision.action,
      reason: decision.reason,
    };
    recordEvent({
      type: "order",
      index,
      time,
      orderId: order.orderId,
      side: order.side,
      status: "submitted",
      reason: order.reason,
    });
    pendingOrder = order;
  }

  if (pendingOrder) {
    const lastIndex = data.time.length - 1;
    recordEvent({
      type: "order",
      index: lastIndex,
      time: data.time[lastIndex]!,
      orderId: pendingOrder.orderId,
      side: pendingOrder.side,
      status: "expired",
      reason: "no subsequent 1m candle was available for a fill",
    });
  }

  const finalEquity = equity.at(-1)?.equity ?? execution.initialCapital;
  const profitableTrades = trades.filter((trade) => trade.netPnl > 0).length;
  const initialCapital = execution.initialCapital;
  const result: BacktestResult = {
    schemaVersion: 1,
    runId: input.runId,
    engineVersion: ENGINE_VERSION,
    config,
    dataset: input.dataset,
    indicatorOutputs: outputRecords(input.indicatorResults),
    ledger,
    trades,
    equity,
    openPosition: position
      ? {
          entryTime: position.entryTime,
          entryIndex: position.entryIndex,
          entryPrice: position.entryPrice,
          quantity: position.quantity,
          stopPrice: position.stopPrice,
          entryFee: position.entryFee,
        }
      : null,
    metrics: {
      initialCapital,
      finalEquity,
      totalReturn: initialCapital === 0 ? 0 : finalEquity / initialCapital - 1,
      maxDrawdown,
      closedTrades: trades.length,
      profitableTrades,
      winRate: trades.length === 0 ? 0 : profitableTrades / trades.length,
      totalFees,
    },
  };
  return result;
}
