# WooSDK

**Site:** https://riquelima805.github.io/woosdkv2/

Cria uma **L3 sobre a Aleo**: uma rede própria com nó, carteira no navegador e ponte com a L1.

> **Só testnet. Não abra ao público.**
> Testado: nós em Docker, deploy na testnet e depósito L1 → L3.
> Ainda não testado: prova ZK no navegador e saque L3 → L1.

## Subir

Precisa de Docker e Node.js 20.

**1. Nó**

```bash
cp .env.example .env     # preencha POSTGRES_PASSWORD, PRIVATE_KEY (testnet) e os endereços
docker compose up -d --build postgres node1
curl http://localhost:8545/health
```

**2. Carteira**

```bash
cd woo-wallet
cp env.txt .env
npm ci
npm run dev
```

**3. Testes**

```bash
npm ci
npm test
```

## Atenção

- Use só carteira **descartável de testnet**. Nunca faça commit do `.env`.
- Para criar uma rede nova na L1: `node cli.mjs full --chain-id <número novo>` (precisa do Leo 4.5.0 e de créditos de testnet).
