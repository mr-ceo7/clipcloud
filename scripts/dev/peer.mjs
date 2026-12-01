// A command-line ClipCloud device, for testing.
//   node peer.mjs pair <setupCode> <name>     -> writes ./peer-creds.json (or $PEER_CREDS)
//   node peer.mjs invite                       -> prints a setup code for another device
//   node peer.mjs list                         -> decrypted history as JSON
//   node peer.mjs send-text <text>
//   node peer.mjs send-image <file.png>
//   node peer.mjs blob <itemId> <outFile>      -> download + decrypt image
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../server/package.json', import.meta.url));
globalThis.nacl = require('tweetnacl');
const c = await import('../../server/public/js/crypto.js');

const CREDS = process.env.PEER_CREDS || './peer-creds.json';
const [cmd, ...args] = process.argv.slice(2);

async function api(creds, method, path, body) {
    const res = await fetch(creds.serverUrl + path, {
        method,
        headers: { authorization: `Bearer ${creds.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return path.endsWith('/blob') ? new Uint8Array(await res.arrayBuffer()) : res.status === 204 ? null : res.json();
}

const load = () => {
    const j = JSON.parse(readFileSync(CREDS, 'utf8'));
    return { ...j, key: c.fromBase64Url(j.key) };
};

if (cmd === 'pair') {
    const { serverUrl, invite, key } = c.parseSetupCode(args[0]);
    const res = await fetch(`${serverUrl}/api/pair`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ invite, name: args[1] ?? 'peer', platform: 'cli' }),
    });
    const { device, token } = await res.json();
    writeFileSync(CREDS, JSON.stringify({ serverUrl, token, deviceId: device.id, key: c.toBase64Url(key) }));
    console.log(`paired as ${device.id}`);
} else if (cmd === 'invite') {
    const creds = load();
    const { invite } = await api(creds, 'POST', '/api/invites');
    console.log(c.makeSetupCode({ serverUrl: creds.serverUrl, invite, key: creds.key }));
} else if (cmd === 'list') {
    const creds = load();
    const { items } = await api(creds, 'GET', '/api/items?limit=50');
    const { devices } = await api(creds, 'GET', '/api/devices');
    const names = Object.fromEntries(devices.map((d) => [d.id, d.name]));
    console.log(JSON.stringify(items.map((i) => {
        const d = c.openJson(creds.key, i.enc);
        return { id: i.id, from: names[i.deviceId], kind: i.kind, pinned: i.pinned,
            ...(i.kind === 'text' ? { text: d.text } : { mime: d.mime, w: d.w, h: d.h, thumbBytes: d.thumb ? c.fromBase64(d.thumb).length : 0 }) };
    }), null, 1));
} else if (cmd === 'send-text') {
    const creds = load();
    const r = await api(creds, 'POST', '/api/items', { kind: 'text', enc: c.sealJson(creds.key, { text: args[0] }) });
    console.log(r.item.id);
} else if (cmd === 'send-image') {
    const creds = load();
    const bytes = new Uint8Array(readFileSync(args[0]));
    const meta = { mime: 'image/png', w: Number(args[1] ?? 0), h: Number(args[2] ?? 0), sha: createHash('sha256').update(bytes).digest('hex'), thumb: null };
    const r = await api(creds, 'POST', '/api/items', { kind: 'image', enc: c.sealJson(creds.key, meta), blob: c.toBase64(c.seal(creds.key, bytes)) });
    console.log(r.item.id);
} else if (cmd === 'blob') {
    const creds = load();
    writeFileSync(args[1], c.open(creds.key, await api(creds, 'GET', `/api/items/${args[0]}/blob`)));
    console.log(`wrote ${args[1]}`);
} else {
    console.error('usage: pair | invite | list | send-text | send-image | blob');
    process.exit(2);
}
