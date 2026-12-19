import dotenv from 'dotenv';
dotenv.config();
import express, { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import cors from 'cors';
import { execSync, spawnSync, execFile } from 'child_process';
import { promisify } from 'util';


const execFileAsync = promisify(execFile);
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { Pool } from 'pg';
import { MerkleTree } from 'merkletreejs';
import { Address, Signature } from '@provablehq/sdk';
import * as provableSdk from '@provablehq/sdk';
import { verifyExecutionFile, proveExecutionFile } from './verifier';
import { StateDB } from './statedb';
import { parseAmount, toAmount, addU64, toJson, bigintReplacer, amountDict, nestedAmountDict } from './amount';



import {
    DEX_PROGRAM, applyDexCall, emptyDexStorage, tokenIdField, balanceKey, pairId,
    dexBalancesOf, lpSharesOf, type DexStorage,
} from './dex';

import { stateRoot, buildStateTree, proveLeaf, KIND, addressField, tokenField, treeFromLeaves, leavesToJson, leavesFromJson } from './stateroot';
import { signedMessage, bindExecution, checkLeoSource, limitedLeoBuild, LEO_BIN, migrateLeoTo45 } from './security';
import { startP2P, connectPeer, broadcast, updateNonces, getPeerCount } from './p2p'; 

/** [P1-7] Leo 4.5 grava em build/<nome>/<nome>.aleo; o 4.0.x gravava em build/main.aleo. Aceita os dois. */
function builtAleoPath(sandboxDir: string, programName?: string): string {
    const name = (programName || path.basename(sandboxDir)).replace(/\.aleo$/, '');
    const v45 = path.join(sandboxDir, 'build', name, `${name}.aleo`);
    const v40 = path.join(sandboxDir, 'build', 'main.aleo');
    // Antes do primeiro build nenhum existe: o padrão é o do Leo 4.5 (onde o `leo build` vai gravar).
    if (!fs.existsSync(v45) && fs.existsSync(v40)) return v40;
    return v45;
}


const app = express();
app.use(cors());
app.use(express.json());
// [P1-10] saldos são BigInt: nas respostas JSON viram string decimal.
app.set('json replacer', bigintReplacer);


const apiLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, 
    max: 120, 
    message: { error: "Muitas requisições." }
});
app.use('/', apiLimiter);


const PRIVATE_KEY = process.env.PRIVATE_KEY!;
const L3_FOLDER_NAME = process.env.L3_FOLDER_NAME!;
const MY_ID = process.env.NODE_ID!;
const SEQUENCERS = process.env.SEQUENCERS_LIST!.split(',');
const RPC_URL = process.env.RPC_URL!;
const NETWORK = process.env.NETWORK!;
const ENDPOINT = process.env.ENDPOINT!;
const HTTP_PORT = parseInt(process.env.HTTP_PORT || '8545');
const P2P_PORT = parseInt(process.env.P2P_PORT || '6000');
const SEQUENCER_INTERVAL_MS = parseInt(process.env.SEQUENCER_INTERVAL_MS || '15000');
const EXECUTION_FEE = parseAmount(process.env.EXECUTION_FEE || '5');
const DEPLOY_FEE = parseAmount(process.env.DEPLOY_FEE || '100'); 
const GAS_TOKEN_NAME = process.env.GAS_TOKEN_NAME || "GAS_L3";

if (!PRIVATE_KEY || !L3_FOLDER_NAME || !MY_ID) {
    throw new Error(" Faltam variáveis no .env");
}


const pgClient = new Pool({
    connectionString: process.env.DATABASE_URL,
    // TLS: desligado na rede interna do Docker (sslmode=disable); fora dela, valida o certificado.
    // PG_SSL_INSECURE=1 só para testes contra um Postgres com certificado autoassinado.
    ssl: String(process.env.DATABASE_URL || '').includes('sslmode=disable')
        ? false
        : { rejectUnauthorized: process.env.PG_SSL_INSECURE !== '1' },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
});

// [P1-11] saldos/nonces em tabelas NUMERIC, gravação só do que mudou (src/statedb.ts)
const stateDb = new StateDB(pgClient);
const KV_STATE_KEYS = ['contracts', 'used_executions', 'withdrawn'];

pgClient.on('error', (err: any) => {
    console.error(" [PG POOL] Erro em conexão idle (ignorado):", err.message);
});

const db = {
    get: async (key: string) => {
        const res = await pgClient.query('SELECT value FROM kv_store WHERE key = $1', [key]);
        if (res.rows.length > 0) return res.rows[0].value;
        throw new Error('Not found');
    },
    put: async (key: string, value: any) => {
        await pgClient.query(`
            INSERT INTO kv_store (key, value) VALUES ($1, $2)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
        `, [key, toJson(value)]);
    }
};


async function walLog(txId: string, txData: any, stateSnapshot: {
    balances?: Record<string, bigint>,
    tokenBalances?: Record<string, Record<string, bigint>>,
    nonces?: Record<string, number>
}): Promise<void> {
    await pgClient.query(
        `INSERT INTO wal_log (tx_id, tx_data, state_snapshot, applied)
         VALUES ($1, $2, $3, FALSE)
         ON CONFLICT (tx_id) DO NOTHING`,
        [txId, toJson(txData), toJson(stateSnapshot)]
    );
}

async function walComplete(txId: string): Promise<void> {
    await pgClient.query(`UPDATE wal_log SET applied = TRUE WHERE tx_id = $1`, [txId]);
}

const DEFAULT_SEQUENCER_ADDRESS = process.env.DEFAULT_SEQUENCER_ADDRESS!;
const VAULT_ADDRESS = process.env.VAULT_ADDRESS || DEFAULT_SEQUENCER_ADDRESS;
const WALEO_CONTRACT_ID = process.env.WALEO_CONTRACT_ID || "wanpedleo.aleo";

let currentNetworkStateRecord: string;

const INITIAL_GAS_SUPPLY = 1000000n;

const L3_STATE = {
    balances: {
        [DEFAULT_SEQUENCER_ADDRESS]: INITIAL_GAS_SUPPLY
    } as Record<string, bigint>,
    tokenBalances: {} as Record<string, Record<string, bigint>>, 
    contracts: {} as Record<string, { owner: string, code: string, storage?: any, totalSupply?: bigint, maxSupply?: bigint, [k: string]: any }>,
    nonces: {} as Record<string, number>,
    /** [P1-15] total pedido para sacar por endereço (entra na raiz como folha kind 7) */
    withdrawn: {} as Record<string, bigint>,
};

let mempool: any[] = [];
/** [R5] remetentes com woo_sendTokenTransaction em andamento */
const pendingTokenTx = new Set<string>();
let currentBatchId = 1;
let lastCommitTimestamp: number = 0; 
// O P2P lê/escreve o mempool por global: um getter mantém o mesmo array mesmo depois de `mempool = []`.
Object.defineProperty(global, 'mempool', { get: () => mempool, configurable: true });


async function loadStateFromDB() {
    console.log("Carregando estado persistente...");

    try {
        const dbRecord = await db.get('network_record');
        
        
        currentNetworkStateRecord = (typeof dbRecord === 'object' && dbRecord.record) 
            ? dbRecord.record 
            : dbRecord;
            
        console.log("NetworkState carregado.");
    } catch (e) {
        console.warn("Nenhum NetworkState encontrado");
        currentNetworkStateRecord = "";
    }

    

    const loaded = await stateDb.load(KV_STATE_KEYS);
    if (loaded.migrated) console.log('[DB] Estado antigo (kv_store JSONB) migrado para token_balances/account_nonces.');
    if (loaded.fresh) {
        console.log('[DB] Banco novo: estado inicial (gás do sequenciador).');
    } else {
        L3_STATE.balances = loaded.balances;
        L3_STATE.tokenBalances = loaded.tokenBalances;
        L3_STATE.nonces = loaded.nonces;
    }
    if (loaded.kv.contracts) {
        L3_STATE.contracts = loaded.kv.contracts as any;
        for (const c of Object.values(L3_STATE.contracts)) { if (c.totalSupply !== undefined) c.totalSupply = toAmount(c.totalSupply); if (c.maxSupply !== undefined) c.maxSupply = toAmount(c.maxSupply); }
    }
    if (loaded.kv.used_executions) (L3_STATE as any).usedExecutions = loaded.kv.used_executions;
    if (loaded.kv.withdrawn) L3_STATE.withdrawn = amountDict(loaded.kv.withdrawn, 'withdrawn/');

    updateNonces(L3_STATE.nonces);

    try { const dbBatchId = await db.get('batch_id'); if (dbBatchId) currentBatchId = Number(dbBatchId); } catch (e) { }

    if (!L3_STATE.contracts) L3_STATE.contracts = {};
    if (!L3_STATE.balances) L3_STATE.balances = {};
    if (!L3_STATE.tokenBalances) L3_STATE.tokenBalances = {};
    if (!L3_STATE.nonces) L3_STATE.nonces = {};
    if (!currentBatchId) currentBatchId = 1;

    
    if (!L3_STATE.contracts[WALEO_CONTRACT_ID]) {
        L3_STATE.contracts[WALEO_CONTRACT_ID] = {
            owner: DEFAULT_SEQUENCER_ADDRESS,
            code: "program wanpedleo.aleo { mapping account: address => u64; ... }",
            totalSupply: 0n
        };
        L3_STATE.tokenBalances[WALEO_CONTRACT_ID] = {};
    }

    // banco novo: grava o estado inicial já nas tabelas e marca o formato novo
    if (loaded.fresh) await stateDb.save({ balances: L3_STATE.balances, tokenBalances: L3_STATE.tokenBalances, nonces: L3_STATE.nonces,
        kv: { contracts: L3_STATE.contracts, used_executions: (L3_STATE as any).usedExecutions || {}, withdrawn: L3_STATE.withdrawn } }, { markMigrated: true });
    console.log(`✅ Estado carregado. Lote atual: #${currentBatchId}`);
}

async function saveStateToDB() {
    // [P1-11] escreve só o que mudou, numa transação (antes: 5 JSONs inteiros, sem transação)
    await stateDb.save({
        balances: L3_STATE.balances,
        tokenBalances: L3_STATE.tokenBalances,
        nonces: L3_STATE.nonces,
        kv: { contracts: L3_STATE.contracts, used_executions: (L3_STATE as any).usedExecutions || {}, withdrawn: L3_STATE.withdrawn },
    });
}


// ───── DEX: armazenamento e ledger de tokens (ver src/dex.ts) ─────
function dexStorage(): DexStorage {
    if (!L3_STATE.contracts[DEX_PROGRAM]) L3_STATE.contracts[DEX_PROGRAM] = { owner: DEFAULT_SEQUENCER_ADDRESS, code: '', storage: {} };
    const c = L3_STATE.contracts[DEX_PROGRAM];
    const st = c.storage || {};
    // migra formato antigo (números / chaves "x:y") para o novo: começa vazio se não reconhecer
    if (!st.balance_index || !st.lp_index) {
        if (st.balances && Object.keys(st.balances).length) console.warn('[DEX] Estado antigo do DEX descartado (formato incompatível).');
        c.storage = emptyDexStorage();
    }
    return c.storage as DexStorage;
}

const tokenLedger = {
    get: (token: string, owner: string): bigint => L3_STATE.tokenBalances[token]?.[owner] ?? 0n,
    set: (token: string, owner: string, v: bigint) => {
        parseAmount(v); // u64: 0 <= v <= 2^64-1
        if (!L3_STATE.tokenBalances[token]) L3_STATE.tokenBalances[token] = {};
        L3_STATE.tokenBalances[token][owner] = v;
    },
};

// ───── anti-replay de provas: ids de transição já aplicados ─────
function usedExecutions(): Record<string, number> {
    return ((L3_STATE as any).usedExecutions ??= {});
}
function isExecutionUsed(ids: string[]): boolean {
    const u = usedExecutions();
    return ids.some(i => u[i]);
}
function markExecutionUsed(ids: string[]) {
    const u = usedExecutions();
    for (const i of ids) u[i] = Date.now();
}

// [P1-14] Raiz Poseidon2 de TODO o estado (gás, tokens, nonces e DEX), profundidade 32, igual ao Leo
// (aleo programs/woo_state_proof). Antes: keccak só do gás, cortado em 60 bits.
function stateView() {
    const dex = L3_STATE.contracts[DEX_PROGRAM]?.storage;
    return { balances: L3_STATE.balances, tokenBalances: L3_STATE.tokenBalances, nonces: L3_STATE.nonces,
             withdrawn: L3_STATE.withdrawn, dex: dex?.balance_index ? dex : undefined };
}
function generateStateRoot(): string {
    return stateRoot(stateView());
}


async function prepareSandbox(contractName: string, leoCode: string) {
    const cleanName = contractName.replace('.aleo', '').trim();
    const chainSandboxRoot = path.join(process.cwd(), 'sandbox', L3_FOLDER_NAME);
    const sandboxDir = path.join(chainSandboxRoot, cleanName);
    const srcDir = path.join(sandboxDir, 'src');

    // 1. Cria o projeto base se não existir
    if (!fs.existsSync(chainSandboxRoot)) fs.mkdirSync(chainSandboxRoot, { recursive: true });
    if (!fs.existsSync(sandboxDir)) {
        console.log(`[SANDBOX] Criando novo ambiente para: ${cleanName}`);
        // [FIX 1 - ASYNC] leo new pode demorar varios segundos; nao deve bloquear o event loop
        await execFileAsync(LEO_BIN, ['new', cleanName], { cwd: chainSandboxRoot });
    }
    if (!fs.existsSync(srcDir)) fs.mkdirSync(srcDir, { recursive: true });

    // 2. Escreve o código principal
    fs.writeFileSync(path.join(srcDir, 'main.leo'), leoCode);

    // 3. Verifica Imports no código
    const importRegex = /import\s+([a-zA-Z0-9_]+\.aleo);/g;
    let match;
    const dependencies: any = {};
    let hasDependencies = false;

    while ((match = importRegex.exec(leoCode)) !== null) {
        const importedContract = match[1];
        console.log(`[DEPENDENCIA] Detectado import: ${importedContract}`);
        
        
        const depState = L3_STATE.contracts[importedContract];
        if (!depState || !depState.code) {
            throw new Error(`Dependencia '${importedContract}' nao encontrada na rede L3. Faca o deploy dela primeiro!`);
        }

        const depCleanName = importedContract.replace('.aleo', '');
        const depDir = path.join(sandboxDir, 'dependencies', depCleanName);
        const depSrcDir = path.join(depDir, 'src');

        
        fs.mkdirSync(depSrcDir, { recursive: true });
        fs.writeFileSync(path.join(depSrcDir, 'main.leo'), depState.code);

        
        const depProgramJson = {
            program: importedContract,
            version: "0.0.0",
            description: "L3 Local Dependency"
        };
        fs.writeFileSync(path.join(depDir, 'program.json'), JSON.stringify(depProgramJson, null, 2));

        
        dependencies[importedContract] = { path: `./dependencies/${depCleanName}` };
        hasDependencies = true;
    }

    
    const mainProgramJsonPath = path.join(sandboxDir, 'program.json');
    if (fs.existsSync(mainProgramJsonPath)) {
        const mainProgramJson = JSON.parse(fs.readFileSync(mainProgramJsonPath, 'utf8'));
        if (hasDependencies) {
            mainProgramJson.dependencies = dependencies;
        } else {
            delete mainProgramJson.dependencies; 
        }
        fs.writeFileSync(mainProgramJsonPath, JSON.stringify(mainProgramJson, null, 2));
    }

    return { sandboxDir, aleoFilePath: builtAleoPath(sandboxDir) };
}


function aggregateProofsFromList(proofsList: string[]): { merkleRoot: string } {
    if (proofsList.length === 0) return { merkleRoot: "0field" };
    const sha256 = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest();
    const leaves = proofsList.map(p => sha256(p));
    const tree = new MerkleTree(leaves, sha256, { sortPairs: true });
    const root = tree.getRoot().toString('hex');
    const fieldNumber = BigInt('0x' + root.substring(0, 15)).toString();
    return { merkleRoot: `${fieldNumber}field` };
}

function aggregateProofs(currentMempool: any[]) {
    const proofs = currentMempool.filter(tx => tx.proof && tx.proof !== "NO_PROOF").map(tx => tx.proof);
    if (proofs.length === 0) return { aggregatedProof: "0field", proofsList: [] };
    const hash = crypto.createHash('sha256').update(proofs.join('')).digest('hex');
    const fieldNumber = BigInt('0x' + hash.substring(0, 15)).toString();
    return { aggregatedProof: `${fieldNumber}field`, proofsList: proofs };
}

function getLeader(batchId: number) {
    return SEQUENCERS[batchId % SEQUENCERS.length];
}

function safeExec(cmd: string, cwd: string) {
    try {
        return execSync(cmd, { cwd, encoding: 'utf-8', shell: true, stdio: 'pipe' });
    } catch (err: any) {
        throw new Error((err.stdout?.toString() || "") + "\n" + (err.stderr?.toString() || ""));
    }
}



function normalizeAleoValue(value: any): any {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'string') return value;

    const clean = value.replace('.public', '').replace('.private', '').trim();

    if (/^-?\d+u(8|16|32|64|128)$/.test(clean)) return Number(clean.replace(/u(8|16|32|64|128)/, ''));
    if (clean === 'true' || clean === 'false') return clean === 'true';
    if (/^\d+field$/.test(clean)) return clean;

    if (clean.startsWith('{') && clean.endsWith('}')) {
        try {
            const jsonLike = clean
                .replace(/([a-zA-Z0-9_]+):/g, '"$1":')
                .replace(/(\d+)u(8|16|32|64|128)/g, '$1')
                .replace(/'/g, '"');
            return JSON.parse(jsonLike);
        } catch {
            return clean;
        }
    }
    return clean;
}

function ensureContractStorage(contractName: string, from: string) {
    if (!L3_STATE.contracts[contractName]) {
        L3_STATE.contracts[contractName] = { owner: from, code: "", storage: {} };
    }
    if (!L3_STATE.contracts[contractName].storage) {
        L3_STATE.contracts[contractName].storage = {};
    }
    return L3_STATE.contracts[contractName].storage;
}

function setNestedMapping(contractName: string, mappingName: string, key: string, value: any, from: string) {
    const storage = ensureContractStorage(contractName, from);
    if (!storage[mappingName]) storage[mappingName] = {};
    storage[mappingName][key] = value;
}

function applyDefiTransfer(tokenContract: string, sender: string, receiver: string, amount: bigint) {
    if (!L3_STATE.tokenBalances[tokenContract]) L3_STATE.tokenBalances[tokenContract] = {};
    const senderBal = L3_STATE.tokenBalances[tokenContract][sender] ?? 0n;

    if (amount > 0n && senderBal >= amount) {
        L3_STATE.tokenBalances[tokenContract][sender] = senderBal - amount;
        L3_STATE.tokenBalances[tokenContract][receiver] = addU64(L3_STATE.tokenBalances[tokenContract][receiver] ?? 0n, amount);
        console.log(`[FUTURE ENGINE] ${amount} transferidos para ${receiver.substring(0, 10)}`);
    }
}

async function applyStateChanges(contractName: string, from: string, stateChanges: any[], originalInputs: any[] = []) {
    console.log(` [STATE ENGINE V3] Aplicando ${stateChanges.length} mudanças (Rust Enhanced)...`);
    
    let eventData: any = {};
    
    
    const cleanInputs = originalInputs.map(i => {
    if (!i) return ""; 
    return typeof i === 'string' 
        ? i.replace(/u(8|16|32|64|128)/g, '').replace('.public', '').replace('.private', '').trim() 
        : i;
});

    for (const change of stateChanges) {
        if (!change || typeof change.kind !== 'string' || !change.contract) {
            console.warn("Schema inválido injetado.");
            continue;
        }
        try {
            switch (change.kind) {
                case 'future_execution':
                    const funcName = change.mapping.trim();
                    const args = JSON.parse(change.value);

                    
                    if (funcName.includes('transfer') && args.length >= 2) {
                        const receiver = args[0];
                        const amount = parseAmount(args[1]);
                        applyDefiTransfer(change.contract, from, receiver, amount);
                    } 
                    
                    
                    else if (funcName === 'mint_public') {
                        
                        const strings = args.filter((a: any) => isNaN(Number(a)) && !String(a).includes('[') && !String(a).includes(']'));
                        const numbers = args.filter((a: any) => !isNaN(Number(a)) && String(a).trim() !== '' && !String(a).includes('[') && !String(a).includes(']'));

                        const receiver = strings[0]; 
                        const amount = parseAmount(numbers[0]); 

                        
                        if (!L3_STATE.tokenBalances[change.contract]) {
                            L3_STATE.tokenBalances[change.contract] = {};
                        }
                        
                        
                        L3_STATE.tokenBalances[change.contract][receiver] = addU64(L3_STATE.tokenBalances[change.contract][receiver] ?? 0n, amount);
                        
                        console.log(`🪙 [TOKEN ENGINE] Mint ZK processado: ${amount} tokens criados em ${change.contract} para ${receiver.substring(0,8)}`);
                        eventData = { action: "mint", contract: change.contract, receiver, amount };
                    }
                    
                    {
                        ensureContractStorage(change.contract, from);
                        if (!L3_STATE.contracts[change.contract].storage['futures']) L3_STATE.contracts[change.contract].storage['futures'] = {};
                        L3_STATE.contracts[change.contract].storage['futures'][`${funcName}_${Date.now()}`] = { sender: from, arguments: args };
                    }
                    break; 

                
                case 'transfer':
                    if (change.contract && change.sender && change.receiver && change.amount) {
                        applyDefiTransfer(change.contract, change.sender, change.receiver, parseAmount(change.amount));
                    }
                    break;
                case 'storage_set':
                    if (change.contract && change.mapping && change.key) {
                        if (change.mapping === 'account' || change.mapping === 'balances') {
                            if (!L3_STATE.tokenBalances[change.contract]) L3_STATE.tokenBalances[change.contract] = {};
                            L3_STATE.tokenBalances[change.contract][change.key] = parseAmount(change.value);
                        } else {
                            ensureContractStorage(change.contract, from);
                            if (!L3_STATE.contracts[change.contract].storage[change.mapping]) L3_STATE.contracts[change.contract].storage[change.mapping] = {};
                            L3_STATE.contracts[change.contract].storage[change.mapping][change.key] = change.value;
                        }
                    }
                    break;
                case 'output':
                    break;
            }
        } catch (err: any) {
            console.log(`[STATE ENGINE ERROR] ${err.message}`);
        }
    }
    await saveStateToDB();
    return eventData;
}

app.post('/', async (req: Request, res: Response) => {
    const { jsonrpc, method, params, id } = req.body;
    if (jsonrpc !== '2.0') return res.status(400).json({ error: "Apenas JSON-RPC 2.0" });


    if (params && params[0] && params[0].from) {
        const txsPerAddress = mempool.filter((tx: any) => tx.from === params[0].from).length;
        if (txsPerAddress >= 10) {
            console.warn(`[ANTI-SPAM] Endereço ${params[0].from} bloqueado temporariamente (Mempool cheio).`);
            return res.json({ jsonrpc: "2.0", id, error: "Muitas TXs pendentes deste endereço. Aguarde o próximo lote." });
        }
    }

    if (method === 'woo_getPools') {
        const st = dexStorage();
        const sym = (f: string) => (st.token_registry[f] || f).replace('.aleo', '').toUpperCase();
        const poolsArray = Object.entries(st.pools).map(([pid, p]) => ({
            pairKey: pid,
            tokenX: p.token_x,
            tokenY: p.token_y,
            symbolX: sym(p.token_x),
            symbolY: sym(p.token_y),
            reserveX: p.reserve_x,
            reserveY: p.reserve_y,
            total_shares: p.total_shares,
            fee: 0.3,
        }));
        return res.json({ jsonrpc: "2.0", id, result: poolsArray });
    }

    // ID (field) de um token: a carteira usa ESTE valor (não há mais fallback local).
    // Código Aleo compilado de um contrato da L3: a carteira precisa dele para gerar a prova.
    if (method === 'woo_getProgram') {
        const name = String(params?.[0] || '');
        if (!/^[a-z][a-z0-9_]{0,63}\.aleo$/.test(name) || !L3_STATE.contracts[name]) {
            return res.json({ jsonrpc: "2.0", id, error: "Contrato não encontrado" });
        }
        try {
            const { sandboxDir, aleoFilePath } = await prepareSandbox(name, L3_STATE.contracts[name].code);
            if (!fs.existsSync(aleoFilePath)) await limitedLeoBuild(sandboxDir);
            return res.json({ jsonrpc: "2.0", id, result: fs.readFileSync(aleoFilePath, 'utf8') });
        } catch (e: any) {
            return res.json({ jsonrpc: "2.0", id, error: `Falha ao compilar: ${String(e.message).substring(0, 200)}` });
        }
    }

    if (method === 'woo_tokenId') {
        try {
            const names: string[] = Array.isArray(params?.[0]) ? params[0] : [params?.[0]];
            if (names.length > 50) throw new Error('Máximo de 50 nomes.');
            const result: Record<string, string> = {};
            for (const n of names) result[String(n)] = tokenIdField(String(n));
            return res.json({ jsonrpc: "2.0", id, result });
        } catch (e: any) {
            return res.json({ jsonrpc: "2.0", id, error: e.message });
        }
    }

    if (method === 'woo_getLpShares') {
        const owner = String(params?.[0] || '');
        if (!/^aleo1[a-z0-9]{58}$/.test(owner)) return res.json({ jsonrpc: "2.0", id, error: "Endereço inválido" });
        return res.json({ jsonrpc: "2.0", id, result: lpSharesOf(dexStorage(), owner) });
    }

    if (method === 'woo_getTransactionReceipt') {
        const txId = params[0];
        try {
            
            const resDb = await pgClient.query(`
                SELECT batch_id, transactions FROM batch_history 
                WHERE transactions @> $1
            `, [JSON.stringify([{ txId }])]);

            if (resDb.rows.length > 0) {
                const batch = resDb.rows[0];
                const tx = batch.transactions.find((t: any) => t.txId === txId);
                return res.json({ 
                    jsonrpc: "2.0", id, 
                    result: {
                        transactionHash: txId,
                        blockNumber: batch.batch_id,
                        from: tx.from,
                        to: tx.to,
                        status: 'confirmed',
                        gasUsed: EXECUTION_FEE,
                        logs: []
                    }
                });
            }
        } catch (e) {}
        return res.json({ jsonrpc: "2.0", id, result: null });
    }

    
    // Altura da L3 (número do lote atual). É a ÚNICA referência de tempo do deadline do DEX:
    // o nó compara `height <= deadline` com este valor; a carteira calcula deadline = height + margem.
    // [P1-14] Prova de inclusão de um saldo na raiz atual (base do saque de emergência, P1-15).
    // params: [endereço, token?]  token ausente ou o nome do gás = saldo de gás.
    if (method === 'woo_getStateProof') {
        const owner = String(params?.[0] || '');
        const token = params?.[1] ? String(params[1]) : '';
        const a = /^aleo1[a-z0-9]{58}$/.test(owner) ? addressField(owner) : null;
        if (a === null) return res.json({ jsonrpc: "2.0", id, error: "Endereço inválido" });
        const gas = !token || token === GAS_TOKEN_NAME;
        const t = buildStateTree(stateView());
        const p = proveLeaf(t, gas ? KIND.GAS : KIND.TOKEN, a, gas ? 0n : tokenField(token));
        if (!p) return res.json({ jsonrpc: "2.0", id, result: { root: `${t.root}field`, included: false } });
        return res.json({ jsonrpc: "2.0", id, result: {
            root: p.root, included: true, index: p.index, siblings: p.siblings,
            leaf: { kind: `${p.leaf.kind}field`, a: `${p.leaf.a}field`, b: `${p.leaf.b}field`, v: `${p.leaf.v}field` },
            batch: currentBatchId,
        } });
    }

    // [P1-15] Prova do total de saque na raiz do ÚLTIMO lote publicado na L1 (o usuário pode chamar
    // claim_withdrawal ele mesmo, sem depender do despachante).
    if (method === 'woo_getWithdrawProof') {
        const owner = String(params?.[0] || '');
        const a = /^aleo1[a-z0-9]{58}$/.test(owner) ? addressField(owner) : null;
        if (a === null) return res.json({ jsonrpc: "2.0", id, error: "Endereço inválido" });
        if (!lastCommitted) return res.json({ jsonrpc: "2.0", id, error: "Nenhum lote publicado ainda nesta sessão do nó." });
        const p = proveLeaf(lastCommitted.tree, KIND.WITHDRAWN, a, 0n);
        if (!p) return res.json({ jsonrpc: "2.0", id, result: { included: false, batch: lastCommitted.batch } });
        return res.json({ jsonrpc: "2.0", id, result: {
            included: true, batch: lastCommitted.batch, root: p.root, total: p.leaf.v.toString(),
            index: p.index, siblings: p.siblings,
            call: `claim_withdrawal(${process.env.DEFAULT_CHAIN_ID || '1988'}u64, ${lastCommitted.batch}u64, ${owner}, ${p.leaf.v}u64, <valor>u64, ${p.index}u32, [${p.siblings.join(', ')}])`,
        } });
    }

    if (method === 'woo_getHeight') {
        return res.json({ jsonrpc: "2.0", id, result: { height: currentBatchId, intervalMs: SEQUENCER_INTERVAL_MS } });
    }

    if (method === 'woo_getBatchInfo') {
        const batchId = params[0] || currentBatchId - 1;
        return res.json({
            jsonrpc: "2.0",
            id,
            result: {
                batchId: batchId,
                stateRoot: generateStateRoot(),
                transactionCount: mempool.length,
                timestamp: Date.now(),
                sequencer: DEFAULT_SEQUENCER_ADDRESS
            }
        });
    }

    
    
    if (method === 'woo_estimateFee') {
        const operation = params[0] || 'transfer';
        let fee = EXECUTION_FEE; 
        
        if (operation === 'deploy') fee = DEPLOY_FEE; 
        else if (operation === 'execute') fee = EXECUTION_FEE; 
        
        return res.json({
            jsonrpc: "2.0",
            id,
            result: { estimatedFee: fee, unit: "microcredits" }
        });
    }

   
    if (method === 'defi_getUserPortfolio') {
        const userAddress = params[0];
        if (!userAddress) return res.json({ jsonrpc: "2.0", id, error: "Endereço não fornecido" });

        let portfolio: Record<string, bigint> = {};

        // Pega os tokens normais (ex: wanpedleo.aleo)
        for (const tokenId in L3_STATE.tokenBalances) {
            const balance = L3_STATE.tokenBalances[tokenId][userAddress];
            if (balance && balance > 0n) {
                portfolio[tokenId] = balance;
            }
        }

        // Pega o saldo de Gás e usa o nome do .env
        const gasBalance = L3_STATE.balances[userAddress];
        if (gasBalance && gasBalance > 0n) {
            portfolio[GAS_TOKEN_NAME] = gasBalance; // <--- MUDANÇA AQUI
        }

        return res.json({ jsonrpc: "2.0", id, result: portfolio });
    }


    if (method === 'woo_getNonce') {
        const address = params[0];
        const nextNonce = L3_STATE.nonces[address] || 0;
        console.log(` Nonce solicitado para ${address.substring(0, 8)}: ${nextNonce}`);
        return res.json({ jsonrpc: "2.0", id, result: nextNonce });
    }

    if (method === 'defi_getTokenStats') {
        const tokenId = params[0];
        if (!tokenId) return res.json({ jsonrpc: "2.0", id, error: "Token ID não fornecido" });

        const tokenInfo = L3_STATE.contracts[tokenId];
        
        
        if (!tokenInfo && tokenId !== GAS_TOKEN_NAME) { 
             return res.json({ jsonrpc: "2.0", id, error: "Token não registrado na L3" });
        }


        const balances = L3_STATE.tokenBalances[tokenId] || {};
        let holdersCount = 0;
        for (const addr in balances) {
            if (balances[addr] > 0n) holdersCount++;
        }
        
        return res.json({
            jsonrpc: "2.0",
            id,
            result: {
                tokenId: tokenId,
                name: tokenInfo?.name || tokenId,
                symbol: tokenInfo?.symbol || "N/A",
                totalSupply: tokenInfo?.totalSupply ?? 0n,
                holdersCount: holdersCount,
                owner: tokenInfo?.owner || "L3_NATIVE"
            }
        });
    }

    if (method === 'woo_mintToken') {
        const { from, to, tokenId, amount, signature, nonce } = params[0];

        
        try {
            const senderAddress = Address.from_string(from);
            const aleoSignature = Signature.from_string(signature);
            const message = signedMessage(from, tokenId, to, amount, nonce, 'MINT');
            if (!aleoSignature.verify(senderAddress, message)) {
                throw new Error("Assinatura inválida");
            }
            const expectedNonce = L3_STATE.nonces[from] || 0;
            if (nonce !== expectedNonce) {
                return res.json({ jsonrpc: "2.0", id, error: "Nonce inválido" });
            }
        } catch (err) {
            return res.json({ jsonrpc: "2.0", id, error: "Erro criptográfico" });
        }

        
        const token = L3_STATE.contracts[tokenId];
        if (!token) {
            return res.json({ jsonrpc: "2.0", id, error: "Token não encontrado" });
        }
        // [R5] só o dono do token pode mintar (antes qualquer assinatura válida mintava até o maxSupply)
        if (token.owner !== from) {
            return res.json({ jsonrpc: "2.0", id, error: "Apenas o dono do token pode mintar." });
        }
        
        
        let mintAmount: bigint;
        try { mintAmount = parseAmount(amount); } catch { return res.json({ jsonrpc: "2.0", id, error: "Valor inválido" }); }
        if (mintAmount <= 0n) return res.json({ jsonrpc: "2.0", id, error: "Valor inválido" });
        const trueMaxSupply = toAmount(token.maxSupply);
        if ((token.totalSupply ?? 0n) + mintAmount > trueMaxSupply) {
            return res.json({ jsonrpc: "2.0", id, error: "Max supply excedido" });
        }

        
        if (!L3_STATE.tokenBalances[tokenId]) L3_STATE.tokenBalances[tokenId] = {};
        L3_STATE.tokenBalances[tokenId][to] = addU64(L3_STATE.tokenBalances[tokenId][to] ?? 0n, mintAmount);
        token.totalSupply = (token.totalSupply ?? 0n) + mintAmount;

        
        L3_STATE.nonces[from] = (L3_STATE.nonces[from] || 0) + 1;

        await saveStateToDB();

        return res.json({
            jsonrpc: "2.0",
            id,
            result: "Mint seguro executado"
        });
    }

    if (method === 'woo_getBalance') {
        const address = params[0];
        const saldoEncontrado = L3_STATE.balances[address] ?? 0n;
        return res.json({ jsonrpc: "2.0", id, result: saldoEncontrado });
    }

    
    if (method === 'woo_getTokenBalance') {
        const address = params[0];
        const tokenId = params[1];
        return res.json({ jsonrpc: "2.0", id, result: L3_STATE.tokenBalances[tokenId]?.[address] ?? 0n });
    }

    
    if (method === 'woo_getMappingValue') {
    let [contractName, mappingName, key] = params;
    const contract = L3_STATE.contracts[contractName];

    
    if (mappingName === 'lp_shares_simple') {
        // params: [contrato, 'lp_shares_simple', pair_id, endereço]
        const owner = String(params[3] || '');
        return res.json({ jsonrpc: '2.0', id, result: lpSharesOf(dexStorage(), owner)[key] || '0' });
    }

    if (contractName === DEX_PROGRAM && mappingName === 'balances' && params[3]) {
        // params: [contrato, 'balances', endereço, token_id]
        try { key = balanceKey(String(params[3]), key); }
        catch { return res.json({ jsonrpc: '2.0', id, error: 'token_id/endereço inválidos' }); }
    }

    if (!contract?.storage?.[mappingName]) {
        return res.json({ jsonrpc: '2.0', id, result: null });
    }

    return res.json({
        jsonrpc: '2.0',
        id,
        result: contract.storage[mappingName][key] ?? null
    });
}

   
  
    if (method === 'woo_getDexBalances') {
        const userAddress = String(params?.[0] || '');
        if (!userAddress) return res.json({ jsonrpc: "2.0", id, error: "Endereço não fornecido" });
        return res.json({ jsonrpc: "2.0", id, result: dexBalancesOf(dexStorage(), userAddress) });
    }


if (method === 'woo_sendTransaction') {
    const { from, to, amount, signature, nonce } = params[0];
    if (!signature) return res.json({ jsonrpc: "2.0", id, error: "Transação rejeitada: Assinatura ausente." });
    if (nonce === undefined) return res.json({ jsonrpc: "2.0", id, error: "Nonce obrigatório." });

    try {
        const senderAddress = Address.from_string(from);
        const aleoSignature = Signature.from_string(signature);
        const message = signedMessage(from, to, amount, nonce);
        if (!aleoSignature.verify(senderAddress, message)) throw new Error("Assinatura não corresponde ao endereço.");
        const expectedNonce = L3_STATE.nonces[from] || 0;
        if (nonce !== expectedNonce) return res.json({ jsonrpc: "2.0", id, error: `Nonce inválido. Esperado: ${expectedNonce}` });
    } catch (err) {
        console.warn(`[SEGURANÇA] Tentativa de fraude detectada ${from}!`);
        return res.json({ jsonrpc: "2.0", id, error: "Assinatura  inválida!" });
    }

        let gasAmount: bigint;
        try { gasAmount = parseAmount(amount); } catch { return res.json({ jsonrpc: "2.0", id, error: "Valor inválido" }); }
        if (gasAmount <= 0n || !/^aleo1[a-z0-9]{58}$/.test(String(to || ''))) return res.json({ jsonrpc: "2.0", id, error: "Valor ou destino inválido" });
        const senderBalance = L3_STATE.balances[from] ?? 0n;

       if (senderBalance < gasAmount) {
        return res.json({ jsonrpc: "2.0", id, error: "Saldo insuficiente" });
       }

    L3_STATE.balances[from] = senderBalance - gasAmount;
    L3_STATE.balances[to] = addU64(L3_STATE.balances[to] ?? 0n, gasAmount);

    
    L3_STATE.nonces[from] = (L3_STATE.nonces[from] || 0) + 1;

    await saveStateToDB();
    updateNonces(L3_STATE.nonces);

    const txId = `0x${crypto.randomBytes(16).toString('hex')}`;
    const newTx = {
        txId,
        type: "TRANSFER",
        from,
        to,
        amount,
        nonce,
        signature,
        proof: "NO_PROOF",
        timestamp: Date.now()
    };
    mempool.push(newTx);
    broadcast({ type: "TX", tx: newTx });
    console.log(`Transferência: ${amount} tokens de ${from.substring(0, 8)} para ${to.substring(0, 8)} (nonce ${nonce})`);
    return res.json({ jsonrpc: "2.0", id, result: txId });
}

  
    if (method === 'woo_sendTokenTransaction') {
        
        const { from, to, tokenId, signature, nonce } = params[0];
        const rawAmount = params[0].amount || (params[0].amounts ? params[0].amounts[0] : undefined);

        if (!signature || nonce === undefined || rawAmount === undefined) {
            return res.json({ jsonrpc: "2.0", id, error: "Dados incompletos." });
        }

        
        let numericAmount: bigint;
        try { numericAmount = parseAmount(rawAmount); } catch { return res.json({ jsonrpc: "2.0", id, error: "Valor inválido" }); }
        const formattedAmount = `${numericAmount}u64`;

        
        if (!L3_STATE.tokenBalances[tokenId]) {
            return res.json({ jsonrpc: "2.0", id, error: "Token não encontrado" });
        }
        
        const currentBalance = L3_STATE.tokenBalances[tokenId][from] ?? 0n;
        
        if (numericAmount <= 0n || currentBalance < numericAmount) {
            console.log(`REJEITADO! ${from.substring(0,8)} tentou enviar ${numericAmount}, mas tem ${currentBalance}`);
            return res.json({ jsonrpc: "2.0", id, error: "Saldo insuficiente" });
        }

        
        try {
            const senderAddress = Address.from_string(from);
            const aleoSignature = Signature.from_string(signature);
            
            const message = signedMessage(from, tokenId, to, numericAmount, nonce);
            if (!aleoSignature.verify(senderAddress, message)) throw new Error("Assinatura inválida");

            const expectedNonce = L3_STATE.nonces[from] || 0;
            if (nonce !== expectedNonce) return res.json({ jsonrpc: "2.0", id, error: `Nonce inválido.` });
        } catch (err) {
            return res.json({ jsonrpc: "2.0", id, error: "Assinatura  inválida!" });
        }

        
        const cleanName = tokenId.replace('.aleo', '').trim();
        if (!/^[a-z][a-z0-9_]{0,63}$/.test(cleanName)) {
            return res.json({ jsonrpc: "2.0", id, error: "Nome de contrato inválido." });
        }
        // [R5] trava por remetente: a prova leva 1–2 min; sem isto a MESMA TX assinada, mandada várias
        // vezes em paralelo, passava no nonce e creditava o destino N vezes (debitando o remetente uma vez só).
        if (pendingTokenTx.has(from)) {
            return res.json({ jsonrpc: "2.0", id, error: "Já há uma transferência deste endereço em andamento." });
        }
        pendingTokenTx.add(from);
        try {
        const chainSandboxRoot = path.join(process.cwd(), 'sandbox', L3_FOLDER_NAME);
        const sandboxDir = path.join(chainSandboxRoot, cleanName);
        const srcDir = path.join(sandboxDir, 'src');
        const aleoFilePath = builtAleoPath(sandboxDir);
        const inputs = [to, formattedAmount];

        
        if (!fs.existsSync(chainSandboxRoot)) {
            fs.mkdirSync(chainSandboxRoot, { recursive: true });
        }

        try {
            
            if (!fs.existsSync(sandboxDir)) {
                console.log(` Criando sandbox isolado para token: ${cleanName} na rede ${L3_FOLDER_NAME}`);
                await execFileAsync(LEO_BIN, ['new', cleanName], { cwd: chainSandboxRoot });
            }
            if (!fs.existsSync(srcDir)) fs.mkdirSync(srcDir, { recursive: true });
            
            
            fs.writeFileSync(path.join(srcDir, 'main.leo'), L3_STATE.contracts[tokenId].code);
            
            if (!fs.existsSync(aleoFilePath)) {
                console.log(`Compilando token no sandbox da rede ${L3_FOLDER_NAME}...`);
                await limitedLeoBuild(sandboxDir);
            }

            console.log(` Solicitando prova de TRANSFERENCIA para ${tokenId} no proprio no (SDK)...`);

            const txId = `0x${crypto.randomBytes(16).toString('hex')}`;
            await walLog(txId, { type: "TOKEN_TRANSFER", from, to, tokenId, numericAmount, nonce }, {
                tokenBalances: {
                    [tokenId]: {
                        [from]: currentBalance - numericAmount,
                        [to]: addU64(L3_STATE.tokenBalances[tokenId][to] ?? 0n, numericAmount)
                    }
                },
                nonces: { [from]: (L3_STATE.nonces[from] || 0) + 1 }
            });

            // [P1-8] Prova gerada no próprio nó com o SDK (antes: /execute do prover Rust).
            const parsed = await proveExecutionFile(aleoFilePath, "transfer_public", inputs, PRIVATE_KEY);

            
            // [R5] relê saldo e nonce depois da prova (podem ter mudado durante a espera)
            const balNow = L3_STATE.tokenBalances[tokenId][from] ?? 0n;
            if ((L3_STATE.nonces[from] || 0) !== nonce) throw new Error('Nonce mudou durante a prova.');
            if (balNow < numericAmount) throw new Error('Saldo insuficiente.');
            L3_STATE.tokenBalances[tokenId][from] = balNow - numericAmount;
            L3_STATE.tokenBalances[tokenId][to] = addU64(L3_STATE.tokenBalances[tokenId][to] ?? 0n, numericAmount);

            L3_STATE.nonces[from] = (L3_STATE.nonces[from] || 0) + 1;
            await saveStateToDB();
            await walComplete(txId);
            updateNonces(L3_STATE.nonces);

            
            const newTx = {
                txId,
                type: "TOKEN_TRANSFER",
                contract: tokenId,
                function: "transfer_public",
                inputs: inputs,
                nonce,
                signature,
                proof: parsed.proof, 
                timestamp: Date.now()
            };

            mempool.push(newTx);
            broadcast({ type: "TX", tx: newTx });

            console.log(` [TRANSFERENCIA] ${numericAmount} de ${from.substring(0,8)} para ${to.substring(0,8)} no token '${tokenId}'`);
            return res.json({ jsonrpc: "2.0", id, result: { txId } });

        } catch (error: any) {
            console.error(`Erro ao provar transferência:`, error.message);
            return res.json({ jsonrpc: "2.0", id, error: "Falha na geracao da ZK Proof da Transferencia" });
        }
        } finally { pendingTokenTx.delete(from); }
    }

    if (method === 'woo_createToken') {
        const { from, tokenId, name, symbol, maxSupply, signature, nonce } = params[0];

        try {
            const senderAddress = Address.from_string(from);
            const aleoSignature = Signature.from_string(signature);
            const message = signedMessage(from, tokenId, 'CREATE', nonce);
            if (!aleoSignature.verify(senderAddress, message)) throw new Error("Assinatura inválida");
            const expectedNonce = L3_STATE.nonces[from] || 0;
            if (nonce !== expectedNonce) return res.json({ jsonrpc: "2.0", id, error: "Nonce inválido" });
        } catch (err) {
            return res.json({ jsonrpc: "2.0", id, error: "Erro criptográfico" });
        }

        if (L3_STATE.contracts[tokenId]) {
            return res.json({ jsonrpc: "2.0", id, error: "Token já existe" });
        }

        L3_STATE.tokenBalances[tokenId] = {};
        L3_STATE.contracts[tokenId] = {
            owner: from,
            code: '',
            type: "TOKEN",
            name,
            symbol,
            decimals: 6,
            maxSupply: toAmount(maxSupply),
            totalSupply: 0n,
            mintable: true,
            burnable: true,
            pausable: false,
            storage: {}
        };
        L3_STATE.nonces[from] = (L3_STATE.nonces[from] || 0) + 1;
        await saveStateToDB();
        return res.json({ jsonrpc: "2.0", id, result: `Token ${tokenId} criado com sucesso` });
    }


    if (method === 'woo_executeContract') {
        
        const { from, contractName, functionName, inputs, signature, nonce, proof, state_changes } = params[0];

        if (!signature || nonce === undefined) {
            return res.json({ jsonrpc: "2.0", id, error: "Assinatura e nonce são obrigatórios." });
        }
        if (!L3_STATE.contracts[contractName]) {
            return res.json({ jsonrpc: "2.0", id, error: "Contrato não encontrado" });
        }
        
        
        if (!proof || proof === "NO_PROOF") {
            return res.json({ jsonrpc: "2.0", id, error: "Prova ZK obrigatória. O cliente não gerou a prova." });
        }

        try {
            const senderAddress = Address.from_string(from);
            const aleoSignature = Signature.from_string(signature);
            const message = signedMessage(from, contractName, functionName, 'EXECUTE', nonce);
            if (!aleoSignature.verify(senderAddress, message)) throw new Error("Assinatura invalida.");
            const expectedNonce = L3_STATE.nonces[from] || 0;
            if (nonce !== expectedNonce) return res.json({ jsonrpc: "2.0", id, error: `Nonce invalido. Esperado: ${expectedNonce}` });
        } catch (err) {
            console.warn(` [SEGURANCA] Tentativa de execucao invalida de ${from}`);
            return res.json({ jsonrpc: "2.0", id, error: "Assinatura ou Nonce invalidos!" });
        }

       
        if (!from || !/^aleo1[a-z0-9]{58}$/.test(from)) {
            return res.json({ jsonrpc: "2.0", id, error: "Endereco 'from' invalido." });
        }

        const cleanName = contractName.replace('.aleo', '').trim();


        try {
            const { sandboxDir, aleoFilePath } = await prepareSandbox(contractName, L3_STATE.contracts[contractName].code);

            if (!fs.existsSync(aleoFilePath)) {
                console.log(`[COMPILADOR] Compilando contrato e dependencias na rede ${L3_FOLDER_NAME}...`);
                
                await limitedLeoBuild(sandboxDir);
            }

            const gasBalance = L3_STATE.balances[from] ?? 0n;
            if (gasBalance < EXECUTION_FEE) {
                return res.json({ jsonrpc: "2.0", id, error: "Gas insuficiente" });
            }

            
            console.log(`[ZK-HTTP] Verificando prova enviada pelo usuario via Browser...`);
            
            
            const safeAleoFilePath = aleoFilePath.replace(/\\/g, '/');

            // [P1-8] Verificação no próprio nó (src/verifier.ts), sem o prover Rust.
            const verifyData = await verifyExecutionFile(proof, safeAleoFilePath, functionName);
            if (!verifyData.valid) throw new Error(`A prova gerada pelo Browser e invalida: ${verifyData.error}`);

            

            
            // [FIX 2.2] O estado NUNCA vem do campo `state_changes` do cliente.
            // Primeiro amarramos a prova ao programa/função/inputs; depois derivamos
            // as mudanças da própria execução verificada.
            const bound = bindExecution(proof, { program: contractName, fn: functionName, inputs });
            if (!bound.ok) return res.json({ jsonrpc: "2.0", id, error: `Prova recusada: ${bound.error}` });
            // [FIX replay] a mesma execução (mesmo id de transição au1...) só vale uma vez.
            if (isExecutionUsed(bound.transitionIds!)) {
                return res.json({ jsonrpc: "2.0", id, error: "Prova já utilizada (replay)." });
            }

            // [DEX] estado derivado só da prova, com a aritmética exata do contrato (src/dex.ts).
            if (contractName === DEX_PROGRAM) {
                const fut = bound.futures!.find(f => f.program === DEX_PROGRAM && f.fn === functionName);
                if (!fut) return res.json({ jsonrpc: "2.0", id, error: "Prova sem o finalize esperado do DEX." });
                const dexRes = applyDexCall(dexStorage(), tokenLedger, {
                    fn: functionName,
                    from,
                    publicInputs: bound.publicInputs!,
                    futureArgs: fut.args,
                    tokenName: typeof inputs?.[2] === 'string' && (functionName === 'deposit' || functionName === 'withdraw') ? inputs[2] : undefined,
                    height: BigInt(currentBatchId),
                });
                if (!dexRes.ok) return res.json({ jsonrpc: "2.0", id, error: `DEX recusou: ${dexRes.error}` });
                markExecutionUsed(bound.transitionIds!);
                L3_STATE.balances[from] = (L3_STATE.balances[from] ?? 0n) - EXECUTION_FEE;
                L3_STATE.nonces[from] = (L3_STATE.nonces[from] || 0) + 1;
                await saveStateToDB();
                updateNonces(L3_STATE.nonces);
                const txId = `0x${crypto.randomBytes(16).toString('hex')}`;
                const newTx = { txId, type: "EXECUTE", from, contract: contractName, function: functionName, inputs, nonce, signature, proof, timestamp: Date.now() };
                mempool.push(newTx);
                broadcast({ type: "TX", tx: newTx });
                return res.json({ jsonrpc: "2.0", id, result: { txId, proof, execution_results: dexRes.event } });
            }
            if (state_changes && state_changes.length) {
                console.warn(`[SEGURANCA] ${from} enviou state_changes; ignorado (estado deriva da prova).`);
            }

            let safeStateChanges: any[] = [];

            if (functionName === 'transfer_public') {
                const receiver = bound.publicInputs![0];
                const amountStr = bound.publicInputs![1];
                if (!/^[0-9]+$/.test(amountStr || '') || !/^aleo1[a-z0-9]{58}$/.test(receiver || '')) {
                    return res.json({ jsonrpc: "2.0", id, error: "transfer_public com inputs invalidos." });
                }
                const safeAmount = toAmount(amountStr);
                if (safeAmount <= 0n) {
                    return res.json({ jsonrpc: "2.0", id, error: "Valor invalido." });
                }
                const senderBalance = L3_STATE.tokenBalances[contractName]?.[from] ?? 0n;
                if (senderBalance < safeAmount) {
                    return res.json({ jsonrpc: "2.0", id, error: "Saldo insuficiente no banco de dados da L3!" });
                }
                safeStateChanges = [{ kind: 'transfer', contract: contractName, sender: from, receiver, amount: safeAmount }];
            } else {
                for (const f of bound.futures!) {
                    if (f.program !== contractName) continue;
                    // mint só pelo dono do contrato (antes qualquer um criava saldo)
                    if (f.fn === 'mint_public' && L3_STATE.contracts[contractName]?.owner !== from) {
                        return res.json({ jsonrpc: "2.0", id, error: "Apenas o dono do contrato pode mintar." });
                    }
                    safeStateChanges.push({ kind: 'future_execution', contract: f.program, mapping: f.fn, value: JSON.stringify(f.args) });
                }
            }

            
            markExecutionUsed(bound.transitionIds!);
            let executionResults = {}; 
            if (safeStateChanges && Array.isArray(safeStateChanges)) {
                
                executionResults = await applyStateChanges(contractName, from, safeStateChanges, inputs);
                await saveStateToDB();
            }
            

            L3_STATE.balances[from] = (L3_STATE.balances[from] ?? 0n) - EXECUTION_FEE;
            L3_STATE.nonces[from] = (L3_STATE.nonces[from] || 0) + 1;
            await saveStateToDB();
            updateNonces(L3_STATE.nonces);


            const txId = `0x${crypto.randomBytes(16).toString('hex')}`;
            const newTx = {
                txId,
                type: "EXECUTE",
                from,
                contract: contractName,
                function: functionName,
                inputs: inputs,
                nonce,
                signature,
                proof: proof, 
                timestamp: Date.now()
            };
            
            mempool.push(newTx);
            broadcast({ type: "TX", tx: newTx });
            
            console.log(` [ZK-HTTP] Execução concluída. Nonce atualizado para ${L3_STATE.nonces[from]}`);
            
            return res.json({ 
                jsonrpc: "2.0", 
                id, 
                result: {
                    proof: proof,
                    execution_results: executionResults 
                } 
            });
            
        } catch (error: any) {
            console.error(` Erro na Verificação do Worker HTTP:`, error.message);
            return res.json({ jsonrpc: "2.0", id, error: `Falha ao verificar a Prova ZK: ${error.message}` });
        }
    }

    if (method === 'woo_deployContract') {
        const { from, contractName, signature, nonce } = params[0];
        let leoCode: string = params[0].leoCode;

        if (!signature || nonce === undefined) {
            return res.json({ jsonrpc: "2.0", id, error: "Assinatura e nonce são obrigatórios." });
        }

        try {
            const senderAddress = Address.from_string(from);
            const aleoSignature = Signature.from_string(signature);
            const message = signedMessage(from, contractName, 'DEPLOY', nonce);
            if (!aleoSignature.verify(senderAddress, message)) throw new Error("Assinatura inválida.");
            const expectedNonce = L3_STATE.nonces[from] || 0;
            if (nonce !== expectedNonce) return res.json({ jsonrpc: "2.0", id, error: `Nonce inválido. Esperado: ${expectedNonce}` });
        } catch (err) {
            console.warn(` Tentativa de deploy inválido de ${from}`);
            return res.json({ jsonrpc: "2.0", id, error: "Assinatura criptográfica inválida!" });
        }

        const leoErr = checkLeoSource(leoCode);
        if (leoErr) return res.json({ jsonrpc: "2.0", id, error: leoErr });
        // [P1-7] Nó usa Leo 4.5: converte a sintaxe 4.0 (determinístico; a assinatura já foi conferida no original).
        const migrated = migrateLeoTo45(leoCode);
        if (migrated.changes.length) console.log(`[COMPILADOR] ${contractName}: convertido para Leo 4.5 (${migrated.changes.join('; ')})`);
        leoCode = migrated.code;

        const cleanName = contractName.replace('.aleo', '').trim();
        if (!/^[a-z][a-z0-9_]{0,63}$/.test(cleanName)) {
            return res.json({ jsonrpc: "2.0", id, error: "Nome de contrato inválido." });
        }

        if (L3_STATE.contracts[contractName]) {
            return res.json({ jsonrpc: "2.0", id, error: "Contrato já existe" });
        }

        const senderBalance = L3_STATE.balances[from] ?? 0n;
        if (senderBalance < DEPLOY_FEE) {
            return res.json({ jsonrpc: "2.0", id, error: "Gás insuficiente" });
        }

        const txId = `0x${crypto.randomBytes(16).toString('hex')}`;

        
        await walLog(txId, { type: "DEPLOY", from, contractName, nonce }, {
            balances: { [from]: (L3_STATE.balances[from] ?? 0n) - DEPLOY_FEE },
            nonces:   { [from]: (L3_STATE.nonces[from] || 0) + 1 }
        });

        L3_STATE.balances[from] = (L3_STATE.balances[from] ?? 0n) - DEPLOY_FEE;
        L3_STATE.contracts[contractName] = { owner: from, code: leoCode };
        await saveStateToDB();
        
        const { sandboxDir, aleoFilePath } = await prepareSandbox(contractName, leoCode);
        if (!fs.existsSync(aleoFilePath)) {
            console.log(`[COMPILADOR] Compilando contrato ${contractName} (async)...`);
        
            try {
                await limitedLeoBuild(sandboxDir);
            } catch (buildErr: any) {
                console.error(`[COMPILADOR] leo build falhou para ${contractName}:`, buildErr.stderr || buildErr.message);
                
                delete L3_STATE.contracts[contractName];
                L3_STATE.balances[from] = (L3_STATE.balances[from] ?? 0n) + DEPLOY_FEE;
                await saveStateToDB();
                return res.json({ jsonrpc: "2.0", id, error: `Erro de compilacao Leo: ${(buildErr.stderr || buildErr.message).substring(0, 200)}` });
            }
        }

        L3_STATE.nonces[from] = (L3_STATE.nonces[from] || 0) + 1;
        updateNonces(L3_STATE.nonces);
        await walComplete(txId);

        const newTx = {
            txId,
            type: "DEPLOY",
            contract: contractName,
            nonce,
            signature,
            proof: "NO_PROOF",
            timestamp: Date.now()
        };
        mempool.push(newTx);
        broadcast({ type: "TX", tx: newTx });
        console.log(` Deploy de Contrato: '${contractName}' publicado na L3 (nonce ${nonce})`);
        return res.json({ jsonrpc: "2.0", id, result: txId });
    }


    if (method === 'woo_requestWithdraw') {
        // [P1-15] O saque sai do token da ponte (wALEO = créditos depositados na L1), não do gás.
        // O total pedido por endereço entra na raiz (folha kind 7); o contrato paga com prova Merkle
        // (claim_withdrawal) e nunca mais que esse total. A taxa fica na L3 (vai para o cofre).
        const { address, amount, signature, nonce } = params?.[0] || {};
        const fee = parseAmount(process.env.WITHDRAW_FEE || '15000');
        try {
            const senderAddress = Address.from_string(address);
            const aleoSignature = Signature.from_string(signature);
            const message = signedMessage(address, amount, 'WITHDRAW', nonce);
            if (!aleoSignature.verify(senderAddress, message)) throw new Error("Assinatura inválida");
            const expectedNonce = L3_STATE.nonces[address] || 0;
            if (nonce !== expectedNonce) return res.json({ jsonrpc: "2.0", id, error: "Nonce inválido." });
        } catch (err) {
            return res.json({ jsonrpc: "2.0", id, error: "Assinatura inválida para saque!" });
        }

        let wAmount: bigint;
        try { wAmount = parseAmount(amount); } catch { return res.json({ jsonrpc: "2.0", id, error: "Valor inválido" }); }
        if (wAmount <= fee) {
            return res.json({ jsonrpc: "2.0", id, error: `Valor de saque deve ser maior que a taxa (${fee})` });
        }
        const book = (L3_STATE.tokenBalances[WALEO_CONTRACT_ID] ??= {});
        const balance = book[address] ?? 0n;
        if (balance < wAmount) {
            return res.json({ jsonrpc: "2.0", id, error: `Saldo de ${WALEO_CONTRACT_ID} insuficiente para saque` });
        }
        const net = wAmount - fee;

        book[address] = balance - wAmount;
        book[VAULT_ADDRESS] = addU64(book[VAULT_ADDRESS] ?? 0n, fee);
        L3_STATE.withdrawn[address] = addU64(L3_STATE.withdrawn[address] ?? 0n, net);
        L3_STATE.nonces[address] = (L3_STATE.nonces[address] || 0) + 1;
        await saveStateToDB();
        updateNonces(L3_STATE.nonces);

        // pago só depois que um lote com o total novo for publicado na L1 (min_batch)
        await pgClient.query(
            "INSERT INTO withdrawals (address, amount, fee, status, min_batch) VALUES ($1, $2, $3, $4, $5)",
            [address, net.toString(), fee.toString(), 'WAITING_BATCH', currentBatchId]
        );
        console.log(`FILA DE SAQUE ${net} (taxa ${fee}) para ${address.substring(0,8)}; sai após o lote #${currentBatchId}`);

        return res.json({
            jsonrpc: "2.0", id,
            result: {
                status: "processing",
                message: "Seu saque entra no próximo lote e é pago na L1 com prova Merkle",
                amount_requested: wAmount, fee_applied: fee, net_amount_to_receive: net,
                total_withdrawn: L3_STATE.withdrawn[address],
            }
        });
    }
    return res.status(404).json({ jsonrpc: "2.0", id, error: "Method not found" });
});



app.get('/batch/:id', async (req: Request, res: Response) => {
    try {
        const batchId = parseInt(req.params.id);
        if (isNaN(batchId)) {
            return res.status(400).json({ error: "ID de lote inválido" });
        }

       
        const proofsJson = await db.get(`batch_proofs:${batchId}`).catch(() => null);
        
        if (!proofsJson) {
            return res.status(404).json({ error: "Lote não encontrado" });
        }

        const proofsList = JSON.parse(proofsJson);
        
        return res.json({
            batch_id: batchId,
            transactions_count: proofsList.length,
            proofs: proofsList,
            merkle_computation_hint: "Use aggregateProofsFromList(proofs) para verificar o txsHash submetido na L1"
        });

    } catch (error: any) {
        return res.status(500).json({ error: "Erro ao consultar Data Availability", details: error.message });
    }
});

app.get('/health', (req, res) => res.json({
    node_id: MY_ID,
    current_batch: currentBatchId,
    mempool_size: mempool.length,
    last_l1_commit: lastCommitTimestamp,
    peers_connected: getPeerCount(), 
    state_root: generateStateRoot()
}));

app.get('/explorer/recent-batches', async (req: Request, res: Response) => {
    try {
        
        const resDb = await pgClient.query(`SELECT * FROM batch_history ORDER BY batch_id DESC LIMIT 10`);
        const batches = resDb.rows.map(row => ({
            id: Number(row.batch_id),
            state_root: row.state_root,
            txs_hash: row.txs_hash,
            tx_count: row.tx_count,
            timestamp: Number(row.timestamp),
            transactions: row.transactions
        }));
        res.json(batches);
    } catch (e) {
        res.status(500).json({ error: "Erro ao buscar lotes" });
    }
});


app.get('/explorer/mempool', (req: Request, res: Response) => {
    
    const currentMempool = (global as any).mempool || [];
    res.json(currentMempool.slice(0, 20));
});


async function startL1Indexer() {
    console.log(`\n [INDEXER] Iniciando escuta da ponte no contrato ${L3_FOLDER_NAME}.aleo...`);

    setInterval(async () => {
        try {
            
            const callsUrl = `${ENDPOINT}/${NETWORK}/programs/${L3_FOLDER_NAME}.aleo/latest-calls`;
            
            const callsResp = await fetch(callsUrl, {
                method: 'GET',
                headers: { 'Accept': 'application/json' }
            });

            if (!callsResp.ok) return; 

            const callsData: any = await callsResp.json();
            
            
            const calls = Array.isArray(callsData) ? callsData : (callsData?.result || []);

            for (const call of calls) {
                
                const txId = call.transaction_id;
                const functionName = call.function_id;

                if (!txId) continue;

                
                if (functionName === "bridge_in" || functionName?.includes("bridge_in")) {
                    
                    
                    const isProcessed = await db.get(`processed_tx:${txId}`).catch(() => null);
                    if (isProcessed) continue;

                    
                    
                    const txUrl = `${ENDPOINT}/${NETWORK}/transaction/${txId}`;
                    const txResp = await fetch(txUrl, {
                        method: 'GET',
                        headers: { 'Accept': 'application/json' }
                    });

                    if (!txResp.ok) continue;

                    const txData: any = await txResp.json();
                    
                    
                    const execution = txData.execution || txData.transaction?.execution;

                    if (execution && execution.transitions) {
                        for (const transition of execution.transitions) {
                            
                            
                            if (transition.function === "bridge_in") {
                                
                                
                                const amountRaw = transition.inputs[2]?.value; 
                                const receiverRaw = transition.inputs[3]?.value;
                                const vaultRaw = transition.inputs[4]?.value;

                                if (amountRaw && receiverRaw && vaultRaw) {
                                    const vaultAddress = vaultRaw.toString().split('.')[0].trim();

                                    
                                    if (vaultAddress !== VAULT_ADDRESS) {
                                        console.log(`Depósito ignorado.: ${vaultAddress}`);
                                        continue; 
                                    }
                                    
                                    const amount = toAmount(amountRaw.toString());
                                    if (amount <= 0n) { console.warn(`Depósito com valor inválido ignorado: ${amountRaw}`); continue; }
                                    
                                    const receiver = receiverRaw.toString().split('.')[0].trim();

                                    console.log(`\n [BRIDGE IN] Depósito detectado na L1!`);
                                    console.log(` Tx: ${txId}`);
                                    console.log(` Valor: ${amount} | Para: ${receiver}`);
                                    
                                    
                                    if (!L3_STATE.tokenBalances[WALEO_CONTRACT_ID]) {
                                        L3_STATE.tokenBalances[WALEO_CONTRACT_ID] = {};
                                    }
                                    
                                    
                                    L3_STATE.tokenBalances[WALEO_CONTRACT_ID][receiver] = 
                                        addU64(L3_STATE.tokenBalances[WALEO_CONTRACT_ID][receiver] ?? 0n, amount);
                                    
                                    
                                    if (L3_STATE.contracts[WALEO_CONTRACT_ID]) {
                                        L3_STATE.contracts[WALEO_CONTRACT_ID].totalSupply = 
                                            (L3_STATE.contracts[WALEO_CONTRACT_ID].totalSupply ?? 0n) + amount;
                                    }

                                   
                                    await db.put(`processed_tx:${txId}`, "true");
                                    await saveStateToDB();

                                    console.log(`🪙  [MINT SUCESSO] +${amount} ${WALEO_CONTRACT_ID} para ${receiver.substring(0,10)}...`);
                                }
                            }
                        }
                    }
                }
            }
        } catch (error: any) {
            
            if (error.message !== 'fetch failed' && !error.message.includes('ECONNREFUSED')) {
                console.log(" [INDEXER ERROR]:", error.message);
            }
        }
    }, 15000); 
}



let isProcessingBatch = false; 

setInterval(async () => {
    if (mempool.length === 0) return;
    
    
    if (isProcessingBatch) {
        console.log(` [SEQUENCER] A L1 ainda está processando o lote anterior. Aguardando...`);
        return;
    }

    
    isProcessingBatch = true;

    
    if (!currentNetworkStateRecord) {
        console.error("[SEQUENCER] NetworkState não disponível. Execute spawn_chain primeiro.");
        isProcessingBatch = false; 
        return;
    }

    const leader = getLeader(currentBatchId);
    if (leader !== MY_ID) {
        console.log(`\n [RODADA #${currentBatchId}] Líder: '${leader}'. Aguardando...`);
        isProcessingBatch = false;
        return;
    }

    console.log(`\n [RODADA #${currentBatchId}] SOU O LÍDER! Processando ${mempool.length} transações...`);

    const batchTree = buildStateTree(stateView());
    const realStateRoot = `${batchTree.root}field`;
    const { aggregatedProof, proofsList } = aggregateProofs(mempool);
    const { merkleRoot } = aggregateProofsFromList(proofsList);
    const txsHash = aggregatedProof;

    
    if (proofsList.length > 0) {
        for (const tx of mempool) {
            if (tx.proof && tx.proof !== "NO_PROOF") {
                try {
                   
                    const rawPath = builtAleoPath(path.join(process.cwd(), 'sandbox', L3_FOLDER_NAME, tx.contract?.replace('.aleo','') || ''));
                    const safePath = rawPath.replace(/\\/g, '/');

                    // [P1-8] verificação local; exceção (síntese/disco) adia o lote, valid:false descarta a TX.
                    const verifyData = await verifyExecutionFile(tx.proof, safePath, tx.function || 'somar');
                    if (!verifyData.valid) throw new Error(`Prova matemática inválida na TX: ${tx.txId}`);
                } catch (err: any) {
                    // [FIX 2.3] Só descarta a TX comprovadamente inválida. Erro de comunicação
                    // com o prover NÃO pune ninguém: tenta de novo no próximo ciclo.
                    if (err.message.startsWith('Prova matemática inválida')) {
                        console.error(` [SEQUENCER] TX inválida descartada (${tx.txId}): ${err.message}`);
                        mempool = mempool.filter((m: any) => m.txId !== tx.txId);
                    } else {
                        console.error(` [SEQUENCER] Verificador indisponível; lote adiado: ${err.message}`);
                    }
                    isProcessingBatch = false;
                    return;
                }
            }
        }
    }

    const projectDir = path.join(process.cwd(), 'templates', L3_FOLDER_NAME);

    try {
        console.log(` [SEQUENCER] Enviando Lote #${currentBatchId} para a L1...`);
    
        await limitedLeoBuild(projectDir);

        const cleanRecord = currentNetworkStateRecord.replace(/\s+/g, '');
        
       
        const chainId = `${process.env.DEFAULT_CHAIN_ID || '1988'}u64`;
        
       
        const leoArgs = [
            'execute', '-y', 'commit_rollup',
            cleanRecord, chainId, `${currentBatchId}u64`, realStateRoot, txsHash,
            '--broadcast', '--network', NETWORK, '--endpoint', ENDPOINT
        ];

        const { stdout: cliOutput } = await execFileAsync(LEO_BIN, leoArgs, { 
            cwd: projectDir, 
            env: { ...process.env, PRIVATE_KEY: PRIVATE_KEY } 
        });

        console.log(` [SEQUENCER] Lote #${currentBatchId} CONFIRMADO na Aleo!`);

        if (merkleRoot !== "0field" && proofsList.length > 0) {
            await db.put(`batch_proofs:${currentBatchId}`, JSON.stringify(proofsList));
        }

        const recordMatch = cliOutput.match(/{\s*owner:[\s\S]*?_version:[\s\S]*?}/);
        if (recordMatch) {
            let newRecord = recordMatch[0].replace(/\n/g, '').replace(/\s+/g, '');
            currentNetworkStateRecord = newRecord;
            await db.put('network_record', currentNetworkStateRecord);
        } else {
            console.error(`Regex falhou ao parsear output do CLI. Output: ${cliOutput.substring(0, 300)}`);
            isProcessingBatch = false;
            return; 
        }

        
        const batchRecord = {
            state_root: realStateRoot,
            txs_hash: txsHash,
            tx_count: mempool.length,
            timestamp: Date.now(),
            transactions: mempool.map(tx => ({
                txId: tx.txId,
                type: tx.type,
                from: tx.from,
                to: tx.to || tx.contract
            }))
        };
        const history = await db.get('batch_history').catch(() => ({}));
        history[currentBatchId] = batchRecord;
        await db.put('batch_history', history);

        lastCommitTimestamp = Date.now();
        lastCommitted = { batch: currentBatchId, tree: batchTree };
        await db.put('last_committed', { batch: currentBatchId, root: realStateRoot, leaves: leavesToJson(batchTree.leaves) });

        mempool = [];
        currentBatchId++;
        await db.put('batch_id', currentBatchId);
        console.log(`Estado local atualizado para Lote #${currentBatchId}`);

    } catch (error: any) {
        const cliError = error.stderr ? error.stderr.toString() : (error.stdout ? error.stdout.toString() : error.message);
        console.log(` [L1 REJECTED]: O lote #${currentBatchId} falhou na blockchain.`);
        console.log(` Motivo: ${cliError.substring(0, 200)}...`);
        console.log(`Tentaremos novamente no próximo ciclo com o MESMO ID.`);
    } finally {
        
        isProcessingBatch = false;
    }
}, SEQUENCER_INTERVAL_MS);


let isDispatching = false;
/** Último lote confirmado na L1 com a árvore usada nele (para provar saques contra a raiz publicada). */
let lastCommitted: { batch: number; tree: ReturnType<typeof buildStateTree> } | null = null;

// [P1-15] Despachante: paga com claim_withdrawal(chain, lote, destino, total, valor, índice, irmãos).
// O contrato confere a prova contra a raiz do lote e nunca paga mais que o total; se o nó mentir, a L1 recusa.
setInterval(async () => {
    if (MY_ID !== SEQUENCERS[0] || isDispatching || !lastCommitted) return;
    isDispatching = true;
    try {
        const pending = await pgClient.query(`
            UPDATE withdrawals SET status = 'PROCESSING'
            WHERE id IN (SELECT id FROM withdrawals WHERE status = 'WAITING_BATCH' AND min_batch <= $1
                         ORDER BY id LIMIT 3 FOR UPDATE SKIP LOCKED)
            RETURNING *;`, [lastCommitted.batch]);
        const projectDir = path.join(process.cwd(), 'templates', L3_FOLDER_NAME);
        const chainId = `${process.env.DEFAULT_CHAIN_ID || '1988'}u64`;
        for (const tx of pending.rows) {
            try {
                const a = addressField(tx.address);
                const p = a === null ? null : proveLeaf(lastCommitted.tree, KIND.WITHDRAWN, a, 0n);
                if (!p) throw new Error('total de saque não está na raiz publicada');
                const leoArgs = [
                    'execute', '-y', 'claim_withdrawal',
                    chainId, `${lastCommitted.batch}u64`, tx.address, `${p.leaf.v}u64`, `${tx.amount}u64`,
                    `${p.index}u32`, `[${p.siblings.join(', ')}]`,
                    '--broadcast', '--network', NETWORK, '--endpoint', ENDPOINT
                ];
                const { stdout } = await execFileAsync(LEO_BIN, leoArgs, { cwd: projectDir, env: { ...process.env, PRIVATE_KEY } });
                const aleoTxId = stdout.match(/at1[a-zA-Z0-9]{58}/)?.[0] || "TX_CONFIRMADA_ID_DESCONHECIDO";
                await pgClient.query("UPDATE withdrawals SET status = 'COMPLETED', l1_tx_id = $1 WHERE id = $2", [aleoTxId, tx.id]);
                console.log(`    Saque ID ${tx.id} pago com prova Merkle (lote #${lastCommitted.batch}). L1: ${aleoTxId}`);
            } catch (e: any) {
                console.error(`    Saque ID ${tx.id} falhou: ${String(e.stderr || e.message).substring(0, 150)}`);
                // volta para a fila: o usuário pode também sacar sozinho com woo_getWithdrawProof
                await pgClient.query("UPDATE withdrawals SET status = 'WAITING_BATCH' WHERE id = $1", [tx.id]);
            }
        }
    } catch (err) {
        console.error("Erro no Loop do Dispatcher:", err);
    } finally {
        isDispatching = false;
    }
}, 70000);

async function startNode() {
    try {
        console.log(" Conectando e verificando tabelas do banco de dados...");
        
        
        await stateDb.init();
        await pgClient.query(`
            CREATE TABLE IF NOT EXISTS withdrawals (
                id SERIAL PRIMARY KEY,
                address VARCHAR(255),
                amount NUMERIC(20,0) CHECK (amount >= 0 AND amount <= 18446744073709551615),
                fee NUMERIC(20,0) CHECK (fee >= 0 AND fee <= 18446744073709551615),
                min_batch BIGINT DEFAULT 0,
                status VARCHAR(50),
                l1_tx_id VARCHAR(255),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS batch_history (
                batch_id BIGINT PRIMARY KEY,
                state_root VARCHAR(255),
                txs_hash VARCHAR(255),
                tx_count INT,
                timestamp BIGINT,
                transactions JSONB
            );
            CREATE TABLE IF NOT EXISTS wal_log (
                id SERIAL PRIMARY KEY,
                tx_id VARCHAR(255) UNIQUE NOT NULL,
                tx_data JSONB NOT NULL,
                state_snapshot JSONB NOT NULL,
                applied BOOLEAN DEFAULT FALSE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        // [P1-15] bancos antigos: colunas novas / tipos sem sinal
        await pgClient.query(`
            ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS min_batch BIGINT DEFAULT 0;
            ALTER TABLE withdrawals ALTER COLUMN amount TYPE NUMERIC(20,0);
            ALTER TABLE withdrawals ALTER COLUMN fee TYPE NUMERIC(20,0);
            UPDATE withdrawals SET status = 'WAITING_BATCH' WHERE status IN ('READY_FOR_DISPATCH', 'PROCESSING');
        `);
        console.log(" Tabelas de Dados e Fila de Saques prontas.");

        // [P1-11] Carrega o estado ANTES de reaplicar o WAL (antes era depois: o WAL era aplicado
        // sobre o estado vazio e o saveStateToDB seguinte gravava esse estado vazio por cima do banco).
        await loadStateFromDB();
        try {
            const lc = await db.get('last_committed');
            const tree = treeFromLeaves(leavesFromJson(lc.leaves));
            if (`${tree.root}field` === lc.root) lastCommitted = { batch: Number(lc.batch), tree };
            else console.error('[P1-15] Árvore do último lote não bate com a raiz gravada; saques aguardam o próximo lote.');
        } catch { /* nenhum lote publicado ainda */ }

        const res = await pgClient.query(`SELECT * FROM wal_log WHERE applied = FALSE ORDER BY id ASC`);
        if (res.rows.length > 0) {
            console.warn(`[WAL] Recuperando ${res.rows.length} TX(s) nao aplicadas apos crash...`);
            for (const row of res.rows) {
                try {
                    const snap = row.state_snapshot;
                    if (snap.balances)      Object.assign(L3_STATE.balances, amountDict(snap.balances));
                    if (snap.tokenBalances) for (const [t, m] of Object.entries(nestedAmountDict(snap.tokenBalances))) L3_STATE.tokenBalances[t] = Object.assign(L3_STATE.tokenBalances[t] || {}, m);
                    if (snap.nonces)        Object.assign(L3_STATE.nonces, snap.nonces);
                    await pgClient.query(`UPDATE wal_log SET applied = TRUE WHERE id = $1`, [row.id]);
                    console.log(`[WAL] TX ${row.tx_id} reaplicada.`);
                } catch (e) {
                    console.error(`[WAL] Falha ao reaplicar TX ${row.tx_id}:`, (e as any).message);
                }
            }
            await saveStateToDB();
            console.log(`[WAL] Recuperacao concluida.`);
        }


        
        app.listen(HTTP_PORT, () => {
            console.log(`\n WOO NODE (ID: ${MY_ID}) rodando na porta ${HTTP_PORT}`);
            startP2P(P2P_PORT);
            // PEERS=ws://host:porta,ws://… (docker-compose: node2 → node1). Antes ninguém chamava connectPeer.
            for (const url of (process.env.PEERS || '').split(',').map(s => s.trim()).filter(Boolean)) connectPeer(url);
            startL1Indexer();
        });

    } catch (e) {
        console.error("Erro fatal ao iniciar o nó:", e);
        process.exit(1); 
    }
}


startNode();
