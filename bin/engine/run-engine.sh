#!/usr/bin/env bash
set -Eeuo pipefail

ENGINE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$ENGINE_DIR/../.." && pwd)"

fail() {
  echo "Error: $*" >&2
  exit 1
}

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  fail "run this script with sudo; Engine itself will run as a non-root user."
fi

ENGINE_USER="${ENGINE_USER:-${SUDO_USER:-}}"
[[ -n "$ENGINE_USER" && "$ENGINE_USER" != "root" ]] ||
  fail "set ENGINE_USER or invoke with sudo from the Engine account."
id "$ENGINE_USER" >/dev/null 2>&1 || fail "unknown Engine user: $ENGINE_USER"

command -v runuser >/dev/null 2>&1 || fail "runuser is required."
command -v docker >/dev/null 2>&1 || fail "Docker CLI is required."
command -v flock >/dev/null 2>&1 || fail "flock is required."

ENGINE_HOME="$(getent passwd "$ENGINE_USER" | cut -d: -f6)"
NPM_BIN="${NPM_BIN:-$(command -v npm || true)}"
if [[ -z "$NPM_BIN" || ! -x "$NPM_BIN" ]]; then
  NPM_BIN="$(
    find "$ENGINE_HOME/.nvm/versions/node" -maxdepth 3 -path '*/bin/npm' \
      -print 2>/dev/null |
      sort -V |
      tail -n 1 || true
  )"
fi
[[ -n "$NPM_BIN" && -x "$NPM_BIN" ]] ||
  fail "npm not found for Engine user $ENGINE_USER."
NPM_BIN_DIR="$(dirname -- "$NPM_BIN")"
ENGINE_USER_PATH="$NPM_BIN_DIR:$ENGINE_HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin"
runuser -u "$ENGINE_USER" -- env "PATH=$ENGINE_USER_PATH" "$NPM_BIN" --version \
  >/dev/null 2>&1 ||
  fail "npm is not executable by Engine user $ENGINE_USER."

BUN_BIN="${BUN_BIN:-$ENGINE_HOME/.bun/bin/bun}"
if [[ ! -x "$BUN_BIN" ]]; then
  BUN_BIN="$(command -v bun || true)"
fi
[[ -n "$BUN_BIN" && -x "$BUN_BIN" ]] || fail "Bun not found; set BUN_BIN."
runuser -u "$ENGINE_USER" -- "$BUN_BIN" --version >/dev/null 2>&1 ||
  fail "Bun is not executable by Engine user $ENGINE_USER."

BACKTEST_WORKSPACE_DIR="${BACKTEST_WORKSPACE_DIR:-$ENGINE_DIR/workspace}"
[[ "$BACKTEST_WORKSPACE_DIR" = /* ]] ||
  fail "BACKTEST_WORKSPACE_DIR must be an absolute path."
runuser -u "$ENGINE_USER" -- mkdir -p \
  "$BACKTEST_WORKSPACE_DIR/drafts" \
  "$BACKTEST_WORKSPACE_DIR/revisions" ||
  fail "Engine user cannot create or access BACKTEST_WORKSPACE_DIR."
if [[ ! -x "$ENGINE_DIR/node_modules/.bin/repomix" ]]; then
  echo "Installing Engine dependencies..."
  (
    cd "$ENGINE_DIR"
    runuser -u "$ENGINE_USER" -- "$BUN_BIN" install --frozen-lockfile
  )
fi
runuser -u "$ENGINE_USER" -- env "PATH=$ENGINE_USER_PATH" \
  "$NPM_BIN" --prefix "$ENGINE_DIR" run repomix

USER_CODE_VALIDATOR_SOCKET="${USER_CODE_VALIDATOR_SOCKET:-/run/backtest-validator/launcher.sock}"
USER_CODE_VALIDATOR_IMAGE="${USER_CODE_VALIDATOR_IMAGE:-backtest-user-code-validator:latest}"
USER_CODE_VALIDATOR_UID="${USER_CODE_VALIDATOR_UID:-$(stat -c '%u' "$BACKTEST_WORKSPACE_DIR/revisions")}"
USER_CODE_VALIDATOR_GID="${USER_CODE_VALIDATOR_GID:-$(stat -c '%g' "$BACKTEST_WORKSPACE_DIR/revisions")}"
USER_CODE_VALIDATOR_SOCKET_GID="${USER_CODE_VALIDATOR_SOCKET_GID:-$(id -g "$ENGINE_USER")}"
NATS_URL="${NATS_URL:-nats://127.0.0.1:4222}"
MASTER_URL="${MASTER_URL:-http://127.0.0.1:3000}"
WORKSPACE_HOST="${WORKSPACE_HOST:-127.0.0.1}"
WORKSPACE_PORT="${WORKSPACE_PORT:-3101}"

for id_name in \
  USER_CODE_VALIDATOR_UID \
  USER_CODE_VALIDATOR_GID \
  USER_CODE_VALIDATOR_SOCKET_GID; do
  [[ "${!id_name}" =~ ^[0-9]+$ ]] || fail "$id_name must be numeric."
done
[[ "$USER_CODE_VALIDATOR_SOCKET" = /* ]] ||
  fail "USER_CODE_VALIDATOR_SOCKET must be an absolute path."

docker info >/dev/null 2>&1 || fail "Docker daemon is unavailable."
RUNTIMES="$(docker info --format '{{json .Runtimes}}')" ||
  fail "Could not read Docker runtimes."
[[ "$RUNTIMES" == *runsc* ]] ||
  fail "Docker runtime 'runsc' is not configured."

USER_CODE_VALIDATOR_SOURCE_HASH="$(
  find \
    "$ENGINE_DIR/src" \
    "$ENGINE_DIR/package.json" \
    "$ENGINE_DIR/bun.lock" \
    "$ENGINE_DIR/Dockerfile.user-code-validator" \
    "$REPO_ROOT/bin/open-charts/visual" \
    -type f -print0 |
    sort -z |
    xargs -0 sha256sum |
    sha256sum |
    cut -d' ' -f1
)"
CURRENT_VALIDATOR_SOURCE_HASH="$(
  docker image inspect \
    --format '{{ index .Config.Labels "org.backtest.validator.source-sha256" }}' \
    "$USER_CODE_VALIDATOR_IMAGE" 2>/dev/null || true
)"
if [[ "$CURRENT_VALIDATOR_SOURCE_HASH" != "$USER_CODE_VALIDATOR_SOURCE_HASH" ]]; then
  echo "Building validator image $USER_CODE_VALIDATOR_IMAGE..."
  docker build \
    -f "$ENGINE_DIR/Dockerfile.user-code-validator" \
    --build-arg "USER_CODE_VALIDATOR_SOURCE_HASH=$USER_CODE_VALIDATOR_SOURCE_HASH" \
    -t "$USER_CODE_VALIDATOR_IMAGE" \
    "$REPO_ROOT"
fi

SOCKET_DIR="$(dirname -- "$USER_CODE_VALIDATOR_SOCKET")"
mkdir -p "$SOCKET_DIR"
LOCK_FILE="$USER_CODE_VALIDATOR_SOCKET.lock"
exec 9>"$LOCK_FILE"
flock -n 9 || fail "another Engine launcher is already running."

export BACKTEST_WORKSPACE_DIR
export USER_CODE_VALIDATOR_SOCKET
export USER_CODE_VALIDATOR_IMAGE
export USER_CODE_VALIDATOR_UID
export USER_CODE_VALIDATOR_GID
export USER_CODE_VALIDATOR_SOCKET_GID

LAUNCHER_PID=""
ENGINE_PID=""
LAUNCHER_STARTED=0
VALIDATOR_READY=0

validator_ping() {
  (
    cd "$ENGINE_DIR"
    runuser -u "$ENGINE_USER" -- env \
      "USER_CODE_VALIDATOR_SOCKET=$USER_CODE_VALIDATOR_SOCKET" \
      "$BUN_BIN" -e '
        import { validateRevisionInSandbox } from "./src/workspace/validator-client.ts";
        await validateRevisionInSandbox("builtin");
      ' >/dev/null 2>&1
  )
}

cleanup() {
  if [[ -n "$ENGINE_PID" ]] && kill -0 "$ENGINE_PID" 2>/dev/null; then
    kill "$ENGINE_PID" 2>/dev/null || true
    wait "$ENGINE_PID" 2>/dev/null || true
  fi
  if [[ "$LAUNCHER_STARTED" -eq 1 ]] &&
    [[ -n "$LAUNCHER_PID" ]] &&
    kill -0 "$LAUNCHER_PID" 2>/dev/null; then
    kill "$LAUNCHER_PID" 2>/dev/null || true
    wait "$LAUNCHER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if validator_ping; then
  fail "a validator launcher is already active; stop it before using this combined script."
fi

(
  cd "$ENGINE_DIR"
  exec "$BUN_BIN" "$ENGINE_DIR/src/workspace/sandbox-launcher.ts"
) 9>&- &
LAUNCHER_PID=$!
LAUNCHER_STARTED=1

for _ in {1..100}; do
  LAUNCHER_STATE="$(ps -o stat= -p "$LAUNCHER_PID" 2>/dev/null || true)"
  if [[ -z "$LAUNCHER_STATE" || "$LAUNCHER_STATE" == Z* ]]; then
    wait "$LAUNCHER_PID" || true
    LAUNCHER_PID=""
    fail "sandbox launcher exited before becoming ready."
  fi
  if [[ -S "$USER_CODE_VALIDATOR_SOCKET" ]] && validator_ping; then
    VALIDATOR_READY=1
    break
  fi
  sleep 0.1
done
[[ "$VALIDATOR_READY" -eq 1 ]] ||
  fail "timed out waiting for validator launcher."

ENGINE_ENV=(
  "HOME=$ENGINE_HOME"
  "PATH=$(dirname -- "$BUN_BIN"):/usr/local/bin:/usr/bin:/bin"
  "BACKTEST_WORKSPACE_DIR=$BACKTEST_WORKSPACE_DIR"
  "USER_CODE_VALIDATOR_SOCKET=$USER_CODE_VALIDATOR_SOCKET"
  "NATS_URL=$NATS_URL"
  "MASTER_URL=$MASTER_URL"
  "WORKSPACE_HOST=$WORKSPACE_HOST"
  "WORKSPACE_PORT=$WORKSPACE_PORT"
)
for optional_env in AGGREGATOR_TIMEFRAMES NATS_DURABLE; do
  if [[ -v "$optional_env" ]]; then
    ENGINE_ENV+=("$optional_env=${!optional_env}")
  fi
done

echo "Starting Engine as $ENGINE_USER (NATS: $NATS_URL, Master: $MASTER_URL)"
(
  cd "$ENGINE_DIR"
  exec runuser -u "$ENGINE_USER" -- env "${ENGINE_ENV[@]}" \
    "$BUN_BIN" run start
) 9>&- &
ENGINE_PID=$!
set +e
wait "$ENGINE_PID"
ENGINE_STATUS=$?
set -e
ENGINE_PID=""
exit "$ENGINE_STATUS"
