#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

export BACKTEST_DB_PATH="${BACKTEST_DB_PATH:-$PWD/backtests.sqlite}"

if (($# > 0)); then
  exec bun run start -- "$@"
fi

exec bun run start
