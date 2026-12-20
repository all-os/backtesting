import type { Candle } from "../aggregator/candle-aggregator.js";
import type { CursorEvent } from "../events/cursor-event.js";
import {
  Portfolio,
  type PortfolioLot,
  type PortfolioSnapshot,
  type PortfolioState,
} from "../portfolio/portfolio.js";
import type {
  OrderEffect,
  OrderSide,
  PositionAction,
  PositionSide,
  StrategyContext,
  StrategyExecutionConfig,
  StrategyFillUpdate,
  StrategyOrderIntent,
} from "../strategy/strategy.js";
import { toOhlcvBar } from "../utils/to-ohlcv-bar.js";

const INITIAL_CAPITAL = 10_000;
const MAX_PYRAMIDING_ENTRIES = 100;
const MAX_PENDING_ORDERS = 1_000;
const EPSILON = 1e-10;

export type ExecutorLot = PortfolioLot;

export interface ExecutionIntent {
  eventId: string;
  type: "fill";
  payload: {
    orderId: string;
    signalId: string;
    strategy: string;
    /** Actual transaction side. */
    action: OrderSide;
    positionSide: PositionSide;
    effect: PositionAction;
    reason?: "stop-loss" | "margin-liquidation";
    timeframe: string;
    symbol: string;
    index: number;
    timestamp: number;
    price: number;
    quantity: number;
    cash: number;
    availableCash: number;
    reservedCollateral: number;
    equity: number;
    realizedPnl: number;
    tradePnl: number | null;
    unrealizedPnl: number;
    /** Positive for net long, negative for net short, null when flat. */
    positionQuantity: number | null;
    entryPrice: number | null;
  };
}

export interface PendingExecutorOrder {
  id: string;
  signalId: string;
  strategy: string;
  side: OrderSide;
  /** Existing field retained in snapshots; it is the position action. */
  effect: OrderEffect;
  positionSide: PositionSide;
  type: "limit" | "stop";
  timeframe: string;
  price: number;
  createdIndex: number;
  createdTimestamp: number;
  quantity?: number;
  cashFraction?: number;
  notionalFraction?: number;
  stopLossPercent?: number;
}

export interface ExecutorState {
  version: 3;
  portfolio: PortfolioState;
  pendingOrders: PendingExecutorOrder[];
  /** Fills from the previous candle, waiting to be shown to Strategy. */
  unreportedFills: StrategyFillUpdate[];
}

export interface NormalizedExecutorConfig {
  pyramiding: {
    enabled: boolean;
    maxEntries: number;
    entryCashFraction: number;
    entryNotionalFraction?: number;
  };
  margin: {
    initialMarginFraction: number;
    maintenanceMarginFraction: number;
  };
}

interface ExecutableOrder {
  id: string;
  signalId: string;
  strategy: string;
  side: OrderSide;
  effect: PositionAction;
  positionSide: PositionSide;
  type: "market" | "limit" | "stop";
  timeframe: string;
  createdIndex: number;
  createdTimestamp: number;
  quantity?: number;
  cashFraction?: number;
  notionalFraction?: number;
  price?: number;
  stopLossPercent?: number;
}

export interface BeforeStrategyExecution {
  fills: ExecutionIntent[];
  updates: StrategyFillUpdate[];
}

export function normalizeExecutorConfig(
  value: unknown = undefined,
): NormalizedExecutorConfig {
  if (value !== undefined && !isRecord(value)) {
    throw new Error("Strategy execution config must be an object");
  }
  const config = isRecord(value) ? value : {};
  const rawPyramiding = config.pyramiding ?? {};
  const rawMargin = config.margin ?? {};
  if (!isRecord(rawPyramiding) || !isRecord(rawMargin)) {
    throw new Error("Pyramiding and margin configs must be objects");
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

  const entryCashFraction = validateFraction(
    rawPyramiding.entryCashFraction ?? (enabled ? 0.25 : 1),
    "entryCashFraction",
  );
  const entryNotionalFraction = validateFraction(
    rawPyramiding.entryNotionalFraction ?? (enabled ? 0.25 : 1),
    "entryNotionalFraction",
  );

  const initialMarginFraction = rawMargin.initialMarginFraction ?? 0.5;
  const maintenanceMarginFraction = rawMargin.maintenanceMarginFraction ?? 0.25;
  if (
    typeof initialMarginFraction !== "number" ||
    !Number.isFinite(initialMarginFraction) ||
    initialMarginFraction <= 0 ||
    initialMarginFraction > 1
  ) {
    throw new Error("initialMarginFraction must be greater than 0 and at most 1");
  }
  if (
    typeof maintenanceMarginFraction !== "number" ||
    !Number.isFinite(maintenanceMarginFraction) ||
    maintenanceMarginFraction <= 0 ||
    maintenanceMarginFraction >= initialMarginFraction
  ) {
    throw new Error(
      "maintenanceMarginFraction must be positive and lower than initialMarginFraction",
    );
  }

  return {
    pyramiding: {
      enabled,
      maxEntries: maxEntries as number,
      entryCashFraction,
      entryNotionalFraction,
    },
    margin: { initialMarginFraction, maintenanceMarginFraction },
  };
}

/**
 * Matches pending orders and applies fills to Portfolio. A pending order
 * created on a candle is eligible starting with the next candle. Shorts are
 * collateralized and may be liquidated when maintenance margin is breached.
 * Fees, borrow costs and slippage are not modeled.
 */
export class Executor {
  private readonly config: NormalizedExecutorConfig;
  private readonly portfolio: Portfolio;
  private pendingOrders: PendingExecutorOrder[] = [];
  private unreportedFills: StrategyFillUpdate[] = [];

  constructor(config?: StrategyExecutionConfig) {
    this.config = normalizeExecutorConfig(config);
    this.portfolio = new Portfolio({
      initialCash: INITIAL_CAPITAL,
      initialMarginFraction: this.config.margin.initialMarginFraction,
      maintenanceMarginFraction:
        this.config.margin.maintenanceMarginFraction,
    });
  }

  applyOldState(value: unknown): void {
    if (value === null || value === undefined) {
      this.portfolio.reset();
      this.pendingOrders = [];
      this.unreportedFills = [];
      return;
    }
    if (!isRecord(value)) throw new Error("Persisted executor state is invalid");

    if (value.version === 3) {
      if (!Array.isArray(value.pendingOrders)) {
        throw new Error("Persisted executor pending orders are invalid");
      }
      this.portfolio.applyOldState(value.portfolio);
      this.pendingOrders = value.pendingOrders.map((order) =>
        parsePendingOrder(order, true),
      );
      if (this.pendingOrders.length > MAX_PENDING_ORDERS) {
        throw new Error("Persisted executor has too many pending orders");
      }
      this.unreportedFills = Array.isArray(value.unreportedFills)
        ? value.unreportedFills.map(parseStrategyFillUpdate)
        : [];
      this.validateRestoredOrders();
      return;
    }

    if (value.version === 1 || value.version === 2) {
      const migrated = migrateLegacyState(value);
      this.portfolio.applyOldState(migrated.portfolio);
      this.pendingOrders = migrated.pendingOrders;
      this.unreportedFills = [];
      this.validateRestoredOrders();
      return;
    }
    throw new Error("Persisted executor state has an unsupported version");
  }

  getOldState(): ExecutorState {
    return {
      version: 3,
      portfolio: this.portfolio.getOldState(),
      pendingOrders: this.pendingOrders.map((order) => ({ ...order })),
      unreportedFills: this.unreportedFills.map((fill) => ({ ...fill })),
    };
  }

  portfolioSnapshot(markPrice: number): PortfolioSnapshot {
    return this.portfolio.snapshot(markPrice);
  }

  /**
   * Processes automatic exits, margin liquidation and pending orders before
   * Strategy runs. Returned fills are exposed to Strategy as read-only context.
   */
  processBeforeStrategyAtIndex(
    event: CursorEvent,
    index: number,
    candle: Candle,
  ): BeforeStrategyExecution {
    const indexedEvent = eventAtIndex(event, index, candle);
    const symbol = indexedEvent.state.symbol;
    if (symbol === null) {
      throw new Error("Cannot process orders without a symbol");
    }
    const fills: ExecutionIntent[] = [];
    this.processStopLosses(indexedEvent, index, candle, symbol, fills);
    this.processMarginLiquidation(indexedEvent, index, candle, symbol, fills);
    this.processPendingOrders(indexedEvent, index, candle, symbol, fills);

    const updates = [
      ...this.unreportedFills,
      ...fills.map(toStrategyFillUpdate),
    ];
    this.unreportedFills = [];
    return { fills, updates };
  }

  executeAtIndex(
    event: CursorEvent,
    index: number,
    candle: Candle,
    outputs: readonly StrategyOrderIntent[],
  ): ExecutionIntent[] {
    const indexedEvent = eventAtIndex(event, index, candle);
    const symbol = indexedEvent.state.symbol;
    if (symbol === null) throw new Error("Cannot execute orders without a symbol");
    if (!Number.isFinite(candle.close) || candle.close <= 0) {
      throw new Error("Cannot execute an order at an invalid candle close");
    }

    const fills: ExecutionIntent[] = [];
    const orderIds = new Set<string>();
    for (const output of outputs) {
      const order = this.orderFromIntent(output, index, candle);
      if (orderIds.has(order.id)) {
        throw new Error(
          `Strategy returned duplicate order id '${order.id}' at index ${index}`,
        );
      }
      orderIds.add(order.id);

      if (order.type === "market") {
        this.executeOrder(
          indexedEvent,
          index,
          candle,
          symbol,
          order,
          candle.close,
          fills,
        );
      } else {
        this.queueOrder(order);
      }
    }

    this.unreportedFills.push(...fills.map(toStrategyFillUpdate));
    return fills;
  }

  /** Compatibility helper for Executor callers which do not need Strategy context. */
  update(
    event: CursorEvent,
    outputs: readonly StrategyOrderIntent[],
  ): ExecutionIntent[] {
    const index = event.state.index;
    const candle = event.state.candle;
    if (index === null || candle === null) {
      if (
        outputs.length === 0 &&
        this.portfolio.quantity("long") === 0 &&
        this.portfolio.quantity("short") === 0 &&
        this.pendingOrders.length === 0
      ) {
        return [];
      }
      throw new Error("Cannot process orders without a candle and symbol");
    }
    const before = this.processBeforeStrategyAtIndex(event, index, candle);
    const after = this.executeAtIndex(event, index, candle, outputs);
    return [...before.fills, ...after];
  }

  private validateRestoredOrders(): void {
    const activeIds = new Set<string>();
    for (const order of this.pendingOrders) {
      if (activeIds.has(order.id)) {
        throw new Error("Persisted executor has duplicate pending order ids");
      }
      activeIds.add(order.id);
    }
    for (const side of ["long", "short"] as const) {
      const entries =
        this.portfolio.lots(side).length +
        this.pendingOrders.filter(
          (order) =>
            order.positionSide === side &&
            (order.effect === "open" || order.effect === "add"),
        ).length;
      const maxEntries = this.config.pyramiding.enabled
        ? this.config.pyramiding.maxEntries
        : 1;
      if (entries > maxEntries) {
        throw new Error(
          "Persisted executor exceeds the configured position entry limit",
        );
      }
    }
  }

  private processStopLosses(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    fills: ExecutionIntent[],
  ): void {
    for (const positionSide of ["long", "short"] as const) {
      const triggeredLots = [...this.portfolio.lots(positionSide)]
        .filter((lot) => {
          if (lot.stopLossPrice === null) return false;
          return positionSide === "long"
            ? candle.low <= lot.stopLossPrice
            : candle.high >= lot.stopLossPrice;
        })
        .sort(compareLots);

      for (const lot of triggeredLots) {
        const current = this.portfolio
          .lots(positionSide)
          .find(({ id }) => id === lot.id);
        if (current === undefined || current.stopLossPrice === null) continue;
        const price =
          positionSide === "long"
            ? candle.open > 0 && candle.open < current.stopLossPrice
              ? candle.open
              : current.stopLossPrice
            : candle.open > current.stopLossPrice
              ? candle.open
              : current.stopLossPrice;
        this.executeOrder(
          event,
          index,
          candle,
          symbol,
          autoCloseOrder(current, positionSide, "stop-loss", index, candle),
          price,
          fills,
          "stop-loss",
          current.id,
        );
      }
    }
  }

  private processMarginLiquidation(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    fills: ExecutionIntent[],
  ): void {
    if (this.portfolio.quantity("short") <= EPSILON) return;
    const high = Math.max(candle.high, candle.open);
    const highMark = this.portfolio.snapshot(high);
    if (
      highMark.equity >=
      this.portfolio.maintenanceMarginRequired(high)
    ) {
      return;
    }

    const open = this.portfolio.snapshot(candle.open);
    const openBreaches =
      open.equity <
      this.portfolio.maintenanceMarginRequired(candle.open);
    const liquidationPrice = openBreaches ? candle.open : high;
    const shortLots = [...this.portfolio.lots("short")].sort(compareLots);
    for (const lot of shortLots) {
      this.executeOrder(
        event,
        index,
        candle,
        symbol,
        autoCloseOrder(lot, "short", "margin-liquidation", index, candle),
        liquidationPrice,
        fills,
        "margin-liquidation",
        lot.id,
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
    const queued = [...this.pendingOrders].sort(
      (left, right) =>
        left.createdIndex - right.createdIndex || left.id.localeCompare(right.id),
    );
    const remaining: PendingExecutorOrder[] = [];
    this.pendingOrders = [];

    for (let orderIndex = 0; orderIndex < queued.length; orderIndex += 1) {
      const order = queued[orderIndex]!;
      this.pendingOrders = [...remaining, ...queued.slice(orderIndex + 1)];
      if (
        (order.effect === "reduce" || order.effect === "close") &&
        this.portfolio.quantity(order.positionSide) <= EPSILON
      ) {
        continue;
      }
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
        order,
        price,
        fills,
      );
    }
    this.pendingOrders = remaining.filter(
      (order) =>
        (order.effect !== "reduce" && order.effect !== "close") ||
        this.portfolio.quantity(order.positionSide) > EPSILON,
    );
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
      throw new Error(
        "Strategy order completedAtIndex must equal the current cursor",
      );
    }
    const normalized = normalizeStrategyOrderIntent(intent);
    const {
      positionSide,
      effect,
      side,
    } = normalized;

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
      validateFraction(intent.cashFraction, "cashFraction");
    }
    if (intent.notionalFraction !== undefined) {
      validateFraction(intent.notionalFraction, "notionalFraction");
    }
    if (
      [intent.quantity, intent.cashFraction, intent.notionalFraction].filter(
        (value) => value !== undefined,
      ).length > 1
    ) {
      throw new Error("A strategy order must specify only one sizing mode");
    }
    if (intent.type === "market" && intent.price !== undefined) {
      throw new Error("Market orders must not specify a price");
    }
    if (intent.type !== "market") {
      requirePositiveFinite(intent.price, `${intent.type} order price`);
    }
    if (effect === "reduce" && intent.quantity === undefined) {
      throw new Error("Reduce orders require an exact quantity");
    }
    if (effect === "close" && intent.quantity !== undefined) {
      throw new Error(
        "Close orders cannot specify quantity; use reduce for partial exits",
      );
    }
    if (
      intent.cashFraction !== undefined &&
      (positionSide !== "long" || (effect !== "open" && effect !== "add"))
    ) {
      throw new Error("cashFraction is only valid for long entry orders");
    }
    if (
      intent.notionalFraction !== undefined &&
      (positionSide !== "short" || (effect !== "open" && effect !== "add"))
    ) {
      throw new Error(
        "notionalFraction is only valid for short entry orders",
      );
    }
    if (intent.stopLossPercent !== undefined) {
      validateStopLossPercent(intent.stopLossPercent, positionSide);
      if (effect !== "open" && effect !== "add") {
        throw new Error("stopLossPercent is only valid for position entries");
      }
    }
    for (const [name, value] of [
      ["fastValue", intent.fastValue],
      ["slowValue", intent.slowValue],
    ] as const) {
      if (value !== undefined && !Number.isFinite(value)) {
        throw new Error(`Strategy order has invalid ${name}`);
      }
    }

    return {
      id: `order:${index}:${intent.strategy}:${intent.id}`,
      signalId: intent.id,
      strategy: intent.strategy,
      side,
      effect,
      positionSide,
      type: intent.type,
      timeframe: intent.timeframe,
      createdIndex: index,
      createdTimestamp: candle.timestamp,
      ...(intent.quantity === undefined ? {} : { quantity: intent.quantity }),
      ...(intent.cashFraction === undefined
        ? {}
        : { cashFraction: intent.cashFraction }),
      ...(intent.notionalFraction === undefined
        ? {}
        : { notionalFraction: intent.notionalFraction }),
      ...(intent.price === undefined ? {} : { price: intent.price }),
      ...(intent.stopLossPercent === undefined
        ? {}
        : { stopLossPercent: intent.stopLossPercent }),
    };
  }

  private queueOrder(order: ExecutableOrder): void {
    if (this.pendingOrders.some(({ id }) => id === order.id)) return;
    if (this.pendingOrders.length >= MAX_PENDING_ORDERS) {
      throw new Error(
        `Executor cannot keep more than ${MAX_PENDING_ORDERS} pending orders`,
      );
    }
    if (order.effect === "open" || order.effect === "add") {
      if (!this.canOpenEntry(order)) return;
    } else if (this.portfolio.quantity(order.positionSide) <= EPSILON) {
      return;
    }
    if (order.type === "market" || order.price === undefined) {
      throw new Error("Only priced limit or stop orders can be queued");
    }
    this.pendingOrders.push({
      id: order.id,
      signalId: order.signalId,
      strategy: order.strategy,
      side: order.side,
      effect: order.effect,
      positionSide: order.positionSide,
      type: order.type,
      timeframe: order.timeframe,
      price: order.price,
      createdIndex: order.createdIndex,
      createdTimestamp: order.createdTimestamp,
      ...(order.quantity === undefined ? {} : { quantity: order.quantity }),
      ...(order.cashFraction === undefined
        ? {}
        : { cashFraction: order.cashFraction }),
      ...(order.notionalFraction === undefined
        ? {}
        : { notionalFraction: order.notionalFraction }),
      ...(order.stopLossPercent === undefined
        ? {}
        : { stopLossPercent: order.stopLossPercent }),
    });
  }

  private executeOrder(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    order: ExecutableOrder,
    price: number,
    fills: ExecutionIntent[],
    reason?: "stop-loss" | "margin-liquidation",
    onlyLotId?: string,
  ): void {
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error("Cannot execute an order at an invalid price");
    }
    if (order.effect === "open" || order.effect === "add") {
      this.executeEntry(event, index, candle, symbol, order, price, fills, reason);
      return;
    }
    this.executeExit(
      event,
      index,
      candle,
      symbol,
      order,
      price,
      fills,
      reason,
      onlyLotId,
    );
  }

  private executeEntry(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    order: ExecutableOrder,
    price: number,
    fills: ExecutionIntent[],
    reason?: "stop-loss" | "margin-liquidation",
  ): void {
    if (!this.canOpenEntry(order)) return;
    const quantity = this.resolveEntryQuantity(order, price);
    if (quantity === null) return;
    if (
      order.positionSide === "long"
        ? !this.portfolio.canOpenLong(quantity, price)
        : !this.portfolio.canOpenShort(quantity, price)
    ) {
      return;
    }
    const stopLossPrice =
      order.stopLossPercent === undefined
        ? null
        : price * (1 + order.stopLossPercent / 100);
    const lot: PortfolioLot = {
      id: order.id,
      quantity,
      entryPrice: price,
      stopLossPrice,
      entryIndex: index,
      entryTimestamp: candle.timestamp,
      signalId: order.signalId,
      strategy: order.strategy,
      timeframe: order.timeframe,
      reservedCollateral: 0,
    };
    if (!this.portfolio.open(order.positionSide, lot)) return;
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
      reason,
    );
  }

  private executeExit(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    order: ExecutableOrder,
    price: number,
    fills: ExecutionIntent[],
    reason?: "stop-loss" | "margin-liquidation",
    onlyLotId?: string,
  ): void {
    const availableQuantity = onlyLotId
      ? this.portfolio
          .lots(order.positionSide)
          .find(({ id }) => id === onlyLotId)?.quantity ?? 0
      : this.portfolio.quantity(order.positionSide);
    const requestedQuantity =
      onlyLotId || order.effect === "close"
        ? availableQuantity
        : (order.quantity ?? availableQuantity);
    const result = this.portfolio.close(
      order.positionSide,
      Math.min(requestedQuantity, availableQuantity),
      price,
      onlyLotId,
    );
    if (result.quantity <= EPSILON) return;
    if (this.portfolio.quantity(order.positionSide) <= EPSILON) {
      this.pendingOrders = this.pendingOrders.filter(
        (pending) =>
          pending.positionSide !== order.positionSide ||
          (pending.effect !== "reduce" && pending.effect !== "close"),
      );
    }
    this.recordFill(
      event,
      index,
      candle,
      symbol,
      order,
      price,
      result.quantity,
      result.realizedPnl,
      fills,
      reason,
    );
  }

  private canOpenEntry(order: ExecutableOrder): boolean {
    const sideQuantity = this.portfolio.quantity(order.positionSide);
    const oppositeSide: PositionSide =
      order.positionSide === "long" ? "short" : "long";
    if (this.portfolio.quantity(oppositeSide) > EPSILON) return false;

    const entryOrders = this.pendingOrders.filter(
      (pending) =>
        pending.positionSide === order.positionSide &&
        (pending.effect === "open" || pending.effect === "add"),
    );
    const maxEntries = this.config.pyramiding.enabled
      ? this.config.pyramiding.maxEntries
      : 1;
    if (this.portfolio.lots(order.positionSide).length + entryOrders.length >= maxEntries) {
      return false;
    }
    if (order.effect === "open") {
      return (
        sideQuantity <= EPSILON &&
        !entryOrders.some((pending) => pending.effect === "open") &&
        this.portfolio.quantity(oppositeSide) <= EPSILON
      );
    }
    return (
      order.effect === "add" &&
      this.config.pyramiding.enabled &&
      sideQuantity > EPSILON
    );
  }

  private resolveEntryQuantity(
    order: ExecutableOrder,
    price: number,
  ): number | null {
    if (order.quantity !== undefined) {
      return order.quantity;
    }
    if (order.positionSide === "long") {
      const cashFraction =
        order.cashFraction ?? this.config.pyramiding.entryCashFraction;
      const allocation = Math.min(
        this.portfolio.availableCash(),
        this.portfolioSnapshot(price).initialCash * cashFraction,
      );
      return allocation > EPSILON ? allocation / price : null;
    }
    const notionalFraction =
      order.notionalFraction ??
      this.config.pyramiding.entryNotionalFraction ?? 1;
    const notional =
      this.portfolioSnapshot(price).initialCash * notionalFraction;
    return notional > EPSILON ? notional / price : null;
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
    reason?: "stop-loss" | "margin-liquidation",
  ): void {
    const portfolio = this.portfolio.snapshot(price);
    const position = portfolio[order.positionSide];
    const signedQuantity =
      order.positionSide === "long" ? position.quantity : -position.quantity;
    fills.push({
      eventId: `${event.event_id}:${index}:${fills.length}:${order.id}`,
      type: "fill",
      payload: {
        orderId: order.id,
        signalId: order.signalId,
        strategy: order.strategy,
        action: order.side,
        positionSide: order.positionSide,
        effect: order.effect,
        ...(reason === undefined ? {} : { reason }),
        timeframe: order.timeframe,
        symbol,
        index,
        timestamp: candle.timestamp,
        price,
        quantity,
        cash: portfolio.cash,
        availableCash: portfolio.availableCash,
        reservedCollateral: portfolio.reservedCollateral,
        equity: portfolio.equity,
        realizedPnl: portfolio.realizedPnl,
        tradePnl,
        unrealizedPnl: portfolio.unrealizedPnl,
        positionQuantity:
          Math.abs(signedQuantity) <= EPSILON ? null : signedQuantity,
        entryPrice: position.averageEntryPrice,
      },
    });
  }
}

export function createStrategyContext(
  index: number,
  symbol: string,
  candle: Candle,
  portfolio: PortfolioSnapshot,
  fills: readonly StrategyFillUpdate[],
): StrategyContext {
  return {
    index,
    symbol,
    candle: toOhlcvBar(candle),
    portfolio: structuredClone(portfolio),
    fills: fills.map((fill) => ({ ...fill })),
  };
}

export function normalizeStrategyOrderIntent(intent: StrategyOrderIntent): {
  positionSide: PositionSide;
  effect: PositionAction;
  side: OrderSide;
} {
  const hasExplicitPosition =
    intent.positionSide !== undefined || intent.action !== undefined;
  const hasLegacyFields = intent.side !== undefined || intent.effect !== undefined;
  let positionSide: PositionSide;
  let effect: PositionAction;

  if (hasExplicitPosition) {
    if (
      intent.positionSide !== "long" &&
      intent.positionSide !== "short"
    ) {
      throw new Error("Strategy order has an invalid positionSide");
    }
    if (
      intent.action !== "open" &&
      intent.action !== "add" &&
      intent.action !== "reduce" &&
      intent.action !== "close"
    ) {
      throw new Error("Strategy order has an invalid action");
    }
    if (hasLegacyFields) {
      throw new Error(
        "Use either positionSide/action or legacy side/effect, not both",
      );
    }
    positionSide = intent.positionSide;
    effect = intent.action;
  } else {
    if (
      (intent.side !== "buy" && intent.side !== "sell") ||
      (intent.effect !== "open" &&
        intent.effect !== "add" &&
        intent.effect !== "reduce" &&
        intent.effect !== "close")
    ) {
      throw new Error("Strategy order is missing positionSide/action");
    }
    if (
      (intent.side === "buy" &&
        intent.effect !== "open" &&
        intent.effect !== "add") ||
      (intent.side === "sell" &&
        intent.effect !== "reduce" &&
        intent.effect !== "close")
    ) {
      throw new Error(
        `Legacy order effect '${intent.effect}' is incompatible with side '${intent.side}'`,
      );
    }
    positionSide = "long";
    effect = intent.effect;
  }

  return {
    positionSide,
    effect,
    side: transactionSide(positionSide, effect),
  };
}

function transactionSide(
  positionSide: PositionSide,
  effect: PositionAction,
): OrderSide {
  if (positionSide === "long") {
    return effect === "open" || effect === "add" ? "buy" : "sell";
  }
  return effect === "open" || effect === "add" ? "sell" : "buy";
}

function autoCloseOrder(
  lot: PortfolioLot,
  positionSide: PositionSide,
  reason: "stop-loss" | "margin-liquidation",
  index: number,
  candle: Candle,
): ExecutableOrder {
  return {
    id: `${reason}:${lot.id}:${index}`,
    signalId: `${reason}:${lot.signalId}:${index}`,
    strategy: lot.strategy,
    side: transactionSide(positionSide, "reduce"),
    effect: "reduce",
    positionSide,
    type: "market",
    timeframe: lot.timeframe,
    createdIndex: index,
    createdTimestamp: candle.timestamp,
    quantity: lot.quantity,
  };
}

function toStrategyFillUpdate(fill: ExecutionIntent): StrategyFillUpdate {
  const { payload } = fill;
  return {
    orderId: payload.orderId,
    signalId: payload.signalId,
    positionSide: payload.positionSide,
    action: payload.action,
    effect: payload.effect,
    index: payload.index,
    price: payload.price,
    quantity: payload.quantity,
    tradePnl: payload.tradePnl,
    ...(payload.reason === undefined ? {} : { reason: payload.reason }),
  };
}

function initialState(initialCash: number): ExecutorState {
  const portfolio = new Portfolio({
    initialCash,
    initialMarginFraction: 0.5,
    maintenanceMarginFraction: 0.25,
  }).getOldState();
  return {
    version: 3,
    portfolio,
    pendingOrders: [],
    unreportedFills: [],
  };
}

function migrateLegacyState(value: Record<string, unknown>): {
  portfolio: PortfolioState;
  pendingOrders: PendingExecutorOrder[];
} {
  if (value.version === 1) {
    if (
      value.initialCash === undefined &&
      value.cash === undefined &&
      value.position === undefined &&
      value.realizedPnl === undefined &&
      value.closedTrades === undefined
    ) {
      const empty = initialState(INITIAL_CAPITAL);
      return { portfolio: empty.portfolio, pendingOrders: [] };
    }
    const initialCash = requirePositiveFinite(value.initialCash, "initialCash");
    const cash = requireFiniteNumber(value.cash, "cash");
    const realizedPnl = requireFiniteNumber(value.realizedPnl, "realizedPnl");
    const closedTrades = requireClosedTrades(value.closedTrades);
    if (initialCash !== INITIAL_CAPITAL) {
      throw new Error("Persisted executor initial cash is unsupported");
    }
    const legacyLot =
      value.position === null || value.position === undefined
        ? []
        : [parseLegacyLot(value.position, `legacy:${getSignalId(value.position)}`)];
    return {
      portfolio: legacyPortfolio(initialCash, cash, legacyLot, realizedPnl, closedTrades),
      pendingOrders: [],
    };
  }

  const initialCash = requirePositiveFinite(value.initialCash, "initialCash");
  const cash = requireFiniteNumber(value.cash, "cash");
  const realizedPnl = requireFiniteNumber(value.realizedPnl, "realizedPnl");
  const closedTrades = requireClosedTrades(value.closedTrades);
  if (
    initialCash !== INITIAL_CAPITAL ||
    !Array.isArray(value.lots) ||
    !Array.isArray(value.pendingOrders) ||
    value.lots.length > MAX_PYRAMIDING_ENTRIES ||
    value.pendingOrders.length > MAX_PENDING_ORDERS
  ) {
    throw new Error("Persisted executor state has invalid balances or collections");
  }
  const lots = value.lots.map((lot) => parseLegacyLot(lot, undefined));
  const pendingOrders = value.pendingOrders.map((order) =>
    parsePendingOrder(order, false),
  );
  return {
    portfolio: legacyPortfolio(initialCash, cash, lots, realizedPnl, closedTrades),
    pendingOrders,
  };
}

function legacyPortfolio(
  initialCash: number,
  cash: number,
  longLots: PortfolioLot[],
  realizedPnl: number,
  closedTrades: number,
): PortfolioState {
  return {
    version: 1,
    initialCash,
    cash,
    reservedCollateral: 0,
    longLots: longLots.map((lot) => ({ ...lot, reservedCollateral: 0 })),
    shortLots: [],
    realizedPnl,
    closedTrades,
  };
}

function parseLegacyLot(value: unknown, fallbackId: string | undefined): PortfolioLot {
  if (!isRecord(value)) throw new Error("Persisted executor position is invalid");
  const signalId = requireString(value.signalId, "position signalId");
  const id =
    typeof value.id === "string" && value.id.trim()
      ? value.id
      : fallbackId ?? `legacy:${signalId}`;
  const quantity = requirePositiveFinite(value.quantity, "position quantity");
  const entryPrice = requirePositiveFinite(value.entryPrice, "position entryPrice");
  const stopLossPrice =
    value.stopLossPrice === null || value.stopLossPrice === undefined
      ? null
      : requirePositiveFinite(value.stopLossPrice, "position stopLossPrice");
  const entryIndex = value.entryIndex;
  const entryTimestamp = value.entryTimestamp;
  if (
    (stopLossPrice !== null && stopLossPrice >= entryPrice) ||
    !Number.isSafeInteger(entryIndex) ||
    (entryIndex as number) < 0 ||
    !Number.isSafeInteger(entryTimestamp)
  ) {
    throw new Error("Persisted executor position is invalid");
  }
  return {
    id,
    quantity,
    entryPrice,
    stopLossPrice,
    entryIndex: entryIndex as number,
    entryTimestamp: entryTimestamp as number,
    signalId,
    strategy: requireString(value.strategy, "position strategy"),
    timeframe: requireString(value.timeframe, "position timeframe"),
    reservedCollateral: 0,
  };
}

function parsePendingOrder(
  value: unknown,
  requiresPositionSide: boolean,
): PendingExecutorOrder {
  if (!isRecord(value)) throw new Error("Persisted pending order is invalid");
  const side = value.side;
  const effect = value.effect;
  if (
    (side !== "buy" && side !== "sell") ||
    (effect !== "open" &&
      effect !== "add" &&
      effect !== "reduce" &&
      effect !== "close") ||
    (value.type !== "limit" && value.type !== "stop")
  ) {
    throw new Error("Persisted pending order has invalid side, effect or type");
  }
  const positionSide = requiresPositionSide
    ? value.positionSide
    : "long";
  if (positionSide !== "long" && positionSide !== "short") {
    throw new Error("Persisted pending order has invalid positionSide");
  }
  const transaction = transactionSide(positionSide, effect);
  if (transaction !== side) {
    throw new Error("Persisted pending order side does not match its position action");
  }
  const price = requirePositiveFinite(value.price, "pending order price");
  const createdIndex = value.createdIndex;
  const createdTimestamp = value.createdTimestamp;
  if (
    !Number.isSafeInteger(createdIndex) ||
    (createdIndex as number) < 0 ||
    !Number.isSafeInteger(createdTimestamp)
  ) {
    throw new Error("Persisted pending order has invalid creation position");
  }
  const quantity =
    value.quantity === undefined
      ? undefined
      : requirePositiveFinite(value.quantity, "pending order quantity");
  const cashFraction =
    value.cashFraction === undefined
      ? undefined
      : validateFraction(value.cashFraction, "pending order cashFraction");
  const notionalFraction =
    value.notionalFraction === undefined
      ? undefined
      : validateFraction(value.notionalFraction, "pending order notionalFraction");
  if (
    [quantity, cashFraction, notionalFraction].filter(
      (item) => item !== undefined,
    ).length > 1
  ) {
    throw new Error("Persisted pending order has multiple sizing modes");
  }
  if (effect === "reduce" && quantity === undefined) {
    throw new Error("Persisted reduce order has no quantity");
  }
  if (effect === "close" && quantity !== undefined) {
    throw new Error("Persisted close order cannot specify quantity");
  }
  if (cashFraction !== undefined && positionSide !== "long") {
    throw new Error("Persisted short order cannot use cashFraction");
  }
  if (notionalFraction !== undefined && positionSide !== "short") {
    throw new Error("Persisted long order cannot use notionalFraction");
  }
  const stopLossPercent =
    value.stopLossPercent === undefined
      ? undefined
      : validateStopLossPercent(value.stopLossPercent, positionSide);

  return {
    id: requireString(value.id, "pending order id"),
    signalId: requireString(value.signalId, "pending order signalId"),
    strategy: requireString(value.strategy, "pending order strategy"),
    side,
    effect,
    positionSide,
    type: value.type,
    timeframe: requireString(value.timeframe, "pending order timeframe"),
    price,
    createdIndex: createdIndex as number,
    createdTimestamp: createdTimestamp as number,
    ...(quantity === undefined ? {} : { quantity }),
    ...(cashFraction === undefined ? {} : { cashFraction }),
    ...(notionalFraction === undefined ? {} : { notionalFraction }),
    ...(stopLossPercent === undefined ? {} : { stopLossPercent }),
  };
}

function parseStrategyFillUpdate(value: unknown): StrategyFillUpdate {
  if (!isRecord(value)) throw new Error("Persisted strategy fill is invalid");
  const positionSide = value.positionSide;
  const action = value.action;
  const effect = value.effect;
  const reason = value.reason;
  if (
    (positionSide !== "long" && positionSide !== "short") ||
    (action !== "buy" && action !== "sell") ||
    (effect !== "open" &&
      effect !== "add" &&
      effect !== "reduce" &&
      effect !== "close") ||
    (reason !== undefined &&
      reason !== "stop-loss" &&
      reason !== "margin-liquidation") ||
    !Number.isSafeInteger(value.index)
  ) {
    throw new Error("Persisted strategy fill is invalid");
  }
  const side = transactionSide(positionSide, effect);
  if (action !== side) throw new Error("Persisted strategy fill side is inconsistent");
  return {
    orderId: requireString(value.orderId, "strategy fill orderId"),
    signalId: requireString(value.signalId, "strategy fill signalId"),
    positionSide,
    action,
    effect,
    index: value.index as number,
    price: requirePositiveFinite(value.price, "strategy fill price"),
    quantity: requirePositiveFinite(value.quantity, "strategy fill quantity"),
    tradePnl:
      value.tradePnl === null
        ? null
        : requireFiniteNumber(value.tradePnl, "strategy fill tradePnl"),
    ...(reason === undefined ? {} : { reason }),
  };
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

function validateIdentity(id: string, strategy: string, timeframe: string): void {
  if (!id.trim() || !strategy.trim() || !timeframe.trim()) {
    throw new Error("Strategy output is missing its identity");
  }
  if (id.length > 256 || strategy.length > 128 || timeframe.length > 32) {
    throw new Error("Strategy output identity exceeds its maximum length");
  }
}

function validateFraction(value: unknown, name: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > 1
  ) {
    throw new Error(`${name} must be greater than 0 and at most 1`);
  }
  return value;
}

function validateStopLossPercent(
  value: unknown,
  positionSide: PositionSide,
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (positionSide === "long" && (value >= 0 || value <= -100)) ||
    (positionSide === "short" && (value <= 0 || value >= 100))
  ) {
    throw new Error(
      positionSide === "long"
        ? "Long stopLossPercent must be between -100 and 0"
        : "Short stopLossPercent must be between 0 and 100",
    );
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

function requireClosedTrades(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error("Persisted executor closedTrades is invalid");
  }
  return value as number;
}

function getSignalId(value: unknown): string {
  if (!isRecord(value) || typeof value.signalId !== "string") {
    throw new Error("Persisted executor position has no signalId");
  }
  return value.signalId;
}

function compareLots(left: PortfolioLot, right: PortfolioLot): number {
  return left.entryIndex - right.entryIndex || left.id.localeCompare(right.id);
}

function eventAtIndex(
  event: CursorEvent,
  index: number,
  candle: Candle,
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
