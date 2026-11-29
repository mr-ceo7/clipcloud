// The GNOME extension (GJS) and the PWA (browser) each carry their own copy of
// the crypto code. This checks they read each other's ciphertext.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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

    const code = c.makeSetupCode({ serverUrl: 'https://s', pairSecret: 'p', key });
    const parsed = c.parseSetupCode(`  ${code}\n`);
    assert.deepEqual([parsed.serverUrl, parsed.pairSecret, [...parsed.key]], ['https://s', 'p', [...key]]);
    assert.throws(() => c.parseSetupCode('cc1.!!'), /not a ClipCloud setup code/);
    assert.throws(() => c.parseSetupCode('cc1.abc'), /damaged|incomplete/);
});

test('GJS and browser crypto interoperate both ways', () => {
    const key = nacl.randomBytes(32);
    const code = c.makeSetupCode({ serverUrl: 'https://clip.example', pairSecret: 's3cret', key });
    const text = 'copied on the phone: naïve café — 🙂 \n second line';
    const enc = c.sealJson(key, { text });

    const out = execFileSync('gjs', ['-m', join(here, 'gjs-crypto-helper.js'), extDir, code, enc], { encoding: 'utf8' });
    const r = JSON.parse(out.trim().split('\n').pop());

    assert.equal(r.serverUrl, 'https://clip.example');
    assert.equal(r.pairSecret, 's3cret');
    assert.equal(r.fromNode.text, text, 'GJS decrypted browser ciphertext');
    assert.equal(c.openJson(key, r.reply).text, `gjs saw: ${text}`, 'browser decrypted GJS ciphertext');
    assert.match(r.wrongKeyError, /decryption failed/);

    const fromGjs = c.parseSetupCode(r.gjsCode);
    assert.equal(c.toBase64Url(fromGjs.key), r.freshKey, 'GJS setup code parses in the browser');
    assert.equal(fromGjs.key.length, 32);
});
