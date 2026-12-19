// [P1-7] Conversão de contratos de usuário (sintaxe Leo 4.0 → 4.5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrateLeoTo45 } from '../src/security.ts';

const OLD = `program tok_user.aleo {
    const OWNER: address = aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc;
    mapping account: address => u64;
    fn mint(public amount: u64) -> Final {
        let c: address = self.caller;
        assert(c == OWNER);
        return final { Mapping::set(account, c, amount); };
    }
    fn when() -> Final {
        return final { assert(block.height > 0u32); };
    }
}`;

test('converte self.caller, block.height, const e constructor', () => {
  const { code, changes } = migrateLeoTo45(OLD);
  assert.ok(!/self\.caller|block\.height/.test(code));
  assert.match(code, /^const OWNER: address = aleo1q+3ljyzc;/m);
  assert.match(code, /@noupgrade\n    constructor\(\) \{\}/);
  assert.equal(changes.length, 4);
});

test('determinístico e idempotente', () => {
  const a = migrateLeoTo45(OLD).code;
  assert.equal(migrateLeoTo45(OLD).code, a);
  const b = migrateLeoTo45(a);
  assert.equal(b.code, a);
  assert.equal(b.changes.length, 0);
});

const LEO = process.env.LEO_BIN;
test('o convertido compila no Leo 4.5 (precisa de LEO_BIN)', { skip: !LEO }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig45-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'main.leo'), migrateLeoTo45(OLD).code);
  fs.writeFileSync(path.join(dir, 'program.json'), JSON.stringify({ program: 'tok_user.aleo', version: '0.1.0', description: '', license: 'MIT', leo: '4.5.0', dependencies: null, dev_dependencies: null }));
  const o = execFileSync(LEO, ['build'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.match(o, /Compiled/);
});
