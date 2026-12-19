// Gera execuções reais (com prova) do woo_dex.aleo para os testes. Lento: ~1-2 min por função em 1 CPU.
// Uso: node test/gen-dex-fixtures.mjs deposit '["123field","5000000u64"]'
import * as P from '@provablehq/sdk';
import fs from 'node:fs';
const [fn, inputsJson] = process.argv.slice(2);
const program = fs.readFileSync(new URL('./fixtures/dex/woo_dex.aleo', import.meta.url), 'utf8');
// Chave descartável só de teste, gerada na hora e NUNCA commitada (está no .gitignore).
const keyUrl = new URL('./fixtures/dex/test.key', import.meta.url);
if (!fs.existsSync(keyUrl)) { const k = new P.PrivateKey(); fs.writeFileSync(keyUrl, k.to_string()); fs.writeFileSync(new URL('./fixtures/dex/test.address.txt', import.meta.url), k.to_address().to_string()); }
const pk = P.PrivateKey.from_string(fs.readFileSync(keyUrl, 'utf8').trim());
const pm = new P.ProgramManager();
const t0 = Date.now();
const resp = await pm.run(program, fn, JSON.parse(inputsJson), true, undefined, undefined, undefined, undefined, pk);
const exec = resp.getExecution();
fs.writeFileSync(new URL(`./fixtures/dex/${fn}.execution.txt`, import.meta.url), exec.toString());
fs.writeFileSync(new URL(`./fixtures/dex/${fn}.meta.json`, import.meta.url), JSON.stringify({ fn, inputs: JSON.parse(inputsJson), caller: pk.to_address().to_string() }, null, 2));
console.log(fn, 'ok em', Math.round((Date.now() - t0) / 1000), 's');
process.exit(0);
