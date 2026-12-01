// Driven by store-sync.test.js. Usage: gjs -m gjs-store-helper.js <extDir> <serverUrl> <pairSecret> <tmpDir>
// Prints progress lines (PHASE1_DONE, QUEUED) the Node test reacts to, and a
// final "RESULT <json>" line.
import GLib from 'gi://GLib';
import { programArgs as args } from 'system';

const [extDir, serverUrl, pairSecret, tmpDir] = args;
const { Api } = await import(`file://${extDir}/lib/api.js`);
const { ClipStore } = await import(`file://${extDir}/lib/store.js`);
const crypto = await import(`file://${extDir}/lib/crypto.js`);
const { changeKey } = await import(`file://${extDir}/lib/rekey.js`);
const { generateKey } = crypto;

const say = (line) => { print(line); };
const sleep = (ms) => new Promise((r) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return GLib.SOURCE_REMOVE; }));
async function waitFor(what, cond, ms = 15000) {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(50);
    }
}
async function waitForValue(what, fn) {
    await waitFor(what, () => Boolean(fn()));
    return fn();
}
function check(cond, msg) { if (!cond) throw new Error(`check failed: ${msg}`); }

const key = generateKey();
let firstDevice = null;
async function makeDevice(name) {
    const api = new Api({ serverUrl });
    const join = firstDevice ? await firstDevice.api.createInvite() : { secret: pairSecret };
    const { device, token } = await api.pair({ ...join, name });
    const creds = { serverUrl, key, deviceId: device.id, deviceName: name, token };
    const incoming = [];
    const store = new ClipStore({ creds, cacheDir: `${tmpDir}/${name}`, onIncoming: (i) => incoming.push(i) });
    store.start();
    firstDevice ??= store;
    await waitFor(`${name} live`, () => store.status === 'live');
    return { store, incoming };
}

async function makeDeviceFrom(store, name) {
    firstDevice = store;
    return makeDevice(name);
}

const result = {};
try {
    const A = await makeDevice('machine-a');
    const B = await makeDevice('machine-b');

    // text A -> B
    A.store.addText('hello from A — ünïcode ✓');
    await waitFor('B gets text', () => B.incoming.length === 1);
    check(B.incoming[0].text === 'hello from A — ünïcode ✓', 'B decrypted the text');
    check(B.store.deviceName(B.incoming[0].deviceId) === 'machine-a', 'B knows it came from machine-a');
    check(A.store.list()[0].pending === false, 'A item confirmed by server');

    // image B -> A, full bytes downloaded and decrypted on demand
    const bytes = new Uint8Array(5000).map((_, i) => (i * 7) % 256);
    const thumb = new Uint8Array([137, 80, 78, 71]);
    B.store.addImage({ bytes, mime: 'image/png', width: 100, height: 50, thumb });
    await waitFor('A gets image', () => A.incoming.length === 1);
    const img = A.incoming[0];
    check(img.kind === 'image' && img.image.width === 100 && img.image.thumb.length === 4, 'image meta decrypted');
    A.store._imageCache.clear();
    const got = await A.store.imageBytes(img.id);
    check(got.length === bytes.length && got.every((v, i) => v === bytes[i]), 'image bytes round-trip');

    // large image: sealed and opened in the worker process, never shown in its arguments
    const big = new Uint8Array(3_000_000).map((_, i) => (i * 31 + (i >> 8)) & 255);
    const adding = A.store.addImage({ bytes: big, mime: 'image/png', width: 9, height: 9, thumb });
    check(A.store.list()[0].pending && A.store._queue.length === 0, 'large image shown before it is sealed');
    const bigId = (await waitForValue('B gets the large image', () => B.incoming.find((i) => i.image?.width === 9))).id;
    await adding;
    const bigGot = await B.store.imageBytes(bigId);
    check(bigGot.length === big.length && bigGot.every((v, i) => v === big[i]), 'large image round-trip');
    const { openBytes, run } = await import(`file://${extDir}/lib/heavy.js`);
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
    const sealedByWorker = crypto.fromBase64(new TextDecoder().decode(await run('S', key, big)));
    check(same(crypto.open(key, sealedByWorker), big), 'worker seals');
    check(same(await run('O', key, crypto.seal(key, big)), big), 'worker opens');
    let wrong = null;
    await openBytes(generateKey(), crypto.seal(key, big)).catch((e) => { wrong = e.message; });
    check(/decryption failed/.test(wrong), 'wrong key reported for large data');
    A.store.remove(bigId);
    await waitFor('large image gone', () => !B.store.items.has(bigId));
    // deleted while it was still being sealed: must not come back
    const doomed = A.store.addImage({ bytes: big, mime: 'image/png', width: 9, height: 9, thumb });
    A.store.remove(A.store.list()[0].id);
    check(await doomed === null, 'image deleted while sealing is not uploaded');
    await sleep(300);
    check(A.store._queue.length === 0 && !B.store.list().some((i) => i.image?.width === 9), 'deleted image stays away');

    // a copy that arrives while the list is downloading must not be overwritten by it
    const list = B.store.api.listItems.bind(B.store.api);
    let late = true;
    B.store.api.listItems = async (n) => {
        const answer = await list(n);
        if (late) {
            late = false;
            const before = B.incoming.length;
            A.store.addText('arrived during the download');
            await waitFor('event', () => B.incoming.length > before);
        }
        return answer;
    };
    await B.store._refresh();
    check(B.store.list().some((i) => i.text === 'arrived during the download'), 'a copy that arrived during a download stays');
    // the same for a copy made here
    late = false;
    B.store.api.listItems = async (n) => {
        const answer = await list(n);
        if (!late) {
            late = true;
            const mine = B.store.addText('made during the download');
            await waitFor('sent', () => !B.store.items.has(mine.id));
        }
        return answer;
    };
    await B.store._refresh();
    check(B.store.list().some((i) => i.text === 'made during the download'), 'a copy made during a download stays');
    B.store.api.listItems = list;
    await waitFor('A has it too', () => A.store.list().some((i) => i.text === 'made during the download'));
    for (const t of ['arrived during the download', 'made during the download'])
        A.store.remove(A.store.list().find((i) => i.text === t).id);
    await waitFor('removed', () => !B.store.list().some((i) => i.text?.endsWith('during the download')));

    // duplicate copy bumps instead of adding; pin and delete propagate
    await sleep(20);
    const before = A.store.items.size;
    A.store.addText('hello from A — ünïcode ✓');
    await waitFor('bump reaches B', () => B.store.list()[0].kind === 'text');
    check(A.store.items.size === before, 'duplicate did not add a new item');
    const textId = A.store.list()[0].id;
    B.store.setPinned(textId, true);
    await waitFor('pin reaches A', () => A.store.items.get(textId)?.pinned === true);
    A.store.remove(img.id);
    await waitFor('delete reaches B', () => !B.store.items.has(img.id));

    // offline: server goes away, A keeps copying, everything arrives later
    say('PHASE1_DONE');
    await waitFor('A offline', () => A.store.status === 'offline' || A.store.status === 'connecting');
    await sleep(300);
    A.store.addText('copied while offline');
    check(A.store.list()[0].pending, 'offline copy is pending');
    const queued = GLib.file_get_contents(`${tmpDir}/machine-a/queue.json`)[1];
    const queuedText = new TextDecoder().decode(queued);
    check(queuedText.includes('"create"') && !queuedText.includes('copied while offline'), 'queue persisted, ciphertext only');
    say('QUEUED');
    // B gets it as an event, or in its refresh if it reconnects after A has uploaded.
    await waitFor('B gets offline copy', () => B.store.list().some((i) => i.text === 'copied while offline'), 60000);
    await waitFor('A confirms', () => A.store.list()[0].pending === false);

    // cache on disk holds no plaintext
    await sleep(1200);
    const cache = new TextDecoder().decode(GLib.file_get_contents(`${tmpDir}/machine-a/history.json`)[1]);
    check(cache.includes('records') && !cache.includes('hello from A') && !cache.includes('offline'), 'cache is ciphertext only');

    // a fresh store for A loads history from cache before the network answers
    A.store.stop();
    const again = new ClipStore({ creds: A.store.creds, cacheDir: `${tmpDir}/machine-a` });
    again._connect = () => {}; // stay offline
    again.start();
    check(again.list().some((i) => i.text === 'copied while offline'), 'history restored from encrypted cache');
    again.stop();

    // ---- key change by B, with a lost answer, a late copy and a queued copy
    const C = await makeDeviceFrom(B.store, 'machine-c');
    B.store.addImage({ bytes, mime: 'image/png', width: 10, height: 5, thumb });
    await waitFor('image confirmed', () => B.store.list()[0].pending === false);
    const imageId = B.store.list()[0].id;
    const foreign = await C.store.api.createItem({ kind: 'text', enc: crypto.sealJson(generateKey(), { text: 'other key' }) });
    const newKey = generateKey();
    const newToken = crypto.generateToken();
    const remote = B.store.api.rekeyRemote();
    let prepared = 0, commits = 0;
    const lossy = { ...remote, commit: async (t) => {
        if (commits++ === 0) { // a copy arrives while we work
            C.store.addText('copied during the change');
            await waitFor('late copy confirmed', () => C.store.list()[0].pending === false);
        }
        const r = await remote.commit(t);
        if (r.done) throw new Error('connection lost');
        return r;
    } };
    await changeKey({ remote: lossy, crypto, oldKey: key, newKey, newToken, prepare: () => { prepared++; } });
    check(prepared === 1 && commits === 2, `prepared once, committed twice (${prepared}, ${commits})`);
    await waitFor('B and C signed out', () => B.store.status === 'unauthorized' && C.store.status === 'unauthorized');

    // copied on B before it noticed: sealed with the old key, still queued
    B.store.addText('copied just after the change');
    B.store.stop();
    C.store.stop();
    const B2 = new ClipStore({ creds: { ...B.store.creds, key: newKey, token: newToken }, oldKey: key, cacheDir: `${tmpDir}/machine-b` });
    B2.start();
    await waitFor('B back with the new key', () => B2.status === 'live' && B2.list().every((i) => !i.pending));
    const texts = B2.list().map((i) => i.text);
    for (const t of ['copied during the change', 'copied just after the change', 'copied while offline'])
        check(texts.includes(t), `"${t}" readable with the new key`);
    check(B2.undecryptable === 1 && !B2.items.has(foreign.item.id), 'an item from another key is left alone');
    const again2 = await B2.imageBytes(imageId);
    check(again2.length === bytes.length && again2.every((v, i) => v === bytes[i]), 'image readable with the new key');
    for (const r of (await B2.api.listItems(500)).items) {
        let old = true;
        try { crypto.openJson(key, r.enc); } catch { old = false; }
        check(!old, 'nothing on the server opens with the old key');
    }
    let oldBlob = true;
    try { crypto.open(key, await B2.api.itemBlob(imageId)); } catch { oldBlob = false; }
    check(!oldBlob, 'image bytes do not open with the old key');

    // without the old key (after a restart) an unreadable queued copy is dropped, not uploaded
    B2.stop();
    GLib.file_set_contents(`${tmpDir}/machine-b/queue.json`, JSON.stringify({ serverUrl, queue: [
        { op: 'create', tmpId: 'local-x', payload: { kind: 'text', enc: crypto.sealJson(key, { text: 'lost' }) } },
        { op: 'pin', id: 'local-x', pinned: true }] }));
    const B3 = new ClipStore({ creds: B2.creds, cacheDir: `${tmpDir}/machine-b` });
    B3.start();
    await waitFor('B3 live', () => B3.status === 'live');
    check(B3._queue.length === 0 && B3.undecryptable === 1, 'unreadable queued copy dropped');
    B3.stop();

    // a failed commit that really failed is reported, and the old key keeps working
    const D = new Api({ serverUrl, token: newToken });
    let failed = null;
    await changeKey({ remote: { ...D.rekeyRemote(), commit: async () => { throw new Error('refused'); } }, crypto,
        oldKey: newKey, newKey: generateKey(), newToken: crypto.generateToken(), prepare() {} }).catch((e) => { failed = e.message; });
    check(failed === 'refused', 'failure reported');
    check((await D.me()).device.name === 'machine-b', 'still signed in');

    // credentials: old pairing secret is wiped, pending change survives a reload
    GLib.setenv('CLIPCLOUD_CONFIG_DIR', `${tmpDir}/cfg`, true);
    const cr = await import(`file://${extDir}/lib/credentials.js`);
    const file = () => new TextDecoder().decode(GLib.file_get_contents(cr.credentialsPath())[1]);
    cr.saveCredentials({ ...B2.creds, pairSecret: 'SECRET-LEFTOVER', pending: { key, token: 'T' } });
    const loaded = cr.loadCredentials();
    check(!file().includes('SECRET-LEFTOVER') && !('pairSecret' in loaded), 'stored pairing secret wiped');
    check(loaded.pending.token === 'T' && loaded.pending.key.every((v, i) => v === key[i]), 'pending change kept');
    const promoted = cr.promotePending(loaded);
    check(promoted.token === 'T' && !('pending' in promoted) && !file().includes('pending'), 'pending change promoted');

    result.ok = true;
} catch (e) {
    result.ok = false;
    result.error = `${e.message}\n${e.stack}`;
}
say(`RESULT ${JSON.stringify(result)}`);
