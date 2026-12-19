// Módulo de segurança do WooSDK. Tudo aqui é puro/testável (ver test/security.test.mjs).
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as provableSdk from '@provablehq/sdk';

const execFileAsync = promisify(execFile);

export const CHAIN_ID = String(process.env.DEFAULT_CHAIN_ID || '1988');
export const MSG_VERSION = 'v1';

/**
 * Mensagem assinada com separação de domínio (anti-replay entre redes).
 * Formato: woo:v1:<chainId>:<parte1>:<parte2>:...
 * O cliente (woo-wallet/src/App.tsx -> buildMessage) usa EXATAMENTE o mesmo prefixo.
 */
export function signedMessage(...parts: (string | number | bigint)[]): Uint8Array {
    return new TextEncoder().encode(`woo:${MSG_VERSION}:${CHAIN_ID}:${parts.join(':')}`);
}

/** Remove sufixos de tipo/visibilidade: "5u64.public" -> "5". */
export function normalizeInput(v: unknown): string {
    return String(v ?? '')
        .replace(/\.(public|private)$/, '')
        .replace(/(u8|u16|u32|u64|u128|i8|i16|i32|i64|i128|field|group|scalar)$/, '')
        .trim();
}

export interface BoundExecution {
    ok: boolean;
    error?: string;
    program?: string;
    fn?: string;
    /** inputs públicos tirados da própria execução verificada (fonte de verdade) */
    publicInputs?: string[];
    /** argumentos dos futures (finalize) — de onde o estado deve ser derivado */
    futures?: { program: string; fn: string; args: string[] }[];
    /** ids (au1...) de todas as transições: usados contra replay da mesma prova */
    transitionIds?: string[];
}

/**
 * Amarra a prova ao que o cliente declarou: programa, função e inputs públicos.
 * `verify_execution` (prover) só diz "esta execução é válida"; sem este passo,
 * qualquer execução válida de qualquer programa serviria (falha 2.2).
 * Inputs privados vêm cifrados na execução e não são comparáveis aqui.
 */
export function bindExecution(
    proof: string,
    expected: { program: string; fn: string; inputs: unknown[] },
): BoundExecution {
    let exec: any;
    try {
        exec = (provableSdk as any).FunctionExecution.fromString(proof);
    } catch (e: any) {
        return { ok: false, error: `Prova ilegível: ${e.message}` };
    }
    const transitions = exec.transitions();
    if (!transitions || transitions.length === 0) return { ok: false, error: 'Execução sem transições.' };

    // A transição raiz é a última da execução (as chamadas internas vêm antes).
    const root = transitions[transitions.length - 1];
    const program = root.programId();
    const fn = root.functionName();
    if (program !== expected.program) return { ok: false, error: `Prova é do programa ${program}, não de ${expected.program}.` };
    if (fn !== expected.fn) return { ok: false, error: `Prova é da função ${fn}, não de ${expected.fn}.` };

    const rootInputs: any[] = root.inputs(true);
    const publicInputs: string[] = [];
    for (let i = 0; i < rootInputs.length; i++) {
        if (rootInputs[i].type !== 'public') continue;
        publicInputs.push(String(rootInputs[i].value));
        const claimed = expected.inputs[i];
        if (claimed === undefined || normalizeInput(claimed) !== normalizeInput(rootInputs[i].value)) {
            return { ok: false, error: `Input público #${i} não bate com a prova.` };
        }
    }

    const futures: BoundExecution['futures'] = [];
    const transitionIds: string[] = [];
    for (const t of transitions) {
        transitionIds.push(String(t.id()));
        for (const o of t.outputs(true) as any[]) {
            if (o.type === 'future') futures.push({ program: o.program, fn: o.function, args: (o.arguments || []).map((a: any) => String(a)) });
        }
    }
    return { ok: true, program, fn, publicInputs, futures, transitionIds };
}

/** Limites do `leo build` (falha 2.5). */
/** Binário do Leo. Contratos migrados para Leo 4.5.0 (P1-7). Código de usuário no sintaxe 4.0 (self.caller etc.) não compila mais. */
export const LEO_BIN = process.env.LEO_BIN || 'leo';

export const LEO_LIMITS = {
    maxSourceBytes: 64 * 1024,
    timeoutMs: 120_000,
    maxBufferBytes: 2 * 1024 * 1024,
};

export function checkLeoSource(code: unknown): string | null {
    if (typeof code !== 'string' || code.length === 0) return 'Código Leo vazio.';
    if (Buffer.byteLength(code, 'utf8') > LEO_LIMITS.maxSourceBytes) return `Código Leo maior que ${LEO_LIMITS.maxSourceBytes} bytes.`;
    return null;
}

// Fila de 1: no máximo um `leo build` ao mesmo tempo (1 CPU / 2 GB de RAM).
let buildChain: Promise<unknown> = Promise.resolve();
export function limitedLeoBuild(cwd: string): Promise<{ stdout: string; stderr: string }> {
    const run = () =>
        execFileAsync(LEO_BIN, ['build'], {
            cwd,
            timeout: LEO_LIMITS.timeoutMs,
            killSignal: 'SIGKILL',
            maxBuffer: LEO_LIMITS.maxBufferBytes,
            // não repassa PRIVATE_KEY nem o resto do ambiente ao compilador
            env: { PATH: process.env.PATH, HOME: process.env.HOME, RUSTUP_HOME: process.env.RUSTUP_HOME, CARGO_HOME: process.env.CARGO_HOME } as any,
        }) as Promise<{ stdout: string; stderr: string }>;
    const next = buildChain.then(run, run);
    buildChain = next.catch(() => undefined);
    return next;
}

/**
 * [P1-7] Converte código Leo de usuário na sintaxe 4.0 para a do 4.5, de forma determinística
 * (todos os nós chegam ao mesmo texto). Só o que é mecânico e seguro:
 *  - self.caller/self.signer/self.address/block.height → std::ctx::caller()/signer()/addr()/block_height()
 *  - `const X: T = v;` de uma linha dentro do `program { }` → topo do arquivo
 *  - sem constructor → `@noupgrade constructor() {}`
 * `struct` dentro do `program` não é movido: o `leo build` devolve o erro e a dica.
 * Devolve o código e a lista do que mudou (para avisar quem fez o deploy).
 */
export function migrateLeoTo45(code: string): { code: string; changes: string[] } {
    const changes: string[] = [];
    let out = code;
    const reps: [RegExp, string, string][] = [
        [/\bself\.caller\b/g, 'std::ctx::caller()', 'self.caller'],
        [/\bself\.signer\b/g, 'std::ctx::signer()', 'self.signer'],
        [/\bself\.address\b/g, 'std::ctx::addr()', 'self.address'],
        [/\bblock\.height\b/g, 'std::ctx::block_height()', 'block.height'],
    ];
    for (const [re, to, name] of reps) {
        if (re.test(out)) { out = out.replace(re, to); changes.push(`${name} → ${to}`); }
    }
    const progIdx = out.search(/^\s*program\s+[a-z][a-z0-9_]*\.aleo\s*\{/m);
    if (progIdx >= 0) {
        const head = out.slice(0, progIdx);
        let body = out.slice(progIdx);
        const consts: string[] = [];
        body = body.replace(/^[ \t]+const\s+[A-Z_][A-Z0-9_]*\s*:\s*[^=;\n]+=[^;\n]+;[ \t]*\n/gm, (m) => { consts.push(m.trim()); return ''; });
        if (consts.length) changes.push(`${consts.length} const movido(s) para fora do program`);
        if (!/\bconstructor\s*\(/.test(body)) {
            body = body.replace(/^(\s*program\s+[a-z][a-z0-9_]*\.aleo\s*\{)/m, '$1\n    @noupgrade\n    constructor() {}\n');
            changes.push('@noupgrade constructor() {} adicionado');
        }
        out = head + (consts.length ? consts.join('\n') + '\n\n' : '') + body;
    }
    return { code: out, changes };
}
