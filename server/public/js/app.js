// ClipCloud PWA. Talks to its own origin; every item is encrypted and
// decrypted here with the key from the setup code (see crypto.js).
import * as c from './crypto.js';
import { changeKey } from './rekey.js';

const $ = (id) => document.getElementById(id);
const CREDS_KEY = 'clipcloud.creds';
const AUTO_KEY = 'clipcloud.autoApply';
const PAGE = 100;
const MAX_IMAGE_BYTES = 10_485_760;
const BACKOFF = [1, 2, 5, 10, 30];

const state = {
    creds: null,
    items: new Map(),
    devices: new Map(),
    ws: null,
    attempt: 0,
    reconnectTimer: null,
    loadingMore: false,
    exhausted: false,
    clientId: crypto.randomUUID(),
    changes: 0, // counts everything that a download in progress may have missed
    unreadable: new Set(), // items sealed with a different sync key
};

// ---------------------------------------------------------------- helpers ---

function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.remove('show'), 2200);
}

function relTime(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 45) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    if (s < 86400 * 30) return `${Math.round(s / 86400)} d ago`;
    return new Date(ms).toLocaleDateString();
}

function el(tag, props = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (k === 'dataset') Object.assign(e.dataset, v);
        else if (k in e) e[k] = v;
        else e.setAttribute(k, v);
    }
    for (const ch of children) if (ch != null) e.append(ch);
    return e;
}

async function sha256Hex(bytes) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------ credentials ---

function loadCreds() {
    try {
        const j = JSON.parse(localStorage.getItem(CREDS_KEY));
        if (!j?.token) return null;
        const creds = { ...j, key: c.fromBase64Url(j.key) };
        if (j.pending) creds.pending = { key: c.fromBase64Url(j.pending.key), token: j.pending.token };
        if ('pairSecret' in creds) { // kept by older versions; a removed device could pair again with it
            delete creds.pairSecret;
            saveCreds(creds);
        }
        return creds;
    } catch {
        return null;
    }
}

function saveCreds(creds) {
    const out = { ...creds, key: c.toBase64Url(creds.key) };
    if (creds.pending) out.pending = { key: c.toBase64Url(creds.pending.key), token: creds.pending.token };
    localStorage.setItem(CREDS_KEY, JSON.stringify(out));
}

/** Switch to the key and token of a finished key change. */
function promotePending() {
    const { pending, ...rest } = state.creds ?? {};
    if (!pending) return;
    state.creds = { ...rest, key: pending.key, token: pending.token };
    saveCreds(state.creds);
    for (const id of [...state.items.keys()]) removeLocal(id);
    state.unreadable.clear();
}

/** Is this token accepted? Throws when the server cannot be asked. */
async function checkToken(token) {
    const res = await fetch('/api/me', { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (res.status === 401) return false;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
}

// -------------------------------------------------------------------- api ---

class Unauthorized extends Error {}

async function api(method, path, body, { raw = false } = {}) {
    const headers = { 'x-client-id': state.clientId };
    if (state.creds) headers.authorization = `Bearer ${state.creds.token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const token = state.creds?.token;
    const res = await fetch(path, { method, headers, cache: 'no-store', body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 401 && state.creds && state.creds.token === token) {
        onUnauthorized();
        throw new Unauthorized('this device was removed');
    }
    if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try { msg = (await res.json()).error ?? msg; } catch { /* not json */ }
        throw Object.assign(new Error(msg), { status: res.status });
    }
    if (method !== 'GET') state.changes++;
    if (raw) return new Uint8Array(await res.arrayBuffer());
    return res.status === 204 ? null : res.json();
}

// ------------------------------------------------------------------ items ---

function decode(record) {
    const prev = state.items.get(record.id);
    if (prev && prev.enc === record.enc)
        return Object.assign(prev, { pinned: record.pinned, createdAt: record.createdAt });
    const data = c.openJson(state.creds.key, record.enc);
    const item = { id: record.id, deviceId: record.deviceId, kind: record.kind, pinned: record.pinned,
        createdAt: record.createdAt, enc: record.enc };
    if (record.kind === 'text') {
        item.text = String(data.text ?? '');
    } else {
        item.image = { mime: data.mime, w: data.w, h: data.h, sha: data.sha,
            thumbUrl: data.thumb ? URL.createObjectURL(new Blob([c.fromBase64(data.thumb)], { type: 'image/png' })) : null };
    }
    return item;
}

function insert(record) {
    try {
        const item = decode(record);
        state.items.set(item.id, item);
        return item;
    } catch (e) {
        if (!state.unreadable.has(record.id)) console.info('ClipCloud: hiding item', record.id, '-', e.message);
        state.unreadable.add(record.id);
        return null;
    }
}

function removeLocal(id) {
    const item = state.items.get(id);
    if (item?.image?.thumbUrl) URL.revokeObjectURL(item.image.thumbUrl);
    state.items.delete(id);
}

function sorted() {
    return [...state.items.values()].sort((a, b) => b.createdAt - a.createdAt);
}

function deviceName(id) {
    if (id === state.creds.deviceId) return 'this phone';
    return state.devices.get(id) ?? 'removed device';
}

async function refresh() {
    // A copy that arrives while the list is downloading is not in that list: ask again.
    let items, devices;
    for (let i = 0; i < 5; i++) {
        const seen = state.changes;
        [{ items }, { devices }] = await Promise.all([api('GET', `/api/items?limit=${PAGE}`), api('GET', '/api/devices')]);
        if (!state.creds) return;
        if (state.changes === seen) break;
    }
    state.devices = new Map(devices.map((d) => [d.id, d.name]));
    const keep = new Set(items.map((r) => r.id));
    for (const id of [...state.items.keys()]) if (!keep.has(id)) removeLocal(id);
    state.unreadable = new Set([...state.unreadable].filter((id) => keep.has(id)));
    for (const r of items) insert(r);
    state.exhausted = items.filter((r) => !r.pinned).length < PAGE;
    render();
}

async function loadMore() {
    if (state.loadingMore || state.exhausted || !state.creds) return;
    const oldest = sorted().filter((i) => !i.pinned).pop();
    if (!oldest) return;
    state.loadingMore = true;
    try {
        const { items } = await api('GET', `/api/items?limit=${PAGE}&before=${oldest.createdAt}`);
        for (const r of items) insert(r);
        state.exhausted = items.length < PAGE;
        render();
    } catch (e) {
        console.warn(e);
    } finally {
        state.loadingMore = false;
    }
}

async function addText(text) {
    if (!text.trim()) return;
    const existing = sorted().find((i) => i.kind === 'text' && i.text === text);
    if (existing) return bump(existing);
    const { item } = await api('POST', '/api/items', { kind: 'text', enc: c.sealJson(state.creds.key, { text }) });
    insert(item);
    render();
}

async function makeThumb(blob) {
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, 160 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const thumb = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    const out = { w: bmp.width, h: bmp.height, thumb: new Uint8Array(await thumb.arrayBuffer()) };
    bmp.close();
    return out;
}

async function addImage(blob) {
    if (blob.size > MAX_IMAGE_BYTES) throw new Error('Images over 10 MB are not synced');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const sha = await sha256Hex(bytes);
    const existing = sorted().find((i) => i.kind === 'image' && i.image.sha === sha);
    if (existing) return bump(existing);
    const { w, h, thumb } = await makeThumb(blob);
    const meta = { mime: blob.type || 'image/png', w, h, sha, thumb: c.toBase64(thumb) };
    const { item } = await api('POST', '/api/items', {
        kind: 'image',
        enc: c.sealJson(state.creds.key, meta),
        blob: c.toBase64(c.seal(state.creds.key, bytes)),
    });
    insert(item);
    render();
}

async function bump(item) {
    const { item: rec } = await api('POST', `/api/items/${item.id}/bump`);
    insert(rec);
    render();
}

async function imageBlob(item) {
    const bytes = c.open(state.creds.key, await api('GET', `/api/items/${item.id}/blob`, undefined, { raw: true }));
    return new Blob([bytes], { type: item.image.mime || 'image/png' });
}

async function asPng(blob) {
    if (blob.type === 'image/png') return blob;
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close();
    return new Promise((r) => canvas.toBlob(r, 'image/png'));
}

async function copyItem(item, { quiet = false } = {}) {
    if (item.kind === 'text') {
        await navigator.clipboard.writeText(item.text);
    } else {
        // Browsers only accept PNG; the promise keeps the user gesture alive on Safari.
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': imageBlob(item).then(asPng) })]);
    }
    if (!quiet) toast('Copied');
}

// ------------------------------------------------------------- realtime ---

function setStatus(s) {
    const label = { live: 'Live', connecting: 'Connecting', offline: 'Offline' }[s] ?? s;
    const node = $('status');
    node.textContent = label;
    node.dataset.state = s;
}

function connect() {
    clearTimeout(state.reconnectTimer);
    if (!state.creds || (state.ws && state.ws.readyState <= 1)) return;
    setStatus('connecting');
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    state.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: state.creds.token, clientId: state.clientId }));
    ws.onmessage = async (m) => {
        let e;
        try { e = JSON.parse(m.data); } catch { return; }
        if (e.type === 'ready') {
            state.attempt = 0;
            try {
                await refresh();
                setStatus('live');
            } catch (err) {
                if (!(err instanceof Unauthorized)) setStatus('offline');
            }
            return;
        }
        onEvent(e);
    };
    ws.onclose = (ev) => {
        if (state.ws !== ws) return;
        state.ws = null;
        if (ev.code === 4001) return onUnauthorized();
        if (!state.creds) return;
        setStatus('offline');
        const delay = BACKOFF[Math.min(state.attempt++, BACKOFF.length - 1)];
        state.reconnectTimer = setTimeout(connect, delay * 1000);
    };
}

function onEvent(e) {
    if (e.type !== 'devices') state.changes++;
    switch (e.type) {
    case 'item': {
        const item = insert(e.item);
        if (!item) return;
        if (!state.devices.has(item.deviceId)) api('GET', '/api/devices').then(({ devices }) => {
            state.devices = new Map(devices.map((d) => [d.id, d.name]));
            render();
        }).catch(() => {});
        maybeAutoCopy(item);
        break;
    }
    case 'bump': {
        const i = state.items.get(e.id);
        if (!i) return;
        i.createdAt = e.createdAt;
        maybeAutoCopy(i);
        break;
    }
    case 'pin': {
        const i = state.items.get(e.id);
        if (i) i.pinned = e.pinned;
        break;
    }
    case 'delete':
        removeLocal(e.id);
        state.unreadable.delete(e.id);
        break;
    case 'clear':
        for (const i of [...state.items.values()]) if (!i.pinned) removeLocal(i.id);
        break;
    case 'devices':
        api('GET', '/api/devices').then(({ devices }) => {
            state.devices = new Map(devices.map((d) => [d.id, d.name]));
            render();
        }).catch(() => {});
        return;
    default:
        return;
    }
    render();
}

function maybeAutoCopy(item) {
    if (item.kind === 'text' && localStorage.getItem(AUTO_KEY) === '1' && document.hasFocus())
        copyItem(item, { quiet: true }).catch(() => {});
}

async function onUnauthorized() {
    if (state.rekeying) return; // changeKey() finds out what happened
    if (state.creds?.pending) {
        const { token } = state.creds.pending;
        try {
            if (await checkToken(token)) {
                if (state.creds?.pending?.token === token) promotePending();
                connect();
                return;
            }
        } catch { // offline: keep the new key, try again on the next reconnect
            setStatus('offline');
            clearTimeout(state.reconnectTimer);
            state.reconnectTimer = setTimeout(connect, 10_000);
            return;
        }
    }
    signOut('This device was removed or the key was changed on another device. Connect it again with a new setup code.');
}

function signOut(message) {
    localStorage.removeItem(CREDS_KEY);
    state.creds = null;
    try { state.ws?.close(); } catch { /* closed */ }
    state.ws = null;
    for (const id of [...state.items.keys()]) removeLocal(id);
    showSetup(message);
}

// ---------------------------------------------------------------- render ---

function clipNode(item) {
    const body = el('button', { className: 'clip-body', type: 'button', dataset: { act: 'copy' } });
    if (item.kind === 'text') {
        body.append(el('span', { className: 'clip-text', textContent: item.text }));
        body.setAttribute('aria-label', `Copy: ${item.text.slice(0, 80)}`);
    } else {
        if (item.image.thumbUrl) body.append(el('img', { className: 'clip-thumb', src: item.image.thumbUrl, alt: '' }));
        body.append(el('span', { className: 'clip-text', textContent: `Image  ${item.image.w} × ${item.image.h}` }));
        body.setAttribute('aria-label', 'Copy image');
    }
    const actions = el('span', { className: 'clip-actions' });
    if (item.kind === 'image') actions.append(el('button', { type: 'button', textContent: 'Open', dataset: { act: 'open' } }));
    actions.append(
        el('button', { type: 'button', textContent: item.pinned ? 'Pinned' : 'Pin', dataset: { act: 'pin', on: String(item.pinned) } }),
        el('button', { type: 'button', textContent: 'Delete', dataset: { act: 'delete' } }),
    );
    const meta = el('span', { className: 'meta', textContent: `${deviceName(item.deviceId)} · ${relTime(item.createdAt)}` });
    return el('li', { className: 'clip', dataset: { id: item.id } }, body, el('div', { className: 'clip-row' }, meta, actions));
}

function render() {
    if (!state.creds) return;
    const q = $('search').value.trim().toLowerCase();
    const match = (i) => !q || (i.kind === 'text' ? i.text.toLowerCase().includes(q) : 'image'.includes(q));
    const all = sorted().filter(match);
    const pinned = all.filter((i) => i.pinned);
    const recent = all.filter((i) => !i.pinned);
    $('pinned').replaceChildren(...pinned.map(clipNode));
    $('history').replaceChildren(...recent.map(clipNode));
    $('pinned-wrap').hidden = pinned.length === 0;
    $('pinned-count').textContent = pinned.length;
    $('history-label').hidden = recent.length === 0;
    const empty = $('empty');
    empty.hidden = all.length > 0;
    empty.textContent = q ? 'No matches.' : 'Nothing here yet. Copy something on a connected computer, or send it from this phone.';
    const n0 = state.unreadable.size;
    $('unreadable').hidden = n0 === 0;
    $('unreadable').textContent = `${n0} item${n0 === 1 ? '' : 's'} on the server use a different sync key and are hidden. ` +
        'A device set up with its own key, instead of a setup code, made them.';
    const n = state.devices.size;
    $('subtitle').textContent = n ? `Synced across ${n} device${n === 1 ? '' : 's'}` : 'Your clipboard, everywhere you work';
}

// --------------------------------------------------------------- screens ---

function showSetup(error = '') {
    $('setup').hidden = false;
    $('main').hidden = true;
    $('open-settings').hidden = true;
    $('status').textContent = '';
    $('setup-error').textContent = error;
}

function showMain() {
    $('setup').hidden = true;
    $('main').hidden = false;
    $('open-settings').hidden = false;
    render();
    connect();
    drainShareInbox();
}

async function pairWithCode(code, name) {
    const { serverUrl, invite, key } = c.parseSetupCode(code);
    if (new URL(serverUrl).origin !== location.origin)
        throw new Error(`This code is for ${serverUrl}. Open that address on your phone instead.`);
    const res = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ invite, name, platform: 'phone' }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    state.creds = { serverUrl, key, token: body.token, deviceId: body.device.id, deviceName: name };
    saveCreds(state.creds);
}

// ----------------------------------------------------------- share target ---

async function drainShareInbox() {
    if (!('caches' in window) || !state.creds) return;
    const cache = await caches.open('clipcloud-share');
    const keys = await cache.keys();
    if (!keys.length) return;
    let added = 0;
    for (const req of keys) {
        const res = await cache.match(req);
        try {
            if (res.headers.get('x-kind') === 'image') await addImage(await res.blob());
            else await addText(await res.text());
            added++;
        } catch (e) {
            toast(e.message);
        }
        await cache.delete(req);
    }
    if (added) toast(added === 1 ? 'Shared item sent' : `${added} shared items sent`);
    if (location.search) history.replaceState(null, '', '/');
}

// ---------------------------------------------------------------- wiring ---

function wire() {
    $('setup-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const btn = $('setup-submit');
        btn.disabled = true;
        $('setup-error').textContent = '';
        try {
            await pairWithCode($('setup-code').value, $('setup-name').value.trim() || 'Phone');
            $('setup-code').value = '';
            showMain();
        } catch (e) {
            $('setup-error').textContent = e.message;
        } finally {
            btn.disabled = false;
        }
    });

    $('compose').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const text = $('compose-text').value;
        if (!text.trim()) return;
        try {
            await addText(text);
            $('compose-text').value = '';
            toast('Sent to your devices');
        } catch (e) {
            toast(e.message);
        }
    });

    $('paste-btn').addEventListener('click', async () => {
        try {
            if (navigator.clipboard.read) {
                for (const ci of await navigator.clipboard.read()) {
                    const img = ci.types.find((t) => t.startsWith('image/'));
                    if (img) {
                        await addImage(await ci.getType(img));
                        return toast('Image sent');
                    }
                    if (ci.types.includes('text/plain')) {
                        await addText(await (await ci.getType('text/plain')).text());
                        return toast('Sent to your devices');
                    }
                }
                return toast('The clipboard is empty');
            }
            const text = await navigator.clipboard.readText();
            if (!text) return toast('The clipboard is empty');
            await addText(text);
            toast('Sent to your devices');
        } catch (e) {
            toast(e.name === 'NotAllowedError' ? 'Clipboard access was blocked' : e.message);
        }
    });

    $('image-input').addEventListener('change', async (ev) => {
        const file = ev.target.files[0];
        ev.target.value = '';
        if (!file) return;
        try {
            await addImage(file);
            toast('Image sent');
        } catch (e) {
            toast(e.message);
        }
    });

    $('search').addEventListener('input', render);

    const onListClick = async (ev) => {
        const btn = ev.target.closest('[data-act]');
        const li = ev.target.closest('.clip');
        if (!btn || !li) return;
        const item = state.items.get(li.dataset.id);
        if (!item) return;
        try {
            switch (btn.dataset.act) {
            case 'copy':
                await copyItem(item);
                bump(item).catch(() => {});
                break;
            case 'open':
                await openViewer(item);
                break;
            case 'pin': {
                const { item: rec } = await api('PATCH', `/api/items/${item.id}`, { pinned: !item.pinned });
                insert(rec);
                render();
                break;
            }
            case 'delete':
                await api('DELETE', `/api/items/${item.id}`);
                removeLocal(item.id);
                render();
                break;
            }
        } catch (e) {
            if (!(e instanceof Unauthorized)) toast(e.name === 'NotAllowedError' ? 'Clipboard access was blocked' : e.message);
        }
    };
    $('pinned').addEventListener('click', onListClick);
    $('history').addEventListener('click', onListClick);

    new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMore();
    }).observe($('sentinel'));

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible' || !state.creds) return;
        if (!state.ws) connect();
        else refresh().catch(() => {});
        drainShareInbox();
    });
    setInterval(() => { if (state.creds && document.visibilityState === 'visible') render(); }, 60_000);

    // Settings dialog
    $('open-settings').addEventListener('click', async () => {
        $('device-name').value = state.creds.deviceName ?? '';
        $('auto-apply').checked = localStorage.getItem(AUTO_KEY) === '1';
        await renderDevices();
        $('settings').showModal();
    });
    $('auto-apply').addEventListener('change', (ev) => localStorage.setItem(AUTO_KEY, ev.target.checked ? '1' : '0'));
    $('rename-btn').addEventListener('click', async () => {
        const name = $('device-name').value.trim();
        if (!name) return;
        try {
            await api('PATCH', '/api/devices/me', { name });
            state.creds.deviceName = name;
            saveCreds(state.creds);
            toast('Renamed');
            await renderDevices();
        } catch (e) {
            toast(e.message);
        }
    });
    $('copy-setup').addEventListener('click', async () => {
        const make = async () => {
            const { invite } = await api('POST', '/api/invites');
            return c.makeSetupCode({ serverUrl: state.creds.serverUrl, invite, key: state.creds.key });
        };
        try {
            // The promise keeps the tap's permission alive on Safari while the server answers.
            await navigator.clipboard.write([new ClipboardItem({
                'text/plain': make().then((code) => new Blob([code], { type: 'text/plain' })) })]);
            toast('Setup code copied. Use it within 10 minutes');
        } catch (e) {
            toast(e.name === 'NotAllowedError' ? 'Clipboard access was blocked' : e.message);
        }
    });
    $('change-key').addEventListener('click', changeKeyClicked);
    $('disconnect').addEventListener('click', async () => {
        const only = await api('GET', '/api/devices').then((r) => r.devices.length === 1).catch(() => false);
        if (!confirm(only
            ? 'This is your only device, with the only copy of the encryption key. Once disconnected, the history can never be read again. Disconnect?'
            : 'Disconnect this phone? It is removed from your devices and forgets the encryption key.')) return;
        await api('DELETE', `/api/devices/${state.creds.deviceId}`).catch(() => {});
        $('settings').close();
        signOut('');
    });

    $('viewer-copy').addEventListener('click', () => viewerItem && copyItem(viewerItem).catch((e) => toast(e.message)));
    $('viewer').addEventListener('close', () => {
        const img = $('viewer-img');
        if (img.src) URL.revokeObjectURL(img.src);
        img.removeAttribute('src');
    });
}

async function changeKeyClicked() {
    if (!confirm('Change the encryption key? Your history is re-encrypted with a new key and every other device is signed out, ' +
        'including ones you still use. Each rejoins with a new setup code.')) return;
    const btn = $('change-key');
    const label = btn.textContent;
    btn.disabled = true;
    state.rekeying = true;
    let changed = false;
    try {
        if (state.creds.pending && await checkToken(state.creds.pending.token)) {
            changed = true; // the last attempt had gone through after all
        } else {
            const pending = { key: c.generateKey(), token: c.generateToken() };
            const path = (id) => `/api/rekey/${encodeURIComponent(id)}`;
            await changeKey({
                remote: {
                    start: () => api('POST', '/api/rekey'),
                    item: (id) => api('GET', `/api/items/${id}`),
                    blob: (id) => api('GET', `/api/items/${id}/blob`, undefined, { raw: true }),
                    stage: (id, body) => api('PUT', path(id), body),
                    commit: (token) => api('POST', path('commit'), { token }),
                    check: checkToken,
                },
                crypto: c,
                oldKey: state.creds.key,
                newKey: pending.key,
                newToken: pending.token,
                prepare: () => saveCreds(state.creds = { ...state.creds, pending }),
                onProgress: (done, total) => { btn.textContent = `Re-encrypting ${done} of ${total}`; },
            });
            changed = true;
        }
        promotePending();
        toast('Key changed. Rejoin your other devices');
    } catch (e) {
        toast(e.message);
    } finally {
        state.rekeying = false;
        btn.disabled = false;
        btn.textContent = label;
    }
    // Our old connection was closed by the change, or its closing was ignored while we worked.
    if (changed) {
        try { state.ws?.close(); } catch { /* closed */ }
        state.ws = null;
        await renderDevices();
    }
    connect();
}

let viewerItem = null;
async function openViewer(item) {
    viewerItem = item;
    const blob = await imageBlob(item);
    const url = URL.createObjectURL(blob);
    $('viewer-img').src = url;
    $('viewer-save').href = url;
    $('viewer-save').download = `clipcloud-${item.id.slice(0, 8)}.${(item.image.mime.split('/')[1] || 'png').replace('jpeg', 'jpg')}`;
    $('viewer').showModal();
}

async function renderDevices() {
    const list = $('devices');
    try {
        const { devices } = await api('GET', '/api/devices');
        state.devices = new Map(devices.map((d) => [d.id, d.name]));
        list.replaceChildren(...devices.map((d) => {
            const info = el('div', {}, el('strong', { textContent: d.name }),
                el('span', { className: 'meta', textContent: `${d.platform || 'device'} · seen ${relTime(d.lastSeen)}${d.id === state.creds.deviceId ? ' · this phone' : ''}` }));
            const li = el('li', {}, info);
            if (d.id !== state.creds.deviceId) {
                const rm = el('button', { type: 'button', className: 'link', textContent: 'Remove' });
                rm.addEventListener('click', async () => {
                    if (!confirm(`Remove “${d.name}”? It is signed out at once and needs a new setup code to come back. If it was lost or stolen, change the encryption key afterwards.`)) return;
                    try {
                        await api('DELETE', `/api/devices/${d.id}`);
                        await renderDevices();
                    } catch (e) {
                        toast(e.message);
                    }
                });
                li.append(rm);
            }
            return li;
        }));
    } catch (e) {
        list.replaceChildren(el('li', { textContent: `Could not load devices: ${e.message}` }));
    }
}

// ------------------------------------------------------------------ boot ---

function boot() {
    wire();
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('sw', e));

    // A phone link carries the setup code in the #fragment, which browsers never
    // send to the server. Take it and wipe it from the address bar.
    const m = /#setup=(cc\d+\.[A-Za-z0-9_-]+)/.exec(location.hash);
    if (m) history.replaceState(null, '', location.pathname + location.search);

    state.creds = loadCreds();
    if (state.creds) return showMain();
    showSetup();
    if (m) $('setup-code').value = m[1];
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
