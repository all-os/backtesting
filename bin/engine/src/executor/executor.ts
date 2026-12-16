import type { Candle } from "../aggregator/candle-aggregator.js";
import type { CursorEvent } from "../events/cursor-event.js";
import type { StrategySignal } from "../strategy/strategy.js";

const INITIAL_CAPITAL = 10_000;

export interface ExecutionIntent {
  eventId: string;
  type: "fill";
  payload: {
    signalId: string;
    strategy: string;
    action: "buy" | "sell";
    timeframe: string;
    symbol: string;
    index: number;
    timestamp: number;
    price: number;
    quantity: number;
    cash: number;
    equity: number;
    realizedPnl: number;
    tradePnl: number | null;
    unrealizedPnl: number;
    positionQuantity: number | null;
    entryPrice: number | null;
  };
}

export interface ExecutorPosition {
  quantity: number;
  entryPrice: number;
  stopLossPrice: number | null;
  entryIndex: number;
  entryTimestamp: number;
  signalId: string;
  strategy: string;
  timeframe: string;
}

export interface ExecutorState {
  version: 1;
  initialCash: number;
  cash: number;
  position: ExecutorPosition | null;
  realizedPnl: number;
  closedTrades: number;
}

/**
 * Minimal long-only backtest executor. It invests all available cash on a buy
 * signal and closes the position on a sell signal, filling at candle close.
 * Optional stop-loss signals trigger from the candle low and fill at the stop
 * price, or at the open when the market gaps through it. Fees, slippage,
 * shorting, and partial positions are intentionally not modeled.
 */
export class Executor {
  private state: ExecutorState = initialState();

  applyOldState(state: ExecutorState | null | undefined): void {
    if (state === null || state === undefined) {
      this.state = initialState();
      return;
    }

    if (!isRecord(state) || state.version !== 1) {
      throw new Error("Persisted executor state has an unsupported version");
    }

    // Accept snapshots from the original, state-only executor.
    if (
      state.initialCash === undefined &&
      state.cash === undefined &&
      state.position === undefined &&
      state.realizedPnl === undefined &&
      state.closedTrades === undefined
    ) {
      this.state = initialState();
      return;
    }

    const initialCash = requireFiniteNumber(state.initialCash, "initialCash");
    const cash = requireFiniteNumber(state.cash, "cash");
    const realizedPnl = requireFiniteNumber(state.realizedPnl, "realizedPnl");
    const closedTrades = state.closedTrades;
    if (
      initialCash !== INITIAL_CAPITAL ||
      cash < 0 ||
      !Number.isSafeInteger(closedTrades) ||
      (closedTrades as number) < 0
    ) {
      throw new Error("Persisted executor state has invalid balances");
    }

    this.state = {
      version: 1,
      initialCash,
      cash,
      position: parsePosition(state.position),
      realizedPnl,
      closedTrades: closedTrades as number,
    };
  }

  getOldState(): ExecutorState {
    return {
      ...this.state,
      position:
        this.state.position === null ? null : { ...this.state.position },
    };
  }

  update(
    event: CursorEvent,
    signals: readonly StrategySignal[],
  ): ExecutionIntent[] {
    const position = this.state.position;
    const canCheckStopLoss =
      position !== null && position.stopLossPrice !== null;
    if (signals.length === 0 && !canCheckStopLoss) return [];

    const index = event.state.index;
    const candle = event.state.candle;
    const symbol = event.state.symbol;
    if (index === null || candle === null || symbol === null) {
      throw new Error("Cannot execute a signal without a candle and symbol");
    }
    const closePrice = candle.close;
    if (!Number.isFinite(closePrice) || closePrice <= 0) {
      throw new Error("Cannot execute a signal at an invalid candle close");
    }

    const stopTriggered =
      position !== null &&
      position.stopLossPrice !== null &&
      candle.low <= position.stopLossPrice;
    let executionSignals = signals;
    let stopLossFillPrice: number | null = null;
    if (stopTriggered && position !== null && position.stopLossPrice !== null) {
      const sellSignal = signals.find(({ action }) => action === "sell");
      const stopLossSignal: StrategySignal = sellSignal ?? {
        id: `stop-loss:${position.signalId}:${index}`,
        strategy: position.strategy,
        action: "sell",
        timeframe: position.timeframe,
        completedAtIndex: index,
        fastValue: position.entryPrice,
        slowValue: position.stopLossPrice,
      };
      executionSignals = [stopLossSignal];
      stopLossFillPrice =
        candle.open > 0 && candle.open < position.stopLossPrice
          ? candle.open
          : position.stopLossPrice;
    }

    const fills: ExecutionIntent[] = [];
    executionSignals.forEach((signal, signalIndex) => {
      if (!signal.id.trim() || !signal.strategy.trim() || !signal.timeframe.trim()) {
        throw new Error("Strategy signal is missing its identity");
      }
      if (signal.completedAtIndex > index) {
        throw new Error("Strategy signal points beyond the current cursor");
      }

      const price =
        stopTriggered && stopLossFillPrice !== null
          ? stopLossFillPrice
          : closePrice;
      let quantity: number;
      let tradePnl: number | null = null;
      if (signal.action === "buy") {
        // Ignore repeated buys while already in a position.
        if (this.state.position !== null || this.state.cash <= 0) return;

        let stopLossPrice: number | null = null;
        if (signal.stopLossPercent !== undefined) {
          if (
            !Number.isFinite(signal.stopLossPercent) ||
            signal.stopLossPercent >= 0 ||
            signal.stopLossPercent <= -100
          ) {
            throw new Error("Strategy stopLossPercent must be between -100 and 0");
          }
          stopLossPrice =
            price * (1 + signal.stopLossPercent / 100);
        }
        quantity = this.state.cash / price;
        this.state.position = {
          quantity,
          entryPrice: price,
          stopLossPrice,
          entryIndex: index,
          entryTimestamp: candle.timestamp,
          signalId: signal.id,
          strategy: signal.strategy,
          timeframe: signal.timeframe,
        };
        this.state.cash = 0;
      } else if (signal.action === "sell") {
        // Ignore sells while flat; this executor does not open short positions.
        const position = this.state.position;
        if (position === null) return;

        quantity = position.quantity;
        tradePnl = (price - position.entryPrice) * quantity;
        this.state.cash += quantity * price;
        this.state.realizedPnl += tradePnl;
        this.state.closedTrades += 1;
        this.state.position = null;
      } else {
        throw new Error(`Unsupported strategy signal action '${signal.action}'`);
      }

      const position = this.state.position;
      const unrealizedPnl =
        position === null ? 0 : (price - position.entryPrice) * position.quantity;
      const equity =
        this.state.cash + (position === null ? 0 : position.quantity * price);
      fills.push({
        eventId: `${event.event_id}:${index}:${signalIndex}:${signal.id}`,
        type: "fill",
        payload: {
          signalId: signal.id,
          strategy: signal.strategy,
          action: signal.action,
          timeframe: signal.timeframe,
          symbol,
          index,
          timestamp: candle.timestamp,
          price,
          quantity,
          cash: this.state.cash,
          equity,
          realizedPnl: this.state.realizedPnl,
          tradePnl,
          unrealizedPnl,
          positionQuantity: position?.quantity ?? null,
          entryPrice: position?.entryPrice ?? null,
        },
      });
    });

    return fills;
  }

  updateAtIndex(
    event: CursorEvent,
    index: number,
    candle: Candle | null,
    signals: readonly StrategySignal[],
  ): ExecutionIntent[] {
    return this.update(eventAtIndex(event, index, candle), signals);
  }
}

function initialState(): ExecutorState {
  return {
    version: 1,
    initialCash: INITIAL_CAPITAL,
    cash: INITIAL_CAPITAL,
    position: null,
    realizedPnl: 0,
    closedTrades: 0,
  };
}

function parsePosition(value: unknown): ExecutorPosition | null {
  if (value === null) return null;
  if (!isRecord(value)) {
    throw new Error("Persisted executor position is invalid");
  }
  const quantity = requireFiniteNumber(value.quantity, "position quantity");
  const entryPrice = requireFiniteNumber(value.entryPrice, "position entryPrice");
  const stopLossPrice =
    value.stopLossPrice === undefined || value.stopLossPrice === null
      ? null
      : requireFiniteNumber(value.stopLossPrice, "position stopLossPrice");
  const entryIndex = value.entryIndex;
  const entryTimestamp = value.entryTimestamp;
  if (
    quantity <= 0 ||
    entryPrice <= 0 ||
    (stopLossPrice !== null &&
      (stopLossPrice <= 0 || stopLossPrice >= entryPrice)) ||
    !Number.isSafeInteger(entryIndex) ||
    (entryIndex as number) < 0 ||
    !Number.isSafeInteger(entryTimestamp) ||
    typeof value.signalId !== "string" ||
    typeof value.strategy !== "string" ||
    typeof value.timeframe !== "string"
  ) {
    throw new Error("Persisted executor position is invalid");
  }

  return {
    quantity,
    entryPrice,
    stopLossPrice,
    entryIndex: entryIndex as number,
    entryTimestamp: entryTimestamp as number,
    signalId: value.signalId,
    strategy: value.strategy,
    timeframe: value.timeframe,
  };
}

function eventAtIndex(
  event: CursorEvent,
  index: number,
  candle: Candle | null,
): CursorEvent {
  return {
    ...event,
    state: {
      ...event.state,
      index,
      candle,
      can_prev: index > 0,
      can_next: index + 1 < event.state.size,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Persisted executor ${name} is invalid`);
  }
  return value;
}
