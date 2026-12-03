#!/bin/sh
# Executado dentro do container (cwd = raiz do recurso lw_bridge).
set -e
echo "== luac -p (sintaxe Lua 5.4 de todos os arquivos) =="
find . -name '*.lua' -print | sort | while read -r f; do
  luac -p "$f" || { echo "ERRO de sintaxe: $f"; exit 1; }
done
echo "ok: $(find . -name '*.lua' | wc -l) arquivos"
echo "== busted =="
busted --helper=tests/helper.lua --pattern=_spec tests
