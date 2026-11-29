import express from 'express';
import { WebSocketServer } from 'ws';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb } from './db.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function secretMatches(given, expected) {
    const a = Buffer.from(sha256(String(given ?? '')));
    const b = Buffer.from(sha256(expected));
    return timingSafeEqual(a, b);
}

function decodedLength(b64) {
    const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    return (b64.length / 4) * 3 - pad;
}

function checkBase64(value, field, maxBytes) {
    if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 || !BASE64_RE.test(value))
        throw new HttpError(400, `${field} must be non-empty base64`);
    if (decodedLength(value) > maxBytes)
        throw new HttpError(413, `${field} is larger than ${maxBytes} bytes`);
}

function cleanName(name) {
    const n = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
    if (!n) throw new HttpError(400, 'name is required');
    return n;
}

/**
 * Build the ClipCloud server. Returns { app, attach(httpServer), db, close() }.
 * attach() wires the WebSocket endpoint at /ws onto an http.Server.
 */
export function createClipCloud(config) {
    const {
        pairSecret,
        dataDir = ':memory:',
        maxItems = 500,
        maxDays = 30,
        maxTextBytes = 1_048_576,
        maxImageBytes = 10_485_760,
        trustProxy = false,
        now = () => Date.now(),
    } = config;
    if (!pairSecret || pairSecret.length < 16)
        throw new Error('PAIR_SECRET must be at least 16 characters');

    const db = openDb(dataDir);
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', trustProxy);

    // ---- realtime hub -------------------------------------------------------
    // clients: Set of { ws, deviceId, clientId }
    const clients = new Set();
    function broadcast(event, origin = {}) {
        const data = JSON.stringify(event);
        for (const c of clients) {
            if (origin.clientId && c.clientId === origin.clientId) continue;
            if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
        }
    }
    function dropDevice(deviceId) {
        for (const c of clients)
            if (c.deviceId === deviceId) c.ws.close(4001, 'device revoked');
    }

    // ---- middleware ---------------------------------------------------------
    app.use((req, res, next) => {
        res.set({
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'X-Frame-Options': 'DENY',
            'Content-Security-Policy':
                "default-src 'self'; img-src 'self' blob: data:; connect-src 'self'; " +
                "style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        });
        next();
    });

    const jsonLimit = Math.ceil(Math.max(maxTextBytes, maxImageBytes) * 1.4) + 65_536;
    app.use('/api', express.json({ limit: jsonLimit }));

    // Brute-force guard for pairing: 10 failed attempts per IP per 15 minutes.
    const pairFailures = new Map();
    function pairAllowed(ip) {
        const entry = pairFailures.get(ip);
        if (!entry) return true;
        if (now() - entry.since > 15 * 60_000) {
            pairFailures.delete(ip);
            return true;
        }
        return entry.count < 10;
    }
    function notePairFailure(ip) {
        const entry = pairFailures.get(ip) ?? { count: 0, since: now() };
        entry.count++;
        pairFailures.set(ip, entry);
    }

    function authenticate(token) {
        if (typeof token !== 'string' || token.length < 20) return null;
        const device = db.deviceByTokenHash(sha256(token));
        if (device && now() - device.lastSeen > 60_000) db.touchDevice(device.id, now());
        return device;
    }

    const requireDevice = (req, res, next) => {
        const m = /^Bearer (.+)$/.exec(req.get('authorization') ?? '');
        const device = m && authenticate(m[1]);
        if (!device) return next(new HttpError(401, 'invalid or revoked device token'));
        req.device = device;
        req.origin = { deviceId: device.id, clientId: req.get('x-client-id') || undefined };
        next();
    };

    const api = express.Router();

    api.get('/health', (req, res) => res.json({ ok: true }));

    api.post('/pair', (req, res) => {
        if (!pairAllowed(req.ip)) throw new HttpError(429, 'too many failed pairing attempts, try later');
        const { secret, name, platform } = req.body ?? {};
        if (!secretMatches(secret, pairSecret)) {
            notePairFailure(req.ip);
            throw new HttpError(403, 'wrong pairing secret');
        }
        const token = randomBytes(32).toString('base64url');
        const device = db.addDevice({
            id: randomUUID(),
            name: cleanName(name),
            platform: String(platform ?? '').slice(0, 32),
            tokenHash: sha256(token),
            now: now(),
        });
        broadcast({ type: 'devices' });
        res.status(201).json({ device, token });
    });

    api.use(requireDevice);

    api.get('/me', (req, res) => res.json({ device: req.device, limits: { maxItems, maxDays, maxTextBytes, maxImageBytes } }));

    api.get('/devices', (req, res) => res.json({ devices: db.listDevices() }));

    api.patch('/devices/me', (req, res) => {
        const name = cleanName(req.body?.name);
        db.renameDevice(req.device.id, name);
        broadcast({ type: 'devices' });
        res.json({ device: { ...req.device, name } });
    });

    api.delete('/devices/:id', (req, res) => {
        if (!db.revokeDevice(req.params.id)) throw new HttpError(404, 'no such device');
        dropDevice(req.params.id);
        broadcast({ type: 'devices' });
        res.status(204).end();
    });

    api.get('/items', (req, res) => {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
        const before = req.query.before ? parseInt(req.query.before, 10) : undefined;
        if (before !== undefined && !Number.isFinite(before)) throw new HttpError(400, 'bad before');
        res.json({ items: db.listItems({ limit, before }) });
    });

    api.post('/items', (req, res) => {
        const { kind, enc, blob } = req.body ?? {};
        if (kind !== 'text' && kind !== 'image') throw new HttpError(400, "kind must be 'text' or 'image'");
        // secretbox adds 40 bytes (24 nonce + 16 tag) + 1 version byte.
        const overhead = 41;
        if (kind === 'text') {
            checkBase64(enc, 'enc', maxTextBytes + overhead);
            if (blob !== undefined) throw new HttpError(400, 'text items have no blob');
        } else {
            checkBase64(enc, 'enc', 262_144);
            checkBase64(blob, 'blob', maxImageBytes + overhead);
        }
        const blobBuf = kind === 'image' ? Buffer.from(blob, 'base64') : null;
        const item = db.addItem({
            id: randomUUID(),
            deviceId: req.device.id,
            kind,
            enc,
            blob: blobBuf,
            size: blobBuf ? blobBuf.length : decodedLength(enc),
            now: now(),
        });
        broadcast({ type: 'item', item }, req.origin);
        for (const id of db.prune({ maxItems, maxDays, now: now() }))
            broadcast({ type: 'delete', id });
        res.status(201).json({ item });
    });

    api.post('/items/:id/bump', (req, res) => {
        const t = now();
        if (!db.bumpItem(req.params.id, t)) throw new HttpError(404, 'no such item');
        broadcast({ type: 'bump', id: req.params.id, createdAt: t }, req.origin);
        res.json({ item: db.getItem(req.params.id) });
    });

    api.patch('/items/:id', (req, res) => {
        if (typeof req.body?.pinned !== 'boolean') throw new HttpError(400, 'pinned must be boolean');
        if (!db.pinItem(req.params.id, req.body.pinned)) throw new HttpError(404, 'no such item');
        broadcast({ type: 'pin', id: req.params.id, pinned: req.body.pinned }, req.origin);
        res.json({ item: db.getItem(req.params.id) });
    });

    api.delete('/items/:id', (req, res) => {
        if (!db.deleteItem(req.params.id)) throw new HttpError(404, 'no such item');
        broadcast({ type: 'delete', id: req.params.id }, req.origin);
        res.status(204).end();
    });

    api.delete('/items', (req, res) => {
        const removed = db.clearUnpinned();
        broadcast({ type: 'clear' }, req.origin);
        res.json({ removed });
    });

    api.get('/items/:id/blob', (req, res) => {
        const blob = db.getBlob(req.params.id);
        if (!blob) throw new HttpError(404, 'no blob for this item');
        res.set('Content-Type', 'application/octet-stream');
        res.set('Cache-Control', 'private, max-age=31536000, immutable');
        res.send(Buffer.from(blob));
    });

    app.use('/api', api);
    app.use('/api', (req, res, next) => next(new HttpError(404, 'not found')));

    // ---- PWA static files ---------------------------------------------------
    app.use(express.static(PUBLIC_DIR, {
        setHeaders(res, path) {
            if (path.endsWith('sw.js') || path.endsWith('.html') || path.endsWith('.webmanifest'))
                res.set('Cache-Control', 'no-cache');
        },
    }));
    // Web Share Target posts land here; the service worker normally handles
    // them, this fallback just returns to the app.
    app.post('/share', (req, res) => res.redirect(303, '/'));

    app.use((err, req, res, next) => {
        const status = err.status ?? err.statusCode ?? 500;
        if (status >= 500) console.error(err);
        res.status(status).json({ error: status >= 500 ? 'internal error' : err.message });
    });

    // ---- WebSocket ----------------------------------------------------------
    const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    wss.on('connection', (ws) => {
        const client = { ws, deviceId: null, clientId: null, alive: true };
        const authTimer = setTimeout(() => ws.close(4000, 'auth timeout'), 10_000);
        ws.on('pong', () => { client.alive = true; });
        ws.on('message', (raw) => {
            let msg;
            try { msg = JSON.parse(raw.toString()); } catch { return ws.close(4002, 'bad message'); }
            if (msg.type === 'auth' && !client.deviceId) {
                const device = authenticate(msg.token);
                if (!device) return ws.close(4001, 'invalid token');
                clearTimeout(authTimer);
                client.deviceId = device.id;
                client.clientId = typeof msg.clientId === 'string' ? msg.clientId.slice(0, 64) : null;
                clients.add(client);
                ws.send(JSON.stringify({ type: 'ready', deviceId: device.id }));
            } else if (msg.type === 'ping') {
                ws.send(JSON.stringify({ type: 'pong' }));
            }
        });
        ws.on('close', () => {
            clearTimeout(authTimer);
            clients.delete(client);
        });
    });
    const heartbeat = setInterval(() => {
        for (const c of clients) {
            if (!c.alive) { c.ws.terminate(); continue; }
            c.alive = false;
            c.ws.ping();
        }
    }, 30_000);

    const pruneTimer = setInterval(() => {
        for (const id of db.prune({ maxItems, maxDays, now: now() }))
            broadcast({ type: 'delete', id });
    }, 3_600_000);

    return {
        app,
        db,
        attach(server) {
            server.on('upgrade', (req, socket, head) => {
                if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
                wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
            });
        },
        close() {
            clearInterval(heartbeat);
            clearInterval(pruneTimer);
            for (const c of clients) c.ws.terminate();
            wss.close();
            db.close();
        },
    };
}
