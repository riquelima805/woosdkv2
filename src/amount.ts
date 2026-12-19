// Valores de token/gás como BigInt (P1-10). Antes eram `number`: acima de 2^53 perdiam precisão em silêncio.
export const U64_MAX = (1n << 64n) - 1n;

/**
 * Converte um valor vindo de fora (JSON, banco, input Aleo) em u64.
 * Aceita bigint, inteiro seguro, ou string só com dígitos (com sufixo opcional "u64", ".public", ".private").
 * Recusa negativos, frações, notação científica, vazio e valores acima de u64.
 */
export function parseAmount(v: unknown): bigint {
    let b: bigint;
    if (typeof v === 'bigint') b = v;
    else if (typeof v === 'number') {
        if (!Number.isSafeInteger(v)) throw new Error(`Valor inválido: ${v}`);
        b = BigInt(v);
    } else if (typeof v === 'string') {
        const s = v.trim().replace(/\.(public|private)$/, '').replace(/u(8|16|32|64|128)$/, '');
        if (!/^[0-9]{1,20}$/.test(s)) throw new Error(`Valor inválido: ${v}`);
        b = BigInt(s);
    } else throw new Error(`Valor inválido: ${String(v)}`);
    if (b < 0n || b > U64_MAX) throw new Error(`Valor fora de u64: ${b}`);
    return b;
}

/** Igual a parseAmount, mas devolve `fallback` em vez de lançar (para ler estado antigo do banco). */
export function toAmount(v: unknown, fallback = 0n): bigint {
    try { return parseAmount(v ?? 0); } catch { return fallback; }
}

/** Soma com teto de u64 (lança se estourar, em vez de criar saldo impossível na L1). */
export function addU64(a: bigint, b: bigint): bigint {
    const r = a + b;
    if (r > U64_MAX) throw new Error('Estouro de u64.');
    return r;
}

/** Replacer para JSON.stringify: bigint vira string decimal ("123"). */
export function bigintReplacer(_k: string, v: unknown) {
    return typeof v === 'bigint' ? v.toString() : v;
}

export const toJson = (v: unknown) => JSON.stringify(v, bigintReplacer);

/**
 * Lê um saldo do banco (estado novo: string; estado antigo: number).
 * Número antigo acima de 2^53 já chegou arredondado (o JSON do Postgres é lido como double):
 * mantém o valor como está, com aviso, em vez de zerar o saldo de alguém.
 */
export function readStoredAmount(v: unknown, where = ''): bigint {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && !Number.isSafeInteger(v)) {
        const b = BigInt(Math.trunc(v));
        console.warn(`[MIGRAÇÃO] Saldo antigo acima de 2^53 em ${where || '?'}: ${b} (pode ter perdido precisão antes da migração).`);
        return b > U64_MAX ? U64_MAX : b;
    }
    try { return parseAmount(v ?? 0); } catch {
        console.warn(`[MIGRAÇÃO] Saldo ilegível em ${where || '?'}: ${String(v)} → 0`);
        return 0n;
    }
}

/** Lê um dicionário {chave: valor} do banco para {chave: bigint}. */
export function amountDict(obj: any, where = ''): Record<string, bigint> {
    return Object.fromEntries(Object.entries(obj || {}).map(([k, v]) => [k, readStoredAmount(v, `${where}${k}`)]));
}
export function nestedAmountDict(obj: any): Record<string, Record<string, bigint>> {
    return Object.fromEntries(Object.entries(obj || {}).map(([k, v]) => [k, amountDict(v, `${k}/`)]));
}
