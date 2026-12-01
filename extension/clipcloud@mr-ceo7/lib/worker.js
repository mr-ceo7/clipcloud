// Seals or opens one large blob in its own process, so GNOME Shell does not stall.
// stdin:  'S' or 'O', the 32-byte key, then the data (never in arguments: those show up in `ps`)
// stdout: seal -> base64 text; open -> raw bytes
import Gio from 'gi://Gio';
import { exit, programInvocationName } from 'system';

const dir = Gio.File.new_for_path(programInvocationName).get_parent().get_uri();
const { open, seal, toBase64 } = await import(`${dir}/crypto.js`);

let status = 1;
try {
    const [, input] = Gio.File.new_for_path('/dev/stdin').load_contents(null);
    const key = input.slice(1, 33);
    const data = input.slice(33);
    const sealing = input[0] === 'S'.charCodeAt(0);
    const out = sealing ? new TextEncoder().encode(toBase64(seal(key, data))) : open(key, data);
    const stdout = Gio.File.new_for_path('/dev/stdout').append_to(Gio.FileCreateFlags.NONE, null);
    stdout.write_all(out, null);
    stdout.close(null);
    status = 0;
} catch (e) {
    printerr(e.message);
}
exit(status);
