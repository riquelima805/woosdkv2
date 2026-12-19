import credits.aleo;

// [P1-14/15] Prova Merkle da raiz de estado da L3 (mesma conta de src/stateroot.ts no nó):
// folha = Poseidon2(Leaf), nó = Poseidon2(Node), profundidade 32, índice em bits (0 = esquerda).
struct Leaf { kind: field, a: field, b: field, v: field }
struct Node { l: field, r: field }
struct RootKey { chain_id: u64, batch_id: u64 }
struct ClaimKey { chain_id: u64, a: field }

fn compute_root(leaf: Leaf, index: u32, siblings: [field; 32]) -> field {
    let h: field = Poseidon2::hash_to_field(leaf);
    for d: u32 in 0u32..32u32 {
        let right: bool = ((index >> d) & 1u32) == 1u32;
        let s: field = siblings[d];
        let l: field = right ? s : h;
        let r: field = right ? h : s;
        h = Poseidon2::hash_to_field(Node { l: l, r: r });
    }
    return h;
}


const ESCAPE_DELAY: u32 = 172800u32;

program woo_genesis_1988.aleo {

    

    record NetworkState {
        owner: address,
        chain_id: u64,
        gas_token_id: u64,
        sequencer: address,
        last_batch_id: u64,
        last_state_root: field,
        is_paused: bool
    }

    record GasToken {
        owner: address,
        amount: u64,
        chain_id: u64
    }

    record ValidatorTicket {
        owner: address,
        staked_amount: u64,
        chain_id: u64
    }

    record BridgeReceipt {
        owner: address,
        amount: u64,
        token_id: u64,
        chain_id: u64
    }

    record BridgeOutReceipt {
        owner: address,
        amount: u64,
        fee_retained: u64,
        token_id: u64,
        chain_id: u64
    }

    record RollupBatch {
        owner: address,
        chain_id: u64,
        batch_id: u64,
        state_root: field,
        txs_hash: field
    }

    
    mapping authorized_relayers: address => bool;
    mapping authorized_vaults: address => bool;
    mapping is_initialized: u8 => bool;

    mapping roles: u8 => address;
    mapping bridge_stats: u8 => u64;
    mapping slashed_validators: address => bool;
    mapping validator_stakes: address => u64;
    // [P1-12] stake confiscado que o cofre deve a cada destino; bridge_stats[2] = total confiscado
    mapping seized_owed: address => u64;
    mapping supported_chains: u64 => bool;
    // [P1-15] raízes publicadas: Poseidon2(RootKey{chain, batch}) => raiz de estado da L3
    mapping state_roots: field => field;
    mapping latest_batch: u64 => u64;
    mapping last_commit_height: u64 => u32;
    // total já pago a cada usuário pelos saques: Poseidon2(ClaimKey{chain, endereço}) => u64
    mapping paid_out: field => u64;
    // saída de emergência: modo, lote congelado, saldos já sacados
    mapping escape_mode: u64 => bool;
    mapping escape_batch: u64 => u64;
    mapping escape_exited: field => bool;
    // id (field) do token da L3 que representa os créditos da ponte (wanpedleo.aleo)
    mapping bridge_token: u64 => field;

    @noupgrade
    constructor() {}

    
    // ADMIN
    

    fn transfer_admin(public new_admin: address) -> Final {
        let caller_address: address = std::ctx::caller();
        return final {
            let default_admin: address = aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc;
            let current_admin: address = roles.get_or_use(0u8, default_admin);
            assert_eq(caller_address, current_admin);
            roles.set(1u8, new_admin);
        };
    }

    fn accept_admin() -> Final {
        let caller_address: address = std::ctx::caller();
        return final {
            let pending_admin: address = roles.get(1u8);
            assert_eq(caller_address, pending_admin);
            roles.set(0u8, pending_admin);
            roles.remove(1u8);
        };
    }

    

    fn initialize_bridge(public mainnet_vault: address) -> Final {
        let caller_address: address = std::ctx::caller();
        return final {
            let default_admin: address = aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc;
            let current_admin: address = roles.get_or_use(0u8, default_admin);
            assert_eq(caller_address, current_admin);

            let init_status: bool = is_initialized.get_or_use(0u8, false);
            assert_eq(init_status, false);

            is_initialized.set(0u8, true);
            authorized_vaults.set(mainnet_vault, true);
        };
    }

    fn spawn_chain(
        public chain_id: u64,
        public gas_token_id: u64,
        public sequencer: address
    ) -> (NetworkState, Final) {
        let state: NetworkState = NetworkState {
            owner: std::ctx::signer(),
            chain_id,
            gas_token_id,
            sequencer,
            last_batch_id: 0u64,
            last_state_root: 0field,
            is_paused: false
        };

        let caller_address: address = std::ctx::caller();
        return (state, final {
            let default_admin: address = aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc;
            let current_admin: address = roles.get_or_use(0u8, default_admin);
            assert_eq(caller_address, current_admin);
            let exists: bool = supported_chains.get_or_use(chain_id, false);
            assert_eq(exists, false);
            supported_chains.set(chain_id, true);
            last_commit_height.set(chain_id, std::ctx::block_height());
        });
    }

    fn pause_network(state: NetworkState) -> NetworkState {
        assert_eq(std::ctx::signer(), state.owner);
        return NetworkState {
            owner: state.owner,
            chain_id: state.chain_id,
            gas_token_id: state.gas_token_id,
            sequencer: state.sequencer,
            last_batch_id: state.last_batch_id,
            last_state_root: state.last_state_root,
            is_paused: true
        };
    }

    fn unpause_network(state: NetworkState) -> NetworkState {
        assert_eq(std::ctx::signer(), state.owner);
        return NetworkState {
            owner: state.owner,
            chain_id: state.chain_id,
            gas_token_id: state.gas_token_id,
            sequencer: state.sequencer,
            last_batch_id: state.last_batch_id,
            last_state_root: state.last_state_root,
            is_paused: false
        };
    }

    fn emergency_drain(
        public amount: u64,
        public admin_destination: address
    ) -> Final {
        assert(amount <= 100000000000u64);
        let caller_address: address = std::ctx::caller();
        let transfer_tx: Final = credits.aleo::transfer_public_as_signer(admin_destination, amount);

        return final {
            let is_valid_vault: bool = authorized_vaults.get_or_use(caller_address, false);
            assert_eq(is_valid_vault, true);

            let default_admin: address = aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc;
            let current_admin: address = roles.get_or_use(0u8, default_admin);
            assert_eq(admin_destination, current_admin);

            transfer_tx.run();
        };
    }

    

    fn commit_rollup(
        state: NetworkState,
        public chain_id: u64,
        public batch_id: u64,
        public state_root: field,
        public txs_hash: field
    ) -> (NetworkState, RollupBatch, Final) {
        assert_eq(state.is_paused, false);
        assert_eq(std::ctx::signer(), state.sequencer);
        assert_eq(state.chain_id, chain_id);

        let expected: u64 = state.last_batch_id + 1u64;
        assert_eq(batch_id, expected);

        let new_state: NetworkState = NetworkState {
            owner: state.owner,
            chain_id: state.chain_id,
            gas_token_id: state.gas_token_id,
            sequencer: state.sequencer,
            last_batch_id: batch_id,
            last_state_root: state_root,
            is_paused: false
        };

        let receipt: RollupBatch = RollupBatch {
            owner: std::ctx::signer(),
            chain_id: state.chain_id,
            batch_id,
            state_root,
            txs_hash
        };

        // [P1-15] a raiz fica pública na L1: saques e saída de emergência são conferidos contra ela.
        let rkey: field = Poseidon2::hash_to_field(RootKey { chain_id: chain_id, batch_id: batch_id });
        return (new_state, receipt, final {
            let in_escape: bool = escape_mode.get_or_use(chain_id, false);
            assert_eq(in_escape, false);
            state_roots.set(rkey, state_root);
            latest_batch.set(chain_id, batch_id);
            last_commit_height.set(chain_id, std::ctx::block_height());
        });
    }

    

    fn mint_gas(
        public chain_id: u64,
        public amount: u64,
        public receiver: address
    ) -> (GasToken, Final) {
        let token: GasToken = GasToken {
            owner: receiver,
            amount,
            chain_id
        };

        let caller_address: address = std::ctx::caller();
        return (token, final {
            let default_admin: address = aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc;
            let current_admin: address = roles.get_or_use(0u8, default_admin);
            assert_eq(caller_address, current_admin);
        });
    }

    fn stake_validator(
        public chain_id: u64,
        public stake_amount: u64,
        public vault: address
    ) -> (ValidatorTicket, Final) {
        let ticket: ValidatorTicket = ValidatorTicket {
            owner: std::ctx::signer(),
            staked_amount: stake_amount,
            chain_id
        };

        let transfer_tx: Final = credits.aleo::transfer_public_as_signer(vault, stake_amount);
        let validator_address: address = std::ctx::signer();

        return (ticket, final {
            let is_valid_vault: bool = authorized_vaults.get_or_use(vault, false);
            assert_eq(is_valid_vault, true);

            let current_stake: u64 = validator_stakes.get_or_use(validator_address, 0u64);
            validator_stakes.set(validator_address, current_stake + stake_amount);

            transfer_tx.run();
        });
    }

    fn slash_validator(
        state: NetworkState,
        ticket: ValidatorTicket
    ) -> (NetworkState, Final) {
        assert_eq(std::ctx::signer(), state.owner);
        assert_eq(ticket.chain_id, state.chain_id);
        let validator_address: address = ticket.owner;

        return (state, final {
            slashed_validators.set(validator_address, true);
        });
    }

    fn slash_and_seize(
        public validator_address: address,
        public destination: address,
        public vault: address
    ) -> Final {
        let caller_address: address = std::ctx::caller();
        return final {
            let default_admin: address = aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc;
            let current_admin: address = roles.get_or_use(0u8, default_admin);
            assert_eq(caller_address, current_admin);

            let is_slashed: bool = slashed_validators.get_or_use(validator_address, false);
            assert_eq(is_slashed, true);

            let is_valid_vault: bool = authorized_vaults.get_or_use(vault, false);
            assert_eq(is_valid_vault, true);

            let stake: u64 = validator_stakes.get_or_use(validator_address, 0u64);
            assert(stake > 0u64);
            validator_stakes.set(validator_address, 0u64);

            // [P1-12] O stake está no cofre (stake_validator mandou para lá), e um programa não pode
            // mover créditos de outro endereço. Então o confisco vira uma dívida registrada do cofre
            // para `destination`, que só o cofre autorizado paga (pay_seized), e nunca mais que isso.
            let owed: u64 = seized_owed.get_or_use(destination, 0u64);
            seized_owed.set(destination, owed + stake);
            let total: u64 = bridge_stats.get_or_use(2u8, 0u64);
            bridge_stats.set(2u8, total + stake);
        };
    }

    // [P1-12] O cofre paga (parte d)o stake confiscado a `destination`. Assinado pelo cofre:
    // os créditos saem dele de verdade, na mesma transação que baixa a dívida.
    fn pay_seized(
        public destination: address,
        public amount: u64
    ) -> Final {
        assert(amount > 0u64);
        let vault: address = std::ctx::signer();
        let transfer_tx: Final = credits.aleo::transfer_public_as_signer(destination, amount);
        return final {
            let is_valid_vault: bool = authorized_vaults.get_or_use(vault, false);
            assert_eq(is_valid_vault, true);

            let owed: u64 = seized_owed.get_or_use(destination, 0u64);
            assert(owed >= amount);
            seized_owed.set(destination, owed - amount);

            transfer_tx.run();
        };
    }

    fn authorize_relayer(public relayer: address) -> Final {
        let caller_address: address = std::ctx::caller();
        return final {
            let default_admin: address = aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc;
            let current_admin: address = roles.get_or_use(0u8, default_admin);
            assert_eq(caller_address, current_admin);
            authorized_relayers.set(relayer, true);
        };
    }

    fn revoke_relayer(public relayer: address) -> Final {
        let caller_address: address = std::ctx::caller();
        return final {
            let default_admin: address = aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc;
            let current_admin: address = roles.get_or_use(0u8, default_admin);
            assert_eq(caller_address, current_admin);
            authorized_relayers.remove(relayer);
        };
    }

    fn bridge_in(
        public chain_id: u64,
        public token_id: u64,
        public amount: u64,
        public receiver: address,
        public vault: address
    ) -> (BridgeReceipt, Final) {
        assert(amount > 0u64);

        let receipt: BridgeReceipt = BridgeReceipt {
            owner: receiver,
            amount,
            token_id,
            chain_id
        };

        // [P1-15] os créditos ficam no PRÓPRIO programa (antes: na conta do cofre, que só a chave dele move).
        // Assim só as regras do contrato pagam: saque com prova Merkle ou saída de emergência.
        let transfer_tx: Final = credits.aleo::transfer_public_as_signer(std::ctx::addr(), amount);

        return (receipt, final {
            let is_valid_vault: bool = authorized_vaults.get_or_use(vault, false);
            assert_eq(is_valid_vault, true);

            let is_valid_chain: bool = supported_chains.get_or_use(chain_id, false);
            assert_eq(is_valid_chain, true);
            let in_escape: bool = escape_mode.get_or_use(chain_id, false);
            assert_eq(in_escape, false);

            let current_deposited: u64 = bridge_stats.get_or_use(0u8, 0u64);
            assert(current_deposited + amount >= current_deposited);
            bridge_stats.set(0u8, current_deposited + amount);

            transfer_tx.run();
        });
    }

    // [P1-15] Saque conferido contra a raiz. A L3 guarda, por usuário, o TOTAL que ele já pediu para
    // sacar (folha kind 7, a = endereço, b = 0, v = total). Qualquer um pode enviar (paga a taxa), mas o
    // dinheiro só vai para `receiver`, e nunca mais que (total na raiz - já pago). Vale qualquer lote
    // publicado: o total só cresce, e `paid_out` impede pagar duas vezes.
    fn claim_withdrawal(
        public chain_id: u64,
        public batch_id: u64,
        public receiver: address,
        public total: u64,
        public amount: u64,
        public index: u32,
        public siblings: [field; 32]
    ) -> Final {
        assert(amount > 0u64);
        let a: field = receiver as field;
        let root: field = compute_root(Leaf { kind: 7field, a: a, b: 0field, v: total as field }, index, siblings);
        let rkey: field = Poseidon2::hash_to_field(RootKey { chain_id: chain_id, batch_id: batch_id });
        let ckey: field = Poseidon2::hash_to_field(ClaimKey { chain_id: chain_id, a: a });
        let transfer_tx: Final = credits.aleo::transfer_public(receiver, amount);
        return final {
            let committed: field = state_roots.get(rkey);
            assert_eq(committed, root);
            let paid: u64 = paid_out.get_or_use(ckey, 0u64);
            assert(paid + amount <= total);
            paid_out.set(ckey, paid + amount);
            let current_withdrawn: u64 = bridge_stats.get_or_use(1u8, 0u64);
            bridge_stats.set(1u8, current_withdrawn + amount);
            transfer_tx.run();
        };
    }

    // Blocos da Aleo sem lote novo para liberar a saída de emergência (~1 semana).

    // [P1-15] Se o sequenciador some (nenhum lote por ESCAPE_DELAY blocos), qualquer um liga o modo de
    // emergência: a última raiz fica congelada e cada usuário saca sozinho o saldo que ela prova.
    fn activate_escape(public chain_id: u64) -> Final {
        return final {
            let is_valid_chain: bool = supported_chains.get_or_use(chain_id, false);
            assert_eq(is_valid_chain, true);
            let last: u32 = last_commit_height.get(chain_id);
            assert(std::ctx::block_height() > last + ESCAPE_DELAY);
            escape_mode.set(chain_id, true);
            escape_batch.set(chain_id, latest_batch.get(chain_id));
        };
    }

    // Saque de emergência do saldo do token da ponte (folha kind 2, b = bridge_token) na raiz congelada.
    // Uma vez por usuário. O que ele já tinha pedido e não recebeu sai por claim_withdrawal.
    fn escape_exit(
        public chain_id: u64,
        public batch_id: u64,
        public receiver: address,
        public token_b: field,
        public amount: u64,
        public index: u32,
        public siblings: [field; 32]
    ) -> Final {
        assert(amount > 0u64);
        let a: field = receiver as field;
        let root: field = compute_root(Leaf { kind: 2field, a: a, b: token_b, v: amount as field }, index, siblings);
        let rkey: field = Poseidon2::hash_to_field(RootKey { chain_id: chain_id, batch_id: batch_id });
        let ckey: field = Poseidon2::hash_to_field(ClaimKey { chain_id: chain_id, a: a });
        let transfer_tx: Final = credits.aleo::transfer_public(receiver, amount);
        return final {
            let in_escape: bool = escape_mode.get_or_use(chain_id, false);
            assert_eq(in_escape, true);
            let frozen: u64 = escape_batch.get(chain_id);
            assert_eq(frozen, batch_id);
            let expected_token: field = bridge_token.get(chain_id);
            assert_eq(expected_token, token_b);
            let committed: field = state_roots.get(rkey);
            assert_eq(committed, root);
            let done: bool = escape_exited.get_or_use(ckey, false);
            assert_eq(done, false);
            escape_exited.set(ckey, true);
            transfer_tx.run();
        };
    }

    // Admin define uma vez qual token da L3 representa os créditos da ponte (tokenIdField do nome).
    fn set_bridge_token(public chain_id: u64, public token_field: field) -> Final {
        let caller_address: address = std::ctx::caller();
        return final {
            let default_admin: address = aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc;
            let current_admin: address = roles.get_or_use(0u8, default_admin);
            assert_eq(caller_address, current_admin);
            let already: bool = bridge_token.contains(chain_id);
            assert_eq(already, false);
            bridge_token.set(chain_id, token_field);
        };
    }
}