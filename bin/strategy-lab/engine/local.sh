#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v bun >/dev/null 2>&1; then
  printf 'Error: Bun is required to run the backtesting engine.\n' >&2
  exit 1
fi

bun install --frozen-lockfile
exec bun run index.ts "$@"
