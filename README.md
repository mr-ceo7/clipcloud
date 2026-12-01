# ClipCloud

Clipboard history for GNOME that follows you to your other computers and your phone.
Copy on the laptop, paste on the desktop. Everything is end-to-end encrypted and synced
through a server you run yourself.

<p align="center">
  <img src="docs/gnome-menu.png" alt="ClipCloud menu in the GNOME top bar: search, a pinned item, history with the machine each copy came from" width="420">
  &nbsp;&nbsp;
  <img src="docs/phone.png" alt="ClipCloud phone app in light and dark mode" width="400">
</p>

## Contents

- [Why](#why)
- [Install](#install)
- [Run your server](#run-your-server)
- [Quick start](#quick-start)
- [Your phone](#your-phone)
- [How it behaves](#how-it-behaves)
- [Security](#security)
- [Where things are stored](#where-things-are-stored)
- [Updating and uninstalling](#updating-and-uninstalling)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

## Why

GNOME clipboard managers keep history on one machine. Cloud clipboards keep it on
someone else's server, readable by them. ClipCloud does neither:

- **One history everywhere.** A copy on any machine reaches the others within a second,
  labelled with where it came from.
- **Your server, unreadable to it.** Items are encrypted on the device before they leave.
  The server stores ciphertext and cannot see what you copied.
- **A drop-in for Clipboard Indicator.** Top-bar menu, search, pinned items, private mode, Super+V.
- **Text and images.** Screenshots sync with thumbnails.
- **Works offline.** Copies made without a connection wait (encrypted) and upload when you're back.

## Install

On each GNOME machine (GNOME Shell 48 or 49):

```sh
curl -fsSL https://raw.githubusercontent.com/mr-ceo7/clipcloud/main/install.sh | bash
```

Then log out and back in. Wayland loads new extensions at login.

Or from a clone:

```sh
git clone https://github.com/mr-ceo7/clipcloud.git
cd clipcloud && ./install.sh
```

If you use Clipboard Indicator, switch it off; both want Super+V:
`gnome-extensions disable clipboard-indicator@tudmotu.com`

## Run your server

You need a Linux server with Docker and a hostname that points at it, for example
`clip.example.com`. On that server:

```sh
curl -fsSL https://raw.githubusercontent.com/mr-ceo7/clipcloud/main/install-server.sh | bash
```

The installer asks for the hostname, generates a pairing secret, and starts two containers:
the ClipCloud server and Caddy, which gets a Let's Encrypt certificate automatically. At the
end it prints the **pairing secret**. You need it once, when you set up your first device.

**Already running nginx, Caddy or Traefik?** The installer notices ports 80/443 are taken
and skips the bundled Caddy. Point your proxy at `http://127.0.0.1:8787` (if the proxy itself
runs in Docker, put both containers on one Docker network and use `http://clipcloud:8787`
instead); it must pass
WebSocket upgrades on `/ws` and allow 20 MB request bodies. A Caddy example:

```
clip.example.com {
	request_body {
		max_size 20MB
	}
	reverse_proxy 127.0.0.1:8787
}
```

You can skip the prompts with environment variables:

```sh
curl -fsSL https://raw.githubusercontent.com/mr-ceo7/clipcloud/main/install-server.sh \
  | CLIPCLOUD_DOMAIN=clip.example.com CLIPCLOUD_MODE=https bash
```

Settings live in `~/clipcloud-server/deploy/.env`: retention (`MAX_ITEMS`, default 500;
`MAX_DAYS`, default 30) and size limits (1 MiB text, 10 MiB images). Pinned items are never
deleted automatically. After editing, run `docker compose up -d` in that folder.

## Quick start

1. **First machine.** Click the clipboard icon in the top bar, then **Settings**. Under
   *Or set up your first device*, enter your server address and the pairing secret, then
   **Create sync key and connect**. This creates your encryption key.
2. **Every other machine.** In Settings on a connected machine, copy a **setup code**, and on
   the new machine paste it under *Join with a setup code*. A code works once, for 10 minutes.
3. **Copy something.** It shows up on your other machines straight away.

A setup code contains your encryption key, so treat it like a password, even after it has
been used. ClipCloud never saves it into the clipboard history.

## Your phone

The server also hosts a phone app. In Settings on a connected computer, copy
**Link for your phone** and get it to your phone in a way you trust, such as a message to
yourself. ClipCloud deliberately won't sync it, because it holds your key. Open it, tap
**Connect**, then **Add to Home screen**.

On the phone you can search and tap any item to copy it, send text or images to your
computers, and, on Android, share to ClipCloud from any app. Phone browsers don't let apps
watch the clipboard in the background, so new copies on the phone are sent with
*Paste from clipboard* or the share sheet rather than automatically.

## How it behaves

| | GNOME | Phone |
|---|---|---|
| A new copy | recorded automatically | *Send*, *Paste from clipboard*, *Add image*, or the share sheet |
| A copy from another device | goes onto the clipboard, or only into history if *Apply incoming copies* is off | appears in the list; optional auto-copy while the app is open |
| Copying something already in history | moves it to the top on every device | same |
| Picking an item from history | pastes it into the window you were using (in terminals, images are only copied) | copies it |
| Offline | copies queue and upload on reconnect | needs a connection |
| Private mode | nothing copied here is recorded or synced | — |

Copied files are not synced, only text and images.

## Security

- Items are sealed on the device with XSalsa20-Poly1305 (TweetNaCl `secretbox`) under a
  random 256-bit key. The server never sees the key or your plaintext.
- Each device has its own token. Remove a device in Settings → Devices and its token stops
  working at once; it cannot rejoin without a new setup code.
- If a device was lost or stolen, choose **Remove and change key**. That re-encrypts your
  history with a new key and signs out every other device, so each has to rejoin. What the
  lost device already downloaded, it can still read.
- Setup codes are single-use and expire after 10 minutes. The server's pairing secret only
  sets up the first device. Pairing attempts are rate-limited.
- The phone link carries the setup code in the URL `#fragment`, which browsers don't send
  to servers, and the app removes it from the address bar.

What the server *can* see: when items were created, by which device, whether each is
text or an image, and its size. Details and limits: [docs/security.md](docs/security.md).

## Where things are stored

| What | Where |
|---|---|
| Device pairing (token, key) | `~/.config/clipcloud/credentials.json`, mode 0600 |
| History cache and offline queue (ciphertext only) | `~/.cache/clipcloud/` |
| Extension settings | dconf, `/org/gnome/shell/extensions/clipcloud/` |
| Phone pairing | the browser's local storage for your server's site |
| Server data | Docker volume `clipcloud_clipcloud-data` |
| Server settings and pairing secret | `~/clipcloud-server/deploy/.env` |

## Updating and uninstalling

**Update** by running the same installer again. Your pairing, history and settings are kept.

**Uninstall the extension:**

```sh
curl -fsSL https://raw.githubusercontent.com/mr-ceo7/clipcloud/main/uninstall.sh | bash
```

Add `-s -- --purge` after `bash` to also delete this machine's pairing, cache and settings.
History on the server and your other devices is untouched.

**Remove the server:** `cd ~/clipcloud-server/deploy && docker compose down -v`.
The `-v` deletes all stored history.

## Troubleshooting

**The icon doesn't appear after installing.** Log out and back in. Check
`gnome-extensions info clipcloud@mr-ceo7` and `journalctl --user -b | grep -i clipcloud`.

**"ClipCloud currently supports GNOME Shell 48 and 49 only."** It has only been tested on those
two so far. Check yours with `gnome-shell --version`.

**The menu says OFFLINE.** Open `https://your-host/api/health` in a browser; it should say
`{"ok":true}`. On the server: `cd ~/clipcloud-server/deploy && docker compose logs`.

**"N items use a different sync key and are hidden."** A device was set up with *Create sync
key* instead of joining with a setup code, so it encrypted with its own key. Disconnect that
device in its Settings and join again with a new setup code.

**DEVICE REMOVED, or "the key was changed".** This device was removed, or someone changed the
key on another device. In Settings choose *Disconnect this machine*, then join again with a
new setup code from a device that is still connected.

**All devices are gone.** The key existed only on them, so the history cannot be read any more.
To start over, in `~/clipcloud-server/deploy` run
`docker compose exec clipcloud node src/reset.js --yes`, then `docker compose restart clipcloud`.
This deletes every device and all history; then set up a first device again.

**The phone says "Clipboard access was blocked".** Copying needs a tap; some browsers also
ask for permission the first time you use *Paste from clipboard*.

## Development

```sh
git clone https://github.com/mr-ceo7/clipcloud.git
cd clipcloud/server && npm install && npm test
```

Tests need Node 22.13+ and `gjs` with libsoup 3. They cover the API, retention and
revocation, run the extension's sync engine under real `gjs` against a live server
(including an outage), and check that GJS and browser encryption read each other.

| Folder | What |
|---|---|
| `extension/clipcloud@mr-ceo7/` | GNOME Shell extension. `lib/` has the sync engine, crypto and API client, with no Shell imports. |
| `server/` | Node server: Express, WebSocket, built-in SQLite. `public/` is the phone app. |
| `deploy/` | Docker Compose and Caddyfile used by `install-server.sh` |
| `scripts/dev/` | A throwaway headless GNOME Shell for testing (`nested-shell.sh`, `eval.sh`), a command-line device (`peer.mjs`), and a headless-Chrome driver (`cdp.mjs`) |

`scripts/migrate-clipboard-indicator.js` imports Clipboard Indicator's saved history
(`--pinned-only` for just pinned items) once a machine is connected:
`gjs -m scripts/migrate-clipboard-indicator.js`.

## License

MIT, see [LICENSE](LICENSE). TweetNaCl is public domain, see [THIRD_PARTY.md](THIRD_PARTY.md).
