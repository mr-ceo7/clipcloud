// ClipCloud end-to-end encryption for GJS.
//
// Wire format (identical in the PWA, see server/public/js/crypto.js):
//   sealed = 0x01 || nonce[24] || secretbox(plaintext, nonce, key)   (XSalsa20-Poly1305)
//   enc    = base64(sealed)
// Text items:  enc = seal(utf8(JSON {text}))
// Image items: enc = seal(utf8(JSON {mime, w, h, thumb})) and blob = seal(image bytes)
// Setup code:  "cc2." + base64url(JSON {u: serverUrl, i: invite, k: base64url(key)})
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import nacl from './nacl.js';

const VERSION = 1;

function urandom(n) {
    const stream = Gio.File.new_for_path('/dev/urandom').read(null);
    try {
        const out = new Uint8Array(n);
        let off = 0;
        while (off < n) {
            const chunk = stream.read_bytes(n - off, null).toArray();
            if (chunk.length === 0) throw new Error('short read from /dev/urandom');
            out.set(chunk, off);
            off += chunk.length;
        }
        return out;
    } finally {
        stream.close(null);
    }
}

nacl.setPRNG((x, n) => {
    const v = urandom(n);
    for (let i = 0; i < n; i++) x[i] = v[i];
    v.fill(0);
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const toBase64 = (bytes) => GLib.base64_encode(bytes);
export const fromBase64 = (b64) => GLib.base64_decode(b64);

export function toBase64Url(bytes) {
    return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(s) {
    let b64 = s.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    return fromBase64(b64);
}

export function generateKey() {
    return nacl.randomBytes(nacl.secretbox.keyLength);
}

export function seal(key, plaintext) {
    const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
    const box = nacl.secretbox(plaintext, nonce, key);
    const out = new Uint8Array(1 + nonce.length + box.length);
    out[0] = VERSION;
    out.set(nonce, 1);
    out.set(box, 1 + nonce.length);
    return out;
}

export function open(key, sealed) {
    if (sealed.length < 1 + nacl.secretbox.nonceLength + nacl.secretbox.overheadLength || sealed[0] !== VERSION)
        throw new Error('unknown ciphertext format');
    const nonce = sealed.subarray(1, 1 + nacl.secretbox.nonceLength);
    const plain = nacl.secretbox.open(sealed.subarray(1 + nacl.secretbox.nonceLength), nonce, key);
    if (!plain) throw new Error('decryption failed (wrong sync key?)');
    return plain;
}

export const generateToken = () => toBase64Url(nacl.randomBytes(32));

export const sealJson = (key, obj) => toBase64(seal(key, encoder.encode(JSON.stringify(obj))));
export const openJson = (key, b64) => JSON.parse(decoder.decode(open(key, fromBase64(b64))));

export function makeSetupCode({ serverUrl, invite, key }) {
    const json = JSON.stringify({ u: serverUrl, i: invite, k: toBase64Url(key) });
    return `cc2.${toBase64Url(encoder.encode(json))}`;
}

export function parseSetupCode(code) {
    const text = code.trim();
    if (text.startsWith('cc1.')) throw new Error('this setup code is from an older version. Make a new one');
    const m = /^cc2\.([A-Za-z0-9_-]+)$/.exec(text);
    if (!m) throw new Error('not a ClipCloud setup code');
    let obj;
    try {
        obj = JSON.parse(decoder.decode(fromBase64Url(m[1])));
    } catch {
        throw new Error('setup code is damaged');
    }
    const key = fromBase64Url(obj.k ?? '');
    if (typeof obj.u !== 'string' || typeof obj.i !== 'string' || key.length !== nacl.secretbox.keyLength)
        throw new Error('setup code is incomplete');
    return { serverUrl: obj.u, invite: obj.i, key };
}
