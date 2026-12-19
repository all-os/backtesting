# Local backtesting agent

The Rust service listens on loopback only (`127.0.0.1:3200` by default). Its
HTTP/JSON contract is in `contracts/ui/v1/openapi.json`. The Vite development
proxy forwards `/agent/*` and injects `AGENT_SESSION_TOKEN`; the token must be
the same for the UI and agent processes and must not be put in browser code.

## Start the agent

From the repository root, run:

```sh
./bin/agent/run.sh
```

The launcher creates `bin/agent/config.toml` from the example when needed,
generates a temporary session token, and starts only the Rust agent. To connect
the UI separately, pass the printed token to Vite as `AGENT_SESSION_TOKEN`.
To enable actual remote generation, export `OPENROUTER_API_KEY` before starting;
the launcher never prompts for it. The UI still requires explicit consent
before sending a request to OpenRouter.

## Manual startup

```sh
cp bin/agent/config.example.toml bin/agent/config.toml
export AGENT_CONFIG="$PWD/bin/agent/config.toml"
export AGENT_SESSION_TOKEN="$(openssl rand -hex 32)"
printf 'Copy this ephemeral token into the Vite terminal: %s\n' "$AGENT_SESSION_TOKEN"
export OPENROUTER_API_KEY="..." # only needed for development generation
cargo run --manifest-path bin/agent/Cargo.toml
```

In another terminal, paste the token printed by the first terminal:

```sh
cd bin/ui
export AGENT_SESSION_TOKEN='paste-the-token-from-the-agent-terminal'
npm run dev -- --host 127.0.0.1
```

Open `http://localhost:5173`. The configured `allowed_ui_origin` must exactly
match the UI origin. Keep the token in the launcher environment; do not put it
in TOML, source files, browser storage, or persistent logs. `OPENROUTER_API_KEY` is read
only by the development profile, and only after workspace consent for both the
user message and source code has been granted. The source-code category includes
the current `indicators.ts` and relevant excerpts retrieved from local engine and
TA-Lib references; market data and backtest results are not attached. The UI
presents the provider and data categories before the request. Consent can be remembered per local
workspace/provider/model or revoked. A one-time choice is held only in agent
memory and consumed by one generation request; a remembered choice is stored
locally. A model change invalidates older consent and requires a new prompt.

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
- The service can propose indicator changes, route recognized playback controls
  to Master, persist explicit proposal approvals, and index prioritized local
  engine TypeScript, TA-Lib C/header/API/license references, Markdown, and JSON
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
same-origin proxy, and the full multilingual playback-intent classifier remain
outside this initial integration. The agent refuses unsupported production
generation rather than silently falling back to OpenRouter.

## Checks

```sh
cargo test --manifest-path bin/agent/Cargo.toml
cd bin/ui && npm run build
```

`bin/agent/test.py` remains a manual OpenRouter connectivity reference for
developer testing with synthetic/non-sensitive prompts. It is not launched by
the Rust agent.
