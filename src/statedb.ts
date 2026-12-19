// Persistência do estado em tabelas (P1-11). Antes: o estado inteiro era regravado como JSONB
// em kv_store a cada mudança. Agora: saldos e nonces em tabelas com NUMERIC(20,0), e cada
// gravação escreve só o que mudou desde a última, tudo numa transação (ou tudo ou nada).
import { toJson, readStoredAmount, amountDict, nestedAmountDict } from './amount';

/** Token "" = saldo de gás (L3_STATE.balances). */
export const GAS = '';

export interface PersistedState {
    balances: Record<string, bigint>;
    tokenBalances: Record<string, Record<string, bigint>>;
    nonces: Record<string, number>;
    /** Outras partes guardadas inteiras em kv_store (contratos, anti-replay...). */
    kv: Record<string, unknown>;
}

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kv_store (key VARCHAR(255) PRIMARY KEY, value JSONB);
CREATE TABLE IF NOT EXISTS token_balances (
    token  TEXT NOT NULL,
    owner  TEXT NOT NULL,
    amount NUMERIC(20,0) NOT NULL CHECK (amount >= 0 AND amount <= 18446744073709551615),
    PRIMARY KEY (token, owner)
);
CREATE TABLE IF NOT EXISTS account_nonces (
    owner TEXT PRIMARY KEY,
    nonce BIGINT NOT NULL CHECK (nonce >= 0)
);
`;

type Q = { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> };
type PoolLike = Q & { connect: () => Promise<Q & { release: () => void }> };

/** Chaves do que já está gravado, com o valor gravado (para escrever só a diferença). */
interface Snapshot { bal: Map<string, string>; nonce: Map<string, string>; kv: Map<string, string> }
const key2 = (t: string, o: string) => `${t}\u0000${o}`;

export class StateDB {
    private saved: Snapshot = { bal: new Map(), nonce: new Map(), kv: new Map() };
    private chain: Promise<unknown> = Promise.resolve();
    private flagged = false;
    constructor(private pool: PoolLike) {}

    async init() { await this.pool.query(SCHEMA_SQL); }

    /**
     * Lê o estado. Se as tabelas novas ainda não foram usadas (flag state_v2 ausente),
     * lê o formato antigo de kv_store ('balances', 'tokenBalances', 'nonces') e grava nas tabelas.
     */
    async load(kvKeys: string[]): Promise<PersistedState & { migrated: boolean; fresh?: boolean }> {
        const flag = await this.pool.query(`SELECT 1 FROM kv_store WHERE key = 'state_v2'`);
        this.flagged = flag.rows.length > 0;
        const kvRows = await this.pool.query(`SELECT key, value FROM kv_store WHERE key = ANY($1)`, [[...kvKeys, 'balances', 'tokenBalances', 'nonces']]);
        const kvAll: Record<string, any> = Object.fromEntries(kvRows.rows.map((r: any) => [r.key, r.value]));
        const kv: Record<string, unknown> = {};
        for (const k of kvKeys) if (k in kvAll) kv[k] = kvAll[k];

        if (!flag.rows.length) {
            // Banco novo (nem estado antigo): quem chama decide o estado inicial (ex.: gás do sequenciador).
            if (!('balances' in kvAll) && !('tokenBalances' in kvAll) && !('nonces' in kvAll)) {
                for (const k of kvKeys) this.saved.kv.set(k, toJson(kv[k] ?? null));
                return { balances: {}, tokenBalances: {}, nonces: {}, kv, migrated: false, fresh: true } as any;
            }
            const st: PersistedState = {
                balances: amountDict(kvAll.balances, 'gas/'),
                tokenBalances: nestedAmountDict(kvAll.tokenBalances),
                nonces: Object.fromEntries(Object.entries(kvAll.nonces || {}).map(([k, v]) => [k, Number(v) || 0])),
                kv,
            };
            for (const k of kvKeys) this.saved.kv.set(k, toJson(kv[k] ?? null));
            await this.save(st, { markMigrated: true });
            return { ...st, migrated: true };
        }

        const st: PersistedState = { balances: {}, tokenBalances: {}, nonces: {}, kv };
        const bal = await this.pool.query(`SELECT token, owner, amount::text AS amount FROM token_balances`);
        for (const r of bal.rows) {
            const v = readStoredAmount(r.amount, `${r.token}/${r.owner}`);
            if (r.token === GAS) st.balances[r.owner] = v;
            else (st.tokenBalances[r.token] ??= {})[r.owner] = v;
            this.saved.bal.set(key2(r.token, r.owner), v.toString());
        }
        const non = await this.pool.query(`SELECT owner, nonce::text AS nonce FROM account_nonces`);
        for (const r of non.rows) { st.nonces[r.owner] = Number(r.nonce); this.saved.nonce.set(r.owner, String(r.nonce)); }
        for (const k of kvKeys) this.saved.kv.set(k, toJson(kv[k] ?? null));
        return { ...st, migrated: false };
    }

    /** Grava só o que mudou, numa transação. Chamadas simultâneas entram em fila (uma por vez). */
    save(st: PersistedState, opts: { markMigrated?: boolean } = {}): Promise<{ rows: number }> {
        const run = this.chain.then(() => this.saveNow(st, opts));
        this.chain = run.catch(() => {});
        return run;
    }

    private async saveNow(st: PersistedState, opts: { markMigrated?: boolean }) {
        const bal = new Map<string, [string, string, string]>();
        for (const [o, v] of Object.entries(st.balances)) bal.set(key2(GAS, o), [GAS, o, v.toString()]);
        for (const [t, m] of Object.entries(st.tokenBalances)) for (const [o, v] of Object.entries(m || {})) bal.set(key2(t, o), [t, o, v.toString()]);

        const upB: [string, string, string][] = [], delB: [string, string][] = [];
        for (const [k, row] of bal) if (this.saved.bal.get(k) !== row[2]) upB.push(row);
        for (const k of this.saved.bal.keys()) if (!bal.has(k)) { const [t, o] = k.split('\u0000'); delB.push([t, o]); }

        const upN: [string, string][] = [];
        for (const [o, n] of Object.entries(st.nonces)) { const s = String(n); if (this.saved.nonce.get(o) !== s) upN.push([o, s]); }

        const upK: [string, string][] = [];
        for (const [k, v] of Object.entries(st.kv)) { const j = toJson(v ?? null); if (this.saved.kv.get(k) !== j) upK.push([k, j]); }

        const total = upB.length + delB.length + upN.length + upK.length;
        const mark = opts.markMigrated || !this.flagged; // a 1ª gravação marca o formato novo
        if (!total && !mark) return { rows: 0 };

        const c = await this.pool.connect();
        try {
            await c.query('BEGIN');
            if (upB.length) await c.query(
                `INSERT INTO token_balances (token, owner, amount)
                 SELECT * FROM UNNEST($1::text[], $2::text[], $3::numeric[])
                 ON CONFLICT (token, owner) DO UPDATE SET amount = EXCLUDED.amount`,
                [upB.map(r => r[0]), upB.map(r => r[1]), upB.map(r => r[2])]);
            if (delB.length) await c.query(
                `DELETE FROM token_balances t USING UNNEST($1::text[], $2::text[]) AS d(token, owner)
                 WHERE t.token = d.token AND t.owner = d.owner`,
                [delB.map(r => r[0]), delB.map(r => r[1])]);
            if (upN.length) await c.query(
                `INSERT INTO account_nonces (owner, nonce) SELECT * FROM UNNEST($1::text[], $2::bigint[])
                 ON CONFLICT (owner) DO UPDATE SET nonce = EXCLUDED.nonce`,
                [upN.map(r => r[0]), upN.map(r => r[1])]);
            for (const [k, j] of upK) await c.query(
                `INSERT INTO kv_store (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [k, j]);
            if (mark) await c.query(
                `INSERT INTO kv_store (key, value) VALUES ('state_v2', to_jsonb(now()::text)) ON CONFLICT (key) DO NOTHING`);
            await c.query('COMMIT');
        } catch (e) {
            await c.query('ROLLBACK').catch(() => {});
            throw e;
        } finally { c.release(); }

        // só depois do COMMIT: o que está gravado passa a ser a referência
        for (const r of upB) this.saved.bal.set(key2(r[0], r[1]), r[2]);
        for (const [t, o] of delB) this.saved.bal.delete(key2(t, o));
        for (const [o, s] of upN) this.saved.nonce.set(o, s);
        for (const [k, j] of upK) this.saved.kv.set(k, j);
        this.flagged = true;
        return { rows: total };
    }
}
