# HANDOFF — WooSDK (para o Claude Opus / Fable continuar)

Objetivo do dono (Bitts): elevar o WooSDK (kit de appchain/"L3" sobre a Aleo) a nível AAA, e depois virar um site "crie sua rede com um clique". Fale em português. A análise completa está em `WooSDK-Analise-e-Evolucao.md` (se estiver na pasta) — as seções 2.x abaixo referem-se a ela.

Máquina de trabalho tem 1 CPU / 2 GB: provar uma execução leva ~60 s, `leo build` é pesado. Não rode nada pesado em paralelo.

## O que JÁ foi feito (testado onde indicado)

| Item | Estado | Onde |
|---|---|---|
| 2.2 `state_changes` do cliente | **Corrigido**: ignorado. Estado deriva da execução verificada (`bindExecution` confere programa, função e inputs públicos; `transfer_public` usa os inputs da prova; `mint_public` só pelo dono do contrato) | `src/security.ts`, `src/rpc.ts` (woo_executeContract) — testes em `test/security.test.mjs` (9 passando) |
| 2.3 mempool apagada | **Corrigido**: só descarta a TX comprovadamente inválida; erro de comunicação com o prover adia o lote sem punir ninguém | `src/rpc.ts` (loop do sequenciador) |
| 2.4 replay entre redes | **Corrigido**: toda assinatura é `woo:v1:<chainId>:<partes>` (`signedMessage`) no nó, no P2P e na carteira (`VITE_CHAIN_ID`) | `src/security.ts`, `src/rpc.ts`, `src/p2p.ts`, `woo-wallet/src/App.tsx` |
| 2.5 `leo build` sem limite | **Corrigido**: fila de 1, timeout 120 s, SIGKILL, 64 KB de fonte, ambiente sem `PRIVATE_KEY` | `limitedLeoBuild`, `checkLeoSource` |
| 2.6 infra exposta | **Corrigido**: sem `ports` no Postgres e no prover; senha vem de `POSTGRES_PASSWORD` | `docker-compose.yml`, `.env.example` |
| 2.1 chave vazada | **Parcial**: removida do `.env.test` e do admin padrão da CLI, `.gitignore` criado. **O DONO PRECISA trocar a chave** (está no histórico do git público) e criar carteira nova | `.env.example`, `cli.mjs` |
| withdraw do DEX | Corrigido de brinde: `guardWithdraw` falhando agora **rejeita** (antes só logava erro e seguia) | `src/rpc.ts` |
| Saque/admin no Leo | Admin padrão removido do gerador da CLI (exige `ADMIN_ADDRESS`/`VAULT_ADDRESS`) | `cli.mjs` |

## Fatos da API verificados (não precisa re-descobrir)

- `@provablehq/sdk` 0.10: `FunctionExecution.fromString(str)`; `exec.transitions()`; cada transição tem `programId()`, `functionName()`, `inputs(true)` → `[{type,id,value}]`, `outputs(true)` → futures com `{type:'future', program, function, arguments[]}`. A transição **raiz é a última**. Inputs privados vêm cifrados (não dá para comparar).
- Para `transfer_public`, os `arguments` do future são `[sender, receiver, amount]` (3 itens), não 2.
- `ProgramManager.synthesizeKeys(program, fn, inputs, PrivateKey)` ~63 s; a VK sai idêntica à do prover. `sdk.verifyFunctionExecution(exec, vk, Program.fromString(src), fn, null, null, 0)`.
- Fixtures reais em `test/fixtures/`.
- `tsc --noEmit` já tinha erros ANTES (imports sem extensão, `@types/pg`, `@aleohq/sdk` sem `Address/Signature` nos tipos). O projeto roda via `tsx`. Para checar sintaxe use `npx esbuild src/rpc.ts --format=esm --outfile=/tmp/x.js`.
- Testes: `npm test` (= `tsx --test test/*.test.mjs`).

## PENDENTE (em ordem de prioridade)

1. **Validar o DEX com a mudança 2.2.** O DEX (`woo_dex.aleo`) antes recebia `state_changes` montados pelo cliente; agora `rpc.ts` monta `future_execution` a partir dos `arguments` dos futures. Não testei se o formato dos argumentos que `applyWooDexStateChange` (`src/rpc_dex_patch.ts`) espera bate com os dos futures reais. Fazer: gerar uma execução real de `deposit`/`swap`/`add_liquidity` e ajustar o parser. **Risco conhecido: o DEX pode estar quebrado até isso.**
2. `cleanInputs` do DEX ainda usa os inputs declarados pelo cliente; os privados não são verificáveis. Derivar tudo dos futures.
3. **Teste de ataque ponta a ponta** (sobe prover+nó): (a) `storage_set`/`mint_public` forjado → deve falhar; (b) prova válida de outro programa → deve falhar; (c) assinatura de outra chain → deve falhar; (d) prova inválida não apaga TX honesta. Hoje só `bindExecution`/`signedMessage` têm teste unitário.
4. Prova da `bindExecution` não detecta replay da mesma prova: guardar hash da execução já aplicada (ou amarrar ao nonce dentro dos inputs).
5. Atualizar `zk-prover` de snarkVM 0.16 para 5.1.0 (API mudou; compile em máquina com mais RAM) e unificar SDK JS (remover `@aleohq/sdk`, só `@provablehq/sdk`; os imports de `Address`/`Signature` em `rpc.ts`/`p2p.ts` vêm do antigo).
6. `leo execute` com `PRIVATE_KEY` no env (sequenciador, `rpc.ts` ~linha 1546 e 1644) → SDK direto ou assinador separado.
7. Estado: `L3_STATE` inteiro no Postgres a cada mudança → tabelas (saldos, nonces, contratos) com transação por bloco. Saldos em `Number` → `BigInt`.
8. Quebrar `src/rpc.ts` (~1800 linhas): rpc, mempool, executor, sequenciador, ponte.
9. Contrato Genesis (`templates/woo_genesis_1988/src/main.leo`, `build/`): `slash_and_seize` não transfere o valor; tirar o admin embutido no template estático (o gerador da CLI já foi corrigido; o `build/` e o `.leo` de template ainda têm o endereço antigo).
10. Nível 2 da análise: raiz Merkle completa com Poseidon/BHP (sem truncar a 60 bits), escape hatch na L1, janela de contestação, saque conferido contra a raiz.
11. README honesto: dizer "sidechain com sequenciador confiável" até o nível 2.
12. Produto "rede com um clique" (só depois de 1–6): formulário (chain-id, token de gás, nome) → contêiner por rede (nó+Postgres+prover) → deploy do Genesis → entrega de RPC/explorer/carteira; testnet grátis por 7 dias para hackathons. Não existe concorrente para Aleo (busca não exaustiva); existe para Ethereum (Conduit, Caldera, Gelato, AltLayer).
13. Conferir grants abertos da Aleo (não checado). O dono diz ter acesso à equipe da Aleo.

## Cuidados

- Nunca imprimir/commitar chaves privadas. A chave antiga continua no histórico público do repositório.
- `sandbox/` e `node_modules/` não vão para o git.
- Mudou o formato das mensagens assinadas: qualquer cliente externo (CLI de terceiros, explorer) tem que usar o prefixo `woo:v1:<chainId>:`.
