# Local backtesting agent

The Rust service listens on loopback only (`127.0.0.1:3200` by default). Its
HTTP/JSON contract is in `contracts/ui/v1/openapi.json`. The Vite development
proxy forwards `/agent/*` and injects the agent's session token from its private
runtime file; it must not be put in browser code.

## Start the agent

From the repository root, run:

```sh
./bin/agent/run.sh
```

The launcher creates `bin/agent/config.toml` from the example when needed,
generates a temporary session token, and starts only the Rust agent. It keeps
the token in a private runtime directory while running; Vite's `/agent` proxy
reads it automatically when forwarding requests, so no manual token copying is
needed. Start the UI separately as usual.
To enable actual remote generation, export `OPENROUTER_API_KEY` before starting;
the launcher never prompts for it. The UI still requires explicit consent
before sending a request to OpenRouter.

Open `http://localhost:5173`. The configured `allowed_ui_origin` must exactly
match the UI origin. The runtime token is private to the local user and removed
when the agent exits; do not put it in TOML, source files, browser storage, or
persistent logs. `OPENROUTER_API_KEY` is read only by the development profile
after consent for the categories being sent. Indicator generation requires
consent for both the user message and source code; the source-code category
includes the current `indicators.ts` and relevant local engine/TA-Lib
references. Playback intent fallback sends only the user message and requires
consent for that category. Neither flow sends market data or backtest results.
The UI presents the provider and data categories before the request. Consent can
be remembered per local workspace/provider/model or revoked. A one-time choice
is held only in agent memory and consumed by one request; a remembered choice is
stored locally. A model change invalidates older consent and requires a new
prompt.

The service creates its SQLite database at `bin/agent/data/agent.sqlite3` by
default. Set `AGENT_DATABASE` to use another local path. Database files are
created with mode `0600`; migration backups use SQLite's backup API and are
removed after a successful migration. Never put the database in a shared or
web-served directory.

## Memory limits

The agent reports whether its current cgroups v2 `memory.max` and `memory.high`
are within the configured budget. A warning means the 500 MB hard limit is **not
applied**. For a guaranteed Linux deployment, launch the process in a dedicated
delegated cgroup/systemd scope with `MemoryMax=500000000` and
`MemoryHigh=400000000`, and confirm the startup report. Do not treat the
warning-only mode as meeting the memory acceptance criterion.

## Profiles and current scope

- `development` uses the configured OpenRouter endpoint/model; there is no
  automatic provider or model fallback.
- `production_mock` performs no network calls and does not provide real
  generation. Its versioned fixtures are used by local contract tests only.
- The service can propose indicator changes, interpret playback controls locally
  (including bounded typo correction and batch percentages), use a consent-gated
  message-only model classifier for unclear playback-like requests, route valid
  controls to Master, answer backtest-status questions through a local read-only
  Master query (without sending status, market data, or results to a provider),
  persist explicit proposal approvals, and index prioritized local engine
  TypeScript, TA-Lib C/header/API/license references, Markdown, and JSON
  knowledge sources in SQLite/FTS5.
- The UI applies an approved proposal atomically to Monaco after rechecking the
  workspace revision, file hash, Monaco model version, ranges, and expected
  text. Applying to the editor does not save or activate it. The user must
  separately save/validate and explicitly activate code.
- The agent never writes workspace files and does not execute generated code.
  Engine validation remains the source of truth; static validation does not
  demonstrate runtime correctness.

The enterprise provider contract is not available, so no production AI adapter
is enabled. Point edits to `strategy.ts`, isolated code validation, a production
same-origin proxy, and a general-purpose multilingual playback classifier remain
outside this initial integration. For an unclear playback-like request, the UI
must obtain explicit message-only consent before model classification; if the
provider is unavailable or confidence is low, the agent asks for clarification.
It never silently sends a playback request to the indicator generator.

## Checks

```sh
cargo test --manifest-path bin/agent/Cargo.toml
cd bin/ui && npm run build
```

`bin/agent/test.py` remains a manual OpenRouter connectivity reference for
developer testing with synthetic/non-sensitive prompts. It is not launched by
the Rust agent.
