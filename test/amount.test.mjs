// Valores BigInt (P1-10): src/amount.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAmount, toAmount, addU64, toJson, amountDict, nestedAmountDict, U64_MAX } from '../src/amount.ts';
import { signedMessage } from '../src/security.ts';
import { buildMerkleTree } from '../src/merkle.ts';

test('parseAmount aceita inteiros e literais Aleo', () => {
  assert.equal(parseAmount(5), 5n);
  assert.equal(parseAmount('5'), 5n);
  assert.equal(parseAmount('5u64'), 5n);
  assert.equal(parseAmount('5u64.public'), 5n);
  assert.equal(parseAmount(7n), 7n);
  assert.equal(parseAmount('18446744073709551615'), U64_MAX);
});
test('parseAmount recusa o que antes passava errado', () => {
  for (const v of [-1, 1.5, '1.5', '1e3', '', ' ', '-5', '0x10', 'abc', null, undefined, {}, [], NaN, Infinity, 2 ** 53 + 2, '18446744073709551616', U64_MAX + 1n])
    assert.throws(() => parseAmount(v), `deveria recusar ${String(v)}`);
});
test('acima de 2^53 não perde precisão (antes: 9007199254740993 virava ...992)', () => {
  const big = '9007199254740993';
  assert.equal(parseAmount(big).toString(), big);
  assert.equal((parseAmount(big) + 1n).toString(), '9007199254740994');
});
test('addU64 recusa estouro', () => {
  assert.equal(addU64(U64_MAX - 1n, 1n), U64_MAX);
  assert.throws(() => addU64(U64_MAX, 1n));
});
test('JSON: bigint vira string e volta igual', () => {
  const st = { a: { x: 9007199254740993n } };
  const j = toJson(st);
  assert.equal(j, '{"a":{"x":"9007199254740993"}}');
  assert.deepEqual(nestedAmountDict(JSON.parse(j)), st);
});
test('estado antigo do banco (number) é lido como bigint; lixo vira 0', () => {
  assert.deepEqual(amountDict({ a: 10, b: '20', c: 'lixo', d: -3 }), { a: 10n, b: 20n, c: 0n, d: 0n });
  // número antigo acima de 2^53 (chega arredondado do JSONB): mantido, nunca zerado
  assert.deepEqual(amountDict({ big: 9007199254740993 }), { big: 9007199254740992n });
  assert.equal(toAmount(undefined), 0n);
});
test('assinatura não muda: bigint e number geram a mesma mensagem', () => {
  assert.deepEqual(signedMessage('a', 'b', 5n, 1), signedMessage('a', 'b', 5, 1));
});
test('raiz Merkle igual para number e bigint (raiz de estado não muda na migração)', () => {
  assert.equal(buildMerkleTree({ a: 5n, b: 7n }).root, buildMerkleTree({ a: 5, b: 7 }).root);
});
