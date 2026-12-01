import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { Api, normalizeServerUrl } from './lib/api.js';
import { fromBase64, generateKey, generateToken, makeSetupCode, open, openJson, parseSetupCode, seal, toBase64 } from './lib/crypto.js';
import { cacheDir, deleteCredentials, loadCredentials, promotePending, readCache, saveCredentials } from './lib/credentials.js';
import { changeKey } from './lib/rekey.js';

const encoder = new TextEncoder();

function copyToClipboard(text) {
    const clipboard = Gdk.Display.get_default().get_clipboard();
    clipboard.set_content(Gdk.ContentProvider.new_for_bytes('text/plain;charset=utf-8', new GLib.Bytes(encoder.encode(text))));
}

/** Ask with Cancel plus the given { id: label } actions. Resolves to the chosen id or 'cancel'. */
function choose(parent, heading, body, actions) {
    return new Promise((resolve) => {
        const dialog = new Adw.AlertDialog({ heading, body });
        dialog.add_response('cancel', 'Cancel');
        for (const [id, label] of Object.entries(actions)) {
            dialog.add_response(id, label);
            dialog.set_response_appearance(id, Adw.ResponseAppearance.DESTRUCTIVE);
        }
        dialog.set_default_response('cancel');
        dialog.set_close_response('cancel');
        dialog.connect('response', (_d, r) => resolve(r));
        dialog.present(parent);
    });
}

const KEY_CHANGE_TEXT = 'Your history is re-encrypted with a new key and every other device is signed out, ' +
    'including ones you still use. Each rejoins with a new setup code.';

function clearCache() {
    for (const name of ['history.json', 'queue.json']) {
        try { Gio.File.new_for_path(GLib.build_filenamev([cacheDir(), name])).delete(null); } catch { /* none */ }
    }
}

export default class ClipCloudPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(640, 760);
        window._settings = settings; // keep alive with the window

        const syncPage = new Adw.PreferencesPage({ title: 'Sync', icon_name: 'emblem-synchronizing-symbolic' });
        window.add(syncPage);
        const behaviourPage = new Adw.PreferencesPage({ title: 'Behaviour', icon_name: 'preferences-system-symbolic' });
        window.add(behaviourPage);

        this._window = window;
        this._syncPage = syncPage;
        this._groups = [];
        this._buildSync();
        this._buildBehaviour(behaviourPage, settings);
    }

    _toast(title) {
        this._window.add_toast(new Adw.Toast({ title, timeout: 4 }));
    }

    _addGroup(group) {
        this._syncPage.add(group);
        this._groups.push(group);
        return group;
    }

    _buildSync() {
        for (const g of this._groups) this._syncPage.remove(g);
        this._groups = [];
        const creds = loadCredentials();
        if (creds) this._buildPaired(creds);
        else this._buildUnpaired();
    }

    // ---- not paired yet -----------------------------------------------------

    _buildUnpaired() {
        const nameRow = new Adw.EntryRow({ title: 'Name for this machine', text: GLib.get_host_name() });

        const join = this._addGroup(new Adw.PreferencesGroup({
            title: 'Join with a setup code',
            description: 'Copy the setup code from Settings on a machine that is already connected, then paste it here.',
        }));
        const codeRow = new Adw.PasswordEntryRow({ title: 'Setup code' });
        join.add(codeRow);
        join.add(nameRow);
        const joinButton = new Adw.ButtonRow({ title: 'Connect this machine', start_icon_name: 'network-transmit-receive-symbolic' });
        joinButton.add_css_class('suggested-action');
        join.add(joinButton);

        const fresh = this._addGroup(new Adw.PreferencesGroup({
            title: 'Or set up your first device',
            description: 'Creates a new encryption key. Do this once: your other devices then join with a setup code made on this machine.',
        }));
        const urlRow = new Adw.EntryRow({ title: 'Server address (e.g. https://clip.example.com)' });
        const secretRow = new Adw.PasswordEntryRow({ title: 'Pairing secret (PAIR_SECRET on the server)' });
        const freshName = new Adw.EntryRow({ title: 'Name for this machine', text: GLib.get_host_name() });
        fresh.add(urlRow);
        fresh.add(secretRow);
        fresh.add(freshName);
        const freshButton = new Adw.ButtonRow({ title: 'Create sync key and connect', start_icon_name: 'dialog-password-symbolic' });
        fresh.add(freshButton);

        const busy = (on) => { joinButton.sensitive = freshButton.sensitive = !on; };

        joinButton.connect('activated', async () => {
            busy(true);
            try {
                const { serverUrl, invite, key } = parseSetupCode(codeRow.text);
                await this._pair({ serverUrl, invite, key, name: nameRow.text });
            } catch (e) {
                this._toast(e.message);
            } finally {
                busy(false);
            }
        });

        freshButton.connect('activated', async () => {
            busy(true);
            try {
                if (!secretRow.text) throw new Error('enter the pairing secret');
                await this._pair({
                    serverUrl: normalizeServerUrl(urlRow.text),
                    secret: secretRow.text,
                    key: generateKey(),
                    name: freshName.text,
                    fresh: true,
                });
            } catch (e) {
                this._toast(e.message);
            } finally {
                busy(false);
            }
        });
    }

    async _pair({ serverUrl, secret, invite, key, name, fresh = false }) {
        name = name.trim() || GLib.get_host_name();
        const api = new Api({ serverUrl });
        const { device, token } = await api.pair({ secret, invite, name, platform: 'gnome' });
        api.token = token;

        // A fresh key on a server that already holds history means two keys in use.
        const { items } = await api.listItems(20);
        const foreign = items.filter((r) => { try { openJson(key, r.enc); return false; } catch { return true; } });
        api.destroy();
        if (fresh && foreign.length) {
            this._toast('This server holds history from devices that are gone, so nothing can read it. Reset the server first (see the README).');
            await new Api({ serverUrl, token }).revokeDevice(device.id).catch(() => {});
            return;
        }

        clearCache();
        saveCredentials({ serverUrl, key, deviceId: device.id, deviceName: name, token });
        this._toast(`Connected as “${name}”`);
        this._buildSync();
    }

    // ---- paired -------------------------------------------------------------

    _buildPaired(creds) {
        const api = new Api({ serverUrl: creds.serverUrl, token: creds.token });

        const me = this._addGroup(new Adw.PreferencesGroup({ title: 'This machine' }));
        const serverRow = new Adw.ActionRow({ title: 'Server', subtitle: creds.serverUrl, subtitle_selectable: true });
        me.add(serverRow);
        const nameRow = new Adw.EntryRow({ title: 'Name shown on other devices', text: creds.deviceName ?? '', show_apply_button: true });
        nameRow.connect('apply', async () => {
            try {
                const name = nameRow.text.trim();
                await api.renameMe(name);
                saveCredentials({ ...(loadCredentials() ?? creds), deviceName: name });
                this._toast('Renamed');
            } catch (e) {
                this._toast(e.message);
            }
        });
        me.add(nameRow);

        const add = this._addGroup(new Adw.PreferencesGroup({
            title: 'Add another device',
            description: 'Each code works once, within 10 minutes. It contains your encryption key, so treat it like a password.',
        }));
        const inviteRow = (title, subtitle, wrap, toast) => {
            const row = new Adw.ActionRow({ title, subtitle });
            const button = new Gtk.Button({ icon_name: 'edit-copy-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Create and copy' });
            button.add_css_class('flat');
            button.connect('clicked', async () => {
                button.sensitive = false;
                try {
                    const { invite } = await api.createInvite();
                    copyToClipboard(wrap(makeSetupCode({ serverUrl: creds.serverUrl, invite, key: creds.key })));
                    this._toast(toast);
                } catch (e) {
                    this._toast(e.message);
                } finally {
                    button.sensitive = true;
                }
            });
            row.add_suffix(button);
            row.activatable_widget = button;
            add.add(row);
        };
        inviteRow('Setup code for another machine', 'Paste it in ClipCloud Settings on that machine.', (code) => code,
            'Setup code copied. Use it within 10 minutes; it is not saved to the history.');
        inviteRow('Link for your phone', 'Open it on the phone, then “Add to Home screen”.', (code) => `${creds.serverUrl}/#setup=${code}`,
            'Phone link copied. Use it within 10 minutes; it is not saved to the history.');

        const devices = this._addGroup(new Adw.PreferencesGroup({ title: 'Devices' }));
        const refresh = new Gtk.Button({ icon_name: 'view-refresh-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Refresh' });
        refresh.add_css_class('flat');
        devices.set_header_suffix(refresh);
        let rows = [];
        const loadDevices = async () => {
            for (const r of rows) devices.remove(r);
            rows = [];
            try {
                const { devices: list } = await api.devices();
                for (const d of list) {
                    const seen = GLib.DateTime.new_from_unix_local(Math.floor(d.lastSeen / 1000)).format('%e %b %Y, %H:%M').trim();
                    const row = new Adw.ActionRow({
                        title: GLib.markup_escape_text(d.name, -1),
                        subtitle: `${d.platform || 'device'} · last seen ${seen}${d.id === creds.deviceId ? ' · this machine' : ''}`,
                    });
                    if (d.id !== creds.deviceId) {
                        const remove = new Gtk.Button({ icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Remove device' });
                        remove.add_css_class('flat');
                        remove.connect('clicked', async () => {
                            const choice = await choose(this._window, `Remove “${d.name}”?`,
                                'It is signed out at once and needs a new setup code to come back. It may keep history it already downloaded ' +
                                `and the current key. If it was lost or stolen, change the key too. ${KEY_CHANGE_TEXT}`,
                                { remove: 'Remove', rekey: 'Remove and change key' });
                            if (choice === 'cancel') return;
                            try {
                                await api.revokeDevice(d.id);
                                await loadDevices();
                                if (choice === 'rekey') await startKeyChange();
                            } catch (e) {
                                this._toast(e.message);
                            }
                        });
                        row.add_suffix(remove);
                    }
                    devices.add(row);
                    rows.push(row);
                }
            } catch (e) {
                const row = new Adw.ActionRow({ title: 'Could not load devices', subtitle: GLib.markup_escape_text(e.status === 401
                    ? 'This machine was removed or the key was changed elsewhere. Disconnect it below, then join with a new setup code.'
                    : e.message, -1) });
                devices.add(row);
                rows.push(row);
            }
        };
        refresh.connect('clicked', loadDevices);

        const keyGroup = this._addGroup(new Adw.PreferencesGroup({ title: 'Encryption key' }));
        const keyRow = new Adw.ActionRow({
            title: 'Change the key',
            subtitle: 'After losing a device or sharing a setup code by mistake.',
        });
        const keyButton = new Gtk.Button({ label: 'Change…', valign: Gtk.Align.CENTER });
        keyRow.add_suffix(keyButton);
        keyRow.activatable_widget = keyButton;
        keyGroup.add(keyRow);
        const startKeyChange = async () => {
            keyButton.sensitive = false;
            try {
                await this._changeKey(api, (done, total) => { keyRow.subtitle = `Re-encrypting ${done} of ${total}. Keep this window open.`; });
                this._toast('Key changed. Rejoin your other devices with new setup codes.');
                this._buildSync();
            } catch (e) {
                keyRow.subtitle = 'The key was not changed.';
                this._toast(e.message);
                keyButton.sensitive = true;
            }
        };
        keyButton.connect('clicked', async () => {
            if (await choose(this._window, 'Change the encryption key?', KEY_CHANGE_TEXT, { rekey: 'Change key' }) === 'rekey')
                await startKeyChange();
        });

        // A change interrupted after the server had made it: switch to the new key now.
        if (creds.pending) {
            api.checkToken(creds.pending.token).then((finished) => {
                if (!finished) return;
                promotePending(creds);
                this._buildSync();
            }).catch(() => {});
        }
        loadDevices();

        const danger = this._addGroup(new Adw.PreferencesGroup());
        const disconnect = new Adw.ButtonRow({ title: 'Disconnect this machine' });
        disconnect.add_css_class('destructive-action');
        disconnect.connect('activated', async () => {
            const count = await api.devices().then((r) => r.devices.length).catch(() => 0);
            const choice = await choose(this._window, 'Disconnect this machine?', count === 1
                ? 'This is your only device, and the only copy of the encryption key is here. Once it is gone, the history on the server can never be read again.'
                : 'It is removed from your devices and its local history cache is deleted. History on the server and other devices stays.',
            { disconnect: 'Disconnect' });
            if (choice !== 'disconnect') return;
            await api.revokeDevice(creds.deviceId).catch(() => {});
            deleteCredentials();
            clearCache();
            this._toast('Disconnected');
            this._buildSync();
        });
        danger.add(disconnect);
    }

    async _changeKey(api, onProgress) {
        let creds = loadCredentials();
        if (!creds) throw new Error('this machine is not connected');
        if (creds.pending && await api.checkToken(creds.pending.token)) {
            promotePending(creds); // the last attempt had gone through after all
            return;
        }
        const queued = JSON.parse(readCache('queue.json') ?? 'null')?.queue ?? [];
        if (queued.length) throw new Error('Some copies have not synced yet. Wait a moment and try again.');
        const newKey = generateKey();
        const newToken = generateToken();
        await changeKey({
            remote: api.rekeyRemote(),
            crypto: { open, seal, toBase64, fromBase64 },
            oldKey: creds.key,
            newKey,
            newToken,
            prepare: () => {
                creds = { ...loadCredentials(), pending: { key: newKey, token: newToken } };
                saveCredentials(creds);
            },
            onProgress,
        });
        const now = loadCredentials(); // the extension may have switched already
        if (now.pending) promotePending(now);
    }

    // ---- behaviour ----------------------------------------------------------

    _buildBehaviour(page, settings) {
        const group = new Adw.PreferencesGroup({ title: 'On this machine' });
        page.add(group);

        const autoApply = new Adw.SwitchRow({
            title: 'Apply incoming copies',
            subtitle: 'Copies from other devices go straight onto this clipboard. Off: they only appear in the history.',
        });
        settings.bind('auto-apply', autoApply, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(autoApply);

        const privateMode = new Adw.SwitchRow({
            title: 'Private mode',
            subtitle: 'Nothing copied here is recorded or synced.',
        });
        settings.bind('private-mode', privateMode, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(privateMode);

        const size = new Adw.SpinRow({
            title: 'Items shown in the menu',
            subtitle: 'Pinned items are always shown. The server keeps its own limit.',
            adjustment: new Gtk.Adjustment({ lower: 10, upper: 500, step_increment: 10, page_increment: 50 }),
        });
        settings.bind('history-size', size, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(size);

        const keys = new Adw.PreferencesGroup({ title: 'Shortcut' });
        page.add(keys);
        const shortcut = new Adw.EntryRow({
            title: 'Open the history menu (e.g. &lt;Super&gt;v)',
            text: settings.get_strv('toggle-menu')[0] ?? '',
            show_apply_button: true,
        });
        shortcut.connect('apply', () => {
            const accel = shortcut.text.trim();
            if (accel === '') {
                settings.set_strv('toggle-menu', []);
                this._toast('Shortcut removed');
                return;
            }
            const [ok, keyval, mods] = Gtk.accelerator_parse(accel);
            if (!ok || (keyval === 0 && mods === 0)) {
                this._toast(`“${accel}” is not a valid shortcut`);
                return;
            }
            const normalized = Gtk.accelerator_name(keyval, mods);
            settings.set_strv('toggle-menu', [normalized]);
            shortcut.text = normalized;
            this._toast(`Shortcut set to ${normalized}`);
        });
        keys.add(shortcut);
    }
}
