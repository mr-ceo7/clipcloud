# Security

ClipCloud is built so that the server you sync through cannot read your clipboard.
This page says exactly what that covers and what it doesn't.

## Keys and pairing

- The first device creates a random 256-bit **sync key**. It never leaves your devices
  except inside a setup code.
- The **pairing secret** (`PAIR_SECRET` on the server) sets up the first device and gives it a
  **device token**. While any device is connected the server refuses the secret, and devices
  don't keep it. The server stores only a SHA-256 hash of each token.
- Any connected device can create an **invite** for another one. It works once and expires
  after 10 minutes. The server stores only its hash, keeps at most three per device, and
  cancels a device's invites when that device is removed.
- A **setup code** (`cc2.…`) is the server address, an invite and the sync key,
  base64url-encoded. It is not encrypted. While the invite is valid, whoever holds the code can
  join. Once it isn't, the code no longer opens the server, but it still contains the key.
- Failed pairing attempts are limited to 10 per IP address per 15 minutes.

## What is encrypted

Every item is sealed on the device with TweetNaCl `secretbox` (XSalsa20-Poly1305): a version
byte, a random 24-byte nonce, then the ciphertext and its 16-byte authentication tag.

| Stored on the server | Encrypted? |
|---|---|
| Text of a copied item | yes |
| Image bytes, mime type, dimensions, thumbnail, content hash | yes |
| Whether an item is text or an image | no |
| Size of the encrypted item | no |
| When it was created, which device created it, whether it is pinned | no |
| Device names and platforms ("gnome", "phone") | no |

Tampered or foreign ciphertext fails authentication and is hidden, not shown.

## On your devices

- **GNOME:** credentials in `~/.config/clipcloud/credentials.json` (mode 0600). The history
  cache and offline queue in `~/.cache/clipcloud/` hold ciphertext only. Decrypted history
  exists only in GNOME Shell's memory. Any program running as your user can read the
  credentials file, as with any desktop app's secrets.
- **Phone:** the key and token are in the browser's local storage for your server's site.
  The page sends a strict Content-Security-Policy (scripts only from your own server, no
  inline scripts) and renders clipboard contents as text, never as HTML.
- Setup codes and phone links are never recorded into the synced history.

## Removing a device and changing the key

**Remove** (Settings → Devices) ends a device's token and live connection at once and cancels
its invites. It cannot pair again with anything it stored. It still has the sync key and
whatever it had downloaded, so it could read those, or any ciphertext it got hold of elsewhere.

A device in someone else's hands could have invited another device *before* you removed it.
Check the list for names you don't recognise. Changing the key signs those out too.

**Change the key** (on its own, or as **Remove and change key**) makes one device re-encrypt
everything with a new random key. The server swaps all items in a single transaction, signs
out every other device and cancels all invites. Your other devices rejoin with new setup
codes. The new key is saved on the device before the swap, so a crash or lost connection
halfway leaves you with either the old key or the new one working, never neither.

It does not reach back: anything the lost device already had stays readable to it, as does
ciphertext under the old key that survives elsewhere, such as server backups or unused space
in the database file. If `PAIR_SECRET` may have leaked, also change it in `deploy/.env`
and run `docker compose up -d`. Devices connected with ClipCloud versions before setup codes
became single-use stored that secret, so change it once after upgrading.

## What ClipCloud does not protect against

- Malware running as your user on a connected computer, or on the phone's browser.
- Someone who obtains a setup code before it is used or expires, or a used code together with
  your encrypted data.
- Losing every device: the key exists nowhere else.
- Your server operator learning *when* and *how much* you copy (see the table above).
- Your own reverse proxy logging request paths. The bundled Caddy keeps no access log, and
  item contents never appear in URLs anyway.

## Reporting a problem

Please report vulnerabilities privately: on GitHub, open the repository's **Security** tab
and choose **Report a vulnerability**. Don't post details in a public issue.
