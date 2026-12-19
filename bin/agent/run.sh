#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

for command in cargo od; do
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
  printf 'Token temporal del agente (necesario si conectas la UI por separado): %s\n' \
    "$AGENT_SESSION_TOKEN"
fi
export AGENT_SESSION_TOKEN

exec cargo run --manifest-path "$ROOT_DIR/bin/agent/Cargo.toml"
