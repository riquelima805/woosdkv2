// Motor do DEX (woo_dex.aleo) no nó L3.
//
// Regra: o estado muda SÓ pelo que a prova diz. Para cada função:
//   1. recalculamos aqui, a partir dos inputs públicos da prova e do remetente (`from`),
//      os argumentos que o `finalize` deveria receber (chaves BHP256, pair_id, lp_total...);
//   2. comparamos com os argumentos do future da execução verificada. Como `self.caller`
//      entra nas chaves, isso prova que quem gerou a prova é o `from` que assinou a TX;
//   3. executamos o `finalize` com a MESMA aritmética do contrato (BigInt, divisão inteira,
//      os mesmos asserts). Se qualquer assert falhar, nada muda (tudo ou nada).
//
// Fórmulas conferidas contra `leo run` (Leo 4.0.2) e contra provas reais em test/fixtures/dex/.

import * as P from '@provablehq/sdk';

export const DEX_PROGRAM = 'woo_dex.aleo';
export const MINIMUM_LIQUIDITY = 1000n;
export const MINIMUM_LP_MINT = 100n;
export const MIN_SEED = 1_000_000n;
export const U64_MAX = 18_446_744_073_709_551_615n;
export const DEAD_ADDRESS = 'aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc';
/** Token nativo (gás da L3). */
export const NATIVE_TOKEN = 'native';
export const NATIVE_FIELD = '0field';

// ───────────────────────── hashes iguais aos do contrato ─────────────────────────

let _bhp: any = null;
const bhp = () => (_bhp ??= new (P as any).BHP256());

/** BHP256::hash_to_field(x) do Leo, para x do tipo field. */
export function bhpField(field: string): string {
    return bhp().hash((P as any).Plaintext.fromString(asField(field)).toBitsLe()).toString();
}

function addFields(a: string, b: string): string {
    return (P as any).Field.fromString(asField(a)).add((P as any).Field.fromString(asField(b))).toString();
}

function addressToField(addr: string): string {
    return (P as any).Address.from_string(addr).toField().toString();
}

/** balance_key(token_id, user) e lp_key(pair_id, user): mesma fórmula no contrato. */
export function balanceKey(tokenId: string, user: string): string {
    return bhpField(addFields(bhpField(tokenId), addressToField(user)));
}
export const lpKey = balanceKey;

/** canonical_pair_id(token_x, token_y). */
export function pairId(tokenX: string, tokenY: string): string {
    return bhpField(addFields(bhpField(tokenX), asField(tokenY)));
}

/**
 * ID (field) de um token da L3 a partir do nome do contrato ("meutoken.aleo").
 * Regra única do WooSDK: bytes UTF-8 do nome → inteiro (big-endian) → BHP256.
 * A carteira e o explorer devem pedir este valor ao nó (`woo_tokenId`), nunca inventar outro.
 */
export function tokenIdField(name: string): string {
    if (name === NATIVE_TOKEN) return NATIVE_FIELD;
    const bytes = new TextEncoder().encode(name);
    if (bytes.length === 0 || bytes.length > 31) throw new Error('Nome de token deve ter de 1 a 31 bytes.');
    let n = 0n;
    for (const b of bytes) n = (n << 8n) | BigInt(b);
    return bhpField(`${n}field`);
}

// ───────────────────────── utilidades numéricas ─────────────────────────

/** "123field" | "123" → "123field". */
export function asField(v: unknown): string {
    const s = stripType(v);
    if (!/^[0-9]+$/.test(s)) throw new Error(`field inválido: ${String(v)}`);
    return `${s}field`;
}

/** Remove visibilidade e sufixo de tipo: "5u64.public" → "5", "7field" → "7". */
export function stripType(v: unknown): string {
    return String(v ?? '').trim()
        .replace(/\.(public|private)$/, '')
        .replace(/(u8|u16|u32|u64|u128|i8|i16|i32|i64|i128|field|group|scalar)$/, '');
}

function u64(v: unknown, what: string): bigint {
    const s = stripType(v);
    if (!/^[0-9]+$/.test(s)) throw new DexError(`${what} inválido`);
    const n = BigInt(s);
    if (n > U64_MAX) throw new DexError(`${what} maior que u64`);
    return n;
}

function fieldBig(f: string): bigint { return BigInt(stripType(f)); }

/** safe_u128_to_u64 do contrato. */
function toU64(n: bigint): bigint {
    check(n <= U64_MAX, 'estouro u64');
    return n;
}

/** isqrt128 do contrato (corrigido): floor(sqrt(n)) exato para todo u128, passo a passo igual ao Leo. */
export function isqrt128(n: bigint): bigint {
    check(n >= 0n && n < (1n << 128n), 'estouro u128');
    const z = n === 0n;
    const n1 = z ? 1n : n;
    let m = n1, sh = 0n;
    for (const k of [64n, 32n, 16n, 8n, 4n, 2n, 1n]) { if (m >= (1n << k)) { m >>= k; sh += k; } }
    let x = 1n << ((sh + 2n) / 2n);
    for (let i = 0; i < 8; i++) { const y = (x + n1 / x) / 2n; if (y < x) x = y; }
    return toU64(z ? 0n : x);
}

export class DexError extends Error {}
function check(cond: boolean, msg: string): asserts cond {
    if (!cond) throw new DexError(msg);
}

// ───────────────────────── estado ─────────────────────────

export interface PoolState { reserve_x: string; reserve_y: string; total_shares: string; token_x: string; token_y: string; }

/** Espelho dos mappings do contrato. Valores u64 guardados como string decimal (JSON sem perda). */
export interface DexStorage {
    balances: Record<string, string>;
    pools: Record<string, PoolState>;
    lp_shares: Record<string, string>;
    /** token_id (field) → nome do contrato do token na L3 */
    token_registry: Record<string, string>;
    /** chave de lp_shares → { pair_id, owner } para a carteira listar posições */
    lp_index: Record<string, { pair: string; owner: string }>;
    /** chave de balances → { token, owner } para a carteira listar saldos */
    balance_index: Record<string, { token: string; owner: string }>;
}

export function emptyDexStorage(): DexStorage {
    return { balances: {}, pools: {}, lp_shares: {}, token_registry: {}, lp_index: {}, balance_index: {} };
}

/** Saldos "fora" do DEX que deposit/withdraw movem. Implementado pelo nó (rpc.ts). */
export interface TokenLedger {
    get(token: string, owner: string): bigint;
    set(token: string, owner: string, value: bigint): void;
}

export interface DexCall {
    fn: string;
    from: string;
    /** inputs públicos da raiz da execução verificada (bindExecution.publicInputs) */
    publicInputs: string[];
    /** argumentos do future de woo_dex.aleo/fn (bindExecution.futures) */
    futureArgs: string[];
    /** nome do contrato do token, só para deposit/withdraw (extra declarado pelo cliente, conferido aqui) */
    tokenName?: string;
    /** "altura" atual da L3 para conferir deadline (o nó usa o número do lote) */
    height: bigint;
}

export interface DexResult { ok: boolean; error?: string; event?: Record<string, string>; }

// ───────────────────────── execução ─────────────────────────

/**
 * Aplica uma chamada ao DEX. Tudo ou nada: trabalha sobre cópias e só grava se todos os asserts passarem.
 * `storage` e `ledger` são alterados apenas em caso de sucesso.
 */
export function applyDexCall(storage: DexStorage, ledger: TokenLedger, call: DexCall): DexResult {
    const s: DexStorage = structuredClone(storage);
    const pending = new Map<string, bigint>(); // mudanças no ledger, aplicadas no fim
    const L = {
        get: (t: string, o: string) => pending.get(`${t}\u0000${o}`) ?? ledger.get(t, o),
        set: (t: string, o: string, v: bigint) => { pending.set(`${t}\u0000${o}`, v); },
    };
    let event: Record<string, string>;
    try {
        event = run(s, L, call);
    } catch (e: any) {
        if (e instanceof DexError) return { ok: false, error: e.message };
        return { ok: false, error: `Erro interno do DEX: ${e?.message ?? e}` };
    }
    for (const [k, v] of pending) { const [t, o] = k.split('\u0000'); ledger.set(t, o, v); }
    Object.assign(storage, s);
    return { ok: true, event };
}

function sameArgs(got: string[], expected: string[]): boolean {
    if (got.length !== expected.length) return false;
    return got.every((g, i) => stripType(g) === stripType(expected[i]));
}

function requireFuture(call: DexCall, expected: string[]) {
    check(sameArgs(call.futureArgs, expected),
        'A prova não corresponde a esta chamada (chaves/argumentos do finalize diferentes do esperado para este remetente).');
}

const get = (m: Record<string, string>, k: string) => (m[k] === undefined ? undefined : BigInt(m[k]));
const put = (m: Record<string, string>, k: string, v: bigint) => { m[k] = v.toString(); };

function getPool(s: DexStorage, id: string) {
    const p = s.pools[id];
    if (!p) return undefined;
    return { reserve_x: BigInt(p.reserve_x), reserve_y: BigInt(p.reserve_y), total_shares: BigInt(p.total_shares), token_x: p.token_x, token_y: p.token_y };
}
function setPool(s: DexStorage, id: string, p: { reserve_x: bigint; reserve_y: bigint; total_shares: bigint; token_x: string; token_y: string }) {
    s.pools[id] = { reserve_x: p.reserve_x.toString(), reserve_y: p.reserve_y.toString(), total_shares: p.total_shares.toString(), token_x: p.token_x, token_y: p.token_y };
}

function setBalance(s: DexStorage, key: string, token: string, owner: string, v: bigint) {
    put(s.balances, key, v);
    s.balance_index[key] = { token, owner };
}
function setLp(s: DexStorage, key: string, pair: string, owner: string, v: bigint) {
    put(s.lp_shares, key, v);
    s.lp_index[key] = { pair, owner };
}

function run(s: DexStorage, L: TokenLedger, c: DexCall): Record<string, string> {
    const I = c.publicInputs;
    const from = c.from;

    switch (c.fn) {
    case 'deposit':
    case 'withdraw': {
        check(I.length === 2, 'inputs inválidos');
        const tokenId = asField(I[0]);
        const amount = u64(I[1], 'amount');
        check(!!c.tokenName, 'Informe o contrato do token (inputs[2]).');
        check(tokenIdField(c.tokenName!) === tokenId, `token_id não corresponde a ${c.tokenName}.`);
        const key = balanceKey(tokenId, from);
        requireFuture(c, [key, amount.toString()]);
        // function: assert(amount > 0)
        check(amount > 0n, 'amount deve ser > 0');
        s.token_registry[tokenId] = c.tokenName!;

        const cur = get(s.balances, key);
        if (c.fn === 'deposit') {
            const outside = L.get(c.tokenName!, from);
            check(outside >= amount, `Saldo insuficiente de ${c.tokenName}: tem ${outside}, pediu ${amount}.`);
            L.set(c.tokenName!, from, outside - amount);
            setBalance(s, key, tokenId, from, toU64((cur ?? 0n) + amount));
        } else {
            check(cur !== undefined, 'Sem saldo no DEX.');          // balances.get(key)
            check(cur! >= amount, 'Saldo insuficiente no DEX.');
            setBalance(s, key, tokenId, from, cur! - amount);
            L.set(c.tokenName!, from, L.get(c.tokenName!, from) + amount);
        }
        return { action: c.fn, token: c.tokenName!, amount: amount.toString(), user: from };
    }

    case 'initialize_pool': {
        check(I.length === 4, 'inputs inválidos');
        const tx = asField(I[0]), ty = asField(I[1]);
        const ax = u64(I[2], 'amount_x'), ay = u64(I[3], 'amount_y');
        check(ax >= MIN_SEED && ay >= MIN_SEED, `Cada lado precisa de pelo menos ${MIN_SEED}.`);
        check(fieldBig(tx) !== fieldBig(ty) && fieldBig(tx) < fieldBig(ty), 'token_x deve ser menor que token_y.');
        const pid = pairId(tx, ty);
        const kx = balanceKey(tx, from), ky = balanceKey(ty, from);
        const lpTotal = isqrt128(ax * ay);
        requireFuture(c, [pid, tx, ty, lpTotal.toString(), kx, ax.toString(), ky, ay.toString(), from]);

        const existing = getPool(s, pid);
        check(!existing || existing.total_shares === 0n, 'Pool já existe.');
        check(lpTotal > MINIMUM_LIQUIDITY, 'Liquidez inicial pequena demais.');
        const lpToCaller = lpTotal - MINIMUM_LIQUIDITY;
        check(lpToCaller > MINIMUM_LP_MINT, 'Liquidez inicial pequena demais.');
        const bx = get(s.balances, kx); check(bx !== undefined && bx >= ax, 'Saldo X insuficiente no DEX.');
        setBalance(s, kx, tx, from, bx! - ax);
        const by = get(s.balances, ky); check(by !== undefined && by >= ay, 'Saldo Y insuficiente no DEX.');
        setBalance(s, ky, ty, from, by! - ay);
        setPool(s, pid, { reserve_x: ax, reserve_y: ay, total_shares: lpTotal, token_x: tx, token_y: ty });
        setLp(s, lpKey(pid, DEAD_ADDRESS), pid, DEAD_ADDRESS, MINIMUM_LIQUIDITY);
        setLp(s, lpKey(pid, from), pid, from, lpToCaller);
        return { action: 'initialize_pool', pair: pid, amount_x: ax.toString(), amount_y: ay.toString(), lp_total: lpTotal.toString() };
    }

    case 'add_liquidity': {
        check(I.length === 7, 'inputs inválidos');
        const tx = asField(I[0]), ty = asField(I[1]);
        const xd = u64(I[2], 'amount_x_desired'), yd = u64(I[3], 'amount_y_desired');
        const xmin = u64(I[4], 'amount_x_min'), ymin = u64(I[5], 'amount_y_min'), lpMin = u64(I[6], 'lp_min');
        check(xd > 0n && yd > 0n, 'Valores devem ser > 0.');
        check(xd >= xmin && yd >= ymin, 'Mínimos maiores que os valores.');
        check(fieldBig(tx) < fieldBig(ty), 'token_x deve ser menor que token_y.');
        const pid = pairId(tx, ty);
        const kx = balanceKey(tx, from), ky = balanceKey(ty, from), clp = lpKey(pid, from);
        requireFuture(c, [pid, xd.toString(), yd.toString(), xmin.toString(), ymin.toString(), lpMin.toString(), kx, ky, clp]);

        const pool = getPool(s, pid); check(!!pool, 'Pool não existe.');
        check(pool!.total_shares > 0n && pool!.reserve_x > 0n && pool!.reserve_y > 0n, 'Pool vazia.');
        const yOpt = toU64(xd * pool!.reserve_y / pool!.reserve_x);
        const xFromY = toU64(yd * pool!.reserve_x / pool!.reserve_y);
        const ax = yOpt <= yd ? xd : xFromY;
        const ay = yOpt <= yd ? yOpt : yd;
        check(ax >= xmin && ay >= ymin, 'Slippage: abaixo do mínimo.');
        const lpX = toU64(ax * pool!.total_shares / pool!.reserve_x);
        const lpY = toU64(ay * pool!.total_shares / pool!.reserve_y);
        const minted = lpX < lpY ? lpX : lpY;
        check(minted >= lpMin, 'LP abaixo do mínimo pedido.');
        check(minted > MINIMUM_LP_MINT, 'LP pequeno demais.');
        const bx = get(s.balances, kx); check(bx !== undefined && bx >= ax, 'Saldo X insuficiente no DEX.');
        setBalance(s, kx, tx, from, bx! - ax);
        const by = get(s.balances, ky); check(by !== undefined && by >= ay, 'Saldo Y insuficiente no DEX.');
        setBalance(s, ky, ty, from, by! - ay);
        setLp(s, clp, pid, from, toU64((get(s.lp_shares, clp) ?? 0n) + minted));
        const nrx = toU64(pool!.reserve_x + ax), nry = toU64(pool!.reserve_y + ay), nts = toU64(pool!.total_shares + minted);
        check(nrx * nry >= pool!.reserve_x * pool!.reserve_y, 'Invariante k violado.');
        setPool(s, pid, { reserve_x: nrx, reserve_y: nry, total_shares: nts, token_x: pool!.token_x, token_y: pool!.token_y });
        return { action: 'add_liquidity', pair: pid, amount_x: ax.toString(), amount_y: ay.toString(), lp_minted: minted.toString() };
    }

    case 'remove_liquidity': {
        check(I.length === 5, 'inputs inválidos');
        const tx = asField(I[0]), ty = asField(I[1]);
        const shares = u64(I[2], 'shares'), xmin = u64(I[3], 'amount_x_min'), ymin = u64(I[4], 'amount_y_min');
        check(shares > 0n, 'shares deve ser > 0');
        check(fieldBig(tx) < fieldBig(ty), 'token_x deve ser menor que token_y.');
        const pid = pairId(tx, ty);
        const kx = balanceKey(tx, from), ky = balanceKey(ty, from), clp = lpKey(pid, from);
        requireFuture(c, [pid, clp, shares.toString(), xmin.toString(), ymin.toString(), kx, ky]);

        const pool = getPool(s, pid); check(!!pool && pool.total_shares > 0n, 'Pool não existe.');
        const mine = get(s.lp_shares, clp); check(mine !== undefined && mine >= shares, 'LP insuficiente.');
        const ax = toU64(shares * pool!.reserve_x / pool!.total_shares);
        const ay = toU64(shares * pool!.reserve_y / pool!.total_shares);
        check(ax >= xmin && ay >= ymin, 'Slippage: abaixo do mínimo.');
        setLp(s, clp, pid, from, mine! - shares);
        setBalance(s, kx, tx, from, toU64((get(s.balances, kx) ?? 0n) + ax));
        setBalance(s, ky, ty, from, toU64((get(s.balances, ky) ?? 0n) + ay));
        check(pool!.reserve_x >= ax && pool!.reserve_y >= ay && pool!.total_shares >= shares, 'estouro');
        const nrx = pool!.reserve_x - ax, nry = pool!.reserve_y - ay, nts = pool!.total_shares - shares;
        check(nts >= MINIMUM_LIQUIDITY, 'A pool não pode ficar abaixo da liquidez mínima.');
        check(nrx > 0n && nry > 0n, 'Reserva não pode zerar.');
        setPool(s, pid, { reserve_x: nrx, reserve_y: nry, total_shares: nts, token_x: pool!.token_x, token_y: pool!.token_y });
        return { action: 'remove_liquidity', pair: pid, shares_burned: shares.toString(), amount_x: ax.toString(), amount_y: ay.toString() };
    }

    case 'swap_x_for_y':
    case 'swap_y_for_x': {
        check(I.length === 5, 'inputs inválidos');
        const xToY = c.fn === 'swap_x_for_y';
        const tx = asField(I[0]), ty = asField(I[1]);
        const amtIn = u64(I[2], 'amount_in'), minOut = u64(I[3], 'amount_out_min');
        const dl = stripType(I[4]); check(/^[0-9]+$/.test(dl), 'deadline inválido');
        const deadline = BigInt(dl);
        check(amtIn > 0n, 'amount_in deve ser > 0');
        check(fieldBig(tx) < fieldBig(ty), 'token_x deve ser menor que token_y.');
        const pid = pairId(tx, ty);
        const kx = balanceKey(tx, from), ky = balanceKey(ty, from);
        const kIn = xToY ? kx : ky, kOut = xToY ? ky : kx;
        requireFuture(c, [deadline.toString(), pid, kIn, amtIn.toString(), minOut.toString(), kOut]);

        check(c.height <= deadline, 'Prazo (deadline) vencido.');
        const pool = getPool(s, pid); check(!!pool, 'Pool não existe.');
        check(pool!.reserve_x > 0n && pool!.reserve_y > 0n, 'Pool vazia.');
        const resIn = xToY ? pool!.reserve_x : pool!.reserve_y;
        const resOut = xToY ? pool!.reserve_y : pool!.reserve_x;
        const balIn = get(s.balances, kIn); check(balIn !== undefined && balIn >= amtIn, 'Saldo insuficiente no DEX.');
        const inFee = amtIn * 997n;
        const out = toU64((inFee * resOut) / (resIn * 1000n + inFee));
        check(out >= minOut, 'Slippage: saída abaixo do mínimo.');
        check(out > 0n, 'Saída zero.');
        check(out < resOut, 'Liquidez insuficiente.');
        const tokIn = xToY ? tx : ty, tokOut = xToY ? ty : tx;
        setBalance(s, kIn, tokIn, from, balIn! - amtIn);
        setBalance(s, kOut, tokOut, from, toU64((get(s.balances, kOut) ?? 0n) + out));
        const nIn = toU64(resIn + amtIn), nOut = resOut - out;
        check(nIn * nOut >= resIn * resOut, 'Invariante k violado.');
        setPool(s, pid, {
            reserve_x: xToY ? nIn : nOut, reserve_y: xToY ? nOut : nIn,
            total_shares: pool!.total_shares, token_x: pool!.token_x, token_y: pool!.token_y,
        });
        return { action: 'swap', direction: xToY ? 'x_for_y' : 'y_for_x', pair: pid, amount_in: amtIn.toString(), amount_out: out.toString() };
    }

    default:
        throw new DexError(`Função do DEX desconhecida: ${c.fn}`);
    }
}

// ───────────────────────── leitura para carteira/explorer ─────────────────────────

export function dexBalancesOf(s: DexStorage, owner: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, meta] of Object.entries(s.balance_index)) {
        if (meta.owner !== owner) continue;
        const v = s.balances[k];
        if (v && v !== '0') out[s.token_registry[meta.token] || meta.token] = v;
    }
    return out;
}

export function lpSharesOf(s: DexStorage, owner: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, meta] of Object.entries(s.lp_index)) {
        if (meta.owner !== owner) continue;
        const v = s.lp_shares[k];
        if (v && v !== '0') out[meta.pair] = v;
    }
    return out;
}
