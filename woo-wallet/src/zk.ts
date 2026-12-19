// Prova ZK no navegador + chamadas ao nó, num lugar só.
//
// O nó (woo_executeContract) só aceita execução com prova: ele verifica a prova,
// confere programa/função/inputs e deriva o estado dos futures. Então toda ação do DEX
// precisa gerar a execução aqui, com a chave do usuário, antes de enviar.
//
// Provar leva de ~30 s a 2 min conforme o aparelho: rodamos fora da thread da interface
// quando o navegador permite (o SDK usa Web Workers/WASM multithread por baixo).

import axios from 'axios';

type Sdk = typeof import('@provablehq/sdk');
let sdkPromise: Promise<Sdk> | null = null;
/** Carrega o SDK só quando precisa (é grande). */
export const loadSdk = () => (sdkPromise ??= import('@provablehq/sdk'));

const programCache = new Map<string, string>();

async function rpc<T = any>(rpcUrl: string, method: string, params: any[]): Promise<T> {
  const res = await axios.post(rpcUrl, { jsonrpc: '2.0', method, params, id: Date.now() });
  if (res.data.error) throw new Error(typeof res.data.error === 'string' ? res.data.error : JSON.stringify(res.data.error));
  return res.data.result as T;
}

/** Código Aleo compilado de um contrato da L3 (o nó serve o build/main.aleo). */
export async function getProgramSource(rpcUrl: string, program: string): Promise<string> {
  const hit = programCache.get(`${rpcUrl}|${program}`);
  if (hit) return hit;
  const src = await rpc<string>(rpcUrl, 'woo_getProgram', [program]);
  programCache.set(`${rpcUrl}|${program}`, src);
  return src;
}

/** ID (field) de tokens, calculado pelo nó. Sem fallback: se falhar, é erro. */
const tokenIdCache = new Map<string, string>();
export async function tokenIds(rpcUrl: string, names: string[]): Promise<Record<string, string>> {
  const missing = names.filter(n => !tokenIdCache.has(`${rpcUrl}|${n}`));
  if (missing.length) {
    const r = await rpc<Record<string, string>>(rpcUrl, 'woo_tokenId', [missing]);
    for (const [n, f] of Object.entries(r)) tokenIdCache.set(`${rpcUrl}|${n}`, f);
  }
  return Object.fromEntries(names.map(n => [n, tokenIdCache.get(`${rpcUrl}|${n}`)!]));
}
export async function tokenId(rpcUrl: string, name: string): Promise<string> {
  return (await tokenIds(rpcUrl, [name]))[name];
}

/** Gera a execução (com prova) de `program/fn(inputs)` assinada pela chave do usuário. */
export async function proveExecution(privateKey: string, programSource: string, fn: string, inputs: string[],
                                     onStage?: (s: string) => void): Promise<string> {
  const sdk = await loadSdk();
  onStage?.('Preparando chaves de prova (primeira vez demora mais)…');
  const pk = sdk.PrivateKey.from_string(privateKey);
  const pm = new sdk.ProgramManager();
  onStage?.('Gerando prova ZK no seu aparelho…');
  const resp = await pm.run(programSource, fn, inputs, true, undefined, undefined, undefined, undefined, pk);
  const exec = resp.getExecution();
  if (!exec) throw new Error('O SDK não devolveu a execução.');
  return exec.toString();
}

export interface ExecuteArgs {
  rpcUrl: string; privateKey: string; address: string;
  program: string; fn: string; inputs: string[];
  /** valores extras que não entram na prova (ex.: nome do token em deposit/withdraw) */
  extra?: string[];
  nonce: number; signature: string;
  onStage?: (s: string) => void;
}

/** Prova + envia. Devolve o `result` do nó. */
export async function executeWithProof(a: ExecuteArgs) {
  const src = await getProgramSource(a.rpcUrl, a.program);
  const proof = await proveExecution(a.privateKey, src, a.fn, a.inputs, a.onStage);
  a.onStage?.('Enviando para a rede…');
  return rpc(a.rpcUrl, 'woo_executeContract', [{
    from: a.address, contractName: a.program, functionName: a.fn,
    inputs: [...a.inputs, ...(a.extra || [])],
    signature: a.signature, nonce: a.nonce, proof,
  }]);
}

/** Altura atual da L3 (lote). O deadline do swap é comparado com ela, não com a altura da Aleo. */
export async function getHeight(rpcUrl: string): Promise<number> {
  const r = await rpc<{ height: number }>(rpcUrl, 'woo_getHeight', []);
  const h = Number(r?.height);
  if (!Number.isFinite(h) || h < 0) throw new Error('O nó não informou a altura da rede.');
  return h;
}

/** Margem do deadline, em lotes. Provar leva 1–2 min; 240 lotes (~1 h a 15 s) sobra com folga. */
export const DEADLINE_MARGIN_BATCHES = 240;
