// ClipStore: the synced, decrypted clipboard history for one device.
//
// Every change (create, bump, pin, delete, clear) goes through a persisted
// operation queue that is flushed to the server in order, so copies made while
// offline are uploaded on reconnect. Only ciphertext is written to disk: the
// history cache holds the server's encrypted records and the queue holds
// already-sealed payloads. No GNOME Shell imports, so it runs under plain gjs.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { Api, ApiError } from './api.js';
import { fromBase64, open, openJson, seal, sealJson, toBase64 } from './crypto.js';
import { openBytes, sealBase64 } from './heavy.js';
import { cacheDir, readCache, writeCache } from './credentials.js';

const BACKOFF = [1, 2, 5, 10, 30, 60];
const MAX_TEXT_BYTES = 1_048_576;
export const MAX_IMAGE_BYTES = 10_485_760;
const encoder = new TextEncoder();

const sha256 = (bytes) => GLib.compute_checksum_for_data(GLib.ChecksumType.SHA256, bytes);
const randomId = () => GLib.uuid_string_random();

export class ClipStore {
    /**
     * @param {object} o
     * @param {object} o.creds  from loadCredentials()
     * @param {Uint8Array} [o.oldKey]  key before a key change; queued copies sealed with it are re-sealed
     * @param {number} [o.fetchLimit]  history entries fetched from the server
     * @param {Function} [o.onChange]  history changed
     * @param {Function} [o.onStatus]  (status, detail) status: connecting|live|offline|unauthorized
     * @param {Function} [o.onIncoming] (item) a new item arrived from another device
     */
    constructor({ creds, oldKey = null, fetchLimit = 200, cacheDir: dir = cacheDir(), onChange, onStatus, onIncoming }) {
        this._cacheDir = dir;
        this.creds = creds;
        this._oldKey = oldKey;
        this.deviceId = creds.deviceId;
        this.fetchLimit = fetchLimit;
        this._onChange = onChange ?? (() => {});
        this._onStatus = onStatus ?? (() => {});
        this._onIncoming = onIncoming ?? (() => {});
        this.api = new Api({ serverUrl: creds.serverUrl, token: creds.token, clientId: `gnome-${randomId()}` });

        this.items = new Map();       // id -> item (see _decode)
        this.devices = new Map();     // id -> name
        this.status = 'connecting';
        this.undecryptable = 0;
        this._queue = [];             // pending server operations
        this._idMap = new Map();      // local tmp id -> server id
        this._imageCache = new Map(); // id -> Uint8Array (small LRU)
        this._conn = null;
        this._attempt = 0;
        this._timers = new Set();
        this._stopped = false;
        this._flushing = false;
        this._changes = 0;            // counts everything that a download in progress may have missed
        this._refetch = false;
    }

    // ---- lifecycle ----------------------------------------------------------

    start() {
        this._loadCache();
        this._netMonitor = Gio.NetworkMonitor.get_default();
        this._netId = this._netMonitor.connect('network-changed', (_m, available) => {
            if (available && this.status === 'offline') this._reconnectSoon(0);
        });
        this._connect();
    }

    stop() {
        this._stopped = true;
        for (const id of this._timers) GLib.source_remove(id);
        this._timers.clear();
        if (this._netId) this._netMonitor.disconnect(this._netId);
        this._netId = 0;
        try { this._conn?.close(1000, 'bye'); } catch { /* already closed */ }
        this._conn = null;
        this.api.destroy();
    }

    _setStatus(status, detail = '') {
        if (this.status === status && !detail) return;
        this.status = status;
        this._onStatus(status, detail);
    }

    _later(seconds, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, seconds * 1000), () => {
            this._timers.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._timers.add(id);
    }

    _reconnectSoon(delay) {
        if (this._stopped || this._reconnectPending) return;
        this._reconnectPending = true;
        this._later(delay ?? BACKOFF[Math.min(this._attempt, BACKOFF.length - 1)], () => {
            this._reconnectPending = false;
            this._connect();
        });
        this._attempt++;
    }

    async _connect() {
        if (this._stopped) return;
        this._setStatus('connecting');
        try {
            this._conn = await this.api.connect({
                onEvent: (e) => this._onEvent(e),
                onClose: (code) => {
                    this._conn = null;
                    if (this._stopped) return;
                    if (code === 4001) return this._setStatus('unauthorized', 'this device was removed');
                    this._setStatus('offline');
                    this._reconnectSoon();
                },
            });
            this._attempt = 0;
            await this._flush();
            await this._refresh();
            this._setStatus('live');
        } catch (e) {
            if (this._stopped) return;
            const conn = this._conn;
            this._conn = null;
            try { conn?.close(1000, 'retry'); } catch { /* closed */ }
            if (e instanceof ApiError && e.status === 401)
                return this._setStatus('unauthorized', 'device token rejected');
            this._setStatus('offline', e.message);
            this._reconnectSoon();
        }
    }

    // ---- server -> local ----------------------------------------------------

    _decode(record, previous) {
        if (previous && previous.raw.enc === record.enc)
            return { ...previous, pinned: record.pinned, createdAt: record.createdAt, raw: record };
        const data = openJson(this.creds.key, record.enc);
        const item = {
            id: record.id,
            deviceId: record.deviceId,
            kind: record.kind,
            pinned: record.pinned,
            createdAt: record.createdAt,
            pending: false,
            raw: record,
            text: null,
            image: null,
        };
        if (record.kind === 'text') {
            item.text = String(data.text ?? '');
        } else {
            item.image = { mime: data.mime, width: data.w, height: data.h, sha: data.sha,
                thumb: data.thumb ? fromBase64(data.thumb) : null };
        }
        return item;
    }

    _insertRecord(record) {
        try {
            const item = this._decode(record, this.items.get(record.id));
            this.items.set(item.id, item);
            return item;
        } catch (e) {
            this.undecryptable++;
            console.warn(`ClipCloud: skipping item ${record.id}: ${e.message}`);
            return null;
        }
    }

    async _refresh() {
        // A copy that arrives while the list is downloading is not in that list: ask again.
        let items, devices, seen;
        for (let i = 0; i < 5; i++) {
            seen = this._changes;
            [{ items }, { devices }] = await Promise.all([this.api.listItems(this.fetchLimit), this.api.devices()]);
            if (this._stopped) return;
            if (this._changes === seen) break;
        }
        this._refetch = this._changes !== seen || this._queue.length > 0; // see _flush
        this.devices = new Map(devices.map((d) => [d.id, d.name]));
        const pendingLocal = [...this.items.values()].filter((i) => i.pending);
        const old = this.items;
        this.items = new Map();
        this.undecryptable = 0;
        for (const r of items) {
            const prev = old.get(r.id);
            if (prev) this.items.set(r.id, prev);
            this._insertRecord(r);
        }
        for (const i of pendingLocal) this.items.set(i.id, i);
        this._saveCache();
        this._onChange();
    }

    _onEvent(e) {
        if (e.type !== 'devices') this._changes++;
        switch (e.type) {
        case 'item': {
            const item = this._insertRecord(e.item);
            if (!item) return;
            if (!this.devices.has(item.deviceId)) this._onEvent({ type: 'devices' });
            this._changed();
            this._onIncoming(item);
            break;
        }
        case 'bump':
        case 'pin': {
            const item = this.items.get(e.id);
            if (!item) return;
            if (e.type === 'bump') item.createdAt = item.raw.createdAt = e.createdAt;
            else item.pinned = item.raw.pinned = e.pinned;
            this._changed();
            // Re-copying an existing item elsewhere is a fresh copy too.
            if (e.type === 'bump') this._onIncoming(item);
            break;
        }
        case 'delete':
            if (this.items.delete(e.id)) this._changed();
            break;
        case 'clear':
            for (const [id, i] of this.items) if (!i.pinned && !i.pending) this.items.delete(id);
            this._changed();
            break;
        case 'devices':
            this.api.devices().then(({ devices }) => {
                this.devices = new Map(devices.map((d) => [d.id, d.name]));
                this._onChange();
            }).catch(() => {});
            break;
        }
    }

    _changed() {
        this._saveCache();
        this._onChange();
    }

    // ---- local -> server ----------------------------------------------------

    _enqueue(op) {
        this._changes++;
        this._queue.push(op);
        this._saveQueue();
        this._flush();
    }

    _resolveId(id) {
        return this._idMap.get(id) ?? id;
    }

    async _flush() {
        if (this._flushing || this._stopped) return;
        this._flushing = true;
        try {
            while (this._queue.length) {
                const op = this._queue[0];
                const id = op.id ? this._resolveId(op.id) : null;
                if (id?.startsWith('local-')) { // its create was dropped
                    this._queue.shift();
                    continue;
                }
                try {
                    await this._send(op, id);
                } catch (e) {
                    if (!(e instanceof ApiError) || e.status === 0) { // offline: retry later
                        if (this._conn) this._later(10, () => this._flush());
                        break;
                    }
                    if (e.status === 401) {
                        this._setStatus('unauthorized', 'device token rejected');
                        break;
                    }
                    console.warn(`ClipCloud: dropping ${op.op}: ${e.message}`);
                    if (op.op === 'create') {
                        this.items.delete(op.tmpId);
                        this._onChange();
                    }
                }
                this._changes++;
                this._queue.shift();
                this._saveQueue();
            }
        } finally {
            this._flushing = false;
        }
        // The last download may predate what was just sent.
        if (this._refetch && !this._queue.length && this._conn && this.status === 'live') {
            this._refetch = false;
            this._refresh().catch(() => {}); // a lost connection refreshes when it is back
        }
    }

    async _send(op, id) {
        switch (op.op) {
        case 'create': {
            const { item: record } = await this.api.createItem(op.payload);
            this._idMap.set(op.tmpId, record.id);
            const local = this.items.get(op.tmpId);
            this.items.delete(op.tmpId);
            // If the user removed the local item meanwhile, a queued delete follows.
            if (local) {
                this.items.set(record.id, { ...local, id: record.id, deviceId: record.deviceId,
                    createdAt: record.createdAt, pending: false, raw: record });
            }
            const img = this._imageCache.get(op.tmpId);
            if (img) this._imageCache.set(record.id, img);
            // Pin requested while the item was still local.
            if (local?.pinned) await this.api.pinItem(record.id, true);
            this._changed();
            break;
        }
        case 'bump': await this.api.bumpItem(id); break;
        case 'pin': await this.api.pinItem(id, op.pinned); break;
        case 'delete':
            try { await this.api.deleteItem(id); } catch (e) { if (e.status !== 404) throw e; }
            break;
        case 'clear': await this.api.clearItems(); break;
        }
    }

    _showLocal(kind, fields) {
        const tmpId = `local-${randomId()}`;
        const item = { id: tmpId, deviceId: this.deviceId, kind, pinned: false, createdAt: Date.now(),
            pending: true, raw: null, text: null, image: null, ...fields };
        this.items.set(tmpId, item);
        this._onChange();
        return item;
    }

    /** Record a copied text. Returns the item (existing one if it was a duplicate). */
    addText(text) {
        if (!text || !text.trim()) return null;
        if (encoder.encode(text).length > MAX_TEXT_BYTES) {
            console.warn('ClipCloud: text larger than 1 MiB, not synced');
            return null;
        }
        const existing = this.list().find((i) => i.kind === 'text' && i.text === text);
        if (existing) return this.bump(existing.id);
        const item = this._showLocal('text', { text });
        this._enqueue({ op: 'create', tmpId: item.id, payload: { kind: 'text', enc: sealJson(this.creds.key, { text }) } });
        return item;
    }

    /**
     * Record a copied image. It shows up at once and is queued when it has been sealed.
     * @param {object} o { bytes: Uint8Array, mime, width, height, thumb: Uint8Array (small PNG) }
     */
    async addImage({ bytes, mime, width, height, thumb }) {
        if (bytes.length > MAX_IMAGE_BYTES) {
            console.warn('ClipCloud: image larger than 10 MiB, not synced');
            return null;
        }
        const sha = sha256(bytes);
        const existing = this.list().find((i) => i.kind === 'image' && i.image.sha === sha);
        if (existing) return this.bump(existing.id);
        const meta = { mime, w: width, h: height, sha, thumb: thumb ? toBase64(thumb) : null };
        const item = this._showLocal('image', { image: { mime, width, height, sha, thumb } });
        this._rememberImage(item.id, bytes);
        const blob = await sealBase64(this.creds.key, bytes);
        if (this._stopped || !this.items.has(item.id)) return null; // deleted or disconnected meanwhile
        this._enqueue({ op: 'create', tmpId: item.id, payload: { kind: 'image', enc: sealJson(this.creds.key, meta), blob } });
        return item;
    }

    bump(id) {
        const item = this.items.get(id);
        if (!item) return null;
        if (this.list()[0]?.id !== id) {
            item.createdAt = Date.now();
            this._onChange();
            this._enqueue({ op: 'bump', id });
        }
        return item;
    }

    setPinned(id, pinned) {
        const item = this.items.get(id);
        if (!item || item.pinned === pinned) return;
        item.pinned = pinned;
        this._onChange();
        if (item.pending) return; // sent together with the create
        this._enqueue({ op: 'pin', id, pinned });
    }

    remove(id) {
        if (!this.items.delete(id)) return;
        this._changed();
        this._enqueue({ op: 'delete', id });
    }

    /** Remove every unpinned item on every device. */
    clear() {
        for (const [id, i] of this.items) if (!i.pinned) this.items.delete(id);
        this._changed();
        this._enqueue({ op: 'clear' });
    }

    /** Newest first. */
    list() {
        return [...this.items.values()].sort((a, b) => b.createdAt - a.createdAt);
    }

    deviceName(deviceId) {
        if (deviceId === this.deviceId) return 'this machine';
        return this.devices.get(deviceId) ?? 'removed device';
    }

    _rememberImage(id, bytes) {
        this._imageCache.delete(id);
        this._imageCache.set(id, bytes);
        while (this._imageCache.size > 6) this._imageCache.delete(this._imageCache.keys().next().value);
    }

    /** Full image bytes, downloaded and decrypted on demand. */
    async imageBytes(id) {
        const cached = this._imageCache.get(id);
        if (cached) return cached;
        const sealed = await this.api.itemBlob(this._resolveId(id));
        const bytes = await openBytes(this.creds.key, sealed);
        this._rememberImage(id, bytes);
        return bytes;
    }

    // ---- persistence (ciphertext only) --------------------------------------

    _saveCache() {
        if (this._cacheTimer) return;
        this._cacheTimer = true;
        this._later(1, () => {
            this._cacheTimer = false;
            const records = [...this.items.values()].filter((i) => i.raw).map((i) => i.raw);
            try {
                writeCache('history.json', JSON.stringify({ serverUrl: this.creds.serverUrl, records }), this._cacheDir);
            } catch (e) {
                console.warn(`ClipCloud: cannot write cache: ${e.message}`);
            }
        });
    }

    _saveQueue() {
        try {
            writeCache('queue.json', JSON.stringify({ serverUrl: this.creds.serverUrl, queue: this._queue }), this._cacheDir);
        } catch (e) {
            console.warn(`ClipCloud: cannot write queue: ${e.message}`);
        }
    }

    /** Queued copies made around a key change: re-seal what we can, drop what nobody could read. */
    _readable(queue) {
        const dropped = new Set();
        return queue.filter((op) => {
            if (op.op !== 'create') return !dropped.has(op.id);
            const { payload } = op;
            const enc = fromBase64(payload.enc);
            try {
                open(this.creds.key, enc);
                return true;
            } catch { /* not the current key */ }
            try {
                if (!this._oldKey) throw new Error('its key is gone');
                const reseal = (bytes) => toBase64(seal(this.creds.key, open(this._oldKey, bytes)));
                payload.enc = reseal(enc);
                if (payload.blob) payload.blob = reseal(fromBase64(payload.blob));
                return true;
            } catch (e) {
                console.warn(`ClipCloud: dropping an unsent copy made before the key change: ${e.message}`);
                dropped.add(op.tmpId);
                return false;
            }
        });
    }

    _loadCache() {
        try {
            const hist = JSON.parse(readCache('history.json', this._cacheDir) ?? 'null');
            if (hist?.serverUrl === this.creds.serverUrl)
                for (const r of hist.records) this._insertRecord(r);
            const q = JSON.parse(readCache('queue.json', this._cacheDir) ?? 'null');
            if (q?.serverUrl === this.creds.serverUrl && Array.isArray(q.queue)) {
                this._queue = this._readable(q.queue);
                // Show queued creates in the history right away.
                for (const op of this._queue) {
                    if (op.op !== 'create') continue;
                    const data = openJson(this.creds.key, op.payload.enc);
                    this.items.set(op.tmpId, {
                        id: op.tmpId, deviceId: this.deviceId, kind: op.payload.kind, pinned: false,
                        createdAt: Date.now(), pending: true, raw: null,
                        text: op.payload.kind === 'text' ? data.text : null,
                        image: op.payload.kind === 'image'
                            ? { mime: data.mime, width: data.w, height: data.h, sha: data.sha,
                                thumb: data.thumb ? fromBase64(data.thumb) : null }
                            : null,
                    });
                }
            }
        } catch (e) {
            console.warn(`ClipCloud: ignoring damaged cache: ${e.message}`);
        }
        if (this.items.size) this._onChange();
    }
}
