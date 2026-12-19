// Raiz de estado Poseidon2 (src/stateroot.ts). Os valores fixos abaixo foram conferidos com `leo run` (Leo 4.0.2).
import test from 'node:test';
import assert from 'node:assert/strict';
import { leafHash, nodeHash, addressField, stateRoot, buildStateTree, proveLeaf, verifyLeaf, KIND, tokenField } from '../src/stateroot.ts';

const A = 'aleo1ujtsq309zk8c7jpy8f3p82lfnx6t5kujt64mymel49xx49g73yzqensu6m';
const DEAD = 'aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc';

test('hashes iguais aos do Leo (Poseidon2)', () => {
  assert.equal(leafHash({ kind: 1n, a: 2n, b: 3n, v: 5n }), 4238048140370273776324983884224314074992956168064810028076245767191326159894n);
  assert.equal(nodeHash(1n, 2n), 5985828161365994531729407257754932966169103335394009233394197957792484562314n);
  assert.equal(addressField(DEAD), 0n);
});

const st = () => ({
  balances: { [A]: 1000n, [DEAD]: 7n },
  tokenBalances: { 'tok_a.aleo': { [A]: 18446744073709551615n } },
  nonces: { [A]: 3 },
  dex: { balances: { '123field': '50' }, lp_shares: { '9field': '1000' },
         pools: { '77field': { reserve_x: '1', reserve_y: '2', total_shares: '3', token_x: '4field', token_y: '5field' } } },
});

test('raiz cobre todo o estado e não depende da ordem', () => {
  const r = stateRoot(st());
  assert.match(r, /^\d+field$/);
  const s2 = st(); s2.balances = { [DEAD]: 7n, [A]: 1000n };
  assert.equal(stateRoot(s2), r);
  for (const mut of [
    (s) => { s.balances[A] = 1001n; },
    (s) => { s.tokenBalances['tok_a.aleo'][A] -= 1n; },
    (s) => { s.nonces[A] = 4; },
    (s) => { s.dex.balances['123field'] = '51'; },
    (s) => { s.dex.lp_shares['9field'] = '999'; },
    (s) => { s.dex.pools['77field'].reserve_x = '2'; },
  ]) { const s = st(); mut(s); assert.notEqual(stateRoot(s), r); }
  const z = st(); z.balances[A] = 0n; const z2 = st(); delete z2.balances[A];
  assert.equal(stateRoot(z), stateRoot(z2)); // saldo 0 = ausente
});

test('estado vazio tem raiz fixa', () => {
  assert.equal(stateRoot({ balances: {}, tokenBalances: {}, nonces: {} }), stateRoot({ balances: {}, tokenBalances: {}, nonces: {} }));
});

test('prova de inclusão confere; adulterada falha', () => {
  const t = buildStateTree(st());
  const p = proveLeaf(t, KIND.TOKEN, addressField(A), tokenField('tok_a.aleo'));
  assert.ok(p); assert.equal(p.siblings.length, 32);
  assert.equal(verifyLeaf(p), true);
  assert.equal(verifyLeaf({ ...p, leaf: { ...p.leaf, v: p.leaf.v - 1n } }), false);
  assert.equal(verifyLeaf({ ...p, index: p.index ^ 1 }), false);
  for (const l of t.leaves) assert.equal(verifyLeaf(proveLeaf(t, l.kind, l.a, l.b)), true);
});

test('[P1-15] total de saque (kind 7) entra na raiz e tem prova; árvore reconstruída é igual', async () => {
  const { treeFromLeaves, leavesToJson, leavesFromJson } = await import('../src/stateroot.ts');
  const s = { ...st(), withdrawn: { [A]: 50000n } };
  const t = buildStateTree(s);
  assert.notEqual(`${t.root}field`, stateRoot(st()));
  const p = proveLeaf(t, KIND.WITHDRAWN, addressField(A), 0n);
  assert.equal(p.leaf.v, 50000n);
  assert.equal(verifyLeaf(p), true);
  const t2 = treeFromLeaves(leavesFromJson(JSON.parse(JSON.stringify(leavesToJson(t.leaves)))));
  assert.equal(t2.root, t.root);
});
