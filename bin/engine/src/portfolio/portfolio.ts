import type { PositionSide } from "../strategy/strategy.js";

export interface PortfolioLot {
  id: string;
  quantity: number;
  entryPrice: number;
  stopLossPrice: number | null;
  entryIndex: number;
  entryTimestamp: number;
  signalId: string;
  strategy: string;
  timeframe: string;
  /** Short sale proceeds plus initial margin reserved for this lot. */
  reservedCollateral: number;
}

export interface PortfolioState {
  version: 1;
  initialCash: number;
  /** Includes restricted short proceeds; see reservedCollateral. */
  cash: number;
  reservedCollateral: number;
  longLots: PortfolioLot[];
  shortLots: PortfolioLot[];
  realizedPnl: number;
  closedTrades: number;
}

export interface PortfolioPositionSnapshot {
  quantity: number;
  averageEntryPrice: number | null;
  lotCount: number;
  notional: number;
  unrealizedPnl: number;
  stopLossPrices: number[];
}

export interface PortfolioSnapshot {
  initialCash: number;
  cash: number;
  availableCash: number;
  reservedCollateral: number;
  equity: number;
  realizedPnl: number;
  unrealizedPnl: number;
  grossExposure: number;
  netExposure: number;
  closedTrades: number;
  long: PortfolioPositionSnapshot;
  short: PortfolioPositionSnapshot;
}

export interface PortfolioConfig {
  initialCash: number;
  initialMarginFraction: number;
  maintenanceMarginFraction: number;
}

export interface PortfolioCloseResult {
  quantity: number;
  realizedPnl: number;
}

const EPSILON = 1e-10;

/**
 * Owns balances, positions and P&L. It does not decide when orders fill; the
 * Executor calls these methods after its matching and risk checks.
 */
export class Portfolio {
  private readonly config: PortfolioConfig;
  private state: PortfolioState;

  constructor(config: PortfolioConfig) {
    this.config = config;
    this.state = initialState(config.initialCash);
  }

  reset(): void {
    this.state = initialState(this.config.initialCash);
  }

  applyOldState(value: unknown): void {
    if (!isRecord(value) || value.version !== 1) {
      throw new Error("Persisted portfolio state is invalid");
    }

    const initialCash = requireFiniteNumber(value.initialCash, "initialCash");
    const cash = requireFiniteNumber(value.cash, "cash");
    const reservedCollateral = requireFiniteNumber(
      value.reservedCollateral,
      "reservedCollateral",
    );
    const realizedPnl = requireFiniteNumber(value.realizedPnl, "realizedPnl");
    const closedTrades = value.closedTrades;
    if (
      initialCash !== this.config.initialCash ||
      reservedCollateral < 0 ||
      !Number.isSafeInteger(closedTrades) ||
      (closedTrades as number) < 0 ||
      !Array.isArray(value.longLots) ||
      !Array.isArray(value.shortLots) ||
      value.longLots.length + value.shortLots.length > 200
    ) {
      throw new Error("Persisted portfolio balances or positions are invalid");
    }

    const longLots = value.longLots.map((lot) => parseLot(lot, "long"));
    const shortLots = value.shortLots.map((lot) => parseLot(lot, "short"));
    const ids = new Set<string>();
    for (const lot of [...longLots, ...shortLots]) {
      if (ids.has(lot.id)) {
        throw new Error("Persisted portfolio contains duplicate lot ids");
      }
      ids.add(lot.id);
    }

    const shortCollateral = shortLots.reduce(
      (total, lot) => total + lot.reservedCollateral,
      0,
    );
    if (Math.abs(shortCollateral - reservedCollateral) > 1e-6) {
      throw new Error("Persisted portfolio collateral does not match short lots");
    }

    this.state = {
      version: 1,
      initialCash,
      cash,
      reservedCollateral,
      longLots,
      shortLots,
      realizedPnl,
      closedTrades: closedTrades as number,
    };
  }

  getOldState(): PortfolioState {
    return {
      ...this.state,
      longLots: this.state.longLots.map((lot) => ({ ...lot })),
      shortLots: this.state.shortLots.map((lot) => ({ ...lot })),
    };
  }

  lots(side: PositionSide): readonly PortfolioLot[] {
    return side === "long" ? this.state.longLots : this.state.shortLots;
  }

  quantity(side: PositionSide): number {
    return totalQuantity(this.lots(side));
  }

  averageEntryPrice(side: PositionSide): number | null {
    return averageEntryPrice(this.lots(side));
  }

  canOpenLong(quantity: number, price: number): boolean {
    return quantity * price <= this.availableCash() + EPSILON;
  }

  canOpenShort(quantity: number, price: number): boolean {
    const requiredInitialMargin =
      quantity * price * this.config.initialMarginFraction;
    return requiredInitialMargin <= this.availableCash() + EPSILON;
  }

  open(side: PositionSide, lot: PortfolioLot): boolean {
    const notional = lot.quantity * lot.entryPrice;
    if (!Number.isFinite(notional) || notional <= 0) return false;

    if (side === "long") {
      if (!this.canOpenLong(lot.quantity, lot.entryPrice)) return false;
      this.state.cash = Math.max(0, this.state.cash - notional);
      lot.reservedCollateral = 0;
      this.state.longLots.push({ ...lot });
      return true;
    }

    if (!this.canOpenShort(lot.quantity, lot.entryPrice)) return false;
    const reservedCollateral =
      notional * (1 + this.config.initialMarginFraction);
    this.state.cash += notional;
    this.state.reservedCollateral += reservedCollateral;
    this.state.shortLots.push({ ...lot, reservedCollateral });
    return true;
  }

  close(
    side: PositionSide,
    requestedQuantity: number,
    price: number,
    onlyLotId?: string,
  ): PortfolioCloseResult {
    const lots = side === "long" ? this.state.longLots : this.state.shortLots;
    const result = closeLots(lots, requestedQuantity, price, side, onlyLotId);
    if (side === "long") {
      this.state.cash += result.quantity * price;
    } else {
      this.state.cash -= result.quantity * price;
      this.state.reservedCollateral = Math.max(
        0,
        this.state.reservedCollateral - result.releasedCollateral,
      );
    }
    this.state.realizedPnl += result.realizedPnl;
    if (result.closedLastLot) this.state.closedTrades += 1;
    return {
      quantity: result.quantity,
      realizedPnl: result.realizedPnl,
    };
  }

  availableCash(): number {
    return this.state.cash - this.state.reservedCollateral;
  }

  snapshot(markPrice: number): PortfolioSnapshot {
    const long = this.positionSnapshot("long", markPrice);
    const short = this.positionSnapshot("short", markPrice);
    const unrealizedPnl = long.unrealizedPnl + short.unrealizedPnl;
    return {
      initialCash: this.state.initialCash,
      cash: this.state.cash,
      availableCash: this.availableCash(),
      reservedCollateral: this.state.reservedCollateral,
      equity: this.state.cash + long.notional - short.notional,
      realizedPnl: this.state.realizedPnl,
      unrealizedPnl,
      grossExposure: long.notional + short.notional,
      netExposure: long.notional - short.notional,
      closedTrades: this.state.closedTrades,
      long,
      short,
    };
  }

  maintenanceMarginRequired(markPrice: number): number {
    return (
      this.quantity("short") *
      markPrice *
      this.config.maintenanceMarginFraction
    );
  }

  private positionSnapshot(
    side: PositionSide,
    markPrice: number,
  ): PortfolioPositionSnapshot {
    const lots = this.lots(side);
    const quantity = totalQuantity(lots);
    const average = averageEntryPrice(lots);
    const notional = quantity * markPrice;
    const unrealizedPnl = lots.reduce(
      (total, lot) =>
        total +
        (side === "long"
          ? markPrice - lot.entryPrice
          : lot.entryPrice - markPrice) *
          lot.quantity,
      0,
    );
    return {
      quantity,
      averageEntryPrice: average,
      lotCount: lots.length,
      notional,
      unrealizedPnl,
      stopLossPrices: [
        ...new Set(
          lots
            .map(({ stopLossPrice }) => stopLossPrice)
            .filter((price): price is number => price !== null),
        ),
      ].sort((left, right) => left - right),
    };
  }
}

function initialState(initialCash: number): PortfolioState {
  return {
    version: 1,
    initialCash,
    cash: initialCash,
    reservedCollateral: 0,
    longLots: [],
    shortLots: [],
    realizedPnl: 0,
    closedTrades: 0,
  };
}

function closeLots(
  lots: PortfolioLot[],
  requestedQuantity: number,
  price: number,
  side: PositionSide,
  onlyLotId?: string,
): {
  quantity: number;
  realizedPnl: number;
  releasedCollateral: number;
  closedLastLot: boolean;
} {
  let remaining = requestedQuantity;
  let quantity = 0;
  let realizedPnl = 0;
  let releasedCollateral = 0;
  const hadLots = lots.length > 0;
  const orderedLots = [...lots]
    .filter((lot) => onlyLotId === undefined || lot.id === onlyLotId)
    .sort(compareLots);

  for (const lot of orderedLots) {
    if (remaining <= EPSILON) break;
    const closedQuantity = Math.min(lot.quantity, remaining);
    const fraction = closedQuantity / lot.quantity;
    lot.quantity -= closedQuantity;
    remaining -= closedQuantity;
    quantity += closedQuantity;
    realizedPnl +=
      (side === "long" ? price - lot.entryPrice : lot.entryPrice - price) *
      closedQuantity;
    if (side === "short") {
      const released = lot.reservedCollateral * fraction;
      lot.reservedCollateral -= released;
      releasedCollateral += released;
    }
  }

  for (let index = lots.length - 1; index >= 0; index -= 1) {
    if (lots[index]!.quantity <= EPSILON) lots.splice(index, 1);
  }

  return {
    quantity,
    realizedPnl,
    releasedCollateral,
    closedLastLot: hadLots && lots.length === 0,
  };
}

function parseLot(value: unknown, side: PositionSide): PortfolioLot {
  if (!isRecord(value)) throw new Error("Persisted portfolio lot is invalid");
  const id = requireString(value.id, "lot id");
  const quantity = requirePositiveFinite(value.quantity, "lot quantity");
  const entryPrice = requirePositiveFinite(value.entryPrice, "lot entryPrice");
  const stopLossPrice =
    value.stopLossPrice === null
      ? null
      : requirePositiveFinite(value.stopLossPrice, "lot stopLossPrice");
  const entryIndex = value.entryIndex;
  const entryTimestamp = value.entryTimestamp;
  const reservedCollateral =
    side === "long"
      ? requireFiniteNumber(value.reservedCollateral, "lot reservedCollateral")
      : requirePositiveFinite(
          value.reservedCollateral,
          "short lot reservedCollateral",
        );
  if (
    (stopLossPrice !== null &&
      (side === "long"
        ? stopLossPrice >= entryPrice
        : stopLossPrice <= entryPrice)) ||
    !Number.isSafeInteger(entryIndex) ||
    (entryIndex as number) < 0 ||
    !Number.isSafeInteger(entryTimestamp) ||
    typeof value.signalId !== "string" ||
    typeof value.strategy !== "string" ||
    typeof value.timeframe !== "string" ||
    reservedCollateral < 0
  ) {
    throw new Error("Persisted portfolio lot has invalid values");
  }
  return {
    id,
    quantity,
    entryPrice,
    stopLossPrice,
    entryIndex: entryIndex as number,
    entryTimestamp: entryTimestamp as number,
    signalId: requireString(value.signalId, "lot signalId"),
    strategy: requireString(value.strategy, "lot strategy"),
    timeframe: requireString(value.timeframe, "lot timeframe"),
    reservedCollateral,
  };
}

function totalQuantity(lots: readonly PortfolioLot[]): number {
  return lots.reduce((total, lot) => total + lot.quantity, 0);
}

function averageEntryPrice(lots: readonly PortfolioLot[]): number | null {
  const quantity = totalQuantity(lots);
  if (quantity <= EPSILON) return null;
  return (
    lots.reduce((total, lot) => total + lot.quantity * lot.entryPrice, 0) /
    quantity
  );
}

function compareLots(left: PortfolioLot, right: PortfolioLot): number {
  return left.entryIndex - right.entryIndex || left.id.localeCompare(right.id);
}

function requirePositiveFinite(value: unknown, name: string): number {
  const result = requireFiniteNumber(value, name);
  if (result <= 0) throw new Error(`Persisted portfolio ${name} is invalid`);
  return result;
}

function requireFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Persisted portfolio ${name} is invalid`);
  }
  return value;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Persisted portfolio ${name} is invalid`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
