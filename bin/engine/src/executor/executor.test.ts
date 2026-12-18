import assert from "node:assert/strict";
import test from "node:test";

import type { CursorEvent } from "../events/cursor-event.js";
import { Executor } from "./executor.js";
import type { StrategyOrderIntent } from "../strategy/strategy.js";

function event(
  index: number,
  close: number,
  eventId = `event-${index}`,
  candleOverrides: { open?: number; high?: number; low?: number } = {},
): CursorEvent {
  const candle = {
    timestamp: index * 60_000,
    open: candleOverrides.open ?? close,
    high: candleOverrides.high ?? close,
    low: candleOverrides.low ?? close,
    close,
    volume: 1,
  };
  return {
    schema_version: 3,
    event_id: eventId,
    op_seq: index + 1,
    event_type: "cursor.changed",
    operation: "advance",
    candles: [{ index, candle }],
    base_engine_state: null,
    state: {
      status: "ready",
      backtest_id: "backtest-1",
      revision_id: "builtin",
      symbol: "BTC-USD",
      dataset_sha256: "dataset-hash",
      index,
      size: index + 1,
      can_prev: index > 0,
      can_next: false,
      candle,
    },
  };
}

function marketOrder(
  action: "buy" | "sell",
  id: string,
  completedAtIndex: number,
  effect: StrategyOrderIntent["effect"] = action === "buy" ? "open" : "close",
  options: Partial<
    Pick<StrategyOrderIntent, "quantity" | "cashFraction" | "stopLossPercent">
  > = {},
): StrategyOrderIntent {
  return order({
    id,
    side: action,
    effect,
    type: "market",
    completedAtIndex,
    ...options,
  });
}

function order(
  input: Pick<
    StrategyOrderIntent,
    "id" | "side" | "effect" | "type" | "completedAtIndex"
  > &
    Partial<
      Pick<
        StrategyOrderIntent,
        "quantity" | "cashFraction" | "price" | "stopLossPercent"
      >
    >,
): StrategyOrderIntent {
  return {
    kind: "order",
    strategy: "test-strategy",
    timeframe: "1m",
    ...input,
  } as unknown as StrategyOrderIntent;
}

test("opens with available cash and closes the position", () => {
  const executor = new Executor();

  const [buy] = executor.update(event(0, 100), [marketOrder("buy", "buy-0", 0)]);
  assert.equal(buy?.payload.quantity, 100);
  assert.equal(buy?.payload.cash, 0);
  assert.equal(buy?.payload.equity, 10_000);
  assert.equal(buy?.payload.positionQuantity, 100);

  // A second buy does not pyramid or spend more than the starting balance.
  assert.deepEqual(
    executor.update(event(1, 105), [marketOrder("buy", "buy-1", 1)]),
    [],
  );

  const [sell] = executor.update(
    event(2, 110),
    [marketOrder("sell", "sell-2", 2)],
  );
  assert.equal(sell?.payload.quantity, 100);
  assert.equal(sell?.payload.cash, 11_000);
  assert.equal(sell?.payload.tradePnl, 1_000);
  assert.equal(sell?.payload.realizedPnl, 1_000);
  assert.equal(sell?.payload.positionQuantity, null);
  assert.deepEqual(executor.getOldState(), {
    version: 3,
    portfolio: {
      version: 1,
      initialCash: 10_000,
      cash: 11_000,
      reservedCollateral: 0,
      longLots: [],
      shortLots: [],
      realizedPnl: 1_000,
      closedTrades: 1,
    },
    pendingOrders: [],
    unreportedFills: [
      {
        orderId: "order:2:test-strategy:sell-2",
        signalId: "sell-2",
        positionSide: "long",
        action: "sell",
        effect: "close",
        index: 2,
        price: 110,
        quantity: 100,
        tradePnl: 1_000,
      },
    ],
  });
});

test("restores an open position and closes it deterministically", () => {
  const firstExecutor = new Executor();
  firstExecutor.update(event(0, 100), [marketOrder("buy", "buy-0", 0)]);

  const restoredExecutor = new Executor();
  restoredExecutor.applyOldState(firstExecutor.getOldState());
  const [sell] = restoredExecutor.update(
    event(1, 90),
    [marketOrder("sell", "sell-1", 1)],
  );

  assert.equal(sell?.payload.cash, 9_000);
  assert.equal(sell?.payload.tradePnl, -1_000);
  assert.equal(sell?.payload.realizedPnl, -1_000);
});

test("restores and triggers a 1% stop-loss at the stop price when the close recovers", () => {
  const firstExecutor = new Executor();
  firstExecutor.update(event(0, 100), [
    marketOrder("buy", "buy-with-stop", 0, "open", {
      stopLossPercent: -1,
    }),
  ]);

  const restoredExecutor = new Executor();
  restoredExecutor.applyOldState(firstExecutor.getOldState());
  const [stopLoss] = restoredExecutor.update(
    event(1, 100, "stop-loss-event", { open: 100, low: 98.5 }),
    [],
  );

  assert.equal(stopLoss?.payload.action, "sell");
  assert.equal(stopLoss?.payload.price, 99);
  assert.equal(stopLoss?.payload.tradePnl, -100);
  assert.equal(stopLoss?.payload.cash, 9_900);
  assert.equal(stopLoss?.payload.positionQuantity, null);
});

test("fills a stop-loss at the candle open when price gaps below the stop", () => {
  const executor = new Executor();
  executor.update(event(0, 100), [
    marketOrder("buy", "buy-with-stop", 0, "open", {
      stopLossPercent: -1,
    }),
  ]);

  const [stopLoss] = executor.update(
    event(1, 95, "gap-stop-loss-event", { open: 97, low: 94 }),
    [],
  );

  assert.equal(stopLoss?.payload.price, 97);
  assert.equal(stopLoss?.payload.tradePnl, -300);
});

test("ignores close orders while flat and accepts the legacy empty executor snapshot", () => {
  const executor = new Executor();
  executor.applyOldState({ version: 1 } as never);

  assert.deepEqual(
    executor.update(event(0, 100), [marketOrder("sell", "sell-0", 0)]),
    [],
  );
  assert.equal(executor.getOldState().portfolio.cash, 10_000);
});

test("rejects a market order when the candle close cannot be used as a fill price", () => {
  const executor = new Executor();
  assert.throws(
    () => executor.update(event(0, 0), [marketOrder("buy", "buy-0", 0)]),
    /invalid candle close/,
  );
});

test("pyramiding is opt-in, cash-only and bounded by maxEntries", () => {
  const executor = new Executor({
    pyramiding: {
      enabled: true,
      maxEntries: 3,
      entryCashFraction: 0.25,
    },
  });

  const [first] = executor.update(
    event(0, 100),
    [marketOrder("buy", "entry-0", 0)],
  );
  assert.equal(first?.payload.quantity, 25);
  assert.equal(first?.payload.cash, 7_500);

  const [second] = executor.update(
    event(1, 200),
    [marketOrder("buy", "entry-1", 1, "add")],
  );
  assert.equal(second?.payload.quantity, 12.5);
  assert.equal(second?.payload.cash, 5_000);
  assert.equal(second?.payload.positionQuantity, 37.5);

  const [third] = executor.update(
    event(2, 100),
    [marketOrder("buy", "entry-2", 2, "add")],
  );
  assert.equal(third?.payload.quantity, 25);
  assert.equal(third?.payload.cash, 2_500);
  assert.equal(executor.getOldState().portfolio.longLots.length, 3);

  assert.deepEqual(
    executor.update(event(3, 100), [marketOrder("buy", "entry-3", 3, "add")]),
    [],
  );
  assert.equal(executor.getOldState().portfolio.longLots.length, 3);

  const [sell] = executor.update(
    event(4, 200),
    [marketOrder("sell", "exit", 4)],
  );
  assert.equal(sell?.payload.quantity, 62.5);
  assert.equal(sell?.payload.tradePnl, 5_000);
  assert.equal(sell?.payload.cash, 15_000);
  assert.equal(executor.getOldState().portfolio.closedTrades, 1);
});

test("explicit market orders support partial reduce-only exits", () => {
  const executor = new Executor();
  const [entry] = executor.update(event(0, 100), [
    order({
      id: "entry",
      side: "buy",
      effect: "open",
      type: "market",
      completedAtIndex: 0,
      cashFraction: 0.2,
    }),
  ]);
  assert.equal(entry?.payload.quantity, 20);
  assert.equal(entry?.payload.cash, 8_000);

  const [partial] = executor.update(event(1, 120), [
    order({
      id: "tp1",
      side: "sell",
      effect: "reduce",
      type: "market",
      completedAtIndex: 1,
      quantity: 5,
    }),
  ]);
  assert.equal(partial?.payload.quantity, 5);
  assert.equal(partial?.payload.tradePnl, 100);
  assert.equal(partial?.payload.positionQuantity, 15);
  assert.equal(partial?.payload.cash, 8_600);
  assert.equal(executor.getOldState().portfolio.closedTrades, 0);
});

test("pending limit orders survive snapshots and fill on a later candle", () => {
  const config = {
    pyramiding: {
      enabled: true,
      maxEntries: 2,
      entryCashFraction: 0.25,
    },
  } as const;
  const firstExecutor = new Executor(config);
  assert.deepEqual(
    firstExecutor.update(event(0, 100, "limit-create"), [
      order({
        id: "buy-lower",
        side: "buy",
        effect: "open",
        type: "limit",
        completedAtIndex: 0,
        price: 90,
      }),
    ]),
    [],
  );
  assert.equal(firstExecutor.getOldState().pendingOrders.length, 1);

  const restoredExecutor = new Executor(config);
  restoredExecutor.applyOldState(firstExecutor.getOldState());
  const [fill] = restoredExecutor.update(
    event(1, 92, "limit-fill", { open: 95, high: 96, low: 89 }),
    [],
  );
  assert.equal(fill?.payload.price, 90);
  assert.ok(Math.abs((fill?.payload.quantity ?? 0) - 2500 / 90) < 1e-10);
  assert.equal(restoredExecutor.getOldState().pendingOrders.length, 0);
  assert.equal(restoredExecutor.getOldState().portfolio.longLots.length, 1);
});

test("legacy executor snapshots migrate to a single restored lot", () => {
  const executor = new Executor();
  executor.applyOldState({
    version: 1,
    initialCash: 10_000,
    cash: 0,
    position: {
      quantity: 100,
      entryPrice: 100,
      stopLossPrice: null,
      entryIndex: 0,
      entryTimestamp: 0,
      signalId: "legacy-entry",
      strategy: "legacy",
      timeframe: "1m",
    },
    realizedPnl: 0,
    closedTrades: 0,
  });
  assert.equal(executor.getOldState().portfolio.longLots.length, 1);
  assert.equal(executor.getOldState().portfolio.longLots[0]?.quantity, 100);
});

test("legacy executor v2 snapshots migrate lots and pending long orders", () => {
  const executor = new Executor({
    pyramiding: { enabled: true, maxEntries: 2, entryCashFraction: 0.25 },
  });
  executor.applyOldState({
    version: 2,
    initialCash: 10_000,
    cash: 7_500,
    lots: [
      {
        id: "legacy-lot",
        quantity: 25,
        entryPrice: 100,
        stopLossPrice: null,
        entryIndex: 0,
        entryTimestamp: 0,
        signalId: "legacy-entry",
        strategy: "legacy",
        timeframe: "1m",
      },
    ],
    pendingOrders: [
      {
        id: "legacy-pending",
        signalId: "legacy-add",
        strategy: "legacy",
        side: "buy",
        effect: "add",
        type: "limit",
        timeframe: "1m",
        price: 90,
        createdIndex: 1,
        createdTimestamp: 60_000,
        cashFraction: 0.25,
      },
    ],
    realizedPnl: 0,
    closedTrades: 0,
  });

  const state = executor.getOldState();
  assert.equal(state.version, 3);
  assert.equal(state.portfolio.longLots[0]?.id, "legacy-lot");
  assert.equal(state.portfolio.longLots[0]?.reservedCollateral, 0);
  assert.equal(state.pendingOrders[0]?.positionSide, "long");
});

test("opens and covers collateralized short positions with inverse P&L", () => {
  const executor = new Executor();
  const [entry] = executor.update(event(0, 100), [
    {
      kind: "order",
      id: "short-entry",
      strategy: "test-strategy",
      positionSide: "short",
      action: "open",
      type: "market",
      timeframe: "1m",
      completedAtIndex: 0,
      notionalFraction: 0.5,
    },
  ]);

  assert.equal(entry?.payload.action, "sell");
  assert.equal(entry?.payload.positionSide, "short");
  assert.equal(entry?.payload.quantity, 50);
  assert.equal(entry?.payload.cash, 15_000);
  assert.equal(entry?.payload.availableCash, 7_500);
  assert.equal(entry?.payload.reservedCollateral, 7_500);
  assert.equal(entry?.payload.equity, 10_000);
  assert.equal(entry?.payload.positionQuantity, -50);

  const restored = new Executor();
  restored.applyOldState(executor.getOldState());
  const [cover] = restored.update(event(1, 80), [
    {
      kind: "order",
      id: "short-cover",
      strategy: "test-strategy",
      positionSide: "short",
      action: "close",
      type: "market",
      timeframe: "1m",
      completedAtIndex: 1,
    },
  ]);

  assert.equal(cover?.payload.action, "buy");
  assert.equal(cover?.payload.positionSide, "short");
  assert.equal(cover?.payload.quantity, 50);
  assert.equal(cover?.payload.cash, 11_000);
  assert.equal(cover?.payload.tradePnl, 1_000);
  assert.equal(cover?.payload.positionQuantity, null);
  assert.deepEqual(restored.getOldState().portfolio.shortLots, []);
});

test("short stop-loss triggers on the candle high and fills at a gapped open", () => {
  const executor = new Executor();
  executor.update(event(0, 100), [
    {
      kind: "order",
      id: "short-with-stop",
      strategy: "test-strategy",
      positionSide: "short",
      action: "open",
      type: "market",
      timeframe: "1m",
      completedAtIndex: 0,
      quantity: 10,
      stopLossPercent: 1,
    },
  ]);

  const [stop] = executor.update(
    event(1, 103, "short-stop-gap", { open: 103, high: 105, low: 99 }),
    [],
  );
  assert.equal(stop?.payload.action, "buy");
  assert.equal(stop?.payload.positionSide, "short");
  assert.equal(stop?.payload.reason, "stop-loss");
  assert.equal(stop?.payload.price, 103);
  assert.equal(stop?.payload.tradePnl, -30);
  assert.equal(stop?.payload.positionQuantity, null);
});

test("shorts are liquidated when maintenance margin is breached", () => {
  const executor = new Executor();
  executor.update(event(0, 100), [
    {
      kind: "order",
      id: "large-short",
      strategy: "test-strategy",
      positionSide: "short",
      action: "open",
      type: "market",
      timeframe: "1m",
      completedAtIndex: 0,
      quantity: 200,
    },
  ]);

  const [liquidation] = executor.update(
    event(1, 140, "margin-call", { open: 100, high: 140, low: 100 }),
    [],
  );
  assert.equal(liquidation?.payload.reason, "margin-liquidation");
  assert.equal(liquidation?.payload.positionSide, "short");
  assert.equal(liquidation?.payload.price, 140);
  assert.equal(liquidation?.payload.tradePnl, -8_000);
  assert.equal(liquidation?.payload.positionQuantity, null);
  assert.equal(executor.getOldState().portfolio.reservedCollateral, 0);
});
