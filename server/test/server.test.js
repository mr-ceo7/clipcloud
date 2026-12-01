import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import WebSocket from 'ws';
import { createClipCloud } from '../src/app.js';

const SECRET = 'test-pair-secret-0123456789';
let cc, server, base, clock;

before(async () => {
    clock = 1_700_000_000_000;
    cc = createClipCloud({ pairSecret: SECRET, maxItems: 3, maxDays: 2, maxImageBytes: 2048, now: () => clock });
    server = createServer(cc.app);
    cc.attach(server);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    cc.close();
    server.close();
});

async function call(method, path, { token, body, clientId } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (clientId) headers['x-client-id'] = clientId;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* binary */ }
    return { status: res.status, json, text, headers: res.headers };
}

// The first device uses the secret; later ones are invited by it.
let first = null;
async function pair(name) {
    let body = { secret: SECRET };
    if (first) body = { invite: (await call('POST', '/api/invites', { token: first.token })).json.invite };
    const { json } = await call('POST', '/api/pair', { body: { ...body, name, platform: 'test' } });
    first ??= json;
    return json;
}

function connect(token, clientId) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
        const events = [];
        ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token, clientId })));
        ws.on('message', (m) => {
            const msg = JSON.parse(m.toString());
            if (msg.type === 'ready') resolve({ ws, events });
            else events.push(msg);
        });
        ws.on('error', reject);
        ws.on('close', (code) => reject(new Error(`closed ${code}`)));
    });
}

const tick = () => new Promise((r) => setTimeout(r, 50));
const b64 = (s) => Buffer.from(s).toString('base64');

test('health is public', async () => {
    const r = await call('GET', '/api/health');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
});

test('pairing rejects a wrong secret and accepts the right one', async () => {
    const bad = await call('POST', '/api/pair', { body: { secret: 'nope', name: 'x' } });
    assert.equal(bad.status, 403);
    const ok = await pair('laptop');
    assert.equal(ok.device.name, 'laptop');
    assert.ok(ok.token.length >= 40);
});

test('api requires a valid token', async () => {
    assert.equal((await call('GET', '/api/items')).status, 401);
    assert.equal((await call('GET', '/api/items', { token: 'x'.repeat(43) })).status, 401);
});

test('items sync to other clients over websocket, not back to the sender', async () => {
    const a = await pair('machine-a');
    const b = await pair('machine-b');
    const wsA = await connect(a.token, 'client-a');
    const wsB = await connect(b.token, 'client-b');

    const created = await call('POST', '/api/items', { token: a.token, clientId: 'client-a', body: { kind: 'text', enc: b64('ciphertext-1') } });
    assert.equal(created.status, 201);
    assert.equal(created.json.item.deviceId, a.device.id);
    await tick();
    assert.equal(wsB.events.length, 1);
    assert.equal(wsB.events[0].type, 'item');
    assert.equal(wsB.events[0].item.id, created.json.item.id);
    assert.equal(wsA.events.length, 0, 'sender should not get its own echo');

    clock += 1000;
    const bumped = await call('POST', `/api/items/${created.json.item.id}/bump`, { token: b.token, clientId: 'client-b' });
    assert.equal(bumped.json.item.createdAt, clock);
    const pinned = await call('PATCH', `/api/items/${created.json.item.id}`, { token: b.token, clientId: 'client-b', body: { pinned: true } });
    assert.equal(pinned.json.item.pinned, true);
    await tick();
    assert.deepEqual(wsA.events.map((e) => e.type), ['bump', 'pin']);

    wsA.ws.close();
    wsB.ws.close();
});

test('validation: bad kind, bad base64, oversize image, text with blob', async () => {
    const { token } = await pair('validator');
    const post = (body) => call('POST', '/api/items', { token, body });
    assert.equal((await post({ kind: 'file', enc: b64('x') })).status, 400);
    assert.equal((await post({ kind: 'text', enc: 'not base64!' })).status, 400);
    assert.equal((await post({ kind: 'text', enc: b64('x'), blob: b64('y') })).status, 400);
    assert.equal((await post({ kind: 'image', enc: b64('meta') })).status, 400);
    assert.equal((await post({ kind: 'image', enc: b64('meta'), blob: b64('z'.repeat(4000)) })).status, 413);
});

test('image blobs round-trip as raw bytes', async () => {
    const { token } = await pair('imager');
    const bytes = Buffer.from([1, 0, 255, 7, 42, 0, 9]);
    const r = await call('POST', '/api/items', { token, body: { kind: 'image', enc: b64('meta'), blob: bytes.toString('base64') } });
    assert.equal(r.status, 201);
    assert.equal(r.json.item.hasBlob, true);
    assert.equal(r.json.item.size, bytes.length);
    const res = await fetch(`${base}/api/items/${r.json.item.id}/blob`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
});

test('retention keeps the newest maxItems unpinned items plus every pinned one', async () => {
    const { token } = await pair('retention');
    await call('DELETE', '/api/items', { token });
    const ids = [];
    for (let i = 0; i < 5; i++) {
        clock += 10;
        ids.push((await call('POST', '/api/items', { token, body: { kind: 'text', enc: b64(`n${i}`) } })).json.item.id);
        if (i === 0) await call('PATCH', `/api/items/${ids[0]}`, { token, body: { pinned: true } });
    }
    // Earlier tests left pinned items behind; only look at this test's items.
    const mine = (list, extra = []) => list.map((i) => i.id).filter((id) => ids.includes(id) || extra.includes(id));
    const list = (await call('GET', '/api/items', { token })).json.items;
    assert.deepEqual(mine(list), [ids[4], ids[3], ids[2], ids[0]]);

    clock += 3 * 86_400_000; // older than maxDays
    const fresh = (await call('POST', '/api/items', { token, body: { kind: 'text', enc: b64('fresh') } })).json.item.id;
    const after = (await call('GET', '/api/items', { token })).json.items;
    assert.deepEqual(mine(after, [fresh]), [fresh, ids[0]], 'expired unpinned items go, pinned stays');
});

test('pagination with before', async () => {
    const { token } = await pair('pager');
    const first = (await call('GET', '/api/items?limit=1', { token })).json.items;
    const oldest = first[first.length - 1];
    const older = (await call('GET', `/api/items?limit=10&before=${oldest.createdAt}`, { token })).json.items;
    assert.ok(older.every((i) => i.createdAt < oldest.createdAt));
});

test('clear removes unpinned only; delete removes one', async () => {
    const { token } = await pair('clearer');
    const keep = (await call('POST', '/api/items', { token, body: { kind: 'text', enc: b64('keep') } })).json.item.id;
    await call('PATCH', `/api/items/${keep}`, { token, body: { pinned: true } });
    await call('POST', '/api/items', { token, body: { kind: 'text', enc: b64('drop') } });
    await call('DELETE', '/api/items', { token });
    const ids = (await call('GET', '/api/items', { token })).json.items.map((i) => i.id);
    assert.ok(ids.includes(keep));
    assert.ok(ids.every((id) => (cc.db.getItem(id)).pinned));
    assert.equal((await call('DELETE', `/api/items/${keep}`, { token })).status, 204);
    assert.equal((await call('DELETE', `/api/items/${keep}`, { token })).status, 404);
});

test('revoking a device kills its token and websocket', async () => {
    const a = await pair('keeper');
    const b = await pair('stolen-laptop');
    const wsB = await connect(b.token, 'b');
    const closed = new Promise((r) => wsB.ws.on('close', (code) => r(code)));
    assert.equal((await call('DELETE', `/api/devices/${b.device.id}`, { token: a.token })).status, 204);
    assert.equal(await closed, 4001);
    assert.equal((await call('GET', '/api/me', { token: b.token })).status, 401);
    const names = (await call('GET', '/api/devices', { token: a.token })).json.devices.map((d) => d.name);
    assert.ok(!names.includes('stolen-laptop'));
});

test('a removed device cannot come back: secret, old invites and token all fail', async () => {
    const keeper = await pair('keeper-2');
    const lost = await pair('lost');
    const { invite } = (await call('POST', '/api/invites', { token: lost.token })).json;
    await call('DELETE', `/api/devices/${lost.device.id}`, { token: keeper.token });
    assert.equal((await call('POST', '/api/pair', { body: { secret: SECRET, name: 'lost' } })).status, 409);
    assert.equal((await call('POST', '/api/pair', { body: { invite, name: 'lost' } })).status, 403);
    assert.equal((await call('POST', '/api/invites', { token: lost.token })).status, 401);
});

test('invites work once, expire, and only the newest three per device are kept', async () => {
    const dev = await pair('inviter');
    const make = async () => (await call('POST', '/api/invites', { token: dev.token })).json.invite;
    const join = async (invite, name = 'joiner') => (await call('POST', '/api/pair', { body: { invite, name } })).status;
    assert.equal((await call('POST', '/api/invites')).status, 401);

    const once = await make();
    assert.equal(await join(once, ''), 400, 'a bad name does not use up the invite');
    assert.equal(await join(once), 201);
    assert.equal(await join(once), 403);

    const old = await make();
    clock += 10 * 60_000;
    assert.equal(await join(old), 403, 'expired');

    const four = [await make(), await make(), await make(), await make()];
    assert.deepEqual([await join(four[0]), await join(four[1]), await join(four[3])], [403, 201, 201]);
    assert.equal(await join({ $ne: 1 }), 403);
    clock += 16 * 60_000; // clear the failed attempts above
});

test('key change: all items swap at once, everyone else is signed out, the new token takes over', async () => {
    const me = await pair('rekeyer');
    const other = await pair('other');
    const wsOther = await connect(other.token, 'o');
    const closed = new Promise((r) => wsOther.ws.on('close', (code) => r(code)));
    const { invite } = (await call('POST', '/api/invites', { token: other.token })).json;
    const add = async (body) => (await call('POST', '/api/items', { token: other.token, body })).json.item.id;
    const text = await add({ kind: 'text', enc: b64('old-text') });
    const image = await add({ kind: 'image', enc: b64('old-meta'), blob: b64('old-blob') });
    const token = 'N'.repeat(43);
    const stage = (id, body) => call('PUT', `/api/rekey/${id}`, { token: me.token, body });
    const commit = (t = token) => call('POST', '/api/rekey/commit', { token: me.token, body: { token: t } });

    const { items } = (await call('POST', '/api/rekey', { token: me.token })).json;
    assert.deepEqual(items.find((i) => i.id === image), { id: image, hasBlob: true });
    assert.equal((await stage('nope', { enc: b64('x') })).status, 404);
    assert.equal((await stage(text, { enc: b64('x'), blob: b64('y') })).status, 400);
    assert.equal((await stage(image, { enc: b64('x') })).status, 400);
    assert.equal((await commit('short')).status, 400);

    for (const { id, hasBlob } of items)
        assert.equal((await stage(id, id === text || id === image ? { enc: b64('new'), ...(hasBlob && { blob: b64('new-blob') }) } : { keep: true })).status, 204);
    const late = await add({ kind: 'text', enc: b64('late') });
    assert.deepEqual((await commit()).json, { done: false, missing: [{ id: late, hasBlob: false }] });
    assert.equal(cc.db.getItem(text).enc, b64('old-text'), 'nothing changes before the commit');
    assert.equal((await call('GET', '/api/me', { token: other.token })).status, 200);

    // another device's half-finished change must not count towards ours
    await call('POST', '/api/rekey', { token: other.token });
    await call('PUT', `/api/rekey/${late}`, { token: other.token, body: { enc: b64('theirs') } });
    assert.equal((await commit()).json.done, false);

    await stage(late, { enc: b64('new-late') });
    assert.deepEqual((await commit()).json, { done: true, missing: [] });
    assert.equal(await closed, 4001);
    assert.deepEqual([cc.db.getItem(text).enc, cc.db.getItem(image).enc, cc.db.getItem(late).enc], [b64('new'), b64('new'), b64('new-late')]);
    assert.equal(Buffer.from(cc.db.getBlob(image)).toString(), 'new-blob');
    for (const t of [me.token, other.token, first.token]) assert.equal((await call('GET', '/api/me', { token: t })).status, 401);
    assert.equal((await call('GET', '/api/me', { token })).json.device.id, me.device.id);
    assert.equal((await call('GET', '/api/devices', { token })).json.devices.length, 1);
    assert.equal((await call('POST', '/api/pair', { body: { invite, name: 'x' } })).status, 403, 'invites from before are cancelled');
    first = { ...me, token };
});

test('with no device left, the secret can set up a first one again', async () => {
    await call('DELETE', `/api/devices/${first.device.id}`, { token: first.token });
    first = null;
    assert.ok((await pair('newcomer')).token);
});

test('websocket rejects a bad token', async () => {
    await assert.rejects(connect('y'.repeat(43)), /closed 4001/);
});

test('pairing is rate limited after repeated failures', async () => {
    for (let i = 0; i < 10; i++) await call('POST', '/api/pair', { body: { secret: 'wrong', name: 'x' } });
    const { invite } = (await call('POST', '/api/invites', { token: first.token })).json;
    assert.equal((await call('POST', '/api/pair', { body: { invite, name: 'x' } })).status, 429);
    clock += 16 * 60_000;
    assert.ok((await pair('x')).token);
});
