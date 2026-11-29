// Imports Clipboard Indicator's saved history into ClipCloud.
// Usage: gjs -m scripts/migrate-clipboard-indicator.js [--pinned-only] [--dry-run] [registry.txt]
// Uses this machine's ClipCloud credentials (~/.config/clipcloud/credentials.json).
// Items are encrypted here before upload. Oldest first, so the order is kept.
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import { programArgs, exit } from 'system';

const extDir = GLib.build_filenamev([GLib.path_get_dirname(GLib.path_get_dirname(
    GLib.filename_from_uri(import.meta.url)[0])), 'extension', 'clipcloud@mr-ceo7']);
const { Api } = await import(`file://${extDir}/lib/api.js`);
const { seal, sealJson, toBase64 } = await import(`file://${extDir}/lib/crypto.js`);
const { loadCredentials } = await import(`file://${extDir}/lib/credentials.js`);

const pinnedOnly = programArgs.includes('--pinned-only');
const dryRun = programArgs.includes('--dry-run');
const registryPath = programArgs.find((a) => !a.startsWith('--')) ??
    GLib.build_filenamev([GLib.get_user_cache_dir(), 'clipboard-indicator@tudmotu.com', 'registry.txt']);

const creds = loadCredentials();
if (!creds) {
    printerr('This machine is not connected to ClipCloud yet. Pair it first.');
    exit(1);
}

const registry = JSON.parse(new TextDecoder().decode(GLib.file_get_contents(registryPath)[1]));
const seen = new Set();
const todo = [];
for (const e of registry) {
    if (pinnedOnly && !e.favorite) continue;
    const isImage = String(e.mimetype).startsWith('image/');
    const dedupeKey = `${isImage ? 'img' : 'txt'}:${e.contents}`;
    if (!e.contents || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    todo.push({ ...e, isImage });
}

const imageCount = todo.filter((e) => e.isImage).length;
print(`${registry.length} items in Clipboard Indicator; importing ${todo.length} ` +
    `(${todo.length - imageCount} text, ${imageCount} images, ${todo.filter((e) => e.favorite).length} pinned) into ${creds.serverUrl}`);
if (dryRun) exit(0);

function imagePayload(path, mime) {
    const bytes = GLib.file_get_contents(path)[1];
    const full = GdkPixbuf.Pixbuf.new_from_file(path);
    const scale = Math.min(1, 160 / Math.max(full.width, full.height));
    const small = full.scale_simple(Math.max(1, Math.round(full.width * scale)), Math.max(1, Math.round(full.height * scale)),
        GdkPixbuf.InterpType.BILINEAR);
    const [, thumb] = small.save_to_bufferv('png', [], []);
    const sha = GLib.compute_checksum_for_data(GLib.ChecksumType.SHA256, bytes);
    return {
        kind: 'image',
        enc: sealJson(creds.key, { mime, w: full.width, h: full.height, sha, thumb: toBase64(thumb) }),
        blob: toBase64(seal(creds.key, bytes)),
    };
}

const api = new Api({ serverUrl: creds.serverUrl, token: creds.token });
let done = 0, failed = 0;
for (const e of todo) {
    try {
        const payload = e.isImage
            ? imagePayload(e.contents, e.mimetype)
            : { kind: 'text', enc: sealJson(creds.key, { text: e.contents }) };
        const { item } = await api.createItem(payload);
        if (e.favorite) await api.pinItem(item.id, true);
        done++;
    } catch (err) {
        failed++;
        printerr(`skipped one ${e.isImage ? 'image' : 'text'} item: ${err.message}`);
    }
}
api.destroy();
print(`imported ${done}, failed ${failed}`);
exit(failed ? 1 : 0);
