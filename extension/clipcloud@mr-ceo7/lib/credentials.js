// Device credentials live in ~/.config/clipcloud/credentials.json (mode 0600),
// not in dconf, so they stay out of `dconf dump` and settings backups.
// { serverUrl, pairSecret, key (base64url), deviceId, deviceName, token }
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { fromBase64Url, toBase64Url } from './crypto.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function configDir() {
    return GLib.getenv('CLIPCLOUD_CONFIG_DIR') || GLib.build_filenamev([GLib.get_user_config_dir(), 'clipcloud']);
}

export function cacheDir() {
    return GLib.getenv('CLIPCLOUD_CACHE_DIR') || GLib.build_filenamev([GLib.get_user_cache_dir(), 'clipcloud']);
}

export const credentialsPath = () => GLib.build_filenamev([configDir(), 'credentials.json']);

export function loadCredentials() {
    let raw;
    try {
        [, raw] = GLib.file_get_contents(credentialsPath());
    } catch {
        return null;
    }
    try {
        const c = JSON.parse(decoder.decode(raw));
        if (!c.serverUrl || !c.token || !c.key || !c.deviceId) return null;
        const key = fromBase64Url(c.key);
        if (key.length !== 32) return null;
        return { ...c, key };
    } catch (e) {
        console.warn(`ClipCloud: unreadable credentials file: ${e.message}`);
        return null;
    }
}

export function saveCredentials(creds) {
    const dir = configDir();
    GLib.mkdir_with_parents(dir, 0o700);
    const json = JSON.stringify({ ...creds, key: toBase64Url(creds.key) }, null, 2);
    GLib.file_set_contents_full(credentialsPath(), encoder.encode(json), GLib.FileSetContentsFlags.CONSISTENT, 0o600);
}

export function deleteCredentials() {
    try {
        Gio.File.new_for_path(credentialsPath()).delete(null);
    } catch { /* already gone */ }
}

/** Write a file into the cache dir (ciphertext only — see store.js). */
export function writeCache(name, text, dir = cacheDir()) {
    GLib.mkdir_with_parents(dir, 0o700);
    GLib.file_set_contents_full(GLib.build_filenamev([dir, name]), encoder.encode(text),
        GLib.FileSetContentsFlags.CONSISTENT, 0o600);
}

export function readCache(name, dir = cacheDir()) {
    try {
        const [, raw] = GLib.file_get_contents(GLib.build_filenamev([dir, name]));
        return decoder.decode(raw);
    } catch {
        return null;
    }
}
