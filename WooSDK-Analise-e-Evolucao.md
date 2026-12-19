# WooSDK: análise do código e caminho de evolução

Dezembro de 2026 · repositório `github.com/riquelima805/woosdk` (50 commits, último em 22/06/2026). Li o contrato Genesis (Leo), o nó (`src/rpc.ts`, `p2p.ts`, `merkle.ts`), o ZK prover (Rust), a CLI e a carteira.

---

## 1. O que o WooSDK é hoje

Uma ferramenta para subir uma rede "L3" própria sobre a Aleo com um comando: contrato Genesis na L1 (ponte, staking, lotes), nó sequenciador com Postgres, verificador de provas em Rust (snarkVM), P2P por WebSocket, CLI, carteira React com DEX, tokens e deploy de contratos, e um explorer.

**Para uma pessoa só, é muito.** E o produto (rede própria em um comando, com carteira e DEX) é uma boa ideia.

**Mas tecnicamente hoje ele é uma sidechain custodial**, não um rollup ZK:

| O que o nome promete | O que o código faz |
|---|---|
| Rollup: a L1 garante o estado da L3 | A L1 só **grava** a raiz (`commit_rollup`); não confere nada |
| Saque garantido por prova | O saque (`bridge_out`) é feito pela chave do sequenciador, que confia no próprio banco |
| Prova ZK do estado | O usuário manda uma prova de execução; o nó confere a prova, mas **aplica mudanças de estado que o próprio usuário escreveu** |
| Raiz de estado | keccak dos saldos de gás, **truncada para 60 bits** (`substring(0, 15)`), sem tokens nem contratos |

Isso não é vergonha: quase todo rollup começa assim. Mas precisa ser dito no README, e há falhas que precisam sair antes de qualquer dinheiro real.

---

## 2. Falhas críticas (corrigir primeiro)

### 2.1 Chave privada publicada no repositório

`.env.test` tem uma `PRIVATE_KEY` real da Aleo (começa com `APrivateKey1`), commitada em um repositório público. Ela é também o admin padrão gravado no contrato e o cofre (`VAULT_ADDRESS`).

- **Considere essa carteira comprometida**, mesmo sendo testnet: crie outra e mova o que houver nela.
- Tirar do arquivo não basta: ela fica no histórico do git. Troque a chave; limpar o histórico (`git filter-repo`) é opcional depois de trocar.
- Deixe só `.env.example` com espaço vazio, e `.env*` no `.gitignore`.

### 2.2 Qualquer um pode criar saldo do nada (`woo_executeContract`)

O usuário envia `proof` **e** `state_changes`. O nó verifica a prova, mas aplica `state_changes` como vieram:

- `storage_set` com `mapping: 'balances'` → `tokenBalances[contrato][qualquer endereço] = qualquer valor`;
- `future_execution` com `mint_public` → cria tokens para quem quiser;
- a verificação não confere se a prova é **daquela** função, **daquele** contrato e **com aqueles** inputs: `verify_execution` só diz "esta execução é válida", e qualquer execução válida de qualquer programa passa.

**Conserto:** as mudanças de estado têm que sair **da própria execução verificada** (as transições, outputs e o `Future` do finalize que estão dentro do `Execution`), nunca de um campo separado do cliente. Conferir o ID do programa, o nome da função e os inputs dentro da execução. Apagar o caminho `state_changes` do cliente.

### 2.3 Uma transação ruim apaga a mempool de todo mundo

No sequenciador, se uma prova falha, `mempool = []`: as transações honestas também somem. Qualquer um derruba a rede mandando uma prova inválida a cada 15 s.
**Conserto:** descartar só a transação ruim (e punir o remetente: limite por endereço, taxa cobrada antes).

### 2.4 Assinaturas sem chain-id (replay entre redes)

As mensagens assinadas são como `from:to:amount:nonce`. A mesma assinatura vale em **qualquer** L3 criada com o WooSDK onde o nonce bata.
**Conserto:** incluir `chain_id`, o nome do método e uma versão no texto assinado (separação de domínio). Exemplo: `woo:v1:1988:TRANSFER:from:to:amount:nonce`.

### 2.5 Deploy compila código de qualquer pessoa no servidor

`woo_deployContract` recebe `leoCode`, escreve no disco e roda `leo build`. Compilar código arbitrário consome CPU e memória à vontade.
**Conserto:** limite de tamanho, tempo e memória no `leo build` (processo isolado, `timeout`, cgroup/Docker sem rede), fila, e taxa cobrada antes da compilação.

### 2.6 Infra exposta

- Postgres com `l3user/l3pass` publicado na porta 5432 do host: tirar o `ports` do Postgres e usar senha gerada.
- O prover (3030) também está publicado; deixe só na rede interna do Docker.

### 2.7 Menores

- `slash_and_seize` zera o stake mas não transfere para lugar nenhum: o valor fica preso. Transferir para o destino ou queimar de forma explícita.
- Admin gravado no código do contrato (`aleo1s69...`): passar para `initialize`, ou gerar por template na CLI.
- Valores em `Number` (ponto flutuante do JS): usar `BigInt` em tudo que é saldo.
- `package.json` sem testes (`"test": "echo Error"`).

---

## 3. Dívida técnica que trava a evolução

| Item | Hoje | Atual / recomendado |
|---|---|---|
| snarkVM no prover | 0.16 | **5.1.0** (09/12/2026, crates.io). Provas geradas pelo SDK novo da carteira podem não ser lidas pelo prover antigo |
| SDK JS | `@aleohq/sdk` 0.6.9 **e** `@provablehq/sdk` 0.10 juntos | Só o `@provablehq/sdk` (o `@aleohq` é o nome antigo) |
| Execução na L1 | `leo execute` chamado como processo, com a chave no ambiente | Chamar pelo SDK direto, com a chave só em memória (ou num assinador separado) |
| Estado | Objeto `L3_STATE` inteiro salvo no Postgres a cada mudança | Tabelas de verdade (saldos, nonces, contratos) com transação por bloco |
| `rpc.ts` | 1.781 linhas num arquivo | Separar: rpc, mempool, executor, sequenciador, ponte |
| Consenso | Líder por `batchId % N`, sem acordo entre nós | Ver seção 4 |

---

## 4. Para onde evoluir

### Nível 1 — Sidechain honesta (semanas)
Tudo da seção 2 corrigido, README dizendo claramente "sidechain com sequenciador confiável", testes automáticos de ponta a ponta (depósito → transferência → saque) e de ataque (as falhas 2.2 a 2.4 viram testes que precisam falhar).
**Já é útil:** redes de jogos, testes, hackathons, apps que aceitam confiar num operador.

### Nível 2 — Saque que não depende da honestidade do operador (meses)
- **Raiz de estado completa e verificável:** árvore Merkle de todo o estado (saldos de gás, tokens, nonces) com hash nativo da Aleo (Poseidon/BHP, que o prover já calcula em `/hash_bhp256`), sem truncar.
- **Saída de emergência (escape hatch):** se o sequenciador sumir ou travar, o usuário prova na L1, com a prova Merkle da última raiz, quanto tinha, e saca sozinho. É isso que transforma "custodial" em "não custodial", e é viável em Leo.
- **Janela de contestação** (estilo optimistic): a raiz só fica final depois de N blocos; durante esse tempo, quem provar fraude leva o stake do sequenciador.
- Saque (`bridge_out`) conferido contra a raiz, não só contra o banco.

### Nível 3 — Rollup ZK de verdade (longo prazo, difícil)
Um circuito que prova "da raiz A, aplicando estas transações, chega-se à raiz B", verificado na L1. Na Aleo isso é pesado (programas Leo têm limites de tamanho e de constraints), então a saída realista é provar lotes pequenos ou usar recursão quando a ferramenta permitir. Só vale começar depois do nível 2.

### Sequenciador
- Curto prazo: um sequenciador com stake e a saída de emergência do nível 2 (assim, se ele mentir ou sumir, ninguém perde).
- Depois: rodízio entre sequenciadores com stake, que já existe no contrato (`ValidatorTicket`, `slash`), com assinatura da maioria em cada lote.

---

## 5. O lado de mercado (a mesma pergunta da Vagalun)

Antes de investir meses, vale responder: **quem precisa de uma L3 própria na Aleo, e por quê?**

O diferencial da Aleo é **privacidade com ZK** (registros privados). Uma L3 que guarda o estado em claro num Postgres joga fora justamente isso. Os usos que fazem sentido:

1. **App com regras próprias e privacidade:** jogo, programa de fidelidade, votação, pagamento corporativo, em que a L3 dá taxa baixa e a Aleo garante que ninguém trapaceia nem vê os dados.
2. **Kit para hackathon e ensino:** "sua rede em um comando" é ótimo para quem está aprendendo. Público pequeno, mas o WooSDK já atende quase sem mudança (com o nível 1).
3. **Appchain de um projeto Aleo específico:** procurar 1 ou 2 times do ecossistema que queiram isso, e construir com eles.

Minha opinião: **não tente competir com os grandes frameworks de rollup.** Conserte a seção 2, posicione como "kit de appchain para a Aleo" e procure **um** projeto real que use. A Aleo tem programas de grants para ferramentas de desenvolvedor; vale conferir se estão abertos agora (não chequei).

---

## 6. Ordem sugerida

1. Trocar a chave vazada e limpar `.env.test` (hoje).
2. Remover `state_changes` do cliente e derivar estado da execução verificada (2.2).
3. Mempool que descarta só a transação ruim (2.3) e chain-id nas assinaturas (2.4).
4. Postgres e prover fora da rede pública; limites no `leo build`.
5. Atualizar o snarkVM e unificar o SDK JS.
6. Testes de ponta a ponta e de ataque.
7. README honesto + nível 2 (raiz completa e saída de emergência).
