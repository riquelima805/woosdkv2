// Rode: npx tsx --test test/security.test.mjs   (Node >= 20)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { bindExecution, signedMessage, normalizeInput, checkLeoSource } from '../src/security.ts';

const proof = fs.readFileSync(new URL('./fixtures/transfer_public.execution.txt', import.meta.url), 'utf8').trim();
const addr = 'aleo1ujt';
const real = (await import('../src/security.ts')).bindExecution(proof, { program: 'tok_test.aleo', fn: 'transfer_public', inputs: [] });

test('prova real: programa/função corretos mas input omitido é recusado', () => {
  assert.equal(real.ok, false);
});
test('programa errado é recusado', () => {
  const r = bindExecution(proof, { program: 'outro.aleo', fn: 'transfer_public', inputs: [] });
  assert.equal(r.ok, false); assert.match(r.error, /programa/);
});
test('função errada é recusada', () => {
  const r = bindExecution(proof, { program: 'tok_test.aleo', fn: 'mint_public', inputs: [] });
  assert.equal(r.ok, false); assert.match(r.error, /função/);
});
test('prova lixo é recusada', () => {
  assert.equal(bindExecution('lixo', { program: 'a.aleo', fn: 'f', inputs: [] }).ok, false);
});
test('mensagem assinada tem domínio e chain-id', () => {
  const m = new TextDecoder().decode(signedMessage('a', 'b', 1));
  assert.match(m, /^woo:v1:\d+:a:b:1$/);
});
test('normalizeInput', () => { assert.equal(normalizeInput('5u64.public'), '5'); });
test('limite de código Leo', () => {
  assert.ok(checkLeoSource('x'.repeat(70000))); assert.equal(checkLeoSource('program a.aleo;'), null);
});

test('prova real com inputs corretos passa e expõe os futures', () => {
  const r = bindExecution(proof, { program: 'tok_test.aleo', fn: 'transfer_public', inputs: ['aleo1ujtsq309zk8c7jpy8f3p82lfnx6t5kujt64mymel49xx49g73yzqensu6m', '5u64'] });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.futures[0].fn, 'transfer_public');
  assert.deepEqual(r.futures[0].args.map(String).slice(-1), ['5']);
});
test('valor adulterado (6 em vez de 5) é recusado', () => {
  const r = bindExecution(proof, { program: 'tok_test.aleo', fn: 'transfer_public', inputs: ['aleo1ujtsq309zk8c7jpy8f3p82lfnx6t5kujt64mymel49xx49g73yzqensu6m', '6u64'] });
  assert.equal(r.ok, false);
});
