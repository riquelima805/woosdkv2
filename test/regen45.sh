#!/bin/bash
# Regenera as 8 provas do DEX com o bytecode atual de fixtures/dex/woo_dex.aleo (Leo 4.5).
cd "$(dirname "$0")/.."
for m in test/fixtures/dex/0*_*.meta.json; do
  base=${m%.meta.json}; fn=$(node -e "console.log(require('./$m').fn)"); inp=$(node -e "console.log(JSON.stringify(require('./$m').inputs))")
  node test/gen-dex-fixtures.mjs "$fn" "$inp" || { echo "FALHOU $m"; exit 1; }
  mv "test/fixtures/dex/$fn.execution.txt" "$base.execution.txt"; mv "test/fixtures/dex/$fn.meta.json" "$base.meta.json"
done
echo TUDO_OK
