// The GNOME extension (GJS) and the PWA (browser) each carry their own copy of
// the crypto code. This checks they read each other's ciphertext.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import nacl from 'tweetnacl';

globalThis.nacl = nacl;
const c = await import('../public/js/crypto.js');

const here = dirname(fileURLToPath(import.meta.url));
const extDir = join(here, '..', '..', 'extension', 'clipcloud@mr-ceo7');

test('browser crypto: seal/open, tamper detection, setup code', () => {
    const key = nacl.randomBytes(32);
    const enc = c.sealJson(key, { text: 'héllo ✓ 你好' });
    assert.deepEqual(c.openJson(key, enc), { text: 'héllo ✓ 你好' });

    const sealed = c.fromBase64(enc);
    sealed[sealed.length - 1] ^= 1;
    assert.throws(() => c.open(key, sealed), /decryption failed/);
    assert.throws(() => c.openJson(nacl.randomBytes(32), enc), /decryption failed/);

    const code = c.makeSetupCode({ serverUrl: 'https://s', invite: 'p', key });
    const parsed = c.parseSetupCode(`  ${code}\n`);
    assert.deepEqual([parsed.serverUrl, parsed.invite, [...parsed.key]], ['https://s', 'p', [...key]]);
    assert.throws(() => c.parseSetupCode('cc2.!!'), /not a ClipCloud setup code/);
    assert.throws(() => c.parseSetupCode('cc2.abc'), /damaged|incomplete/);
    assert.throws(() => c.parseSetupCode('cc1.abc'), /older version/);
});

test('GJS and browser crypto interoperate both ways', () => {
    const key = nacl.randomBytes(32);
    const code = c.makeSetupCode({ serverUrl: 'https://clip.example', invite: 's3cret', key });
    const text = 'copied on the phone: naïve café — 🙂 \n second line';
    const enc = c.sealJson(key, { text });

    const out = execFileSync('gjs', ['-m', join(here, 'gjs-crypto-helper.js'), extDir, code, enc], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C.UTF-8' } });
    const r = JSON.parse(out.trim().split('\n').pop());

    assert.equal(r.serverUrl, 'https://clip.example');
    assert.equal(r.invite, 's3cret');
    assert.equal(r.fromNode.text, text, 'GJS decrypted browser ciphertext');
    assert.equal(c.openJson(key, r.reply).text, `gjs saw: ${text}`, 'browser decrypted GJS ciphertext');
    assert.match(r.wrongKeyError, /decryption failed/);

    const fromGjs = c.parseSetupCode(r.gjsCode);
    assert.equal(c.toBase64Url(fromGjs.key), r.freshKey, 'GJS setup code parses in the browser');
    assert.equal(fromGjs.key.length, 32);
});

test('both copies of the key-change code are identical', () => {
    assert.equal(readFileSync(join(extDir, 'lib', 'rekey.js'), 'utf8'),
        readFileSync(join(here, '..', 'public', 'js', 'rekey.js'), 'utf8'));
});
