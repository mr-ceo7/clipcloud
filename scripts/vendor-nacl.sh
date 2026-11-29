#!/usr/bin/env bash
# Copies TweetNaCl 1.0.3 (public domain) from server/node_modules into the
# extension (wrapped as an ES module for GJS) and the PWA (classic script).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/server/node_modules/tweetnacl"
EXPECTED_SHA=6bcd37a3b20dce913f82d4b23e4e2b661058b4b953df8a3f8c45d56ac4f72447

[ -f "$SRC/nacl-fast.js" ] || { echo "run 'npm install' in server/ first" >&2; exit 1; }
echo "$EXPECTED_SHA  $SRC/nacl-fast.js" | sha256sum -c --quiet -

# GJS: the library's wrapper references `self`/`module`; replace the last line
# so it fills a local object we export. Its built-in PRNG probe finds neither
# `self.crypto` nor `require` under GJS, so lib/crypto.js installs one that
# reads /dev/urandom.
EXT_LIB="$ROOT/extension/clipcloud@mr-ceo7/lib"
mkdir -p "$EXT_LIB"
{
    echo '// TweetNaCl 1.0.3 (nacl-fast.js), public domain. Wrapped as an ES module by scripts/vendor-nacl.sh.'
    echo 'const nacl = {};'
    sed '$d' "$SRC/nacl-fast.js"
    echo '})(nacl);'
    echo 'export default nacl;'
} > "$EXT_LIB/nacl.js"
tail -n1 "$SRC/nacl-fast.js" | grep -q '^})(typeof module' || { echo "unexpected nacl-fast.js footer" >&2; exit 1; }

mkdir -p "$ROOT/server/public/vendor"
cp "$SRC/nacl-fast.min.js" "$ROOT/server/public/vendor/nacl-fast.min.js"
echo "vendored tweetnacl into extension/lib/nacl.js and server/public/vendor/"
