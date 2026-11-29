# Security

ClipCloud is built so that the server you sync through cannot read your clipboard.
This page says exactly what that covers and what it doesn't.

## Keys and pairing

- The first device creates a random 256-bit **sync key**. It never leaves your devices
  except inside a setup code.
- The **pairing secret** (`PAIR_SECRET` on the server) lets a new device register and get its
  own **device token**. The server stores only a SHA-256 hash of each token.
- A **setup code** (`cc1.…`) is the server address, the pairing secret and the sync key,
  base64url-encoded. It is not encrypted: whoever holds it can join and read your history.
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

## Losing a device

Remove it in **Settings → Devices** on any other device. Its token stops working at once
and its live connection is closed. The removed device still has the sync key, though, so it
could decrypt history it already downloaded. If you think the key itself is exposed, start
over: stop the server, delete the `clipcloud_clipcloud-data` volume, set up a first device
again to create a new key, and re-join the others with the new setup code.

## What ClipCloud does not protect against

- Malware running as your user on a connected computer, or on the phone's browser.
- Someone who obtains a setup code.
- Your server operator learning *when* and *how much* you copy (see the table above).
- Your own reverse proxy logging request paths. The bundled Caddy keeps no access log, and
  item contents never appear in URLs anyway.

## Reporting a problem

Please report vulnerabilities privately: on GitHub, open the repository's **Security** tab
and choose **Report a vulnerability**. Don't post details in a public issue.
