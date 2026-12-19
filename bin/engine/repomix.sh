#!/usr/bin/env bash
set -Eeuo pipefail

ENGINE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
OUTPUT="${1:-$ENGINE_DIR/docs/engine-repomix.md}"

if [[ "$#" -gt 1 ]]; then
  printf 'Uso: %s [archivo-salida.md]\n' "$0" >&2
  exit 2
fi

if command -v repomix >/dev/null 2>&1; then
  REPOMIX=(repomix)
elif command -v npx >/dev/null 2>&1; then
  REPOMIX=(npx --yes repomix)
else
  printf 'Error: instala Repomix o Node.js (npx) para generar el Markdown.\n' >&2
  exit 127
fi

mkdir -p -- "$(dirname -- "$OUTPUT")"

"${REPOMIX[@]}" "$ENGINE_DIR" \
  --style markdown \
  --output "$OUTPUT" \
  --ignore 'workspace/**,docs/engine-repomix.md'
