import credits.aleo;
program woo_genesis_1988.aleo;

record NetworkState:
    owner as address.private;
    chain_id as u64.private;
    gas_token_id as u64.private;
    sequencer as address.private;
    last_batch_id as u64.private;
    last_state_root as field.private;
    is_paused as boolean.private;

record GasToken:
    owner as address.private;
    amount as u64.private;
    chain_id as u64.private;

record ValidatorTicket:
    owner as address.private;
    staked_amount as u64.private;
    chain_id as u64.private;

record BridgeReceipt:
    owner as address.private;
    amount as u64.private;
    token_id as u64.private;
    chain_id as u64.private;

record BridgeOutReceipt:
    owner as address.private;
    amount as u64.private;
    fee_retained as u64.private;
    token_id as u64.private;
    chain_id as u64.private;

record RollupBatch:
    owner as address.private;
    chain_id as u64.private;
    batch_id as u64.private;
    state_root as field.private;
    txs_hash as field.private;

struct Leaf:
    kind as field;
    a as field;
    b as field;
    v as field;

struct Node:
    l as field;
    r as field;

struct RootKey:
    chain_id as u64;
    batch_id as u64;

struct ClaimKey:
    chain_id as u64;
    a as field;

mapping authorized_relayers:
    key as address.public;
    value as boolean.public;

mapping authorized_vaults:
    key as address.public;
    value as boolean.public;

mapping is_initialized:
    key as u8.public;
    value as boolean.public;

mapping roles:
    key as u8.public;
    value as address.public;

mapping bridge_stats:
    key as u8.public;
    value as u64.public;

mapping slashed_validators:
    key as address.public;
    value as boolean.public;

mapping validator_stakes:
    key as address.public;
    value as u64.public;

mapping seized_owed:
    key as address.public;
    value as u64.public;

mapping supported_chains:
    key as u64.public;
    value as boolean.public;

mapping state_roots:
    key as field.public;
    value as field.public;

mapping latest_batch:
    key as u64.public;
    value as u64.public;

mapping last_commit_height:
    key as u64.public;
    value as u32.public;

mapping paid_out:
    key as field.public;
    value as u64.public;

mapping escape_mode:
    key as u64.public;
    value as boolean.public;

mapping escape_batch:
    key as u64.public;
    value as u64.public;

mapping escape_exited:
    key as field.public;
    value as boolean.public;

mapping bridge_token:
    key as u64.public;
    value as field.public;

function transfer_admin:
    input r0 as address.public;
    async transfer_admin self.caller r0 into r1;
    output r1 as woo_genesis_1988.aleo/transfer_admin.future;

finalize transfer_admin:
    input r0 as address.public;
    input r1 as address.public;
    get.or_use roles[0u8] aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc into r2;
    assert.eq r0 r2;
    set r1 into roles[1u8];

function accept_admin:
    async accept_admin self.caller into r0;
    output r0 as woo_genesis_1988.aleo/accept_admin.future;

finalize accept_admin:
    input r0 as address.public;
    get roles[1u8] into r1;
    assert.eq r0 r1;
    set r1 into roles[0u8];
    remove roles[1u8];

function initialize_bridge:
    input r0 as address.public;
    async initialize_bridge self.caller r0 into r1;
    output r1 as woo_genesis_1988.aleo/initialize_bridge.future;

finalize initialize_bridge:
    input r0 as address.public;
    input r1 as address.public;
    get.or_use roles[0u8] aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc into r2;
    assert.eq r0 r2;
    get.or_use is_initialized[0u8] false into r3;
    assert.eq r3 false;
    set true into is_initialized[0u8];
    set true into authorized_vaults[r1];

function spawn_chain:
    input r0 as u64.public;
    input r1 as u64.public;
    input r2 as address.public;
    cast self.signer r0 r1 r2 0u64 0field false into r3 as NetworkState.record;
    async spawn_chain self.caller r0 into r4;
    output r3 as NetworkState.record;
    output r4 as woo_genesis_1988.aleo/spawn_chain.future;

finalize spawn_chain:
    input r0 as address.public;
    input r1 as u64.public;
    get.or_use roles[0u8] aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc into r2;
    assert.eq r0 r2;
    get.or_use supported_chains[r1] false into r3;
    assert.eq r3 false;
    set true into supported_chains[r1];
    set block.height into last_commit_height[r1];

function pause_network:
    input r0 as NetworkState.record;
    assert.eq self.signer r0.owner;
    cast r0.owner r0.chain_id r0.gas_token_id r0.sequencer r0.last_batch_id r0.last_state_root true into r1 as NetworkState.record;
    output r1 as NetworkState.record;

function unpause_network:
    input r0 as NetworkState.record;
    assert.eq self.signer r0.owner;
    cast r0.owner r0.chain_id r0.gas_token_id r0.sequencer r0.last_batch_id r0.last_state_root false into r1 as NetworkState.record;
    output r1 as NetworkState.record;

function emergency_drain:
    input r0 as u64.public;
    input r1 as address.public;
    lte r0 100000000000u64 into r2;
    assert.eq r2 true;
    call credits.aleo/transfer_public_as_signer r1 r0 into r3;
    async emergency_drain self.caller r1 r3 into r4;
    output r4 as woo_genesis_1988.aleo/emergency_drain.future;

finalize emergency_drain:
    input r0 as address.public;
    input r1 as address.public;
    input r2 as credits.aleo/transfer_public_as_signer.future;
    get.or_use authorized_vaults[r0] false into r3;
    assert.eq r3 true;
    get.or_use roles[0u8] aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc into r4;
    assert.eq r1 r4;
    await r2;

function commit_rollup:
    input r0 as NetworkState.record;
    input r1 as u64.public;
    input r2 as u64.public;
    input r3 as field.public;
    input r4 as field.public;
    assert.eq r0.is_paused false;
    assert.eq self.signer r0.sequencer;
    assert.eq r0.chain_id r1;
    add r0.last_batch_id 1u64 into r5;
    assert.eq r2 r5;
    cast r0.owner r0.chain_id r0.gas_token_id r0.sequencer r2 r3 false into r6 as NetworkState.record;
    cast self.signer r0.chain_id r2 r3 r4 into r7 as RollupBatch.record;
    cast r1 r2 into r8 as RootKey;
    hash.psd2 r8 into r9 as field;
    async commit_rollup r1 r9 r3 r2 into r10;
    output r6 as NetworkState.record;
    output r7 as RollupBatch.record;
    output r10 as woo_genesis_1988.aleo/commit_rollup.future;

finalize commit_rollup:
    input r0 as u64.public;
    input r1 as field.public;
    input r2 as field.public;
    input r3 as u64.public;
    get.or_use escape_mode[r0] false into r4;
    assert.eq r4 false;
    set r2 into state_roots[r1];
    set r3 into latest_batch[r0];
    set block.height into last_commit_height[r0];

function mint_gas:
    input r0 as u64.public;
    input r1 as u64.public;
    input r2 as address.public;
    cast r2 r1 r0 into r3 as GasToken.record;
    async mint_gas self.caller into r4;
    output r3 as GasToken.record;
    output r4 as woo_genesis_1988.aleo/mint_gas.future;

finalize mint_gas:
    input r0 as address.public;
    get.or_use roles[0u8] aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc into r1;
    assert.eq r0 r1;

function stake_validator:
    input r0 as u64.public;
    input r1 as u64.public;
    input r2 as address.public;
    cast self.signer r1 r0 into r3 as ValidatorTicket.record;
    call credits.aleo/transfer_public_as_signer r2 r1 into r4;
    async stake_validator r2 self.signer r1 r4 into r5;
    output r3 as ValidatorTicket.record;
    output r5 as woo_genesis_1988.aleo/stake_validator.future;

finalize stake_validator:
    input r0 as address.public;
    input r1 as address.public;
    input r2 as u64.public;
    input r3 as credits.aleo/transfer_public_as_signer.future;
    get.or_use authorized_vaults[r0] false into r4;
    assert.eq r4 true;
    get.or_use validator_stakes[r1] 0u64 into r5;
    add r5 r2 into r6;
    set r6 into validator_stakes[r1];
    await r3;

function slash_validator:
    input r0 as NetworkState.record;
    input r1 as ValidatorTicket.record;
    assert.eq self.signer r0.owner;
    assert.eq r1.chain_id r0.chain_id;
    async slash_validator r1.owner into r2;
    cast r0.owner r0.chain_id r0.gas_token_id r0.sequencer r0.last_batch_id r0.last_state_root r0.is_paused into r3 as NetworkState.record;
    output r3 as NetworkState.record;
    output r2 as woo_genesis_1988.aleo/slash_validator.future;

finalize slash_validator:
    input r0 as address.public;
    set true into slashed_validators[r0];

function slash_and_seize:
    input r0 as address.public;
    input r1 as address.public;
    input r2 as address.public;
    async slash_and_seize self.caller r0 r2 r1 into r3;
    output r3 as woo_genesis_1988.aleo/slash_and_seize.future;

finalize slash_and_seize:
    input r0 as address.public;
    input r1 as address.public;
    input r2 as address.public;
    input r3 as address.public;
    get.or_use roles[0u8] aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc into r4;
    assert.eq r0 r4;
    get.or_use slashed_validators[r1] false into r5;
    assert.eq r5 true;
    get.or_use authorized_vaults[r2] false into r6;
    assert.eq r6 true;
    get.or_use validator_stakes[r1] 0u64 into r7;
    gt r7 0u64 into r8;
    assert.eq r8 true;
    set 0u64 into validator_stakes[r1];
    get.or_use seized_owed[r3] 0u64 into r9;
    add r9 r7 into r10;
    set r10 into seized_owed[r3];
    get.or_use bridge_stats[2u8] 0u64 into r11;
    add r11 r7 into r12;
    set r12 into bridge_stats[2u8];

function pay_seized:
    input r0 as address.public;
    input r1 as u64.public;
    gt r1 0u64 into r2;
    assert.eq r2 true;
    call credits.aleo/transfer_public_as_signer r0 r1 into r3;
    async pay_seized self.signer r0 r1 r3 into r4;
    output r4 as woo_genesis_1988.aleo/pay_seized.future;

finalize pay_seized:
    input r0 as address.public;
    input r1 as address.public;
    input r2 as u64.public;
    input r3 as credits.aleo/transfer_public_as_signer.future;
    get.or_use authorized_vaults[r0] false into r4;
    assert.eq r4 true;
    get.or_use seized_owed[r1] 0u64 into r5;
    gte r5 r2 into r6;
    assert.eq r6 true;
    sub r5 r2 into r7;
    set r7 into seized_owed[r1];
    await r3;

function authorize_relayer:
    input r0 as address.public;
    async authorize_relayer self.caller r0 into r1;
    output r1 as woo_genesis_1988.aleo/authorize_relayer.future;

finalize authorize_relayer:
    input r0 as address.public;
    input r1 as address.public;
    get.or_use roles[0u8] aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc into r2;
    assert.eq r0 r2;
    set true into authorized_relayers[r1];

function revoke_relayer:
    input r0 as address.public;
    async revoke_relayer self.caller r0 into r1;
    output r1 as woo_genesis_1988.aleo/revoke_relayer.future;

finalize revoke_relayer:
    input r0 as address.public;
    input r1 as address.public;
    get.or_use roles[0u8] aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc into r2;
    assert.eq r0 r2;
    remove authorized_relayers[r1];

function bridge_in:
    input r0 as u64.public;
    input r1 as u64.public;
    input r2 as u64.public;
    input r3 as address.public;
    input r4 as address.public;
    gt r2 0u64 into r5;
    assert.eq r5 true;
    cast r3 r2 r1 r0 into r6 as BridgeReceipt.record;
    call credits.aleo/transfer_public_as_signer woo_genesis_1988.aleo r2 into r7;
    async bridge_in r4 r0 r2 r7 into r8;
    output r6 as BridgeReceipt.record;
    output r8 as woo_genesis_1988.aleo/bridge_in.future;

finalize bridge_in:
    input r0 as address.public;
    input r1 as u64.public;
    input r2 as u64.public;
    input r3 as credits.aleo/transfer_public_as_signer.future;
    get.or_use authorized_vaults[r0] false into r4;
    assert.eq r4 true;
    get.or_use supported_chains[r1] false into r5;
    assert.eq r5 true;
    get.or_use escape_mode[r1] false into r6;
    assert.eq r6 false;
    get.or_use bridge_stats[0u8] 0u64 into r7;
    add r7 r2 into r8;
    gte r8 r7 into r9;
    assert.eq r9 true;
    set r8 into bridge_stats[0u8];
    await r3;

closure compute_root:
    input r0 as Leaf;
    input r1 as u32;
    input r2 as [field; 32u32];
    hash.psd2 r0 into r3 as field;
    shr r1 0u32 into r4;
    and r4 1u32 into r5;
    is.eq r5 1u32 into r6;
    ternary r6 r2[0u32] r3 into r7;
    ternary r6 r3 r2[0u32] into r8;
    cast r7 r8 into r9 as Node;
    hash.psd2 r9 into r10 as field;
    shr r1 1u32 into r11;
    and r11 1u32 into r12;
    is.eq r12 1u32 into r13;
    ternary r13 r2[1u32] r10 into r14;
    ternary r13 r10 r2[1u32] into r15;
    cast r14 r15 into r16 as Node;
    hash.psd2 r16 into r17 as field;
    shr r1 2u32 into r18;
    and r18 1u32 into r19;
    is.eq r19 1u32 into r20;
    ternary r20 r2[2u32] r17 into r21;
    ternary r20 r17 r2[2u32] into r22;
    cast r21 r22 into r23 as Node;
    hash.psd2 r23 into r24 as field;
    shr r1 3u32 into r25;
    and r25 1u32 into r26;
    is.eq r26 1u32 into r27;
    ternary r27 r2[3u32] r24 into r28;
    ternary r27 r24 r2[3u32] into r29;
    cast r28 r29 into r30 as Node;
    hash.psd2 r30 into r31 as field;
    shr r1 4u32 into r32;
    and r32 1u32 into r33;
    is.eq r33 1u32 into r34;
    ternary r34 r2[4u32] r31 into r35;
    ternary r34 r31 r2[4u32] into r36;
    cast r35 r36 into r37 as Node;
    hash.psd2 r37 into r38 as field;
    shr r1 5u32 into r39;
    and r39 1u32 into r40;
    is.eq r40 1u32 into r41;
    ternary r41 r2[5u32] r38 into r42;
    ternary r41 r38 r2[5u32] into r43;
    cast r42 r43 into r44 as Node;
    hash.psd2 r44 into r45 as field;
    shr r1 6u32 into r46;
    and r46 1u32 into r47;
    is.eq r47 1u32 into r48;
    ternary r48 r2[6u32] r45 into r49;
    ternary r48 r45 r2[6u32] into r50;
    cast r49 r50 into r51 as Node;
    hash.psd2 r51 into r52 as field;
    shr r1 7u32 into r53;
    and r53 1u32 into r54;
    is.eq r54 1u32 into r55;
    ternary r55 r2[7u32] r52 into r56;
    ternary r55 r52 r2[7u32] into r57;
    cast r56 r57 into r58 as Node;
    hash.psd2 r58 into r59 as field;
    shr r1 8u32 into r60;
    and r60 1u32 into r61;
    is.eq r61 1u32 into r62;
    ternary r62 r2[8u32] r59 into r63;
    ternary r62 r59 r2[8u32] into r64;
    cast r63 r64 into r65 as Node;
    hash.psd2 r65 into r66 as field;
    shr r1 9u32 into r67;
    and r67 1u32 into r68;
    is.eq r68 1u32 into r69;
    ternary r69 r2[9u32] r66 into r70;
    ternary r69 r66 r2[9u32] into r71;
    cast r70 r71 into r72 as Node;
    hash.psd2 r72 into r73 as field;
    shr r1 10u32 into r74;
    and r74 1u32 into r75;
    is.eq r75 1u32 into r76;
    ternary r76 r2[10u32] r73 into r77;
    ternary r76 r73 r2[10u32] into r78;
    cast r77 r78 into r79 as Node;
    hash.psd2 r79 into r80 as field;
    shr r1 11u32 into r81;
    and r81 1u32 into r82;
    is.eq r82 1u32 into r83;
    ternary r83 r2[11u32] r80 into r84;
    ternary r83 r80 r2[11u32] into r85;
    cast r84 r85 into r86 as Node;
    hash.psd2 r86 into r87 as field;
    shr r1 12u32 into r88;
    and r88 1u32 into r89;
    is.eq r89 1u32 into r90;
    ternary r90 r2[12u32] r87 into r91;
    ternary r90 r87 r2[12u32] into r92;
    cast r91 r92 into r93 as Node;
    hash.psd2 r93 into r94 as field;
    shr r1 13u32 into r95;
    and r95 1u32 into r96;
    is.eq r96 1u32 into r97;
    ternary r97 r2[13u32] r94 into r98;
    ternary r97 r94 r2[13u32] into r99;
    cast r98 r99 into r100 as Node;
    hash.psd2 r100 into r101 as field;
    shr r1 14u32 into r102;
    and r102 1u32 into r103;
    is.eq r103 1u32 into r104;
    ternary r104 r2[14u32] r101 into r105;
    ternary r104 r101 r2[14u32] into r106;
    cast r105 r106 into r107 as Node;
    hash.psd2 r107 into r108 as field;
    shr r1 15u32 into r109;
    and r109 1u32 into r110;
    is.eq r110 1u32 into r111;
    ternary r111 r2[15u32] r108 into r112;
    ternary r111 r108 r2[15u32] into r113;
    cast r112 r113 into r114 as Node;
    hash.psd2 r114 into r115 as field;
    shr r1 16u32 into r116;
    and r116 1u32 into r117;
    is.eq r117 1u32 into r118;
    ternary r118 r2[16u32] r115 into r119;
    ternary r118 r115 r2[16u32] into r120;
    cast r119 r120 into r121 as Node;
    hash.psd2 r121 into r122 as field;
    shr r1 17u32 into r123;
    and r123 1u32 into r124;
    is.eq r124 1u32 into r125;
    ternary r125 r2[17u32] r122 into r126;
    ternary r125 r122 r2[17u32] into r127;
    cast r126 r127 into r128 as Node;
    hash.psd2 r128 into r129 as field;
    shr r1 18u32 into r130;
    and r130 1u32 into r131;
    is.eq r131 1u32 into r132;
    ternary r132 r2[18u32] r129 into r133;
    ternary r132 r129 r2[18u32] into r134;
    cast r133 r134 into r135 as Node;
    hash.psd2 r135 into r136 as field;
    shr r1 19u32 into r137;
    and r137 1u32 into r138;
    is.eq r138 1u32 into r139;
    ternary r139 r2[19u32] r136 into r140;
    ternary r139 r136 r2[19u32] into r141;
    cast r140 r141 into r142 as Node;
    hash.psd2 r142 into r143 as field;
    shr r1 20u32 into r144;
    and r144 1u32 into r145;
    is.eq r145 1u32 into r146;
    ternary r146 r2[20u32] r143 into r147;
    ternary r146 r143 r2[20u32] into r148;
    cast r147 r148 into r149 as Node;
    hash.psd2 r149 into r150 as field;
    shr r1 21u32 into r151;
    and r151 1u32 into r152;
    is.eq r152 1u32 into r153;
    ternary r153 r2[21u32] r150 into r154;
    ternary r153 r150 r2[21u32] into r155;
    cast r154 r155 into r156 as Node;
    hash.psd2 r156 into r157 as field;
    shr r1 22u32 into r158;
    and r158 1u32 into r159;
    is.eq r159 1u32 into r160;
    ternary r160 r2[22u32] r157 into r161;
    ternary r160 r157 r2[22u32] into r162;
    cast r161 r162 into r163 as Node;
    hash.psd2 r163 into r164 as field;
    shr r1 23u32 into r165;
    and r165 1u32 into r166;
    is.eq r166 1u32 into r167;
    ternary r167 r2[23u32] r164 into r168;
    ternary r167 r164 r2[23u32] into r169;
    cast r168 r169 into r170 as Node;
    hash.psd2 r170 into r171 as field;
    shr r1 24u32 into r172;
    and r172 1u32 into r173;
    is.eq r173 1u32 into r174;
    ternary r174 r2[24u32] r171 into r175;
    ternary r174 r171 r2[24u32] into r176;
    cast r175 r176 into r177 as Node;
    hash.psd2 r177 into r178 as field;
    shr r1 25u32 into r179;
    and r179 1u32 into r180;
    is.eq r180 1u32 into r181;
    ternary r181 r2[25u32] r178 into r182;
    ternary r181 r178 r2[25u32] into r183;
    cast r182 r183 into r184 as Node;
    hash.psd2 r184 into r185 as field;
    shr r1 26u32 into r186;
    and r186 1u32 into r187;
    is.eq r187 1u32 into r188;
    ternary r188 r2[26u32] r185 into r189;
    ternary r188 r185 r2[26u32] into r190;
    cast r189 r190 into r191 as Node;
    hash.psd2 r191 into r192 as field;
    shr r1 27u32 into r193;
    and r193 1u32 into r194;
    is.eq r194 1u32 into r195;
    ternary r195 r2[27u32] r192 into r196;
    ternary r195 r192 r2[27u32] into r197;
    cast r196 r197 into r198 as Node;
    hash.psd2 r198 into r199 as field;
    shr r1 28u32 into r200;
    and r200 1u32 into r201;
    is.eq r201 1u32 into r202;
    ternary r202 r2[28u32] r199 into r203;
    ternary r202 r199 r2[28u32] into r204;
    cast r203 r204 into r205 as Node;
    hash.psd2 r205 into r206 as field;
    shr r1 29u32 into r207;
    and r207 1u32 into r208;
    is.eq r208 1u32 into r209;
    ternary r209 r2[29u32] r206 into r210;
    ternary r209 r206 r2[29u32] into r211;
    cast r210 r211 into r212 as Node;
    hash.psd2 r212 into r213 as field;
    shr r1 30u32 into r214;
    and r214 1u32 into r215;
    is.eq r215 1u32 into r216;
    ternary r216 r2[30u32] r213 into r217;
    ternary r216 r213 r2[30u32] into r218;
    cast r217 r218 into r219 as Node;
    hash.psd2 r219 into r220 as field;
    shr r1 31u32 into r221;
    and r221 1u32 into r222;
    is.eq r222 1u32 into r223;
    ternary r223 r2[31u32] r220 into r224;
    ternary r223 r220 r2[31u32] into r225;
    cast r224 r225 into r226 as Node;
    hash.psd2 r226 into r227 as field;
    output r227 as field;

function claim_withdrawal:
    input r0 as u64.public;
    input r1 as u64.public;
    input r2 as address.public;
    input r3 as u64.public;
    input r4 as u64.public;
    input r5 as u32.public;
    input r6 as [field; 32u32].public;
    gt r4 0u64 into r7;
    assert.eq r7 true;
    cast r2 into r8 as field;
    cast r3 into r9 as field;
    cast 7field r8 0field r9 into r10 as Leaf;
    call compute_root r10 r5 r6 into r11;
    cast r0 r1 into r12 as RootKey;
    hash.psd2 r12 into r13 as field;
    cast r0 r8 into r14 as ClaimKey;
    hash.psd2 r14 into r15 as field;
    call credits.aleo/transfer_public r2 r4 into r16;
    async claim_withdrawal r13 r11 r15 r4 r3 r16 into r17;
    output r17 as woo_genesis_1988.aleo/claim_withdrawal.future;

finalize claim_withdrawal:
    input r0 as field.public;
    input r1 as field.public;
    input r2 as field.public;
    input r3 as u64.public;
    input r4 as u64.public;
    input r5 as credits.aleo/transfer_public.future;
    get state_roots[r0] into r6;
    assert.eq r6 r1;
    get.or_use paid_out[r2] 0u64 into r7;
    add r7 r3 into r8;
    lte r8 r4 into r9;
    assert.eq r9 true;
    set r8 into paid_out[r2];
    get.or_use bridge_stats[1u8] 0u64 into r10;
    add r10 r3 into r11;
    set r11 into bridge_stats[1u8];
    await r5;

function activate_escape:
    input r0 as u64.public;
    async activate_escape r0 into r1;
    output r1 as woo_genesis_1988.aleo/activate_escape.future;

finalize activate_escape:
    input r0 as u64.public;
    get.or_use supported_chains[r0] false into r1;
    assert.eq r1 true;
    get last_commit_height[r0] into r2;
    add r2 172800u32 into r3;
    gt block.height r3 into r4;
    assert.eq r4 true;
    set true into escape_mode[r0];
    get latest_batch[r0] into r5;
    set r5 into escape_batch[r0];

function escape_exit:
    input r0 as u64.public;
    input r1 as u64.public;
    input r2 as address.public;
    input r3 as field.public;
    input r4 as u64.public;
    input r5 as u32.public;
    input r6 as [field; 32u32].public;
    gt r4 0u64 into r7;
    assert.eq r7 true;
    cast r2 into r8 as field;
    cast r4 into r9 as field;
    cast 2field r8 r3 r9 into r10 as Leaf;
    call compute_root r10 r5 r6 into r11;
    cast r0 r1 into r12 as RootKey;
    hash.psd2 r12 into r13 as field;
    cast r0 r8 into r14 as ClaimKey;
    hash.psd2 r14 into r15 as field;
    call credits.aleo/transfer_public r2 r4 into r16;
    async escape_exit r0 r1 r3 r13 r11 r15 r16 into r17;
    output r17 as woo_genesis_1988.aleo/escape_exit.future;

finalize escape_exit:
    input r0 as u64.public;
    input r1 as u64.public;
    input r2 as field.public;
    input r3 as field.public;
    input r4 as field.public;
    input r5 as field.public;
    input r6 as credits.aleo/transfer_public.future;
    get.or_use escape_mode[r0] false into r7;
    assert.eq r7 true;
    get escape_batch[r0] into r8;
    assert.eq r8 r1;
    get bridge_token[r0] into r9;
    assert.eq r9 r2;
    get state_roots[r3] into r10;
    assert.eq r10 r4;
    get.or_use escape_exited[r5] false into r11;
    assert.eq r11 false;
    set true into escape_exited[r5];
    await r6;

function set_bridge_token:
    input r0 as u64.public;
    input r1 as field.public;
    async set_bridge_token self.caller r0 r1 into r2;
    output r2 as woo_genesis_1988.aleo/set_bridge_token.future;

finalize set_bridge_token:
    input r0 as address.public;
    input r1 as u64.public;
    input r2 as field.public;
    get.or_use roles[0u8] aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc into r3;
    assert.eq r0 r3;
    contains bridge_token[r1] into r4;
    assert.eq r4 false;
    set r2 into bridge_token[r1];

constructor:
    assert.eq edition 0u16;
