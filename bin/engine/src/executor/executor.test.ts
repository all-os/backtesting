import assert from "node:assert/strict";
import test from "node:test";

import type { CursorEvent } from "../events/cursor-event.js";
import { Executor } from "./executor.js";
import type { StrategySignal } from "../strategy/strategy.js";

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

function signal(
  action: "buy" | "sell",
  id: string,
  completedAtIndex: number,
): StrategySignal {
  return {
    id,
    strategy: "test-strategy",
    action,
    timeframe: "1m",
    completedAtIndex,
    fastValue: 2,
    slowValue: 1,
  };
}

test("buys with available cash and closes the position on sell", () => {
  const executor = new Executor();

  const [buy] = executor.update(event(0, 100), [signal("buy", "buy-0", 0)]);
  assert.equal(buy?.payload.quantity, 100);
  assert.equal(buy?.payload.cash, 0);
  assert.equal(buy?.payload.equity, 10_000);
  assert.equal(buy?.payload.positionQuantity, 100);

  // A second buy does not pyramid or spend more than the starting balance.
  assert.deepEqual(executor.update(event(1, 105), [signal("buy", "buy-1", 1)]), []);

  const [sell] = executor.update(event(2, 110), [signal("sell", "sell-2", 2)]);
  assert.equal(sell?.payload.quantity, 100);
  assert.equal(sell?.payload.cash, 11_000);
  assert.equal(sell?.payload.tradePnl, 1_000);
  assert.equal(sell?.payload.realizedPnl, 1_000);
  assert.equal(sell?.payload.positionQuantity, null);
  assert.deepEqual(executor.getOldState(), {
    version: 1,
    initialCash: 10_000,
    cash: 11_000,
    position: null,
    realizedPnl: 1_000,
    closedTrades: 1,
  });
});

test("restores an open position and closes it deterministically", () => {
  const firstExecutor = new Executor();
  firstExecutor.update(event(0, 100), [signal("buy", "buy-0", 0)]);

  const restoredExecutor = new Executor();
  restoredExecutor.applyOldState(firstExecutor.getOldState());
  const [sell] = restoredExecutor.update(
    event(1, 90),
    [signal("sell", "sell-1", 1)],
  );

  assert.equal(sell?.payload.cash, 9_000);
  assert.equal(sell?.payload.tradePnl, -1_000);
  assert.equal(sell?.payload.realizedPnl, -1_000);
});

test("restores and triggers a 1% stop-loss at the stop price when the close recovers", () => {
  const firstExecutor = new Executor();
  firstExecutor.update(event(0, 100), [
    { ...signal("buy", "buy-with-stop", 0), stopLossPercent: -1 },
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
    { ...signal("buy", "buy-with-stop", 0), stopLossPercent: -1 },
  ]);

  const [stopLoss] = executor.update(
    event(1, 95, "gap-stop-loss-event", { open: 97, low: 94 }),
    [],
  );

  assert.equal(stopLoss?.payload.price, 97);
  assert.equal(stopLoss?.payload.tradePnl, -300);
});

test("ignores sells while flat and accepts the legacy empty executor snapshot", () => {
  const executor = new Executor();
  executor.applyOldState({ version: 1 } as never);

  assert.deepEqual(executor.update(event(0, 100), [signal("sell", "sell-0", 0)]), []);
  assert.equal(executor.getOldState().cash, 10_000);
});

test("rejects a signal when the candle close cannot be used as a fill price", () => {
  const executor = new Executor();
  assert.throws(
    () => executor.update(event(0, 0), [signal("buy", "buy-0", 0)]),
    /invalid candle close/,
  );
});
