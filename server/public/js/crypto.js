// ClipCloud end-to-end encryption for the browser (and Node, for tests).
// Same wire format as extension/clipcloud@mr-ceo7/lib/crypto.js:
//   sealed = 0x01 || nonce[24] || secretbox(plaintext, nonce, key)
// `nacl` comes from vendor/nacl-fast.min.js loaded as a classic script.
const nacl = globalThis.nacl;
const VERSION = 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000)
        s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
}

export function fromBase64(b64) {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
}

export const toBase64Url = (bytes) => toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function fromBase64Url(s) {
    let b64 = s.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    return fromBase64(b64);
}

export const generateKey = () => nacl.randomBytes(nacl.secretbox.keyLength);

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
    const text = String(code).trim();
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
