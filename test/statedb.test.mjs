// src/statedb.ts contra um Postgres real. Pula se TEST_DATABASE_URL não estiver definido.
// Ex.: TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/l3test?sslmode=disable npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { StateDB } from '../src/statedb.ts';

const url = process.env.TEST_DATABASE_URL;
const skip = !url && 'defina TEST_DATABASE_URL para rodar';
const mk = () => new pg.Pool({ connectionString: url, ssl: false });
const reset = async (p) => p.query('DROP TABLE IF EXISTS kv_store, token_balances, account_nonces');
const st = (b = {}, t = {}, n = {}, kv = {}) => ({ balances: b, tokenBalances: t, nonces: n, kv });

test('migra o formato antigo (JSONB) para as tabelas, exato acima de 2^53', { skip }, async () => {
  const p = mk(); await reset(p);
  await p.query('CREATE TABLE kv_store (key VARCHAR(255) PRIMARY KEY, value JSONB)');
  await p.query(`INSERT INTO kv_store VALUES ('balances', '{"a":"18446744073709551615","b":7}'), ('tokenBalances', '{"tk":{"a":"5"}}'), ('nonces', '{"a":3}'), ('contracts', '{"tk":{"owner":"a"}}')`);
  const db = new StateDB(p); await db.init();
  const l = await db.load(['contracts']);
  assert.equal(l.migrated, true);
  assert.deepEqual([l.balances, l.tokenBalances, l.nonces, l.kv.contracts], [{ a: 18446744073709551615n, b: 7n }, { tk: { a: 5n } }, { a: 3 }, { tk: { owner: 'a' } }]);
  const l2 = await new StateDB(p).load(['contracts']);
  assert.equal(l2.migrated, false);
  assert.deepEqual(l2.balances, l.balances);
  await p.end();
});

test('grava só o que mudou; apagar some do banco', { skip }, async () => {
  const p = mk(); await reset(p);
  const db = new StateDB(p); await db.init(); await db.load([]);
  const s = st({ a: 1n, b: 2n }, { tk: { a: 3n } }, { a: 1 });
  assert.equal((await db.save(s)).rows, 4);
  assert.equal((await db.save(s)).rows, 0);           // nada mudou: nenhuma escrita
  s.balances.a = 10n; delete s.tokenBalances.tk.a;
  assert.equal((await db.save(s)).rows, 2);
  const l = await new StateDB(p).load([]);
  assert.deepEqual([l.balances, l.tokenBalances], [{ a: 10n, b: 2n }, {}]);
  await p.end();
});

test('tudo ou nada: valor acima de u64 recusa a transação inteira', { skip }, async () => {
  const p = mk(); await reset(p);
  const db = new StateDB(p); await db.init(); await db.load([]);
  await db.save(st({ a: 1n }));
  await assert.rejects(db.save(st({ a: 2n, b: 18446744073709551616n })));
  const l = await new StateDB(p).load([]);
  assert.deepEqual(l.balances, { a: 1n });             // 'a' não mudou para 2
  assert.equal((await db.save(st({ a: 2n }))).rows, 1); // referência não foi corrompida pela falha
  await p.end();
});
