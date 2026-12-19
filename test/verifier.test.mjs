// Verificação de prova no Node (src/verifier.ts), sem o zk-prover Rust.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-'));
process.env.VK_CACHE_DIR = dir;
const { verifyExecution, dummyInputs } = await import('../src/verifier.ts');

const f = (n) => fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8').trim();
const src = fs.readFileSync(new URL('./fixtures/tok_test.aleo', import.meta.url), 'utf8');
const proof = f('transfer_public.execution.txt');
// VK já sintetizada (igual à do prover Rust) entra no cache: o teste não precisa sintetizar (~70 s).
const key = crypto.createHash('sha256').update(src).digest('hex');
fs.writeFileSync(path.join(dir, `${key}_transfer_public.vk`), f('transfer_public.vk.txt'));

test('prova real é aceita', async () => { assert.deepEqual(await verifyExecution(proof, src, 'transfer_public'), { valid: true }); });
test('ATAQUE: valor público trocado (5 → 6) é recusado', async () => {
  assert.equal((await verifyExecution(proof.replace('"value":"5u64"', '"value":"6u64"'), src, 'transfer_public')).valid, false);
});
test('ATAQUE: argumento do future trocado é recusado', async () => {
  assert.equal((await verifyExecution(proof.replace('    5u64\\n  ]', '    6u64\\n  ]'), src, 'transfer_public')).valid, false);
});
test('ATAQUE: prova corrompida é recusada', async () => {
  const j = JSON.parse(proof); const p = j.proof; j.proof = p.slice(0, -12) + (p.at(-12) === 'q' ? 'p' : 'q') + p.slice(-11);
  assert.equal((await verifyExecution(JSON.stringify(j), src, 'transfer_public')).valid, false);
});
test('lixo é recusado', async () => { assert.equal((await verifyExecution('lixo', src, 'transfer_public')).valid, false); });
test('dummyInputs lê os tipos do .aleo', () => {
  assert.deepEqual(dummyInputs(src, 'transfer_public'), ['aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc', '0u64']);
  const dex = fs.readFileSync(new URL('./fixtures/dex/woo_dex.aleo', import.meta.url), 'utf8');
  assert.deepEqual(dummyInputs(dex, 'withdraw'), ['0field', '0u64']);
});
