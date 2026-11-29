// SQLite storage. The server only ever stores ciphertext produced by clients:
// `enc` (base64) holds an encrypted text item or encrypted image metadata,
// `blob` holds the encrypted full image bytes.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const ITEM_COLUMNS = 'id, device_id, kind, enc, size, pinned, created_at, blob IS NOT NULL AS has_blob';

export function openDb(dataDir) {
    let file = ':memory:';
    if (dataDir !== ':memory:') {
        mkdirSync(dataDir, { recursive: true });
        file = join(dataDir, 'clipcloud.db');
    }
    const db = new DatabaseSync(file);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS devices (
            id          TEXT PRIMARY KEY,
            name        TEXT NOT NULL,
            platform    TEXT NOT NULL DEFAULT '',
            token_hash  TEXT NOT NULL UNIQUE,
            created_at  INTEGER NOT NULL,
            last_seen   INTEGER NOT NULL,
            revoked     INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS items (
            id          TEXT PRIMARY KEY,
            device_id   TEXT NOT NULL,
            kind        TEXT NOT NULL CHECK (kind IN ('text', 'image')),
            enc         TEXT NOT NULL,
            blob        BLOB,
            size        INTEGER NOT NULL,
            pinned      INTEGER NOT NULL DEFAULT 0,
            created_at  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS items_created ON items (created_at DESC);
    `);

    const stmt = {
        insertDevice: db.prepare(`INSERT INTO devices (id, name, platform, token_hash, created_at, last_seen)
                                  VALUES (?, ?, ?, ?, ?, ?)`),
        deviceByToken: db.prepare('SELECT * FROM devices WHERE token_hash = ? AND revoked = 0'),
        touchDevice: db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?'),
        renameDevice: db.prepare('UPDATE devices SET name = ? WHERE id = ?'),
        revokeDevice: db.prepare('UPDATE devices SET revoked = 1 WHERE id = ? AND revoked = 0'),
        listDevices: db.prepare(`SELECT id, name, platform, created_at, last_seen FROM devices
                                 WHERE revoked = 0 ORDER BY created_at`),
        insertItem: db.prepare(`INSERT INTO items (id, device_id, kind, enc, blob, size, pinned, created_at)
                                VALUES (?, ?, ?, ?, ?, ?, 0, ?)`),
        itemById: db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE id = ?`),
        blobById: db.prepare('SELECT blob FROM items WHERE id = ?'),
        firstPage: db.prepare(`SELECT ${ITEM_COLUMNS} FROM items
                               WHERE pinned = 1 OR id IN (SELECT id FROM items ORDER BY created_at DESC LIMIT ?)
                               ORDER BY created_at DESC`),
        pageBefore: db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE created_at < ?
                                ORDER BY created_at DESC LIMIT ?`),
        bumpItem: db.prepare('UPDATE items SET created_at = ? WHERE id = ?'),
        pinItem: db.prepare('UPDATE items SET pinned = ? WHERE id = ?'),
        deleteItem: db.prepare('DELETE FROM items WHERE id = ?'),
        clearUnpinned: db.prepare('DELETE FROM items WHERE pinned = 0'),
        expired: db.prepare('SELECT id FROM items WHERE pinned = 0 AND created_at < ?'),
        overflow: db.prepare(`SELECT id FROM items WHERE pinned = 0
                              ORDER BY created_at DESC LIMIT -1 OFFSET ?`),
    };

    const toItem = (row) => row && ({
        id: row.id,
        deviceId: row.device_id,
        kind: row.kind,
        enc: row.enc,
        size: row.size,
        pinned: row.pinned === 1,
        hasBlob: row.has_blob === 1,
        createdAt: row.created_at,
    });
    const toDevice = (row) => row && ({
        id: row.id,
        name: row.name,
        platform: row.platform,
        createdAt: row.created_at,
        lastSeen: row.last_seen,
    });

    return {
        close: () => db.close(),

        addDevice({ id, name, platform, tokenHash, now }) {
            stmt.insertDevice.run(id, name, platform, tokenHash, now, now);
            return toDevice({ id, name, platform, created_at: now, last_seen: now });
        },
        deviceByTokenHash: (hash) => toDevice(stmt.deviceByToken.get(hash)),
        touchDevice: (id, now) => stmt.touchDevice.run(now, id),
        renameDevice: (id, name) => stmt.renameDevice.run(name, id).changes > 0,
        revokeDevice: (id) => stmt.revokeDevice.run(id).changes > 0,
        listDevices: () => stmt.listDevices.all().map(toDevice),

        addItem({ id, deviceId, kind, enc, blob, size, now }) {
            stmt.insertItem.run(id, deviceId, kind, enc, blob ?? null, size, now);
            return toItem(stmt.itemById.get(id));
        },
        getItem: (id) => toItem(stmt.itemById.get(id)),
        getBlob: (id) => stmt.blobById.get(id)?.blob ?? null,
        listItems({ limit, before }) {
            const rows = before ? stmt.pageBefore.all(before, limit) : stmt.firstPage.all(limit);
            return rows.map(toItem);
        },
        bumpItem: (id, now) => stmt.bumpItem.run(now, id).changes > 0,
        pinItem: (id, pinned) => stmt.pinItem.run(pinned ? 1 : 0, id).changes > 0,
        deleteItem: (id) => stmt.deleteItem.run(id).changes > 0,
        clearUnpinned: () => stmt.clearUnpinned.run().changes,

        // Retention: drop unpinned items older than maxDays, then keep only the
        // newest maxItems unpinned ones. Returns the ids removed.
        prune({ maxItems, maxDays, now }) {
            const ids = new Set();
            if (maxDays > 0)
                for (const r of stmt.expired.all(now - maxDays * 86_400_000)) ids.add(r.id);
            if (maxItems > 0)
                for (const r of stmt.overflow.all(maxItems)) ids.add(r.id);
            for (const id of ids) stmt.deleteItem.run(id);
            return [...ids];
        },
    };
}
