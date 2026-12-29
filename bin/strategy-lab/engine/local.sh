#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v bun >/dev/null 2>&1; then
  printf 'Error: Bun is required to run the backtesting engine.\n' >&2
  exit 1
fi

bun install --frozen-lockfile

if [[ "${1:-}" == "server" ]]; then
  shift
  if (($# > 0)); then
    printf 'Usage: ./local.sh [server]\n' >&2
    exit 2
  fi
  exec bun run server.ts
fi

exec bun run index.ts "$@"
