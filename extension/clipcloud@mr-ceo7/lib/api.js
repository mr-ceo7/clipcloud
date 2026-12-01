// HTTP + WebSocket client for the ClipCloud server, built on libsoup 3.
// Used by the shell extension, the preferences window and the gjs tests,
// so it must not import anything from GNOME Shell.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async', 'send_and_read_finish');
Gio._promisify(Soup.Session.prototype, 'websocket_connect_async', 'websocket_connect_finish');

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class ApiError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export function normalizeServerUrl(url) {
    let u = String(url ?? '').trim().replace(/\/+$/, '');
    if (!u) throw new Error('server address is empty');
    if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
    const parsed = GLib.Uri.parse(u, GLib.UriFlags.NONE);
    if (!parsed.get_host()) throw new Error('server address is not a valid URL');
    return u;
}

export class Api {
    constructor({ serverUrl, token = null, clientId = null }) {
        this.serverUrl = normalizeServerUrl(serverUrl);
        this.token = token;
        this.clientId = clientId;
        this._session = new Soup.Session({ timeout: 60, user_agent: 'ClipCloud-GNOME/1' });
        this._cancellable = new Gio.Cancellable();
    }

    destroy() {
        this._cancellable.cancel();
        this._session.abort();
    }

    async _send(method, path, { body, raw = false } = {}) {
        const msg = Soup.Message.new(method, this.serverUrl + path);
        if (!msg) throw new Error(`bad request URL ${this.serverUrl + path}`);
        const headers = msg.get_request_headers();
        if (this.token) headers.append('Authorization', `Bearer ${this.token}`);
        if (this.clientId) headers.append('X-Client-Id', this.clientId);
        if (body !== undefined)
            msg.set_request_body_from_bytes('application/json', new GLib.Bytes(encoder.encode(JSON.stringify(body))));

        let bytes;
        try {
            bytes = await this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable);
        } catch (e) {
            throw new ApiError(0, `cannot reach server: ${e.message}`);
        }
        const status = msg.get_status();
        const data = bytes.toArray();
        if (status >= 200 && status < 300) {
            if (raw) return data;
            return data.length ? JSON.parse(decoder.decode(data)) : null;
        }
        let message = `HTTP ${status}`;
        try { message = JSON.parse(decoder.decode(data)).error ?? message; } catch { /* not json */ }
        throw new ApiError(status, message);
    }

    /** Join with an invite, or set up the first device with the pairing secret. */
    pair({ secret, invite, name, platform = 'gnome' }) {
        return this._send('POST', '/api/pair', { body: { secret, invite, name, platform } });
    }

    me() { return this._send('GET', '/api/me'); }
    createInvite() { return this._send('POST', '/api/invites'); }
    devices() { return this._send('GET', '/api/devices'); }
    renameMe(name) { return this._send('PATCH', '/api/devices/me', { body: { name } }); }
    revokeDevice(id) { return this._send('DELETE', `/api/devices/${encodeURIComponent(id)}`); }
    listItems(limit = 100) { return this._send('GET', `/api/items?limit=${limit}`); }
    createItem(payload) { return this._send('POST', '/api/items', { body: payload }); }
    bumpItem(id) { return this._send('POST', `/api/items/${encodeURIComponent(id)}/bump`); }
    pinItem(id, pinned) { return this._send('PATCH', `/api/items/${encodeURIComponent(id)}`, { body: { pinned } }); }
    deleteItem(id) { return this._send('DELETE', `/api/items/${encodeURIComponent(id)}`); }
    clearItems() { return this._send('DELETE', '/api/items'); }
    item(id) { return this._send('GET', `/api/items/${encodeURIComponent(id)}`); }
    itemBlob(id) { return this._send('GET', `/api/items/${encodeURIComponent(id)}/blob`, { raw: true }); }

    /** Is this token accepted? Throws when the server cannot be asked. */
    async checkToken(token) {
        const api = new Api({ serverUrl: this.serverUrl, token });
        try {
            await api.me();
            return true;
        } catch (e) {
            if (e.status === 401) return false;
            throw e;
        } finally {
            api.destroy();
        }
    }

    /** What lib/rekey.js needs. */
    rekeyRemote() {
        const path = (id) => `/api/rekey/${encodeURIComponent(id)}`;
        return {
            start: () => this._send('POST', '/api/rekey'),
            item: (id) => this.item(id),
            blob: (id) => this.itemBlob(id),
            stage: (id, body) => this._send('PUT', path(id), { body }),
            commit: (token) => this._send('POST', path('commit'), { body: { token } }),
            check: (token) => this.checkToken(token),
        };
    }

    /**
     * Open the realtime channel. Resolves once the server accepted our token.
     * handlers: { onEvent(event), onClose(code, reason) }
     */
    async connect({ onEvent, onClose }) {
        const wsUrl = this.serverUrl.replace(/^http/i, 'ws') + '/ws';
        const msg = Soup.Message.new('GET', wsUrl);
        const conn = await this._session.websocket_connect_async(msg, null, [], GLib.PRIORITY_DEFAULT, this._cancellable);
        conn.set_keepalive_interval(25);
        conn.set_max_incoming_payload_size(1024 * 1024);

        return new Promise((resolve, reject) => {
            let ready = false;
            conn.connect('message', (_c, type, bytes) => {
                if (type !== Soup.WebsocketDataType.TEXT) return;
                let event;
                try { event = JSON.parse(decoder.decode(bytes.toArray())); } catch { return; }
                if (event.type === 'ready' && !ready) {
                    ready = true;
                    resolve(conn);
                } else if (ready) {
                    onEvent(event);
                }
            });
            conn.connect('closed', () => {
                const code = conn.get_close_code();
                const reason = conn.get_close_data() ?? '';
                if (!ready) reject(new ApiError(code === 4001 ? 401 : 0, `realtime channel closed (${code} ${reason})`));
                else onClose?.(code, reason);
            });
            conn.send_text(JSON.stringify({ type: 'auth', token: this.token, clientId: this.clientId }));
        });
    }
}
