#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PYTHON_BIN="${PYTHON:-python3}"
TEST_SCRIPT="${SCRIPT_DIR}/test.py"

if [[ ! -f "${TEST_SCRIPT}" ]]; then
    echo "Error: no se encontró ${TEST_SCRIPT}." >&2
    echo "Guarda el código como bin/agent/test.py y vuelve a ejecutar este script." >&2
    exit 1
fi

if ! command -v "${PYTHON_BIN}" >/dev/null 2>&1; then
    echo "Error: no se encontró ${PYTHON_BIN}. Instala Python 3 o define PYTHON." >&2
    exit 1
fi

exec "${PYTHON_BIN}" "${TEST_SCRIPT}" "$@"
