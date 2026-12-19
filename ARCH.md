# Backtesting Architecture

## Services

| Component | Responsibility |
| --- | --- |
| `bin/ui` | Vue/Vite browser app: backtest controls, Monaco editor, charts and reports. Uses HTTP for commands and a read-only WebSocket for confirmed Master updates. |
| `bin/master` | Rust/Axum coordinator and source of truth for the active backtest, cursor, jobs, snapshots and computed outputs. Persists state in Redis and reads market data from Parquet. |
| `bin/engine` | Bun worker for interactive cursor events; also serves the private workspace API. Runs aggregation, indicators, strategy and execution in sequence. |
| `bin/runner` | Bun workers for Finish and cursor replay. They poll Master’s private API, read Parquet directly and use Engine’s processing pipeline. |
| NATS JetStream | Durable transport of cursor events from Master to Engine and results back to Master. |
| Redis | Durable, namespaced state store. The current deployment supports one active backtest per Redis namespace. |
| Parquet datasets | Market candles, mounted read-only and identified by symbol, row count and SHA-256. |

```text
Browser ── HTTP / WebSocket ──> Master ── JetStream ──> Engine
   └────── /workspace/* ─────────────────────────────> Engine
                                  Engine ── JetStream ──> Master
Runner workers <── private polling API ──> Master
Runner workers ── read-only ──> Parquet dataset
```

## Processing and state

For interactive playback, Master records an idempotent cursor operation in a Redis outbox and publishes it to JetStream. Engine processes candles in order through:

```text
Aggregator → Indicators → Executor fills → Strategy → Executor orders
```

Engine returns the new snapshot and outputs. Master validates the backtest, cursor, dataset and revision identities, then atomically persists the confirmed state and outputs. The UI displays only confirmed data. Snapshots restore Engine state when moving the cursor or recovering after a restart; incompatible schema or Engine semantics are rejected.

Finish processes from the current cursor to the end of the dataset. Cursor Replay recalculates to a requested index. These are separate polling worker modes; Master commits their results in bounded batches, so cancellation or restart resumes from the last committed state. The Runner API listens separately from the browser-facing Master API.

## Workspace and user code

The editor exposes `indicators.ts`, `strategy.ts` and Aggregator timeframe settings. Engine’s workspace API saves drafts, checks syntax and TypeScript types, and applies validated code as an immutable revision. The SHA-256 revision identity includes both source files and timeframe configuration. Indicators produce values and optional markers; a strategy produces order intents. Master persists outputs from Engine and Runner for the UI, which renders declarative visual metadata without running user rendering code.

Apply smoke-tests the revision in a network-disabled, read-only gVisor container. **This is validation isolation only:** interactive Engine and Runner load the revision modules directly into their own processes. They are the runtime boundary for user code and must be deployed in isolated, resource-limited per-tenant environments; do not share them across tenants.

## Deployment boundaries

- Give each tenant its own persistent Redis prefix, workspace and dataset access. Keep Redis persistence enabled; Engine and Runner need the same workspace revisions and dataset contents.
- Keep the workspace API and Master’s Runner listener private. Proxy only `/workspace/*` to Engine and browser-facing `/master/*` to Master; preserve the WebSocket upgrade for `/master/ws`.
- Mount datasets read-only and apply CPU and memory limits to Engine and Runner, where user code executes.
- The UI uses `bin/open-charts` and shared indicator definitions; user indicator and strategy execution and backtest state remain server-side.
