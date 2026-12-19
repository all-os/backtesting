#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

for command in cargo od tr flock mktemp awk; do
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

memory_setting() {
  local key="$1"
  awk -v key="$key" '
    /^\[memory\][[:space:]]*$/ { in_memory = 1; next }
    /^\[/ { in_memory = 0 }
    in_memory {
      line = $0
      sub(/[[:space:]]+#.*/, "", line)
      if (line ~ "^[[:space:]]*" key "[[:space:]]*=") {
        sub("^[[:space:]]*" key "[[:space:]]*=[[:space:]]*", "", line)
        gsub(/^[[:space:]"]+|[[:space:]"]+$/, "", line)
        print line
        exit
      }
    }
  ' "$CONFIG_FILE"
}

EMBEDDINGS_ENABLED="$(memory_setting embeddings_enabled)"
EMBEDDING_ENDPOINT="$(memory_setting embedding_endpoint)"
EMBEDDING_MODEL_ID="$(memory_setting embedding_model_id)"
EMBEDDING_MODEL_REVISION="$(memory_setting embedding_model_revision)"
EMBEDDING_DIMENSIONS="$(memory_setting embedding_dimensions)"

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
EMBEDDING_PID=""
TOKEN_TEMP=""
cleanup() {
  trap - EXIT INT TERM
  if [[ -n "$AGENT_PID" ]] && kill -0 "$AGENT_PID" 2>/dev/null; then
    kill "$AGENT_PID" 2>/dev/null || true
    wait "$AGENT_PID" 2>/dev/null || true
  fi
  if [[ -n "$EMBEDDING_PID" ]] && kill -0 "$EMBEDDING_PID" 2>/dev/null; then
    kill "$EMBEDDING_PID" 2>/dev/null || true
    wait "$EMBEDDING_PID" 2>/dev/null || true
  fi
  rm -f "$TOKEN_FILE"
  if [[ -n "$TOKEN_TEMP" ]]; then
    rm -f "$TOKEN_TEMP"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "$EMBEDDINGS_ENABLED" == "true" ]]; then
  if ! command -v python3 >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
    printf 'Error: las embeddings requieren python3 y curl.\n' >&2
    exit 1
  fi

  EMBEDDING_PORT=""
  if [[ "$EMBEDDING_ENDPOINT" =~ ^http://(127\.0\.0\.1|localhost):([0-9]+)/v1/embeddings$ ]]; then
    EMBEDDING_PORT="${BASH_REMATCH[2]}"
  fi

  if [[ -n "$EMBEDDING_PORT" ]]; then
    if (( 10#$EMBEDDING_PORT < 1 || 10#$EMBEDDING_PORT > 65535 )); then
      printf 'Error: el puerto de embeddings debe estar entre 1 y 65535.\n' >&2
      exit 1
    fi
    if [[ "$EMBEDDING_MODEL_ID" != "BAAI/bge-m3" \
      || "$EMBEDDING_MODEL_REVISION" != "5617a9f61b028005a4858fdac845db406aefb181" \
      || "$EMBEDDING_DIMENSIONS" != "1024" ]]; then
      printf 'Error: el servicio incluido usa BAAI/bge-m3, revisión 5617a9f61b028005a4858fdac845db406aefb181 y 1024 dimensiones.\n' >&2
      printf 'Alinea [memory] con esos valores o configura un endpoint local gestionado externamente.\n' >&2
      exit 1
    fi

    HEALTH_URL="http://127.0.0.1:${EMBEDDING_PORT}/health"
    EMBEDDING_HEALTH_REVISION="5617a9f61b028005a4858fdac845db406aefb181"
    is_expected_embedding_health() {
      local body="$1"
      [[ "$body" == *'"status":"ok"'* \
        && "$body" == *'"model":"BAAI/bge-m3"'* \
        && "$body" == *"\"revision\":\"$EMBEDDING_HEALTH_REVISION\""* \
        && "$body" == *'"dimensions":1024'* ]]
    }

    if existing_health="$(curl --silent --max-time 2 "$HEALTH_URL" 2>/dev/null)"; then
      if ! is_expected_embedding_health "$existing_health"; then
        printf 'Error: %s responde, pero no es el servicio de embeddings BGE-M3 esperado.\n' \
          "$HEALTH_URL" >&2
        exit 1
      fi
      printf 'Servicio de embeddings existente detectado en %s.\n' "$HEALTH_URL"
    else
      EMBEDDING_VENV="$ROOT_DIR/bin/agent/.venv"
      EMBEDDING_PYTHON="$EMBEDDING_VENV/bin/python"
      if [[ ! -x "$EMBEDDING_PYTHON" ]]; then
        printf 'Creando entorno Python para embeddings...\n'
        if ! python3 -m venv "$EMBEDDING_VENV"; then
          printf 'Error: no se pudo crear el entorno virtual; comprueba que python3-venv esté instalado.\n' >&2
          exit 1
        fi
      fi

      printf 'Comprobando dependencias del servicio de embeddings...\n'
      PIP_NO_INPUT=1 "$EMBEDDING_PYTHON" -m pip install \
        --disable-pip-version-check \
        -r "$ROOT_DIR/bin/agent/memory/requirements-embeddings.txt"

      printf 'Iniciando servicio de embeddings en 127.0.0.1:%s; la primera ejecución descarga el modelo BGE-M3.\n' \
        "$EMBEDDING_PORT"
      EMBEDDING_PORT="$EMBEDDING_PORT" \
        "$EMBEDDING_PYTHON" "$ROOT_DIR/bin/agent/memory/embedding_service.py" &
      EMBEDDING_PID=$!

      STARTUP_TIMEOUT="${AGENT_EMBEDDING_STARTUP_TIMEOUT_SECONDS:-1800}"
      if [[ ! "$STARTUP_TIMEOUT" =~ ^[1-9][0-9]*$ ]] || (( STARTUP_TIMEOUT > 86400 )); then
        printf 'Error: AGENT_EMBEDDING_STARTUP_TIMEOUT_SECONDS debe estar entre 1 y 86400.\n' >&2
        exit 1
      fi
      DEADLINE=$((SECONDS + STARTUP_TIMEOUT))
      EMBEDDING_READY=0
      while (( SECONDS < DEADLINE )); do
        if health="$(curl --silent --max-time 2 "$HEALTH_URL" 2>/dev/null)"; then
          if is_expected_embedding_health "$health"; then
            EMBEDDING_READY=1
            break
          fi
          printf 'Error: el health check de embeddings devolvió una respuesta inesperada.\n' >&2
          exit 1
        fi
        if ! kill -0 "$EMBEDDING_PID" 2>/dev/null; then
          wait "$EMBEDDING_PID" 2>/dev/null || true
          EMBEDDING_PID=""
          printf 'Error: el servicio de embeddings terminó durante el arranque.\n' >&2
          exit 1
        fi
        sleep 2
      done
      if (( ! EMBEDDING_READY )); then
        printf 'Error: embeddings no estuvo listo en %s segundos.\n' "$STARTUP_TIMEOUT" >&2
        exit 1
      fi
      printf 'Servicio de embeddings listo.\n'
    fi
  else
    printf 'Embeddings activadas con endpoint personalizado; run.sh no administra ese servicio (%s).\n' \
      "$EMBEDDING_ENDPOINT"
  fi
fi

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
