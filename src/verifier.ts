// Verificação de provas ZK direto no Node (P1-8): substitui o /verify do zk-prover Rust (snarkVM 0.16).
// A VK (verifying key) de cada função é sintetizada uma vez (~60–70 s em 1 CPU) e guardada em cache
// no disco, indexada pelo SHA-256 do programa compilado: se o programa muda, a chave muda.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import * as P from '@provablehq/sdk';

const SDK: any = P;
const CACHE_DIR = process.env.VK_CACHE_DIR || path.join(process.cwd(), '.vk-cache');
const DEAD = 'aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc';

const memo = new Map<string, Promise<string>>();

function sha(s: string) { return crypto.createHash('sha256').update(s).digest('hex'); }

/** Inputs "neutros" só para sintetizar o circuito (os valores não mudam a chave, só os tipos). */
export function dummyInputs(programSrc: string, fn: string): string[] {
    const lines = programSrc.split('\n');
    const start = lines.findIndex((l) => new RegExp(`^\\s*function\\s+${fn}\\s*:`).test(l));
    if (start < 0) throw new Error(`Função ${fn} não existe no programa.`);
    const out: string[] = [];
    for (let i = start + 1; i < lines.length; i++) {
        const m = lines[i].match(/^\s*input\s+r\d+\s+as\s+([A-Za-z0-9_.]+?)(\.public|\.private)?\s*;/);
        if (!m) { if (/^\s*input\b/.test(lines[i])) throw new Error(`Input não suportado para síntese: ${lines[i].trim()}`); if (lines[i].trim() === '') continue; break; }
        const t = m[1];
        if (t === 'address') out.push(DEAD);
        else if (t === 'boolean') out.push('false');
        else if (t === 'field' || t === 'scalar' || t === 'group') out.push(t === 'group' ? '0group' : `0${t}`);
        else if (/^[ui](8|16|32|64|128)$/.test(t)) out.push(`0${t}`);
        else throw new Error(`Tipo de input não suportado para síntese: ${t}`);
    }
    return out;
}

/** VK da função, do cache em disco ou sintetizada (uma vez por programa+função, chamadas simultâneas esperam a mesma). */
export function getVerifyingKey(programSrc: string, fn: string, imports?: Record<string, string>, sampleInputs?: string[]): Promise<string> {
    const key = `${sha(programSrc)}_${fn}`;
    const hit = memo.get(key);
    if (hit) return hit;
    const p = (async () => {
        const file = path.join(CACHE_DIR, `${key}.vk`);
        if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
        if (imports && Object.keys(imports).length) throw new Error('Programa com imports: forneça a VK em cache (VK_CACHE_DIR).');
        // A síntese EXECUTA a função: inputs que quebram um assert (ex.: amount 0) falham.
        // Os valores não mudam a chave; por isso usamos os inputs públicos da própria prova, e os neutros como reserva.
        const dummy = dummyInputs(programSrc, fn);
        const tries = sampleInputs && sampleInputs.length === dummy.length ? [sampleInputs, dummy] : [dummy];
        let vk: any, last: any;
        for (const ins of tries) {
            try {
                // Direto no WASM (ProgramManagerBase) com imports vazios: o synthesizeKeys do SDK busca imports na rede.
                const kp = await SDK.ProgramManagerBase.synthesizeKeyPair(new SDK.PrivateKey(), programSrc, fn, ins, {});
                vk = kp.verifyingKey(); break;
            } catch (e: any) { last = e; }
        }
        if (!vk) throw new Error(`Não foi possível sintetizar a VK de ${fn}: ${last?.message || last}`);
        const s = vk.toString();
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        fs.writeFileSync(file + '.tmp', s); fs.renameSync(file + '.tmp', file);
        return s;
    })();
    memo.set(key, p);
    p.catch(() => memo.delete(key));
    return p;
}

export interface VerifyResult { valid: boolean; error?: string }

/**
 * Verifica a prova (execução) da função `fn` do programa compilado `programSrc` (.aleo).
 * `valid: false` = prova comprovadamente inválida (pode descartar a TX).
 * Exceção = problema nosso (síntese, disco): não punir quem mandou.
 */
export async function verifyExecution(proof: string, programSrc: string, fn: string): Promise<VerifyResult> {
    let exec: any, program: any;
    try { exec = SDK.FunctionExecution.fromString(proof); } catch (e: any) { return { valid: false, error: `Prova ilegível: ${e?.message || e}` }; }
    try { program = SDK.Program.fromString(programSrc); } catch (e: any) { throw new Error(`Programa ilegível: ${e?.message || e}`); }
    const ts = exec.transitions();
    if (!ts?.length) return { valid: false, error: 'Execução sem transições.' };
    if (ts.length > 1) return { valid: false, error: 'Execução com chamadas a outros programas: ainda não suportada pelo verificador do nó.' };
    // Inputs públicos da prova (só valores; privados vêm cifrados e impedem o uso como amostra).
    let sample: string[] | undefined;
    try {
        const ins: any[] = ts[0].inputs(false); // false = literais com tipo ("1000u64")
        if (ins.every((i) => i.type === 'public')) sample = ins.map((i) => String(i.value));
    } catch { /* sem amostra: usa inputs neutros */ }
    const vk = SDK.VerifyingKey.fromString(await getVerifyingKey(programSrc, fn, undefined, sample));
    try {
        const ok = SDK.verifyFunctionExecution(exec, vk, program, fn, null, null, 0);
        return ok ? { valid: true } : { valid: false, error: 'Prova matematicamente inválida.' };
    } catch (e: any) {
        return { valid: false, error: `Prova recusada: ${String(e?.message || e)}` };
    }
}

/** Versão que lê o programa compilado do disco. */
export function verifyExecutionFile(proof: string, aleoFilePath: string, fn: string): Promise<VerifyResult> {
    return verifyExecution(proof, fs.readFileSync(aleoFilePath, 'utf8'), fn);
}

/** Gera a prova de `fn` com a chave do nó (substitui o /execute do prover Rust). Lento: ~1–2 min em 1 CPU. */
export async function proveExecutionFile(aleoFilePath: string, fn: string, inputs: string[], privateKey: string): Promise<{ proof: string }> {
    const src = fs.readFileSync(aleoFilePath, 'utf8');
    const pm = new SDK.ProgramManager();
    const resp = await pm.run(src, fn, inputs, true, undefined, undefined, undefined, undefined, SDK.PrivateKey.from_string(privateKey));
    return { proof: resp.getExecution().toString() };
}
