<script setup lang="ts">
import type { TableColumn } from "@nuxt/ui";
import { computed } from "vue";
import type {
  ExecutionIntent,
  MasterView,
  EngineState,
} from "@/services/master";

interface ConfirmedBacktestReport {
  status: MasterView;
  engineState: EngineState;
  executionIntents: ExecutionIntent[];
}

interface TradeRow {
  id: string;
  entryTimestamp: number;
  entryIndex: number;
  entryPrice: number;
  quantity: number;
  exitTimestamp: number | null;
  exitIndex: number | null;
  exitPrice: number | null;
  pnl: number | null;
  pnlPercent: number | null;
  open: boolean;
}

const props = defineProps<{
  report: ConfirmedBacktestReport;
}>();

const formatter = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const quantityFormatter = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 6,
});
const currentPrice = computed(
  () => props.report.status.candle?.close ?? null,
);
const executor = computed(() => props.report.engineState.executor);
const equity = computed(() => {
  const position = executor.value.position;
  return (
    executor.value.cash +
    (position && currentPrice.value !== null
      ? position.quantity * currentPrice.value
      : 0)
  );
});
const totalPnl = computed(() => equity.value - executor.value.initialCash);
const unrealizedPnl = computed(() => {
  const position = executor.value.position;
  if (!position || currentPrice.value === null) return 0;
  return (currentPrice.value - position.entryPrice) * position.quantity;
});

const trades = computed<TradeRow[]>(() => {
  let openTrade: TradeRow | null = null;
  const completed: TradeRow[] = [];
  const orderedIntents = props.report.executionIntents;

  for (const intent of orderedIntents) {
    const fill = intent.payload;
    if (fill.action === "buy") {
      if (openTrade !== null) continue;
      openTrade = {
        id: intent.eventId,
        entryTimestamp: fill.timestamp,
        entryIndex: fill.index,
        entryPrice: fill.price,
        quantity: fill.quantity,
        exitTimestamp: null,
        exitIndex: null,
        exitPrice: null,
        pnl: null,
        pnlPercent: null,
        open: true,
      };
      continue;
    }

    if (openTrade === null) continue;
    const pnl = fill.tradePnl ?? (fill.price - openTrade.entryPrice) * openTrade.quantity;
    const pnlPercent =
      openTrade.entryPrice * openTrade.quantity === 0
        ? null
        : (pnl / (openTrade.entryPrice * openTrade.quantity)) * 100;
    completed.push({
      ...openTrade,
      exitTimestamp: fill.timestamp,
      exitIndex: fill.index,
      exitPrice: fill.price,
      pnl,
      pnlPercent,
      open: false,
    });
    openTrade = null;
  }

  if (openTrade !== null) {
    const pnl =
      currentPrice.value === null
        ? null
        : (currentPrice.value - openTrade.entryPrice) * openTrade.quantity;
    completed.push({
      ...openTrade,
      pnl,
      pnlPercent:
        pnl === null || openTrade.entryPrice * openTrade.quantity === 0
          ? null
          : (pnl / (openTrade.entryPrice * openTrade.quantity)) * 100,
    });
  }
  return completed.reverse();
});

const closedTrades = computed(() => trades.value.filter((trade) => !trade.open));
const winRate = computed(() => {
  if (closedTrades.value.length === 0) return 0;
  const winners = closedTrades.value.filter(
    (trade) => (trade.pnl ?? 0) > 0,
  ).length;
  return (winners / closedTrades.value.length) * 100;
});

const columns: TableColumn<TradeRow>[] = [
  {
    accessorKey: "entryTimestamp",
    header: "Entry",
    cell: ({ row }) => formatDate(row.original.entryTimestamp),
  },
  {
    accessorKey: "entryPrice",
    header: "Entry price",
    cell: ({ row }) => `${formatNumber(row.original.entryPrice)} USDT`,
  },
  {
    accessorKey: "exitTimestamp",
    header: "Exit",
    cell: ({ row }) =>
      row.original.open
        ? "Open"
        : formatDate(row.original.exitTimestamp!),
  },
  {
    accessorKey: "exitPrice",
    header: "Exit price",
    cell: ({ row }) =>
      row.original.exitPrice === null
        ? "—"
        : `${formatNumber(row.original.exitPrice)} USDT`,
  },
  {
    accessorKey: "quantity",
    header: "Quantity",
    cell: ({ row }) => quantityFormatter.format(row.original.quantity),
  },
  {
    accessorKey: "pnl",
    header: "P&L",
    cell: ({ row }) =>
      row.original.pnl === null
        ? "—"
        : `${row.original.pnl >= 0 ? "+" : ""}${formatNumber(row.original.pnl)} USDT`,
    meta: {
      class: {
        td: "text-right font-medium",
        th: "text-right",
      },
    },
  },
  {
    accessorKey: "pnlPercent",
    header: "Retorno",
    cell: ({ row }) =>
      row.original.pnlPercent === null
        ? "—"
        : `${row.original.pnlPercent >= 0 ? "+" : ""}${formatNumber(row.original.pnlPercent)}%`,
    meta: {
      class: {
        td: "text-right font-medium",
        th: "text-right",
      },
    },
  },
];

function formatNumber(value: number): string {
  return formatter.format(value);
}

function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(timestamp));
}
</script>

<template>
  <div class="backtest-report">
    <div class="report-context">
      <span>{{ report.status.symbol ?? "—" }}</span>
      <span>
        Confirmed state · candle
        {{
          report.status.index === null
            ? "0"
            : (report.status.index + 1).toLocaleString("en-US")
        }}
        / {{ report.status.size.toLocaleString("en-US") }}
      </span>
      <span v-if="report.status.candle">
        {{ formatDate(report.status.candle.timestamp) }}
      </span>
    </div>

    <div class="report-metrics">
      <UCard variant="subtle">
        <p>Equity final</p>
        <strong>{{ formatNumber(equity) }} USDT</strong>
      </UCard>
      <UCard variant="subtle">
        <p>P&L total</p>
        <strong
          :class="totalPnl >= 0 ? 'report-positive' : 'report-negative'"
        >
          {{ totalPnl >= 0 ? "+" : "" }}{{ formatNumber(totalPnl) }} USDT
        </strong>
      </UCard>
      <UCard variant="subtle">
        <p>P&L realizado</p>
        <strong
          :class="
            executor.realizedPnl >= 0 ? 'report-positive' : 'report-negative'
          "
        >
          {{ executor.realizedPnl >= 0 ? "+" : ""
          }}{{ formatNumber(executor.realizedPnl) }} USDT
        </strong>
      </UCard>
      <UCard variant="subtle">
        <p>Closed trades</p>
        <strong>{{ executor.closedTrades.toLocaleString("en-US") }}</strong>
      </UCard>
      <UCard variant="subtle">
        <p>Tasa de acierto</p>
        <strong>{{ formatNumber(winRate) }}%</strong>
      </UCard>
      <UCard variant="subtle">
        <p>P&L no realizado</p>
        <strong
          :class="
            unrealizedPnl >= 0 ? 'report-positive' : 'report-negative'
          "
        >
          {{ unrealizedPnl >= 0 ? "+" : ""
          }}{{ formatNumber(unrealizedPnl) }} USDT
        </strong>
      </UCard>
    </div>

    <div v-if="executor.position" class="report-position">
      <span>
        Open position · {{ quantityFormatter.format(executor.position.quantity) }}
        {{ report.status.symbol }}
      </span>
      <span>Entry: {{ formatNumber(executor.position.entryPrice) }} USDT</span>
      <span v-if="executor.position.stopLossPrice !== null">
        Stop-loss: {{ formatNumber(executor.position.stopLossPrice) }} USDT
      </span>
      <span v-if="currentPrice !== null">
        Confirmed price: {{ formatNumber(currentPrice) }} USDT
      </span>
    </div>

    <section class="report-trades" aria-labelledby="report-trades-heading">
      <div class="report-section-heading">
        <h3 id="report-trades-heading">Trades</h3>
        <span>{{ trades.length.toLocaleString("en-US") }} rows</span>
      </div>
      <UTable
        :data="trades"
        :columns="columns"
        sticky
        class="max-h-[min(42vh,28rem)]"
        :empty-state="{ icon: 'i-lucide-chart-no-axes-combined', label: 'No trades executed yet.' }"
      />
    </section>

    <p class="report-disclaimer">
      Report calculated from fills confirmed by Master. The current simulator
      does not include fees or slippage.
    </p>
  </div>
</template>

<style scoped>
.backtest-report {
  display: grid;
  gap: 1rem;
}

.report-context,
.report-position,
.report-section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  color: var(--color-muted);
  font-size: var(--text-small);
}

.report-context {
  flex-wrap: wrap;
}

.report-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 0.6rem;
}

.report-metrics p {
  margin: 0 0 0.45rem;
  color: var(--color-muted);
  font-size: var(--text-small);
}

.report-metrics strong {
  font-size: var(--text-body);
  line-height: var(--text-body--line-height);
  font-variant-numeric: tabular-nums;
}

.report-positive {
  color: var(--color-up);
}

.report-negative {
  color: var(--color-down);
}

.report-position {
  flex-wrap: wrap;
  justify-content: flex-start;
  padding: 0.75rem;
  border: 1px solid var(--color-border);
  border-radius: 0.5rem;
  color: var(--color-text);
}

.report-trades {
  min-width: 0;
}

.report-section-heading {
  margin-bottom: 0.5rem;
}

.report-section-heading h3 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-title);
  font-weight: var(--text-title--font-weight);
  letter-spacing: var(--text-title--letter-spacing);
  line-height: var(--text-title--line-height);
}

.report-disclaimer {
  margin: 0;
  color: var(--color-muted);
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.report-trades :deep(table) {
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}
</style>
