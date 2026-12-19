// Ponta a ponta contra nós RODANDO (não entra no `npm test`).
// Uso: SEQ_KEY=<chave do sequenciador> node test/e2e/node-e2e.mjs [http://127.0.0.1:8545] [http://127.0.0.1:8546]
import * as P from '@provablehq/sdk';
const [N1 = 'http://127.0.0.1:8545', N2 = 'http://127.0.0.1:8546'] = process.argv.slice(2);
const CHAIN = process.env.DEFAULT_CHAIN_ID || '1988';
const rpc = async (url, method, p) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [p] }) })).json();
const msg = (...a) => new TextEncoder().encode(`woo:v1:${CHAIN}:${a.join(':')}`);
let fails = 0; const ok = (c, t) => { console.log(`${c ? 'ok  ' : 'FALHA'} ${t}`); if (!c) fails++; };

const seq = P.PrivateKey.from_string(process.env.SEQ_KEY); const from = seq.to_address().to_string();
const bob = new P.PrivateKey().to_address().to_string();
const bal = async (u, a) => BigInt((await rpc(u, 'woo_getBalance', a)).result ?? -1);
const nonce = async (a) => (await rpc(N1, 'woo_getNonce', a)).result;
const send = async (to, amount, n, key = seq, f = from) => rpc(N1, 'woo_sendTransaction', { from: f, to, amount, nonce: n, signature: key.sign(msg(f, to, amount, n)).to_string() });

const b0 = await bal(N1, from); ok(b0 > 0n, `sequenciador tem gás: ${b0}`);
let n = await nonce(from);
let r = await send(bob, '1234', n); ok(!r.error, `transferência 1234 aceita ${r.error || ''}`);
ok(await bal(N1, bob) === 1234n, 'saldo do destino = 1234');
r = await send(bob, '1234', n); ok(!!r.error, `mesma assinatura/nonce de novo recusada: ${r.error}`);
r = await send(bob, '1', n + 5); ok(!!r.error, `nonce errado recusado: ${r.error}`);
for (const bad of ['1.5', '-5', '1e3', '0']) { r = await send(bob, bad, await nonce(from)); ok(!!r.error, `valor ${bad} recusado: ${r.error}`); }
const thief = new P.PrivateKey();
r = await send(bob, '10', await nonce(from), thief, from); ok(!!r.error, `assinatura de outra chave recusada: ${r.error}`);
r = await send(bob, '18446744073709551616', await nonce(from)); ok(!!r.error, `acima de u64 recusado: ${r.error}`);
r = await send(new P.PrivateKey().to_address().to_string(), (b0 * 10n).toString(), await nonce(from)); ok(!!r.error, `mais que o saldo recusado: ${r.error}`);
ok(await bal(N1, from) === b0 - 1234n - BigInt(process.env.EXECUTION_FEE || 0) || await bal(N1, from) === b0 - 1234n, `saldo do remetente bate: ${await bal(N1, from)}`);
await new Promise(r => setTimeout(r, 1500));
const h1 = await (await fetch(N1 + '/health')).json(), h2 = await (await fetch(N2 + '/health')).json();
ok(h2.mempool_size >= 1 || h2.current_batch > 1, `node2 recebeu a TX por P2P (mempool ${h2.mempool_size})`);
console.log(`node1 mempool=${h1.mempool_size} lote=${h1.current_batch}; node2 mempool=${h2.mempool_size} lote=${h2.current_batch}`);
console.log(fails ? `${fails} FALHA(S)` : 'TUDO OK'); process.exit(fails ? 1 : 0);
