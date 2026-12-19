struct Leaf { kind: field, a: field, b: field, v: field }
struct Node { l: field, r: field }

// Raiz a partir de uma folha e dos 32 irmãos (mesma conta de src/stateroot.ts).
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

program woo_state_proof.aleo {
    @noupgrade
    constructor() {}


    fn check(kind: field, a: field, b: field, v: field, index: u32, siblings: [field; 32]) -> field {
        return compute_root(Leaf { kind: kind, a: a, b: b, v: v }, index, siblings);
    }
}
