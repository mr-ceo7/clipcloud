// ClipCloud — GNOME Shell 48 extension.
// Watches the clipboard, keeps a searchable history in the top bar and syncs it,
// end-to-end encrypted, with your other machines and phone (see lib/store.js).
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import GdkPixbuf from 'gi://GdkPixbuf';
import Pango from 'gi://Pango';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import { ClipStore } from './lib/store.js';
import { configDir, credentialsPath, loadCredentials } from './lib/credentials.js';

const CLIPBOARD = St.ClipboardType.CLIPBOARD;
const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'];
const TEXT_MIMES = ['text/plain;charset=utf-8', 'text/plain', 'UTF8_STRING', 'STRING', 'TEXT'];
// Setup codes carry the sync key: never put them in the synced history.
const SETUP_CODE_RE = /(^|#setup=)cc1\.[A-Za-z0-9_-]{40,}\s*$/;
const THUMB_PX = 160;

const STATUS_LABEL = {
    connecting: 'CONNECTING',
    live: 'LIVE',
    offline: 'OFFLINE',
    unauthorized: 'DEVICE REMOVED',
    unpaired: 'NOT PAIRED',
};

function relativeTime(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 45) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    if (s < 86400 * 30) return `${Math.round(s / 86400)} d ago`;
    return GLib.DateTime.new_from_unix_local(Math.floor(ms / 1000)).format('%e %b %Y').trim();
}

function preview(text) {
    const one = text.replace(/\s+/g, ' ').trim();
    return one.length > 72 ? `${one.slice(0, 71)}…` : one;
}

/** Decode an image at thumbnail size. Returns { width, height, thumb } or null. */
function makeThumbnail(bytes) {
    try {
        const loader = new GdkPixbuf.PixbufLoader();
        let width = 0, height = 0;
        loader.connect('size-prepared', (l, w, h) => {
            width = w;
            height = h;
            const scale = Math.min(1, THUMB_PX / Math.max(w, h));
            l.set_size(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
        });
        loader.write_bytes(new GLib.Bytes(bytes));
        loader.close();
        const pixbuf = loader.get_pixbuf();
        if (!pixbuf) return null;
        const [ok, thumb] = pixbuf.save_to_bufferv('png', [], []);
        return ok ? { width, height, thumb } : null;
    } catch (e) {
        console.warn(`ClipCloud: cannot read copied image: ${e.message}`);
        return null;
    }
}

const ClipMenuItem = GObject.registerClass(
class ClipMenuItem extends PopupMenu.PopupBaseMenuItem {
    _init(item, store, handlers) {
        super._init({ style_class: 'clipcloud-item' });
        this._item = item;

        if (item.kind === 'image') {
            const thumb = item.image.thumb
                ? { gicon: Gio.BytesIcon.new(new GLib.Bytes(item.image.thumb)) }
                : { icon_name: 'image-x-generic-symbolic' };
            this.add_child(new St.Icon({
                ...thumb,
                icon_size: 44,
                style_class: 'clipcloud-thumb',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        const box = new St.BoxLayout({ vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER });
        const title = item.kind === 'text'
            ? preview(item.text)
            : `Image  ${item.image.width} × ${item.image.height}`;
        const titleLabel = new St.Label({ text: title || ' ', style_class: 'clipcloud-title' });
        titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(titleLabel);
        let meta = `${store.deviceName(item.deviceId)} · ${relativeTime(item.createdAt)}`;
        if (item.pending) meta += ' · waiting to sync';
        const metaLabel = new St.Label({ text: meta, style_class: 'clipcloud-meta', opacity: 150 });
        box.add_child(metaLabel);
        this.add_child(box);
        this.label_actor = titleLabel;

        const button = (icon, accessible, cb) => {
            const b = new St.Button({
                style_class: 'clipcloud-icon-button',
                can_focus: true,
                accessible_name: accessible,
                child: new St.Icon({ icon_name: icon, style_class: 'popup-menu-icon' }),
                y_align: Clutter.ActorAlign.CENTER,
            });
            b.connect('clicked', () => {
                cb();
                return Clutter.EVENT_STOP;
            });
            this.add_child(b);
        };
        button(item.pinned ? 'starred-symbolic' : 'non-starred-symbolic',
            item.pinned ? 'Unpin' : 'Pin', () => handlers.pin(item));
        button('edit-delete-symbolic', 'Delete', () => handlers.remove(item));

        this.connect('activate', () => handlers.use(item));
    }
});

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.0, 'ClipCloud');
        this._ext = ext;
        this._settings = ext._settings;
        this._dirty = true;

        this._icon = new St.Icon({ icon_name: 'edit-paste-symbolic', style_class: 'system-status-icon' });
        this.add_child(this._icon);

        // Search + status
        const top = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false, style_class: 'clipcloud-top' });
        this._search = new St.Entry({
            style_class: 'clipcloud-search',
            hint_text: 'Search history',
            can_focus: true,
            x_expand: true,
            primary_icon: new St.Icon({ icon_name: 'edit-find-symbolic', style_class: 'popup-menu-icon' }),
        });
        this._search.clutter_text.connect('text-changed', () => this._render());
        this._search.clutter_text.connect('key-press-event', (_a, event) => {
            const sym = event.get_key_symbol();
            if (sym === Clutter.KEY_Down || sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) {
                const first = this._listSection._getMenuItems()[0];
                if (first && sym === Clutter.KEY_Down) {
                    first.grab_key_focus();
                } else if (first) {
                    first.activate(event);
                }
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        top.add_child(this._search);
        this._status = new St.Label({ style_class: 'clipcloud-status', y_align: Clutter.ActorAlign.CENTER });
        this._status.clutter_text.ellipsize = Pango.EllipsizeMode.NONE; // St ignores letter-spacing when measuring
        top.add_child(this._status);
        this.menu.addMenuItem(top);

        // History list
        this._listSection = new PopupMenu.PopupMenuSection();
        const scroll = new St.ScrollView({
            style_class: 'clipcloud-scroll',
            overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER,
        });
        scroll.set_child(this._listSection.actor);
        const scrollSection = new PopupMenu.PopupMenuSection();
        scrollSection.actor.add_child(scroll);
        this.menu.addMenuItem(scrollSection);

        // Footer
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._autoApply = new PopupMenu.PopupSwitchMenuItem('Apply incoming copies here', this._settings.get_boolean('auto-apply'));
        this._autoApply.connect('toggled', (_i, state) => this._settings.set_boolean('auto-apply', state));
        this.menu.addMenuItem(this._autoApply);
        this._private = new PopupMenu.PopupSwitchMenuItem('Private mode', this._settings.get_boolean('private-mode'));
        this._private.connect('toggled', (_i, state) => this._settings.set_boolean('private-mode', state));
        this.menu.addMenuItem(this._private);

        // Submenu doubles as the confirmation step.
        this._clearItem = new PopupMenu.PopupSubMenuMenuItem('Clear history');
        this._clearItem.menu.addAction('Remove unpinned items on every device', () => this._ext.store?.clear());
        this.menu.addMenuItem(this._clearItem);
        const prefsItem = new PopupMenu.PopupMenuItem('Settings');
        prefsItem.connect('activate', () => this._ext.openPreferences());
        this.menu.addMenuItem(prefsItem);

        this._settingsIds = [
            this._settings.connect('changed::auto-apply', () =>
                this._autoApply.setToggleState(this._settings.get_boolean('auto-apply'))),
            this._settings.connect('changed::private-mode', () => {
                this._private.setToggleState(this._settings.get_boolean('private-mode'));
                this.updateStatus();
            }),
            this._settings.connect('changed::history-size', () => this.markDirty()),
        ];

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._render();
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    global.stage.set_key_focus(this._search.clutter_text);
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                this._search.text = '';
                this._clearItem.setSubmenuShown(false);
            }
        });
        this.updateStatus();
    }

    markDirty() {
        this._dirty = true;
        if (this.menu.isOpen) this._render();
    }

    updateStatus() {
        const store = this._ext.store;
        const status = store ? store.status : 'unpaired';
        let text = STATUS_LABEL[status] ?? status.toUpperCase();
        if (this._settings.get_boolean('private-mode')) text = `PRIVATE · ${text}`;
        this._status.text = text;
        this._icon.opacity = status === 'live' && !this._settings.get_boolean('private-mode') ? 255 : 130;
        this.markDirty();
    }

    _render() {
        if (!this.menu.isOpen) return;
        this._listSection.removeAll();
        const store = this._ext.store;
        if (!store) {
            this._listSection.addMenuItem(this._note('This machine is not connected. Open Settings to pair it.'));
            return;
        }
        const q = this._search.text.trim().toLowerCase();
        const matches = (i) => !q || (i.kind === 'text' ? i.text.toLowerCase().includes(q) : 'image'.includes(q));
        const all = store.list().filter(matches);
        const pinned = all.filter((i) => i.pinned);
        const recent = all.filter((i) => !i.pinned).slice(0, this._settings.get_int('history-size'));

        const handlers = {
            use: (i) => this._ext.useItem(i),
            pin: (i) => store.setPinned(i.id, !i.pinned),
            remove: (i) => store.remove(i.id),
        };
        if (pinned.length) {
            this._listSection.addMenuItem(this._heading('PINNED'));
            for (const i of pinned) this._listSection.addMenuItem(new ClipMenuItem(i, store, handlers));
        }
        if (pinned.length && recent.length) this._listSection.addMenuItem(this._heading('HISTORY'));
        for (const i of recent) this._listSection.addMenuItem(new ClipMenuItem(i, store, handlers));
        if (!all.length) this._listSection.addMenuItem(this._note(q ? 'No matches.' : 'Nothing copied yet.'));
        if (store.undecryptable)
            this._listSection.addMenuItem(this._note(`${store.undecryptable} item(s) use a different sync key and are hidden.`));
        this._dirty = false;
    }

    _heading(text) {
        const item = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
        const label = new St.Label({ text, style_class: 'clipcloud-heading' });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        item.add_child(label);
        return item;
    }

    _note(text) {
        const item = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
        item.add_child(new St.Label({ text, style_class: 'clipcloud-note', opacity: 170 }));
        return item;
    }

    destroy() {
        for (const id of this._settingsIds) this._settings.disconnect(id);
        super.destroy();
    }
});

export default class ClipCloudExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this.store = null;
        this._lastApplied = null;
        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        Main.wm.addKeybinding('toggle-menu', this._settings, Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () => this._indicator.menu.toggle());

        this._selection = global.display.get_selection();
        this._selectionId = this._selection.connect('owner-changed', (_s, type) => {
            if (type === Meta.SelectionType.SELECTION_CLIPBOARD) this._scheduleRead();
        });

        // Re-pairing or disconnecting in Settings rewrites the credentials file.
        GLib.mkdir_with_parents(configDir(), 0o700);
        this._credMonitor = Gio.File.new_for_path(credentialsPath()).monitor_file(Gio.FileMonitorFlags.NONE, null);
        this._credMonitorId = this._credMonitor.connect('changed', () => {
            if (this._reloadId) GLib.source_remove(this._reloadId);
            this._reloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                this._reloadId = 0;
                this._startStore();
                return GLib.SOURCE_REMOVE;
            });
        });
        this._startStore();
    }

    disable() {
        Main.wm.removeKeybinding('toggle-menu');
        if (this._selectionId) this._selection.disconnect(this._selectionId);
        this._selectionId = 0;
        this._selection = null;
        for (const id of [this._readId, this._reloadId]) if (id) GLib.source_remove(id);
        this._readId = this._reloadId = 0;
        this._credMonitor?.disconnect(this._credMonitorId);
        this._credMonitor?.cancel();
        this._credMonitor = null;
        this.store?.stop();
        this.store = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
        this._lastApplied = null;
    }

    _startStore() {
        const creds = loadCredentials();
        if (this.store && creds && creds.token === this.store.creds.token) return;
        this.store?.stop();
        this.store = null;
        if (creds) {
            this.store = new ClipStore({
                creds,
                onChange: () => this._indicator?.markDirty(),
                onStatus: () => this._indicator?.updateStatus(),
                onIncoming: (item) => this._onIncoming(item),
            });
            this.store.start();
        }
        this._indicator?.updateStatus();
    }

    // ---- clipboard -> history ----------------------------------------------

    _scheduleRead() {
        // Apps often announce several owners in a row; read once it settles.
        if (this._readId) GLib.source_remove(this._readId);
        this._readId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._readId = 0;
            this._readClipboard();
            return GLib.SOURCE_REMOVE;
        });
    }

    _readClipboard() {
        if (!this.store || this._settings.get_boolean('private-mode')) return;
        const clipboard = St.Clipboard.get_default();
        const mimes = clipboard.get_mimetypes(CLIPBOARD);
        const hasText = mimes.some((m) => TEXT_MIMES.includes(m));
        const imageMime = IMAGE_MIMES.find((m) => mimes.includes(m));

        if (hasText) {
            clipboard.get_text(CLIPBOARD, (_c, text) => {
                if (!text || !this.store) return;
                if (this._lastApplied?.text === text) {
                    this._lastApplied = null; // our own write echoing back
                    return;
                }
                if (SETUP_CODE_RE.test(text)) return;
                this.store.addText(text);
            });
        } else if (imageMime) {
            clipboard.get_content(CLIPBOARD, imageMime, (_c, gbytes) => {
                if (!gbytes || gbytes.get_size() === 0 || !this.store) return;
                const bytes = gbytes.toArray();
                const sha = GLib.compute_checksum_for_data(GLib.ChecksumType.SHA256, bytes);
                if (this._lastApplied?.sha === sha) {
                    this._lastApplied = null;
                    return;
                }
                const t = makeThumbnail(bytes);
                if (!t) return;
                this.store.addImage({ bytes, mime: imageMime, width: t.width, height: t.height, thumb: t.thumb });
            });
        }
    }

    // ---- history -> clipboard ----------------------------------------------

    _onIncoming(item) {
        if (this._settings.get_boolean('auto-apply')) this._apply(item).catch(() => {});
    }

    async _apply(item) {
        const clipboard = St.Clipboard.get_default();
        if (item.kind === 'text') {
            this._lastApplied = { text: item.text };
            clipboard.set_text(CLIPBOARD, item.text);
        } else {
            const bytes = await this.store.imageBytes(item.id);
            this._lastApplied = { sha: item.image.sha };
            clipboard.set_content(CLIPBOARD, item.image.mime, new GLib.Bytes(bytes));
        }
    }

    /** Picked from the menu: put it on the clipboard and move it to the top everywhere. */
    useItem(item) {
        this._apply(item).then(() => this.store?.bump(item.id)).catch((e) => {
            Main.notifyError('ClipCloud', `Could not load that item: ${e.message}`);
        });
    }
}
