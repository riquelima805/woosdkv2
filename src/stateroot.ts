// Raiz de estado da L3 (P1-14). Antes: keccak só dos saldos de gás, cortado em 60 bits.
// Agora: árvore Merkle de profundidade fixa (32) com Poseidon2 nativo da Aleo, sobre TODO o estado
// (gás, tokens, nonces, saldos/pools/LP do DEX). A mesma conta é refeita no Leo
// (`aleo programs/woo_state_proof.leo`), base da saída de emergência (P1-15).
//
// Folha  = Poseidon2::hash_to_field(Leaf { kind, a, b, v })
// Nó     = Poseidon2::hash_to_field(Node { l, r })
// Vazio  = 0field; vazio de nível i+1 = Node(vazio_i, vazio_i)
// Folhas ordenadas por (kind, a, b) como inteiros: a raiz não depende da ordem do objeto em memória.
import * as P from '@provablehq/sdk';
import { tokenIdField } from './dex';

const SDK: any = P;
export const DEPTH = 32;

export const KIND = { GAS: 1n, TOKEN: 2n, NONCE: 3n, DEX_BALANCE: 4n, DEX_POOL: 5n, DEX_LP: 6n, WITHDRAWN: 7n } as const;

let _h: any = null;
const pos = () => (_h ??= new SDK.Poseidon2());
const H = (s: string): bigint => BigInt(pos().hash(SDK.Plaintext.fromString(s).toFields()).toString().replace('field', ''));

export interface Leaf { kind: bigint; a: bigint; b: bigint; v: bigint }

export const leafHash = (l: Leaf) => H(`{ kind: ${l.kind}field, a: ${l.a}field, b: ${l.b}field, v: ${l.v}field }`);
export const nodeHash = (l: bigint, r: bigint) => H(`{ l: ${l}field, r: ${r}field }`);

let _zero: bigint[] | null = null;
/** zero[i] = raiz de uma subárvore vazia de altura i. */
export function zeroHashes(): bigint[] {
    if (_zero) return _zero;
    const z = [0n];
    for (let i = 0; i < DEPTH; i++) z.push(nodeHash(z[i], z[i]));
    return (_zero = z);
}

const fieldOf = (s: string) => BigInt(String(s).replace(/\.(public|private)$/, '').replace(/field$/, ''));

/** Endereço Aleo → field (coordenada x), igual ao `addr as field` do Leo. null se inválido. */
export function addressField(addr: string): bigint | null {
    try { return BigInt(SDK.Address.from_string(addr).toField().toString().replace('field', '')); } catch { return null; }
}

/** ID (field) de um token pelo nome. Nomes > 31 bytes: Poseidon2 dos pedaços de 31 bytes. */
export function tokenField(name: string): bigint {
    try { return fieldOf(tokenIdField(name)); } catch { /* nome longo */ }
    const bytes = new TextEncoder().encode(name);
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += 31) {
        let n = 0n; for (const b of bytes.slice(i, i + 31)) n = (n << 8n) | BigInt(b);
        parts.push(`${n}field`);
    }
    return H(`[${parts.join(', ')}]`);
}

export interface StateView {
    balances: Record<string, bigint>;
    tokenBalances: Record<string, Record<string, bigint>>;
    nonces: Record<string, number>;
    /** total já pedido para sacar por endereço (só cresce); o contrato paga até este valor */
    withdrawn?: Record<string, bigint>;
    dex?: { balances: Record<string, string>; pools: Record<string, { reserve_x: string; reserve_y: string; total_shares: string; token_x: string; token_y: string }>; lp_shares: Record<string, string> };
}

/** Todas as folhas do estado, já ordenadas. Saldos zero não entram (igual a "ausente"). */
export function stateLeaves(st: StateView): Leaf[] {
    const out: Leaf[] = [];
    const tok = new Map<string, bigint>();
    const add = (kind: bigint, a: bigint | null, b: bigint, v: bigint) => { if (a !== null && v !== 0n) out.push({ kind, a, b, v }); };
    for (const [o, v] of Object.entries(st.balances || {})) add(KIND.GAS, addressField(o), 0n, BigInt(v));
    for (const [t, m] of Object.entries(st.tokenBalances || {})) {
        if (!tok.has(t)) tok.set(t, tokenField(t));
        for (const [o, v] of Object.entries(m || {})) add(KIND.TOKEN, addressField(o), tok.get(t)!, BigInt(v));
    }
    for (const [o, n] of Object.entries(st.nonces || {})) add(KIND.NONCE, addressField(o), 0n, BigInt(n));
    for (const [o, v] of Object.entries(st.withdrawn || {})) add(KIND.WITHDRAWN, addressField(o), 0n, BigInt(v));
    if (st.dex) {
        for (const [k, v] of Object.entries(st.dex.balances || {})) add(KIND.DEX_BALANCE, fieldOf(k), 0n, BigInt(v));
        for (const [k, v] of Object.entries(st.dex.lp_shares || {})) add(KIND.DEX_LP, fieldOf(k), 0n, BigInt(v));
        for (const [k, p] of Object.entries(st.dex.pools || {})) {
            const ph = H(`{ reserve_x: ${p.reserve_x}u64, reserve_y: ${p.reserve_y}u64, total_shares: ${p.total_shares}u64, token_x: ${p.token_x.replace(/field$/, '')}field, token_y: ${p.token_y.replace(/field$/, '')}field }`);
            add(KIND.DEX_POOL, fieldOf(k), 0n, ph);
        }
    }
    out.sort((x, y) => (x.kind !== y.kind ? (x.kind < y.kind ? -1 : 1) : x.a !== y.a ? (x.a < y.a ? -1 : 1) : x.b === y.b ? 0 : x.b < y.b ? -1 : 1));
    return out;
}

export interface Tree { root: bigint; leaves: Leaf[]; levels: bigint[][] }

/** Árvore de profundidade DEPTH; só guarda os nós não vazios (O(n) hashes + DEPTH). */
export function buildStateTree(st: StateView): Tree {
    const z = zeroHashes();
    const leaves = stateLeaves(st);
    if (leaves.length > 2 ** DEPTH) throw new Error('Estado maior que a árvore.');
    const levels: bigint[][] = [leaves.map(leafHash)];
    for (let i = 0; i < DEPTH; i++) {
        const cur = levels[i], next: bigint[] = [];
        for (let j = 0; j < cur.length; j += 2) next.push(nodeHash(cur[j], j + 1 < cur.length ? cur[j + 1] : z[i]));
        levels.push(next);
    }
    return { root: levels[DEPTH][0] ?? z[DEPTH], leaves, levels };
}

export const stateRoot = (st: StateView) => `${buildStateTree(st).root}field`;

export interface LeafProof { leaf: Leaf; index: number; siblings: string[]; root: string }

/** Prova de inclusão da folha (kind, a, b). */
export function proveLeaf(t: Tree, kind: bigint, a: bigint, b = 0n): LeafProof | null {
    const index = t.leaves.findIndex(l => l.kind === kind && l.a === a && l.b === b);
    if (index < 0) return null;
    const z = zeroHashes();
    const siblings: string[] = [];
    let i = index;
    for (let d = 0; d < DEPTH; d++) {
        const s = i ^ 1;
        siblings.push(`${t.levels[d][s] ?? z[d]}field`);
        i >>= 1;
    }
    return { leaf: t.leaves[index], index, siblings, root: `${t.root}field` };
}

/** Confere uma prova (mesma conta do Leo). */
export function verifyLeaf(p: LeafProof): boolean {
    let h = leafHash(p.leaf), i = p.index;
    for (let d = 0; d < DEPTH; d++) {
        const s = fieldOf(p.siblings[d]);
        h = (i & 1) ? nodeHash(s, h) : nodeHash(h, s);
        i >>>= 1;
    }
    return `${h}field` === p.root;
}

/** Árvore a partir de folhas já ordenadas (para reconstruir a do último lote depois de reiniciar). */
export function treeFromLeaves(leaves: Leaf[]): Tree {
    const z = zeroHashes();
    const levels: bigint[][] = [leaves.map(leafHash)];
    for (let i = 0; i < DEPTH; i++) {
        const cur = levels[i], next: bigint[] = [];
        for (let j = 0; j < cur.length; j += 2) next.push(nodeHash(cur[j], j + 1 < cur.length ? cur[j + 1] : z[i]));
        levels.push(next);
    }
    return { root: levels[DEPTH][0] ?? z[DEPTH], leaves, levels };
}
export const leavesToJson = (l: Leaf[]) => l.map(x => [x.kind, x.a, x.b, x.v].map(String));
export const leavesFromJson = (j: string[][]): Leaf[] => j.map(([k, a, b, v]) => ({ kind: BigInt(k), a: BigInt(a), b: BigInt(b), v: BigInt(v) }));
