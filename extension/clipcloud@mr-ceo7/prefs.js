import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { Api, normalizeServerUrl } from './lib/api.js';
import { generateKey, makeSetupCode, openJson, parseSetupCode } from './lib/crypto.js';
import { cacheDir, deleteCredentials, loadCredentials, saveCredentials } from './lib/credentials.js';

const encoder = new TextEncoder();

function copyToClipboard(text) {
    const clipboard = Gdk.Display.get_default().get_clipboard();
    clipboard.set_content(Gdk.ContentProvider.new_for_bytes('text/plain;charset=utf-8', new GLib.Bytes(encoder.encode(text))));
}

function confirm(parent, heading, body, action) {
    return new Promise((resolve) => {
        const dialog = new Adw.AlertDialog({ heading, body });
        dialog.add_response('cancel', 'Cancel');
        dialog.add_response('ok', action);
        dialog.set_response_appearance('ok', Adw.ResponseAppearance.DESTRUCTIVE);
        dialog.set_default_response('cancel');
        dialog.connect('response', (_d, r) => resolve(r === 'ok'));
        dialog.present(parent);
    });
}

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
            description: 'Creates a new encryption key. Do this once: your other devices then join with this machine’s setup code.',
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
                const { serverUrl, pairSecret, key } = parseSetupCode(codeRow.text);
                await this._pair({ serverUrl, pairSecret, key, name: nameRow.text });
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
                    pairSecret: secretRow.text,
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

    async _pair({ serverUrl, pairSecret, key, name, fresh = false }) {
        name = name.trim() || GLib.get_host_name();
        const api = new Api({ serverUrl });
        const { device, token } = await api.pair({ secret: pairSecret, name, platform: 'gnome' });
        api.token = token;

        // A fresh key on a server that already holds history means two keys in use.
        const { items } = await api.listItems(20);
        const foreign = items.filter((r) => { try { openJson(key, r.enc); return false; } catch { return true; } });
        api.destroy();
        if (fresh && foreign.length) {
            this._toast('This server already has history made with another key. Join with that device’s setup code instead.');
            await new Api({ serverUrl, token }).revokeDevice(device.id).catch(() => {});
            return;
        }

        clearCache();
        saveCredentials({ serverUrl, pairSecret, key, deviceId: device.id, deviceName: name, token });
        this._toast(`Connected as “${name}”`);
        this._buildSync();
    }

    // ---- paired -------------------------------------------------------------

    _buildPaired(creds) {
        const api = new Api({ serverUrl: creds.serverUrl, token: creds.token });
        const code = makeSetupCode({ serverUrl: creds.serverUrl, pairSecret: creds.pairSecret, key: creds.key });
        const phoneLink = `${creds.serverUrl}/#setup=${code}`;

        const me = this._addGroup(new Adw.PreferencesGroup({ title: 'This machine' }));
        const serverRow = new Adw.ActionRow({ title: 'Server', subtitle: creds.serverUrl, subtitle_selectable: true });
        me.add(serverRow);
        const nameRow = new Adw.EntryRow({ title: 'Name shown on other devices', text: creds.deviceName ?? '', show_apply_button: true });
        nameRow.connect('apply', async () => {
            try {
                const name = nameRow.text.trim();
                await api.renameMe(name);
                saveCredentials({ ...creds, deviceName: name });
                this._toast('Renamed');
            } catch (e) {
                this._toast(e.message);
            }
        });
        me.add(nameRow);

        const add = this._addGroup(new Adw.PreferencesGroup({
            title: 'Add another device',
            description: 'The setup code contains your encryption key and pairing secret. Treat it like a password.',
        }));
        const copyRow = (title, subtitle, value, toast) => {
            const row = new Adw.ActionRow({ title, subtitle });
            const button = new Gtk.Button({ icon_name: 'edit-copy-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Copy' });
            button.add_css_class('flat');
            button.connect('clicked', () => {
                copyToClipboard(value);
                this._toast(toast);
            });
            row.add_suffix(button);
            row.activatable_widget = button;
            add.add(row);
        };
        copyRow('Setup code for another machine', 'Paste it in ClipCloud Settings on that machine.', code,
            'Setup code copied. It is not saved to the clipboard history.');
        copyRow('Link for your phone', 'Open it on the phone, then “Add to Home screen”.', phoneLink,
            'Phone link copied. It is not saved to the clipboard history.');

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
                            const ok = await confirm(this._window, `Remove “${d.name}”?`,
                                'It stops syncing immediately. To bring it back it must pair again with the setup code.', 'Remove');
                            if (!ok) return;
                            try {
                                await api.revokeDevice(d.id);
                                await loadDevices();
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
                const row = new Adw.ActionRow({ title: 'Could not load devices', subtitle: GLib.markup_escape_text(e.message, -1) });
                devices.add(row);
                rows.push(row);
            }
        };
        refresh.connect('clicked', loadDevices);
        loadDevices();

        const danger = this._addGroup(new Adw.PreferencesGroup());
        const disconnect = new Adw.ButtonRow({ title: 'Disconnect this machine' });
        disconnect.add_css_class('destructive-action');
        disconnect.connect('activated', async () => {
            const ok = await confirm(this._window, 'Disconnect this machine?',
                'It is removed from your devices and its local history cache is deleted. History on the server and other devices stays.',
                'Disconnect');
            if (!ok) return;
            await api.revokeDevice(creds.deviceId).catch(() => {});
            deleteCredentials();
            clearCache();
            this._toast('Disconnected');
            this._buildSync();
        });
        danger.add(disconnect);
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
