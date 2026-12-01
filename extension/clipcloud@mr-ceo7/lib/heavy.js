// Encryption for large images, off the main thread (see worker.js). Small data is
// done in place: starting a process costs more than sealing it.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { open, seal, toBase64 } from './crypto.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_async', 'communicate_finish');

const IN_PLACE_BYTES = 256 * 1024;
const WORKER = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('worker.js').get_path();

/** Exported for the tests: the functions below hide its failures. */
export async function run(mode, key, data) {
    const input = new Uint8Array(33 + data.length);
    input[0] = mode.charCodeAt(0);
    input.set(key, 1);
    input.set(data, 33);
    const proc = Gio.Subprocess.new(['gjs', '-m', WORKER],
        Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    const [stdout] = await proc.communicate_async(new GLib.Bytes(input), null);
    if (!proc.get_successful()) throw new Error('worker failed');
    return stdout.toArray();
}

/** base64(seal(key, bytes)) */
export async function sealBase64(key, bytes) {
    if (bytes.length > IN_PLACE_BYTES) {
        try {
            return new TextDecoder().decode(await run('S', key, bytes));
        } catch (e) {
            console.warn(`ClipCloud: sealing in place: ${e.message}`);
        }
    }
    return toBase64(seal(key, bytes));
}

export async function openBytes(key, sealed) {
    if (sealed.length > IN_PLACE_BYTES) {
        try {
            return await run('O', key, sealed);
        } catch { /* below gives the real error, if there is one */ }
    }
    return open(key, sealed);
}
