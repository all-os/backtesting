# Backtesting Architecture

## Product boundary

The customer uses only the browser UI. The VPS, repository, Engine, Master, and
workspace files are internal implementation details and are not exposed as a
shell or general-purpose file browser.

Each customer runs in an isolated sandbox. The sandbox is the execution and
resource boundary for customer-authored code; it should not share a workspace,
Master database, or runtime with another customer.

## Components

```text
Browser
  ├─ Monaco editor and backtest UI
  ├─ /workspace/* ──> Engine workspace API
  └─ /master/* ─────> Master API

Engine workspace API ──> draft and immutable revision files
Master ── JetStream ──> Engine cursor consumer
Engine ── JetStream ──> Master result consumer
Runner ── private polling API ──> Master finish jobs/results
Runner ── read-only mount ──> Parquet dataset
```

### UI

`ui/src/components/Editor.vue` exposes only two logical files:

- `indicators.ts`
- `strategy.ts`

The editor loads and saves drafts through the workspace API. It does not read
the repository bundle or access the VPS filesystem. Monaco provides the
backtest SDK types; server-side validation is authoritative.
The editor selects the Aggregator timeframes. The user assigns each indicator
in `indicators.ts` by writing its `timeframe` property; validation checks that
the timeframe is one of the Aggregator timeframes selected in the editor.

`ui/src/components/BacktestChart.vue` renders OHLC data and indicator values
returned by Master. It does not run customer indicator code in the browser.
Strategy signals are shown in the execution panel. Declarative indicator
visuals for the active revision are fetched from the Engine workspace API as a
JSON manifest; they contain style options only, not executable user code.

### Workspace API

The Engine process also serves the editor API. Its default address is
`127.0.0.1:3101`; development Vite proxies `/workspace/*` there.

| Route | Purpose |
| --- | --- |
| `GET /workspace/files` | Read the two drafts and their logical names |
| `PUT /workspace/files/indicators` | Save the indicator draft |
| `PUT /workspace/files/strategy` | Save the strategy draft |
| `POST /workspace/validate` | Type-check and validate both drafts |
| `POST /workspace/apply` | Build and activate an immutable revision |
| `GET /workspace/revisions/:revision_id/visuals` | Read the active revision's declarative indicator visuals |

File IDs are allowlisted; the API does not accept arbitrary filesystem paths.
Files are limited to 256 KiB each. Runtime imports and re-exports are
disallowed, so user modules are self-contained.

### Master

Master owns the active dataset, cursor, pending cursor event, confirmed Engine
state, and snapshots. It stores one active backtest per Redis namespace, which
fits the current one-sandbox-per-customer deployment model. Configure
`REDIS_URL` and a unique `BACKTEST_REDIS_PREFIX` per sandbox; Redis persistence
must be enabled because cursor events and Engine results are acknowledged only
after their state updates complete.

Cursor events carry a `revision_id`. Engine results are accepted only when the
backtest, cursor, dataset, and revision identities agree. A new Redis namespace
starts with the `builtin` revision; existing SQLite files are not imported.

Master also persists indicator points and strategy signals by `backtest_id`.
The UI reads them through:

- `GET /master/indicator-values`
- `GET /master/strategy-signals`
- `GET /master/ws` (read-only WebSocket): sends the current confirmed state,
  then pushes each confirmed cursor update and terminal rollback. The UI sends
  no application messages over this connection.

Snapshots remain keyed by `(backtest_id, cursor_index)`. Engine snapshots use
schema version 2 and carry an `engine_semantics_version`; bump that version
whenever calculation behavior changes. Engine and Master reject incompatible
snapshots/results rather than restoring state from another implementation.
There is no cross-version migration: after the bounded cursor-operation failure,
the backtest must be started again with the active Engine version.

### Engine

The Engine consumer restores snapshots and processes each cursor operation in
the order:

```text
Aggregator (one Timeframe per duration) → Timeframe-scoped Indicators → Strategy → Executor
```

Built-in EMA calculations and chart definitions remain in the catalog but are
disabled by default; a fresh run shows only OHLC. A user revision adds only the
indicators it declares and replaces the built-in strategy. The Engine
dynamically loads the immutable artifact identified by the cursor event;
editing a draft does not change the active Engine runtime.

Engine results include the new state, indicator values, strategy signals, and
execution intents. Master atomically persists the state and visual outputs.
If user code throws or produces invalid state, Engine publishes a failure
result. Master retries it a bounded number of times, then rolls the cursor back
to the last confirmed state and reports the error.

### Finish Runner

The separate Bun Runner performs full-dataset completion without advancing the
interactive playback queue. The UI starts and cancels jobs through Master;
Master persists the job identity/status with its active state and exposes
progress through the existing read-only WebSocket. The Runner polls a private,
separate Master API listener, reads the active symbol's Parquet file directly,
checks its SHA-256 and row count, and loads the same immutable user revision as
Engine.

Runner imports Engine's aggregator, indicators, strategy runtime, executor and
event pipeline. It processes source candles in order in bounded batches. Master
validates each batch's backtest/revision/dataset identity and contiguous cursor
range, then atomically persists the outputs, engine snapshot and cursor. A
cancel or failure leaves the cursor at the last committed batch; after a process
restart, the job resumes from that snapshot. Interactive cursor navigation and
playback are rejected while a Finish job is active.

After Finish completes, the UI browses the already-persisted candle and output
history locally. This keeps the Engine at its final computed state and avoids
replaying historical candles merely to move the display cursor. The recovery
snapshot also exposes terminal Finish progress so this browsing mode survives a
page reload.

The dataset mount is read-only and `BACKTEST_DATASET_DIR` must resolve to the
same data for Master and Runner. Runner also needs the same isolated,
persistent `BACKTEST_WORKSPACE_DIR` as Engine and a private
Master serves Runner jobs on a separate private listener (default
`127.0.0.1:3001`), not on the browser-facing API. If Runner is in another
container, bind this listener only to the sandbox's private network and do not
publish it through the reverse proxy. Candle processing within one run remains
ordered because custom indicators, strategies and execution state can depend on
earlier candles; independent backtests are the safe unit of parallelism.

## User module contracts

The editor exposes TypeScript global types for these exports.

### Indicators

`indicators.ts` exports:

```ts
export function createIndicators(): BacktestIndicatorCalculator[] {
  return [
    {
      name: "close-copy",
      timeframe: "2m",
      visual: {
        kind: "line",
        color: "#f59e0b",
        lineWidth: 2,
        layer: "foreground",
      },
      update(bar, previousState) {
        return { value: bar.close, state: previousState };
      },
    },
  ];
}
```

Each calculator belongs to exactly one selected Aggregator timeframe (such as
`2m`). It receives only bars from that timeframe and its prior state, and
returns a finite number or `null` plus the next state. A timeframe can have
multiple calculators. Indicator names must be unique within each timeframe and
cannot conflict with built-ins. A revision can define at most 24 custom
indicators. The optional `visual` field is JSON-serializable metadata. It
supports `kind` (`line`, `step`, or `dots`), `color`, `priceTagColor`,
`lineWidth` (0.5–8), and `layer` (`background` or `foreground`). The UI renders
these styles over the values persisted by Master; it never invokes user
rendering code.

### Strategy

`strategy.ts` exports one `createStrategy()`, returning an object with:

- `update(values, context)`: returns explicit order intents. The context includes
  the current index, symbol and candle, a portfolio snapshot, and fills processed
  before the strategy update. The context argument is optional for compatibility
  with strategies that only accept indicator values.
- `getOldState()`: returns snapshot state.
- `applyOldState(state)`: restores snapshot state, including `null` on reset.

The single strategy receives the combined indicator updates from all
timeframes, so it can implement multi-timeframe logic. State must be
JSON-serializable. New `BacktestOrderIntent` values use `positionSide`
(`long`/`short`), `action` (`open`, `add`, `reduce`, `close`), and `type`
(`market`, `limit`, `stop`). Legacy `side`/`effect` intents remain supported as
long-only. Market orders fill at the current close, while limit and stop orders
become active on the next candle. Long and short positions cannot be held at the
same time. Exits are reduce-only.

Short sale proceeds and initial margin are restricted as collateral. The
portfolio snapshot reports cash, available cash, reserved collateral, equity,
exposure and realized/unrealized PnL. Short positions are liquidated when
equity breaches maintenance margin. Fees, slippage and borrow costs are not
modeled. `execution.pyramiding` is disabled by default; when enabled,
`maxEntries` limits open lots plus pending entry orders per direction.
`entryCashFraction` allocates initial cash to long entries, while
`entryNotionalFraction` controls short notional. The executor snapshots both
position sides, collateral, pending orders, balances and pending strategy fills
so cursor restore and replay preserve the same execution state.

## Revision and apply lifecycle

1. The user edits a draft in Monaco.
2. Save writes only the selected logical file to the sandbox workspace.
3. Validate performs a syntax check, TypeScript check, and required-export
   check. Apply repeats validation on the server.
4. The workspace API hashes the exact indicator and strategy source bytes to
   produce a lowercase SHA-256 `revision_id`.
5. It writes source and compiled `.mjs` artifacts under
   `BACKTEST_WORKSPACE_DIR/revisions/<revision_id>`.
6. It asks Master to create a backtest for the current symbol with that
   revision. Master creates a new `backtest_id`, resets the cursor to
   before-first, and publishes a durable reset event.
7. Engine loads the matching revision, emits its initial state, and Master
   confirms it. The UI refreshes to the new run.
8. As the user advances, Master stores indicator points and signals; the UI
   plots the values and displays signals.

Changing algorithm code or parameters therefore never continues from a
snapshot produced by different code. The current workflow always resets to the
beginning of the dataset; it does not replay the new revision to the previous
cursor.

## Sandbox and deployment requirements

- Keep `WORKSPACE_PORT` private. If the reverse proxy is in another container,
  bind the API only on the private sandbox network using `WORKSPACE_HOST`.
- Proxy same-origin `/workspace/*` requests to Engine and `/master/*` requests
  to Master, preserving the WebSocket upgrade for `/master/ws`. Do not expose
  the Engine control port directly to the Internet.
- Give each sandbox its own persistent `BACKTEST_WORKSPACE_DIR`. Engine needs
  the revision artifacts after a restart to restore an active custom run.
- Apply CPU and memory limits at the sandbox boundary. Customer code executes
  in the Engine runtime and can otherwise stall or exhaust that sandbox.
- Do not mount another tenant's workspace, Redis namespace, credentials, or Docker
  control socket into the sandbox.

## Current visualization limits

Custom indicators may select line, step, dot, bar, or area renderers, including
an area fill to a baseline or between two indicator series in the same
timeframe and pane.
Color, negative-bar color, baseline, fill opacity, layer, and price-tag color
are declarative options. Indicators may use the price pane or a grouped
secondary pane. Arbitrary user-defined render callbacks are not implemented;
user code is not executed in the browser.

Master persists outputs produced during normal cursor advancement. The current
replay operation rebuilds Engine state but discards historical output batches;
legacy runs reconstructed only through replay may therefore not have complete
historical indicator plots.
