#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

for command in cargo od tr flock mktemp; do
  if ! command -v "$command" >/dev/null 2>&1; then
    printf 'Error: se requiere %s para iniciar la aplicación.\n' "$command" >&2
    exit 1
  fi
done

CONFIG_FILE="$ROOT_DIR/bin/agent/config.toml"
if [[ ! -f "$CONFIG_FILE" ]]; then
  umask 077
  cp "$ROOT_DIR/bin/agent/config.example.toml" "$CONFIG_FILE"
  printf 'Configuración creada: %s\n' "$CONFIG_FILE"
fi

export AGENT_CONFIG="$CONFIG_FILE"

if [[ -z "${AGENT_SESSION_TOKEN:-}" ]]; then
  AGENT_SESSION_TOKEN="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
fi
if (( ${#AGENT_SESSION_TOKEN} < 32 )); then
  printf 'Error: AGENT_SESSION_TOKEN debe tener al menos 32 caracteres.\n' >&2
  exit 1
fi
export AGENT_SESSION_TOKEN

RUNTIME_BASE="${XDG_RUNTIME_DIR:-/tmp}"
TOKEN_DIR="$RUNTIME_BASE/backtesting-agent-$(id -u)"
mkdir -p "$TOKEN_DIR"
if [[ ! -O "$TOKEN_DIR" ]]; then
  printf 'Error: el directorio temporal del token no pertenece al usuario actual: %s\n' \
    "$TOKEN_DIR" >&2
  exit 1
fi
chmod 700 "$TOKEN_DIR"
exec 9>"$TOKEN_DIR/agent.lock"
if ! flock -n 9; then
  printf 'Error: ya hay un agente iniciado para este usuario.\n' >&2
  exit 1
fi

TOKEN_FILE="$TOKEN_DIR/session-token"
AGENT_PID=""
TOKEN_TEMP=""
cleanup() {
  trap - EXIT INT TERM
  if [[ -n "$AGENT_PID" ]] && kill -0 "$AGENT_PID" 2>/dev/null; then
    kill "$AGENT_PID" 2>/dev/null || true
    wait "$AGENT_PID" 2>/dev/null || true
  fi
  rm -f "$TOKEN_FILE"
  if [[ -n "$TOKEN_TEMP" ]]; then
    rm -f "$TOKEN_TEMP"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

TOKEN_TEMP="$(mktemp "$TOKEN_DIR/.session-token.XXXXXX")"
printf '%s' "$AGENT_SESSION_TOKEN" > "$TOKEN_TEMP"
chmod 600 "$TOKEN_TEMP"
mv -f "$TOKEN_TEMP" "$TOKEN_FILE"
TOKEN_TEMP=""

cargo run --manifest-path "$ROOT_DIR/bin/agent/Cargo.toml" &
AGENT_PID=$!
set +e
wait "$AGENT_PID"
status=$?
set -e
AGENT_PID=""
exit "$status"
