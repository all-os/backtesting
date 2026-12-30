#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [[ ! -f .env ]]; then
  cp .env.example .env
  printf 'Created .env from .env.example. Review the local database settings if needed.\n' >&2
fi

cargo run -- bootstrap
cargo run -- serve
