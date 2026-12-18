import type { Candle } from "../aggregator/candle-aggregator.js";
import type { CursorEvent } from "../events/cursor-event.js";
import type {
  OrderEffect,
  OrderSide,
  StrategyExecutionConfig,
  StrategyOrderIntent,
  StrategyOutput,
  StrategySignal,
} from "../strategy/strategy.js";

const INITIAL_CAPITAL = 10_000;
const MAX_PYRAMIDING_ENTRIES = 100;
const MAX_PENDING_ORDERS = 1_000;
const EPSILON = 1e-10;

export interface ExecutionIntent {
  eventId: string;
  type: "fill";
  payload: {
    orderId: string;
    signalId: string;
    strategy: string;
    action: OrderSide;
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

export interface ExecutorLot {
  id: string;
  quantity: number;
  entryPrice: number;
  stopLossPrice: number | null;
  entryIndex: number;
  entryTimestamp: number;
  signalId: string;
  strategy: string;
  timeframe: string;
}

export interface PendingExecutorOrder {
  id: string;
  signalId: string;
  strategy: string;
  side: OrderSide;
  effect: OrderEffect;
  type: "limit" | "stop";
  timeframe: string;
  price: number;
  createdIndex: number;
  createdTimestamp: number;
  quantity?: number;
  cashFraction?: number;
  stopLossPercent?: number;
}

export interface ExecutorState {
  version: 2;
  initialCash: number;
  cash: number;
  lots: ExecutorLot[];
  pendingOrders: PendingExecutorOrder[];
  realizedPnl: number;
  closedTrades: number;
}

export interface NormalizedExecutorConfig {
  pyramiding: {
    enabled: boolean;
    maxEntries: number;
    entryCashFraction: number;
  };
}

interface ExecutableOrder {
  id: string;
  signalId: string;
  strategy: string;
  side: OrderSide;
  effect: OrderEffect;
  type: "market" | "limit" | "stop";
  timeframe: string;
  createdIndex: number;
  createdTimestamp: number;
  quantity?: number;
  cashFraction?: number;
  price?: number;
  stopLossPercent?: number;
}

export function normalizeExecutorConfig(value: unknown = undefined): NormalizedExecutorConfig {
  if (value === undefined) {
    return {
      pyramiding: {
        enabled: false,
        maxEntries: 1,
        entryCashFraction: 1,
      },
    };
  }
  if (!isRecord(value)) {
    throw new Error("Strategy execution config must be an object");
  }

  const rawPyramiding = value.pyramiding ?? {};
  if (!isRecord(rawPyramiding)) {
    throw new Error("Strategy pyramiding config must be an object");
  }
  const enabled = rawPyramiding.enabled ?? false;
  if (typeof enabled !== "boolean") {
    throw new Error("Pyramiding enabled must be a boolean");
  }
  const maxEntries = rawPyramiding.maxEntries ?? (enabled ? 4 : 1);
  if (
    !Number.isSafeInteger(maxEntries) ||
    (maxEntries as number) < 1 ||
    (maxEntries as number) > MAX_PYRAMIDING_ENTRIES
  ) {
    throw new Error(
      `Pyramiding maxEntries must be an integer from 1 to ${MAX_PYRAMIDING_ENTRIES}`,
    );
  }
  const entryCashFraction =
    rawPyramiding.entryCashFraction ?? (enabled ? 0.25 : 1);
  if (
    typeof entryCashFraction !== "number" ||
    !Number.isFinite(entryCashFraction) ||
    entryCashFraction <= 0 ||
    entryCashFraction > 1
  ) {
    throw new Error("Pyramiding entryCashFraction must be greater than 0 and at most 1");
  }

  return {
    pyramiding: {
      enabled,
      maxEntries: maxEntries as number,
      entryCashFraction,
    },
  };
}

/**
 * Long-only backtest executor. It supports market, limit and stop order
 * intents, cash-only entries, optional pyramiding and per-entry stop losses.
 * A pending order created on a candle is eligible starting with the next
 * candle. Fees, slippage and short positions are not modeled.
 */
export class Executor {
  private readonly config: NormalizedExecutorConfig;
  private state: ExecutorState = initialState();

  constructor(config?: StrategyExecutionConfig) {
    this.config = normalizeExecutorConfig(config);
  }

  applyOldState(state: unknown): void {
    if (state === null || state === undefined) {
      this.state = initialState();
      return;
    }
    if (!isRecord(state)) {
      throw new Error("Persisted executor state is invalid");
    }

    if (state.version === 1) {
      this.state = restoreLegacyState(state);
      return;
    }
    if (state.version !== 2) {
      throw new Error("Persisted executor state has an unsupported version");
    }

    const initialCash = requireFiniteNumber(state.initialCash, "initialCash");
    const cash = requireFiniteNumber(state.cash, "cash");
    const realizedPnl = requireFiniteNumber(state.realizedPnl, "realizedPnl");
    const closedTrades = state.closedTrades;
    if (
      initialCash !== INITIAL_CAPITAL ||
      cash < 0 ||
      !Number.isSafeInteger(closedTrades) ||
      (closedTrades as number) < 0 ||
      !Array.isArray(state.lots) ||
      !Array.isArray(state.pendingOrders) ||
      state.lots.length > MAX_PYRAMIDING_ENTRIES ||
      state.pendingOrders.length > MAX_PENDING_ORDERS
    ) {
      throw new Error("Persisted executor state has invalid balances or collections");
    }

    const lots = state.lots.map(parseLot);
    const pendingOrders = state.pendingOrders.map(parsePendingOrder);
    const maxEntries = this.config.pyramiding.enabled
      ? this.config.pyramiding.maxEntries
      : 1;
    const pendingEntryCount = pendingOrders.filter(
      ({ side }) => side === "buy",
    ).length;
    if (lots.length + pendingEntryCount > maxEntries) {
      throw new Error("Persisted executor state exceeds the configured entry limit");
    }
    const activeIds = new Set<string>();
    for (const item of [...lots, ...pendingOrders]) {
      if (activeIds.has(item.id)) {
        throw new Error("Persisted executor state contains duplicate active order ids");
      }
      activeIds.add(item.id);
    }

    this.state = {
      version: 2,
      initialCash,
      cash,
      lots,
      pendingOrders,
      realizedPnl,
      closedTrades: closedTrades as number,
    };
  }

  getOldState(): ExecutorState {
    return {
      ...this.state,
      lots: this.state.lots.map((lot) => ({ ...lot })),
      pendingOrders: this.state.pendingOrders.map((order) => ({ ...order })),
    };
  }

  update(event: CursorEvent, outputs: readonly StrategyOutput[]): ExecutionIntent[] {
    const index = event.state.index;
    const candle = event.state.candle;
    const symbol = event.state.symbol;
    if (index === null || candle === null || symbol === null) {
      if (outputs.length === 0 && this.state.lots.length === 0 && this.state.pendingOrders.length === 0) {
        return [];
      }
      throw new Error("Cannot process orders without a candle and symbol");
    }
    if (!Number.isFinite(candle.close) || candle.close <= 0) {
      throw new Error("Cannot execute an order at an invalid candle close");
    }

    const fills: ExecutionIntent[] = [];

    this.processStopLosses(event, index, candle, symbol, fills);
    this.processPendingOrders(event, index, candle, symbol, fills);

    const orderIds = new Set<string>();
    for (const output of outputs) {
      const order = isStrategyOrder(output)
        ? this.orderFromIntent(output, index, candle)
        : this.orderFromSignal(output, index, candle);
      if (orderIds.has(order.id)) {
        throw new Error(`Strategy returned duplicate order id '${order.id}' at index ${index}`);
      }
      orderIds.add(order.id);

      if (order.type === "market") {
        this.executeOrder(event, index, candle, symbol, order, candle.close, fills);
      } else {
        this.queueOrder(order);
      }
    }

    return fills;
  }

  updateAtIndex(
    event: CursorEvent,
    index: number,
    candle: Candle | null,
    outputs: readonly StrategyOutput[],
  ): ExecutionIntent[] {
    return this.update(eventAtIndex(event, index, candle), outputs);
  }

  private processStopLosses(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    fills: ExecutionIntent[],
  ): void {
    const triggeredLots = [...this.state.lots]
      .filter(
        (lot) =>
          lot.stopLossPrice !== null && candle.low <= lot.stopLossPrice,
      )
      .sort(compareLots);

    for (const lot of triggeredLots) {
      const current = this.state.lots.find(({ id }) => id === lot.id);
      if (current === undefined || current.stopLossPrice === null) continue;
      const price =
        candle.open > 0 && candle.open < current.stopLossPrice
          ? candle.open
          : current.stopLossPrice;
      this.executeSell(
        event,
        index,
        candle,
        symbol,
        {
          id: `stop-loss:${current.id}:${index}`,
          signalId: `stop-loss:${current.signalId}:${index}`,
          strategy: current.strategy,
          side: "sell",
          effect: "reduce",
          type: "market",
          timeframe: current.timeframe,
          createdIndex: index,
          createdTimestamp: candle.timestamp,
          quantity: current.quantity,
        },
        price,
        fills,
        current.id,
      );
    }
  }

  private processPendingOrders(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    fills: ExecutionIntent[],
  ): void {
    const queued = [...this.state.pendingOrders].sort(
      (left, right) =>
        left.createdIndex - right.createdIndex || left.id.localeCompare(right.id),
    );
    const remaining: PendingExecutorOrder[] = [];
    this.state.pendingOrders = [];

    for (let orderIndex = 0; orderIndex < queued.length; orderIndex += 1) {
      const order = queued[orderIndex]!;
      this.state.pendingOrders = [
        ...remaining,
        ...queued.slice(orderIndex + 1),
      ];
      // Reduce-only orders cannot remain armed while flat; otherwise a stale
      // exit could unexpectedly close a position opened much later.
      if (order.side === "sell" && this.state.lots.length === 0) continue;
      const price = pendingOrderFillPrice(order, candle);
      if (price === null) {
        remaining.push(order);
        continue;
      }
      this.executeOrder(
        event,
        index,
        candle,
        symbol,
        {
          ...order,
          type: order.type,
        },
        price,
        fills,
      );
    }
    this.state.pendingOrders = remaining.filter(
      (order) => order.side !== "sell" || this.state.lots.length > 0,
    );
  }

  private orderFromSignal(
    signal: StrategySignal,
    index: number,
    candle: Candle,
  ): ExecutableOrder {
    validateIdentity(signal.id, signal.strategy, signal.timeframe);
    if (
      !Number.isSafeInteger(signal.completedAtIndex) ||
      signal.completedAtIndex < 0 ||
      signal.completedAtIndex > index
    ) {
      throw new Error("Strategy signal points beyond the current cursor");
    }
    if (signal.action !== "buy" && signal.action !== "sell") {
      throw new Error(`Unsupported strategy signal action '${String(signal.action)}'`);
    }
    for (const [name, value] of [
      ["fastValue", signal.fastValue],
      ["slowValue", signal.slowValue],
    ] as const) {
      if (!Number.isFinite(value)) {
        throw new Error(`Strategy signal has invalid ${name}`);
      }
    }
    validateStopLossPercent(signal.stopLossPercent);

    return {
      id: `signal:${index}:${signal.strategy}:${signal.id}`,
      signalId: signal.id,
      strategy: signal.strategy,
      side: signal.action,
      effect:
        signal.action === "sell"
          ? "close"
          : this.state.lots.length > 0
            ? "add"
            : "open",
      type: "market",
      timeframe: signal.timeframe,
      createdIndex: index,
      createdTimestamp: candle.timestamp,
      ...(signal.stopLossPercent === undefined
        ? {}
        : { stopLossPercent: signal.stopLossPercent }),
    };
  }

  private orderFromIntent(
    intent: StrategyOrderIntent,
    index: number,
    candle: Candle,
  ): ExecutableOrder {
    validateIdentity(intent.id, intent.strategy, intent.timeframe);
    if (intent.id.length > 192) {
      throw new Error("Strategy order id must be at most 192 characters");
    }
    if (
      !Number.isSafeInteger(intent.completedAtIndex) ||
      intent.completedAtIndex !== index
    ) {
      throw new Error("Strategy order completedAtIndex must equal the current cursor");
    }
    validateOrderSemantics(intent.side, intent.effect);
    if (
      intent.type !== "market" &&
      intent.type !== "limit" &&
      intent.type !== "stop"
    ) {
      throw new Error(`Unsupported strategy order type '${String(intent.type)}'`);
    }
    if (intent.quantity !== undefined) {
      requirePositiveFinite(intent.quantity, "order quantity");
    }
    if (intent.cashFraction !== undefined) {
      validateCashFraction(intent.cashFraction);
    }
    if (intent.quantity !== undefined && intent.cashFraction !== undefined) {
      throw new Error("A strategy order cannot specify both quantity and cashFraction");
    }
    if (intent.type === "market" && intent.price !== undefined) {
      throw new Error("Market orders must not specify a price");
    }
    if (intent.type !== "market") {
      requirePositiveFinite(intent.price, `${intent.type} order price`);
    }
    if (intent.effect === "reduce" && intent.quantity === undefined) {
      throw new Error("Reduce orders require an exact quantity");
    }
    if (intent.side === "sell" && intent.cashFraction !== undefined) {
      throw new Error("Sell orders cannot specify cashFraction");
    }
    if (intent.side === "sell" && intent.stopLossPercent !== undefined) {
      throw new Error("Sell orders cannot specify stopLossPercent");
    }
    if (intent.effect === "close" && intent.quantity !== undefined) {
      throw new Error("Close orders cannot specify quantity; use reduce for partial exits");
    }
    for (const [name, value] of [
      ["fastValue", intent.fastValue],
      ["slowValue", intent.slowValue],
    ] as const) {
      if (value !== undefined && !Number.isFinite(value)) {
        throw new Error(`Strategy order has invalid ${name}`);
      }
    }
    validateStopLossPercent(intent.stopLossPercent);

    return {
      id: `order:${index}:${intent.strategy}:${intent.id}`,
      signalId: intent.id,
      strategy: intent.strategy,
      side: intent.side,
      effect: intent.effect,
      type: intent.type,
      timeframe: intent.timeframe,
      createdIndex: index,
      createdTimestamp: candle.timestamp,
      ...(intent.quantity === undefined ? {} : { quantity: intent.quantity }),
      ...(intent.cashFraction === undefined
        ? {}
        : { cashFraction: intent.cashFraction }),
      ...(intent.price === undefined ? {} : { price: intent.price }),
      ...(intent.stopLossPercent === undefined
        ? {}
        : { stopLossPercent: intent.stopLossPercent }),
    };
  }

  private queueOrder(order: ExecutableOrder): void {
    if (this.state.pendingOrders.some(({ id }) => id === order.id)) return;
    if (this.state.pendingOrders.length >= MAX_PENDING_ORDERS) {
      throw new Error(`Executor cannot keep more than ${MAX_PENDING_ORDERS} pending orders`);
    }
    if (order.side === "buy") {
      if (!this.canOpenEntry(order)) return;
    } else if (this.state.lots.length === 0) {
      return;
    }
    if (order.type === "market" || order.price === undefined) {
      throw new Error("Only priced limit or stop orders can be queued");
    }
    const pending: PendingExecutorOrder = {
      id: order.id,
      signalId: order.signalId,
      strategy: order.strategy,
      side: order.side,
      effect: order.effect,
      type: order.type,
      timeframe: order.timeframe,
      price: order.price,
      createdIndex: order.createdIndex,
      createdTimestamp: order.createdTimestamp,
      ...(order.quantity === undefined ? {} : { quantity: order.quantity }),
      ...(order.cashFraction === undefined
        ? {}
        : { cashFraction: order.cashFraction }),
      ...(order.stopLossPercent === undefined
        ? {}
        : { stopLossPercent: order.stopLossPercent }),
    };
    this.state.pendingOrders.push(pending);
  }

  private executeOrder(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    order: ExecutableOrder,
    price: number,
    fills: ExecutionIntent[],
  ): void {
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error("Cannot execute an order at an invalid price");
    }
    if (order.side === "buy") {
      this.executeBuy(event, index, candle, symbol, order, price, fills);
      return;
    }
    this.executeSell(event, index, candle, symbol, order, price, fills);
  }

  private executeBuy(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    order: ExecutableOrder,
    price: number,
    fills: ExecutionIntent[],
  ): void {
    if (!this.canOpenEntry(order)) return;
    const quantity = this.resolveBuyQuantity(order, price);
    if (quantity === null) return;
    const cost = quantity * price;
    if (!Number.isFinite(cost) || cost <= 0 || cost > this.state.cash + EPSILON) {
      return;
    }
    this.state.cash = Math.max(0, this.state.cash - cost);
    const stopLossPrice =
      order.stopLossPercent === undefined
        ? null
        : price * (1 + order.stopLossPercent / 100);
    this.state.lots.push({
      id: order.id,
      quantity,
      entryPrice: price,
      stopLossPrice,
      entryIndex: index,
      entryTimestamp: candle.timestamp,
      signalId: order.signalId,
      strategy: order.strategy,
      timeframe: order.timeframe,
    });
    this.recordFill(
      event,
      index,
      candle,
      symbol,
      order,
      price,
      quantity,
      null,
      fills,
    );
  }

  private executeSell(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    order: ExecutableOrder,
    price: number,
    fills: ExecutionIntent[],
    onlyLotId?: string,
  ): void {
    if (this.state.lots.length === 0) return;
    const availableQuantity = onlyLotId
      ? this.state.lots.find(({ id }) => id === onlyLotId)?.quantity ?? 0
      : totalQuantity(this.state.lots);
    const requestedQuantity =
      onlyLotId || order.effect === "close"
        ? availableQuantity
        : (order.quantity ?? availableQuantity);
    const quantity = Math.min(requestedQuantity, availableQuantity);
    if (!Number.isFinite(quantity) || quantity <= EPSILON) return;

    const wasOpen = this.state.lots.length > 0;
    const realized = closeLots(this.state.lots, quantity, price, onlyLotId);
    if (realized.quantity <= EPSILON) return;
    this.state.cash += realized.quantity * price;
    this.state.realizedPnl += realized.pnl;
    if (wasOpen && this.state.lots.length === 0) {
      this.state.closedTrades += 1;
      this.state.pendingOrders = this.state.pendingOrders.filter(
        ({ side }) => side === "buy",
      );
    }
    this.recordFill(
      event,
      index,
      candle,
      symbol,
      order,
      price,
      realized.quantity,
      realized.pnl,
      fills,
    );
  }

  private canOpenEntry(order: ExecutableOrder): boolean {
    const pendingEntries = this.state.pendingOrders.filter(
      ({ side }) => side === "buy",
    ).length;
    const maxEntries = this.config.pyramiding.enabled
      ? this.config.pyramiding.maxEntries
      : 1;
    if (this.state.lots.length + pendingEntries >= maxEntries) return false;
    if (order.effect === "open") {
      return (
        this.state.lots.length === 0 &&
        !this.state.pendingOrders.some(
          (pending) => pending.side === "buy" && pending.effect === "open",
        )
      );
    }
    return order.effect === "add" &&
      this.config.pyramiding.enabled &&
      this.state.lots.length > 0;
  }

  private resolveBuyQuantity(order: ExecutableOrder, price: number): number | null {
    if (order.quantity !== undefined) {
      const cost = order.quantity * price;
      return cost <= this.state.cash + EPSILON ? order.quantity : null;
    }
    const cashFraction =
      order.cashFraction ??
      (this.config.pyramiding.enabled
        ? this.config.pyramiding.entryCashFraction
        : 1);
    const allocation = Math.min(
      this.state.cash,
      this.state.initialCash * cashFraction,
    );
    return allocation > EPSILON ? allocation / price : null;
  }

  private recordFill(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    order: ExecutableOrder,
    price: number,
    quantity: number,
    tradePnl: number | null,
    fills: ExecutionIntent[],
  ): void {
    const positionQuantity = totalQuantity(this.state.lots);
    const entryPrice = averageEntryPrice(this.state.lots);
    const unrealizedPnl =
      positionQuantity === 0 || entryPrice === null
        ? 0
        : (price - entryPrice) * positionQuantity;
    const equity = this.state.cash + positionQuantity * price;
    fills.push({
      eventId: `${event.event_id}:${index}:${fills.length}:${order.id}`,
      type: "fill",
      payload: {
        orderId: order.id,
        signalId: order.signalId,
        strategy: order.strategy,
        action: order.side,
        timeframe: order.timeframe,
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
        positionQuantity: positionQuantity > EPSILON ? positionQuantity : null,
        entryPrice,
      },
    });
  }
}

function initialState(): ExecutorState {
  return {
    version: 2,
    initialCash: INITIAL_CAPITAL,
    cash: INITIAL_CAPITAL,
    lots: [],
    pendingOrders: [],
    realizedPnl: 0,
    closedTrades: 0,
  };
}

function restoreLegacyState(value: Record<string, unknown>): ExecutorState {
  if (
    value.initialCash === undefined &&
    value.cash === undefined &&
    value.position === undefined &&
    value.realizedPnl === undefined &&
    value.closedTrades === undefined
  ) {
    return initialState();
  }
  const initialCash = requireFiniteNumber(value.initialCash, "initialCash");
  const cash = requireFiniteNumber(value.cash, "cash");
  const realizedPnl = requireFiniteNumber(value.realizedPnl, "realizedPnl");
  const closedTrades = value.closedTrades;
  if (
    initialCash !== INITIAL_CAPITAL ||
    cash < 0 ||
    !Number.isSafeInteger(closedTrades) ||
    (closedTrades as number) < 0
  ) {
    throw new Error("Persisted executor state has invalid balances");
  }
  const legacyPosition = parseLegacyPosition(value.position);
  return {
    version: 2,
    initialCash,
    cash,
    lots:
      legacyPosition === null
        ? []
        : [{ ...legacyPosition, id: `legacy:${legacyPosition.signalId}` }],
    pendingOrders: [],
    realizedPnl,
    closedTrades: closedTrades as number,
  };
}

function parseLegacyPosition(value: unknown): Omit<ExecutorLot, "id"> | null {
  if (value === null || value === undefined) return null;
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

function parseLot(value: unknown): ExecutorLot {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id.trim()) {
    throw new Error("Persisted executor lot is invalid");
  }
  const legacy = parseLegacyPosition(value);
  if (legacy === null) throw new Error("Persisted executor lot is invalid");
  return { id: value.id, ...legacy };
}

function parsePendingOrder(value: unknown): PendingExecutorOrder {
  if (!isRecord(value)) throw new Error("Persisted pending order is invalid");
  const id = requireString(value.id, "pending order id");
  const signalId = requireString(value.signalId, "pending order signalId");
  const strategy = requireString(value.strategy, "pending order strategy");
  const timeframe = requireString(value.timeframe, "pending order timeframe");
  const side = value.side;
  const effect = value.effect;
  const type = value.type;
  if (
    (side !== "buy" && side !== "sell") ||
    (type !== "limit" && type !== "stop") ||
    (effect !== "open" &&
      effect !== "add" &&
      effect !== "reduce" &&
      effect !== "close")
  ) {
    throw new Error("Persisted pending order has invalid side, effect or type");
  }
  validateOrderSemantics(side, effect);
  const price = requirePositiveFinite(value.price, "pending order price");
  const createdIndex = value.createdIndex;
  const createdTimestamp = value.createdTimestamp;
  if (
    !Number.isSafeInteger(createdIndex) ||
    (createdIndex as number) < 0 ||
    !Number.isSafeInteger(createdTimestamp)
  ) {
    throw new Error("Persisted pending order has an invalid creation position");
  }
  const quantity =
    value.quantity === undefined
      ? undefined
      : requirePositiveFinite(value.quantity, "pending order quantity");
  const cashFraction =
    value.cashFraction === undefined
      ? undefined
      : validateCashFraction(value.cashFraction);
  if (quantity !== undefined && cashFraction !== undefined) {
    throw new Error("Persisted pending order has multiple sizing modes");
  }
  if (effect === "reduce" && quantity === undefined) {
    throw new Error("Persisted reduce order has no quantity");
  }
  if (effect === "close" && quantity !== undefined) {
    throw new Error("Persisted close order cannot specify quantity");
  }
  if (side === "sell" && cashFraction !== undefined) {
    throw new Error("Persisted sell order cannot use cashFraction");
  }
  if (side === "sell" && value.stopLossPercent !== undefined) {
    throw new Error("Persisted sell order cannot specify stopLossPercent");
  }
  const stopLossPercent =
    value.stopLossPercent === undefined
      ? undefined
      : validateStopLossPercent(value.stopLossPercent);

  return {
    id,
    signalId,
    strategy,
    side,
    effect,
    type,
    timeframe,
    price,
    createdIndex: createdIndex as number,
    createdTimestamp: createdTimestamp as number,
    ...(quantity === undefined ? {} : { quantity }),
    ...(cashFraction === undefined ? {} : { cashFraction }),
    ...(stopLossPercent === undefined ? {} : { stopLossPercent }),
  };
}

function closeLots(
  lots: ExecutorLot[],
  requestedQuantity: number,
  price: number,
  onlyLotId?: string,
): { quantity: number; pnl: number } {
  let remaining = requestedQuantity;
  let quantity = 0;
  let pnl = 0;
  const orderedLots = [...lots]
    .filter((lot) => onlyLotId === undefined || lot.id === onlyLotId)
    .sort(compareLots);
  for (const lot of orderedLots) {
    if (remaining <= EPSILON) break;
    const closedQuantity = Math.min(lot.quantity, remaining);
    lot.quantity -= closedQuantity;
    remaining -= closedQuantity;
    quantity += closedQuantity;
    pnl += (price - lot.entryPrice) * closedQuantity;
  }
  for (let index = lots.length - 1; index >= 0; index -= 1) {
    if (lots[index]!.quantity <= EPSILON) lots.splice(index, 1);
  }
  return { quantity, pnl };
}

function pendingOrderFillPrice(
  order: PendingExecutorOrder,
  candle: Candle,
): number | null {
  if (order.type === "limit") {
    if (order.side === "buy" && candle.low <= order.price) {
      return candle.open < order.price ? candle.open : order.price;
    }
    if (order.side === "sell" && candle.high >= order.price) {
      return candle.open > order.price ? candle.open : order.price;
    }
    return null;
  }
  if (order.side === "buy" && candle.high >= order.price) {
    return candle.open > order.price ? candle.open : order.price;
  }
  if (order.side === "sell" && candle.low <= order.price) {
    return candle.open < order.price ? candle.open : order.price;
  }
  return null;
}

function validateOrderSemantics(side: OrderSide, effect: OrderEffect): void {
  if (
    (side !== "buy" && side !== "sell") ||
    (effect !== "open" &&
      effect !== "add" &&
      effect !== "reduce" &&
      effect !== "close")
  ) {
    throw new Error("Strategy order has an unsupported side or effect");
  }
  if (
    (side === "buy" && effect !== "open" && effect !== "add") ||
    (side === "sell" && effect !== "reduce" && effect !== "close")
  ) {
    throw new Error(`Order effect '${effect}' is incompatible with side '${side}'`);
  }
}

function validateIdentity(id: string, strategy: string, timeframe: string): void {
  if (!id.trim() || !strategy.trim() || !timeframe.trim()) {
    throw new Error("Strategy output is missing its identity");
  }
  if (id.length > 256 || strategy.length > 128 || timeframe.length > 32) {
    throw new Error("Strategy output identity exceeds its maximum length");
  }
}

function validateCashFraction(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > 1
  ) {
    throw new Error("cashFraction must be greater than 0 and at most 1");
  }
  return value;
}

function validateStopLossPercent(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value >= 0 ||
    value <= -100
  ) {
    throw new Error("Strategy stopLossPercent must be between -100 and 0");
  }
  return value;
}

function requirePositiveFinite(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

function requireFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Persisted executor ${name} is invalid`);
  }
  return value;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Persisted executor ${name} is invalid`);
  }
  return value;
}

function totalQuantity(lots: readonly ExecutorLot[]): number {
  return lots.reduce((total, lot) => total + lot.quantity, 0);
}

function averageEntryPrice(lots: readonly ExecutorLot[]): number | null {
  const quantity = totalQuantity(lots);
  if (quantity <= EPSILON) return null;
  return (
    lots.reduce((total, lot) => total + lot.quantity * lot.entryPrice, 0) /
    quantity
  );
}

function compareLots(left: ExecutorLot, right: ExecutorLot): number {
  return left.entryIndex - right.entryIndex || left.id.localeCompare(right.id);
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

function isStrategyOrder(value: StrategyOutput): value is StrategyOrderIntent {
  return isRecord(value) && value.kind === "order";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
