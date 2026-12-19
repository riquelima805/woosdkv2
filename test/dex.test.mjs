// Testes do motor do DEX (src/dex.ts) com PROVAS REAIS geradas por test/gen-dex-fixtures.mjs.
// Fluxo: deposit X, deposit Y, initialize_pool, add_liquidity, swap x→y, swap y→x, remove_liquidity, withdraw.
// Cada passo: confere a amarração prova↔remetente, aplica, e compara com a matemática do contrato.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { bindExecution } from '../src/security.ts';
import {
  applyDexCall, emptyDexStorage, balanceKey, pairId, tokenIdField, isqrt128, dexBalancesOf, lpSharesOf,
} from '../src/dex.ts';

const dir = new URL('./fixtures/dex/', import.meta.url);
const has = (f) => fs.existsSync(new URL(f, dir));
const tokens = JSON.parse(fs.readFileSync(new URL('tokens.json', dir), 'utf8'));
const [X_NAME, X] = tokens.x;
const [Y_NAME, Y] = tokens.y;
const CALLER = fs.readFileSync(new URL('test.address.txt', dir), 'utf8').trim();
const OTHER = 'aleo1ujtsq309zk8c7jpy8f3p82lfnx6t5kujt64mymel49xx49g73yzqensu6m';

const STEPS = ['01_deposit_x', '02_deposit_y', '03_init', '04_add', '05_swap_xy', '06_swap_yx', '07_remove', '08_withdraw'];

function load(step) {
  const meta = JSON.parse(fs.readFileSync(new URL(`${step}.meta.json`, dir), 'utf8'));
  const proof = fs.readFileSync(new URL(`${step}.execution.txt`, dir), 'utf8').trim();
  const b = bindExecution(proof, { program: 'woo_dex.aleo', fn: meta.fn, inputs: meta.inputs });
  assert.equal(b.ok, true, b.error);
  const fut = b.futures.find((f) => f.program === 'woo_dex.aleo' && f.fn === meta.fn);
  return { meta, b, fut };
}

function ledger(init) {
  const m = new Map(Object.entries(init));
  return {
    get: (t, o) => m.get(`${t}|${o}`) ?? 0n,
    set: (t, o, v) => m.set(`${t}|${o}`, v),
    m,
  };
}

function call(step, from = CALLER, extra = {}) {
  const { meta, b, fut } = load(step);
  return {
    fn: meta.fn, from, publicInputs: b.publicInputs, futureArgs: fut.args,
    tokenName: meta.fn === 'deposit' || meta.fn === 'withdraw' ? (meta.inputs[0] === X ? X_NAME : Y_NAME) : undefined,
    height: 1n, ...extra,
  };
}

const ready = STEPS.every((s) => has(`${s}.meta.json`));

test('IDs de token são estáveis e diferentes', () => {
  assert.equal(tokenIdField(X_NAME), X);
  assert.equal(tokenIdField(Y_NAME), Y);
  assert.notEqual(X, Y);
  assert.equal(tokenIdField('native'), '0field');
});

test('isqrt128 = floor(sqrt(n)) exato (bug das 12 iterações corrigido)', () => {
  const ref = (n) => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
  assert.equal(isqrt128(0n), 0n);
  assert.equal(isqrt128(10000n), 100n);
  assert.equal(isqrt128(2000000n * 3000000n), 2449489n);          // antes: 1.464.845.114
  assert.equal(isqrt128(1000000n * 1000000n), 1000000n);           // antes: 244.141.989
  assert.equal(isqrt128(10n ** 24n), 10n ** 12n);                  // antes: estourava u64
  assert.equal(isqrt128((1n << 128n) - 1n), (1n << 64n) - 1n);
  for (let b = 1n; b < 128n; b++) for (const n of [(1n << b) - 1n, 1n << b, (1n << b) + 1n]) assert.equal(isqrt128(n), ref(n), `n=${n}`);
  for (let i = 0; i < 20000; i++) { let n = 0n; for (let j = 0; j < 4; j++) n = (n << 32n) | BigInt(Math.floor(Math.random() * 2 ** 32)); n >>= BigInt(Math.floor(Math.random() * 128)); assert.equal(isqrt128(n), ref(n)); }
});

test('deposit: chave do future = balance_key(token, remetente)', { skip: !has('01_deposit_x.meta.json') }, () => {
  const { fut } = load('01_deposit_x');
  assert.equal(fut.args[0], balanceKey(X, CALLER));
});

test('ATAQUE: prova de outra pessoa (remetente diferente) é recusada', { skip: !has('01_deposit_x.meta.json') }, () => {
  const st = emptyDexStorage();
  const L = ledger({ [`${X_NAME}|${OTHER}`]: 10_000_000n });
  const r = applyDexCall(st, L, call('01_deposit_x', OTHER));
  assert.equal(r.ok, false);
  assert.match(r.error, /não corresponde/);
  assert.deepEqual(st, emptyDexStorage(), 'nada pode mudar');
});

test('ATAQUE: nome de token trocado no deposit é recusado', { skip: !has('01_deposit_x.meta.json') }, () => {
  const st = emptyDexStorage();
  const L = ledger({ [`${Y_NAME}|${CALLER}`]: 10_000_000n });
  const r = applyDexCall(st, L, call('01_deposit_x', CALLER, { tokenName: Y_NAME }));
  assert.equal(r.ok, false);
});

test('deposit sem saldo fora do DEX é recusado e não muda nada', { skip: !has('01_deposit_x.meta.json') }, () => {
  const st = emptyDexStorage();
  const L = ledger({});
  const r = applyDexCall(st, L, call('01_deposit_x'));
  assert.equal(r.ok, false);
  assert.equal(Object.keys(st.balances).length, 0);
  assert.equal(L.m.size, 0);
});

test('fluxo completo com provas reais confere com a matemática do contrato', { skip: !ready && 'fixtures ainda não geradas' }, () => {
  const st = emptyDexStorage();
  const L = ledger({ [`${X_NAME}|${CALLER}`]: 5_000_000n, [`${Y_NAME}|${CALLER}`]: 5_000_000n });
  const pid = pairId(X, Y);
  const kx = balanceKey(X, CALLER), ky = balanceKey(Y, CALLER);
  const ok = (step, extra) => { const r = applyDexCall(st, L, call(step, CALLER, extra)); assert.equal(r.ok, true, `${step}: ${r.error}`); return r; };

  ok('01_deposit_x'); ok('02_deposit_y');
  assert.equal(st.balances[kx], '5000000'); assert.equal(L.get(X_NAME, CALLER), 0n);

  ok('03_init');
  const lpTotal = isqrt128(2_000_000n * 3_000_000n);
  assert.deepEqual(
    { rx: st.pools[pid].reserve_x, ry: st.pools[pid].reserve_y, ts: st.pools[pid].total_shares },
    { rx: '2000000', ry: '3000000', ts: lpTotal.toString() });
  assert.equal(lpSharesOf(st, CALLER)[pid], (lpTotal - 1000n).toString());

  // add 20000 X / 40000 Y: y_optimal = 20000*3000000/2000000 = 30000 <= 40000 → usa 20000 X e 30000 Y
  ok('04_add');
  assert.equal(st.pools[pid].reserve_x, '2020000');
  assert.equal(st.pools[pid].reserve_y, '3030000');

  // swap 10000 X → Y
  const out = (10000n * 997n * 3030000n) / (2020000n * 1000n + 10000n * 997n);
  const yBefore = BigInt(st.balances[ky]);
  ok('05_swap_xy');
  assert.equal(BigInt(st.balances[ky]) - yBefore, out);

  ok('06_swap_yx');
  ok('07_remove');
  ok('08_withdraw');
  assert.equal(L.get(X_NAME, CALLER), 1000n);

  // conservação: nada criado do nada
  const totX = L.get(X_NAME, CALLER) + BigInt(st.balances[kx]) + BigInt(st.pools[pid].reserve_x);
  const totY = L.get(Y_NAME, CALLER) + BigInt(st.balances[ky]) + BigInt(st.pools[pid].reserve_y);
  assert.equal(totX, 5_000_000n, 'total de X conservado');
  assert.equal(totY, 5_000_000n, 'total de Y conservado');
  assert.ok(dexBalancesOf(st, CALLER)[X_NAME]);
});

test('ATAQUE: swap com prazo vencido é recusado', { skip: !ready && 'fixtures ainda não geradas' }, () => {
  const st = emptyDexStorage();
  const L = ledger({ [`${X_NAME}|${CALLER}`]: 5_000_000n, [`${Y_NAME}|${CALLER}`]: 5_000_000n });
  for (const s of ['01_deposit_x', '02_deposit_y', '03_init']) assert.equal(applyDexCall(st, L, call(s)).ok, true);
  const r = applyDexCall(st, L, call('05_swap_xy', CALLER, { height: 4_000_001n }));
  assert.equal(r.ok, false); assert.match(r.error, /deadline|Prazo/);
});

test('ATAQUE: withdraw sem saldo no DEX não credita nada (saque duplo antigo)', { skip: !has('08_withdraw.meta.json') }, () => {
  const st = emptyDexStorage();
  const L = ledger({});
  const r = applyDexCall(st, L, call('08_withdraw'));
  assert.equal(r.ok, false);
  assert.equal(L.get(X_NAME, CALLER), 0n);
});

test('ATAQUE: argumentos do future adulterados são recusados', { skip: !has('03_init.meta.json') }, () => {
  const st = emptyDexStorage();
  const L = ledger({ [`${X_NAME}|${CALLER}`]: 5_000_000n, [`${Y_NAME}|${CALLER}`]: 5_000_000n });
  for (const s of ['01_deposit_x', '02_deposit_y']) applyDexCall(st, L, call(s));
  const c = call('03_init');
  c.futureArgs = [...c.futureArgs]; c.futureArgs[3] = '999999999'; // lp_total inflado
  const r = applyDexCall(st, L, c);
  assert.equal(r.ok, false);
  assert.equal(Object.keys(st.pools).length, 0);
});
