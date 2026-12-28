# Indicator Lab persistence design

## Goal

Add a Rust `user` service to Indicator Lab that stores named editor scripts and
AI-agent chat history in PostgreSQL. The browser should be able to reload scripts
and previous chats from the server instead of treating `localStorage` as the
source of truth.

The proposed service directory is `bin/indicator-lab/user`, with a Cargo package
named `indicator-user-service`.

## Current state

- The root `docker-compose.infra.yaml` runs PostgreSQL 17, Redis, and NATS. It
  does **not** run PostgREST. The existing PostgreSQL service can be used without
  adding PostgREST.
- `ui/src/components/EditorWorkspace.vue` currently stores one editor source in
  `localStorage` under `indicator-agent:editor-source:v1`.
- `ui/src/components/AgentChat.vue` stores chat sessions and prompt history in
  `localStorage`. Chat messages contain structured parts, including generated
  indicator source and workflow progress.
- The Rust agent API currently streams chat generation on port `3001`.
  Compilation is handled separately by the compiler service on port `4174`.
- `ui/src/App.vue` currently renders `EditorWorkspace`; verify whether
  `AgentChat.vue` is mounted as part of the intended UI integration.

## Decisions and boundaries

1. The new `user` service owns persistence and CRUD for scripts and chats. It
   does not generate AI responses or compile scripts.
2. The existing agent API continues to own chat generation and streaming. The
   UI saves the structured conversation to the `user` service.
3. Use the existing PostgreSQL server and a database named `indicator_lab`, with
   an `indicator_lab` schema and dedicated application credentials. Do not
   expose database credentials to the browser.
4. The initial deployment is treated as a single-user Indicator Lab instance.
   Before supporting multiple authenticated users, add authentication and scope
   every record by `owner_id`.
5. Do not import or recover any existing editor source or chats from
   `localStorage`. A fresh database starts with an empty script and chat list.
   Keep prompt input history in browser `localStorage`; it is not migrated to
   the server.

## Proposed architecture

```text
Vue UI
  ├── /api/chat, /api/health ──> existing Rust agent API
  ├── /api/compile ────────────> existing compiler service
  └── /api/user/* ─────────────> new Rust user service ──> PostgreSQL
```

Run the new service on a configurable port, for example `3002`, and add a
specific `/api/user` proxy entry to `ui/vite.config.ts` before the general
`/api` compiler proxy. Configure the production reverse proxy similarly. The
service should connect to PostgreSQL using a server-side `DATABASE_URL`; use
`127.0.0.1:5432` when running beside the current host-based development setup,
or the `postgres` service name when running inside the Compose network.

## Data model

Use the PostgreSQL database `indicator_lab` and an `indicator_lab` schema.
Manage schema changes through versioned SQL migrations owned by the new
service.

### Scripts

`indicator_lab.scripts`:

| Column | Purpose |
| --- | --- |
| `id` | Stable UUID; does not change when a script is renamed |
| `name` | Required user-visible script name |
| `source` | TypeScript source text; may be empty for a new script |
| `revision` | Incremented on each successful update for stale-write detection |
| `created_at` | Creation timestamp |
| `updated_at` | Last successful update timestamp |

Enforce unique names case-insensitively after trimming whitespace. Validate
names in the service as well as in the database. Renaming a script must not
change its ID.

### Chats

`indicator_lab.chats`:

| Column | Purpose |
| --- | --- |
| `id` | Stable UUID |
| `title` | User-visible title, initially derived from the first user prompt |
| `messages` | JSONB array preserving the UI's structured message and part types |
| `revision` | Incremented on each successful update |
| `created_at` | Creation timestamp |
| `updated_at` | Last successful update timestamp |

The message JSON must preserve all existing part types used by the UI, including
text, generated indicators, specifications, timelines, activity/progress, and
quick-edit results. Validate the incoming structure in Rust; do not accept
arbitrary unbounded request bodies.

Prompt input history (the up-arrow/down-arrow feature) remains browser-local in
`localStorage` and is outside the user service. Do not add a
`indicator_lab.user_settings` record for prompt history or synchronize it across
browsers.

## API outline

Expose JSON endpoints under `/api/user`. Use UUIDs in paths and return clear
validation, not-found, conflict, and database error responses.

### Scripts

- `GET /api/user/scripts` — list script metadata, ordered by most recently
  updated.
- `POST /api/user/scripts` — create a script from `{ "name": "...", "source":
  "..." }`.
- `GET /api/user/scripts/{id}` — retrieve one script and its current revision.
- `PUT /api/user/scripts/{id}` — update its name and/or source, supplying the
  expected revision.
- `DELETE /api/user/scripts/{id}` — delete the script.

Return `409 Conflict` for a duplicate name or stale revision. The UI can then
show the conflict and offer a reload or save-as-new action rather than silently
discarding edits.

### Chats

- `GET /api/user/chats` — list chat metadata, newest activity first, with
  pagination.
- `POST /api/user/chats` — create a new empty chat.
- `GET /api/user/chats/{id}` — load a chat and its structured messages.
- `PUT /api/user/chats/{id}` — update title and messages, supplying the expected
  revision.
- `DELETE /api/user/chats/{id}` — delete a chat.

The service should not proxy or alter the agent's streaming response. The UI
updates the active chat as user and assistant messages arrive, and saves
debounced snapshots to the user service, flushing after terminal stream events
and before switching chats.

## UI behavior

### Script editor

- Load the script list from the user service on startup.
- If no scripts exist, show a clear empty state and a **New Script** action.
- If scripts exist, select the most recently updated script by default.
- Creating a script requires a name; a blank source is allowed.
- Add script selection, create, rename, and delete actions near the editor.
- Autosave changes to the selected script after a short debounce; retain
  Ctrl/Cmd+S as an explicit save action.
- Show loading, saving, saved, conflict, and error states. Never report a script
  as saved until the server confirms the update.
- Do not store the selected script ID or script source in browser storage.

### AI chat

- Load the recent-chat list and selected chat from the user service.
- Support creating a new chat, opening a previous chat, and deleting a chat.
- Preserve the current title behavior based on the first user prompt, unless a
  later rename action is added.
- Persist structured message parts, not just flattened display text, so
  generated code, timelines, and quick-edit actions remain usable when a chat is
  reopened.
- Keep a failed save visibly unsaved and allow retry. Do not claim that chat
  history is durable until the service confirms it.

Use the existing Nuxt UI component guidance in `ui/AGENTS.md` when implementing
the new UI controls.

## Database and service configuration

- Provision `indicator_lab` as a separate database on the existing PostgreSQL
  server; do not rename or replace the existing `backtest` database. Run an
  idempotent bootstrap step before migrations that waits for PostgreSQL, creates
  the database and dedicated least-privilege application role if they do not
  exist, and then exits successfully. Use administrative credentials only for
  this provisioning step, never in the user service.
- The bootstrap step must work with an already-initialized PostgreSQL data
  volume; do not rely solely on `/docker-entrypoint-initdb.d`, which only runs
  when the data directory is initialized for the first time.
- Keep PostgreSQL credentials server-side and provide them through environment
  configuration.
- Do not reuse the Compose development fallback password in a production
  deployment.
- After provisioning, apply schema migrations before serving requests, or fail
  startup with a clear migration/configuration error.
- Add a PostgreSQL health dependency if the new Rust service is later added to
  Compose. If it remains a host-run development service, document how to start
  PostgreSQL and provide `DATABASE_URL`.
- Do not add a PostgREST container for this design. The Rust service is the
  controlled HTTP boundary for database access.

## Implementation sequence

1. Create the Rust service skeleton, configuration, connection pool, and SQL
   migrations.
2. Implement and test script CRUD, name constraints, and revision conflicts.
3. Implement and test chat CRUD and structured message persistence.
4. Add the `/api/user` development and production routing.
5. Add a typed UI API client and replace source/chat content persistence in
   `EditorWorkspace.vue` and `AgentChat.vue`.
6. Integrate `AgentChat.vue` into the rendered application if it is not already
   mounted.
7. Add loading, empty, save, conflict, and failure states; verify legacy editor
   source and chat data are not read or migrated from `localStorage`, while the
   browser-local prompt-history feature continues to work.

## Acceptance criteria

- A new installation starts with no scripts or chats imported from
  `localStorage`.
- Users can create multiple scripts with distinct names, edit them, rename,
  delete, and reload them from PostgreSQL.
- Script names are unique case-insensitively, and concurrent stale updates are
  not silently accepted.
- Users can create chats, see prior chats, reopen their structured messages,
  and delete chats after a page reload.
- Existing `/api/chat` streaming and `/api/compile` behavior continues to work.
- If the user service or database is unavailable, the UI shows an honest error
  state and does not report unsaved work as persisted.
- No PostgreSQL credential or privileged database key is sent to the browser.
