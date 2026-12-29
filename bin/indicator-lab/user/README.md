# Indicator Lab user service

This Rust service stores named editor scripts and structured AI-agent chats in
PostgreSQL. It does not generate agent responses or compile scripts. The agent
API remains on port `3001`, the compiler remains on port `4174`, and this
service listens on `127.0.0.1:3002` by default.

## PostgreSQL setup

Start the existing PostgreSQL service from the repository root:

```sh
docker compose -f docker-compose.infra.yaml up -d postgres
```

Copy `.env.example` to `.env` in this directory. The checked-in example uses
the local development PostgreSQL credentials from `docker-compose.infra.yaml`;
change them if your local PostgreSQL setup differs. The service loads this file
automatically, and `.env` is ignored by Git.

```sh
cp -n bin/indicator-lab/user/.env.example bin/indicator-lab/user/.env
cargo run --manifest-path bin/indicator-lab/user/Cargo.toml -- bootstrap
```

Bootstrap uses `INDICATOR_LAB_ADMIN_DATABASE_URL` to provision the
least-privilege `indicator_lab_app` role and the `indicator_lab` schema inside the
existing `backtest` database. The application role receives access to that
schema, but not permission to create databases. Bootstrap retries PostgreSQL
connections for up to 60 seconds and supports an already-initialized data
volume. `INDICATOR_LAB_DATABASE_PASSWORD` sets the application role's password.

```sh
cargo run --manifest-path bin/indicator-lab/user/Cargo.toml -- serve
```

When `DATABASE_URL` is omitted, the service connects locally to the `backtest`
database as `indicator_lab_app`, using the password from
`INDICATOR_LAB_DATABASE_PASSWORD`. Indicator Lab tables are kept in the separate
`indicator_lab` schema. Set `DATABASE_URL` in `.env` to override the complete
connection string. The service applies its versioned SQL migrations before
opening its HTTP listener. Do not use the development credentials in
production; provide production secrets through the deployment environment.

If you previously ran Indicator Lab against its own `indicator_lab` database,
that database is left untouched; bootstrap does not move or delete its data.

The service can be configured with:

- `INDICATOR_USER_HOST` — bind address; defaults to `127.0.0.1`.
- `INDICATOR_USER_PORT` — HTTP port; defaults to `3002`.
- `INDICATOR_LAB_DATABASE_HOST` — default PostgreSQL host; defaults to
  `127.0.0.1` when `DATABASE_URL` is unset.
- `INDICATOR_LAB_DATABASE_PORT` — default PostgreSQL port; defaults to `5432`
  when `DATABASE_URL` is unset.
- `INDICATOR_USER_URL` — optional Vite proxy target; defaults to
  `http://127.0.0.1:3002`.

## Development UI

Vite proxies `/api/user/*` to this service. Publishing a compiled contract also
requires the catalog service in
[`bin/indicator-lab/indicators`](../indicators/README.md);
Vite proxies `/api/indicators` and `/api/indicators/{id}` to that service. Start
both services alongside PostgreSQL, the existing agent API, the compiler, and
the UI. The UI starts with an empty script/chat list on a fresh database and
does not import old editor source or chats from browser storage. Prompt input
history remains local to the browser.

## API

All endpoints are under `/api/user` and exchange JSON:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Check the service and database connection. |
| `GET` | `/scripts` | List script metadata, newest update first. |
| `POST` | `/scripts` | Create `{ "name": "...", "source": "..." }`. |
| `GET` | `/scripts/{id}` | Load one script and its current revision. |
| `PUT` | `/scripts/{id}` | Rename and/or update source with `expectedRevision`. |
| `DELETE` | `/scripts/{id}` | Delete a script. |
| `GET` | `/chats?offset=0&limit=30` | List chat metadata with pagination. |
| `POST` | `/chats` | Create an empty chat. |
| `GET` | `/chats/{id}` | Load a chat with structured message parts. |
| `PUT` | `/chats/{id}` | Update title and messages with `expectedRevision`. |
| `DELETE` | `/chats/{id}` | Delete a chat. |

IDs are UUIDs. Script names are trimmed and unique without regard to case.
Revision mismatches and duplicate names return `409 Conflict`; invalid input
returns `400`, missing records return `404`, and oversized requests return
`413`. Script source is limited to 300,000 characters; JSON request bodies are
limited to 5 MB. Chat content and structured parts are validated before
persistence. Generic session view blocks are stored as JSON values so new
agent-provided block kinds do not require a user-service model change. Their
containing session updates use the agent API's versioned protocol.
Activity parts may also carry a run ID and event cursor so the UI can reconnect
to a run owned by the agent API.

## Production routing

Keep the Rust service bound to loopback or a private network. Configure the
same-origin production reverse proxy to send `/api/user/*` to port `3002` before
the general `/api/` compiler route. An Nginx location fragment is provided in
[`deploy/nginx-user-api.conf`](deploy/nginx-user-api.conf). Keep `/api/agent/*`
pointed at the agent API and `/api/compile` pointed at the compiler.

This initial deployment is single-user and does not add authentication. Do not
expose the user service directly to an untrusted network; add authentication and
per-owner record scoping before supporting multiple users.
