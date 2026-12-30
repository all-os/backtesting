# Indicators catalog service

This Rust service stores validated, published Indicator Lab contracts in the
existing PostgreSQL `backtest` database, in the `indicator_lab` schema alongside
Indicator Lab's saved editor scripts. It does not replace those scripts. The
service listens on `127.0.0.1:3003` by default and asks the Indicator Lab
compiler to validate each contract before saving it.

## PostgreSQL setup

Start the repository's PostgreSQL service:

```sh
docker compose -f docker-compose.infra.yaml up -d postgres
```

The local launcher creates `.env` from `.env.example` if it does not exist.
Review its development database settings if your PostgreSQL credentials differ
from the repository defaults. Then run the launcher to provision the
least-privilege `indicators_app` role and `indicators` schema and start the
service. The role gets access to `indicator_lab.catalog`; `indicators` is kept
only for this service's SQLx migration history:

```sh
./bin/indicator-lab/indicators/local.sh
```

Start the compiler from `bin/indicator-lab/compiler`:

```sh
npm start
```

The service applies its versioned migrations on startup, moving an existing
`indicators.catalog` table into `indicator_lab` when upgrading. The separate
migration history schema prevents conflicts with the user service's SQLx
migrations. `INDICATORS_DATABASE_URL` can override the default app connection.
`INDICATORS_COMPILER_URL` configures the compiler endpoint; it defaults to
`http://127.0.0.1:4174/api/compile`.
The Lab Vite proxy target can be changed with `INDICATORS_URL`; it defaults to
`http://127.0.0.1:3003`.

## API

All catalog endpoints use JSON and are served under
`/api/indicator-lab/indicators`:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/indicator-lab/indicators/health` | Check the database connection. |
| `POST` | `/api/indicator-lab/indicators/publish-indicator` | Validate and publish `{ "name": "...", "description": "...", "contractTs": "..." }`. |
| `GET` | `/api/indicator-lab/indicators/get-indicators` | List catalog metadata without contract source. |
| `GET` | `/api/indicator-lab/indicators/get-indicator/{id}` | Return one catalog record, including `contractTs`. |

Names are trimmed and unique without regard to case. The SHA-256 hash of the
exact UTF-8 contract source is also unique. Duplicate names or source hashes
return `409 Conflict`; invalid compiler results return `422 Unprocessable
Entity`. The request body limit is 2 MB. The service does not update or delete
published entries.

## Routing

The Indicator Lab Vite server proxies `/api/indicator-lab/indicators` to this
service. The future centralized production reverse proxy should route these API
paths to the service. Keep the service bound to loopback or a private network;
do not expose it directly. Like the current Indicator Lab user service, this
initial deployment has no authentication. Keep the publishing UI and
`publish-indicator` endpoint restricted to a trusted single-user environment;
add authentication and authorization before allowing untrusted users to publish
contracts.
