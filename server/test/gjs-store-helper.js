// Driven by store-sync.test.js. Usage: gjs -m gjs-store-helper.js <extDir> <serverUrl> <pairSecret> <tmpDir>
// Prints progress lines (PHASE1_DONE, QUEUED) the Node test reacts to, and a
// final "RESULT <json>" line.
import GLib from 'gi://GLib';
import { programArgs as args } from 'system';

const [extDir, serverUrl, pairSecret, tmpDir] = args;
const { Api } = await import(`file://${extDir}/lib/api.js`);
const { ClipStore } = await import(`file://${extDir}/lib/store.js`);
const { generateKey } = await import(`file://${extDir}/lib/crypto.js`);

const say = (line) => { print(line); };
const sleep = (ms) => new Promise((r) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return GLib.SOURCE_REMOVE; }));
async function waitFor(what, cond, ms = 15000) {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(50);
    }
}
function check(cond, msg) { if (!cond) throw new Error(`check failed: ${msg}`); }

const key = generateKey();
async function makeDevice(name) {
    const { device, token } = await new Api({ serverUrl }).pair({ secret: pairSecret, name });
    const creds = { serverUrl, pairSecret, key, deviceId: device.id, deviceName: name, token };
    const incoming = [];
    const store = new ClipStore({ creds, cacheDir: `${tmpDir}/${name}`, onIncoming: (i) => incoming.push(i) });
    store.start();
    await waitFor(`${name} live`, () => store.status === 'live');
    return { store, incoming };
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
    await waitFor('B gets offline copy', () => B.incoming.some((i) => i.text === 'copied while offline'), 30000);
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

    result.ok = true;
    B.store.stop();
} catch (e) {
    result.ok = false;
    result.error = `${e.message}\n${e.stack}`;
}
say(`RESULT ${JSON.stringify(result)}`);
