#!/usr/bin/env sh
# Roda a suíte da lw_bridge via Docker (não precisa de Lua instalado na máquina):
#   sh "resources/[livingworld]/lw_bridge/tests/run.sh"
# Faz: luac -p em todos os .lua do recurso + busted em tests/*_spec.lua.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
IMAGE=lw-bridge-tests:lua5.4
# Git Bash no Windows: o Docker precisa de caminhos Windows e sem conversão automática.
if command -v cygpath >/dev/null 2>&1; then
  export MSYS_NO_PATHCONV=1
  HERE="$(cygpath -w "$HERE")"
  ROOT="$(cygpath -w "$ROOT")"
fi
docker build -q -t "$IMAGE" "$HERE" >/dev/null
docker run --rm -v "$ROOT:/work:ro" "$IMAGE"
