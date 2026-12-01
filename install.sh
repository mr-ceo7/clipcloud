#!/usr/bin/env bash
# ==============================================================================
# ClipCloud installer: GNOME Shell extension (run on each desktop machine)
#   curl -fsSL https://raw.githubusercontent.com/mr-ceo7/clipcloud/main/install.sh | bash
# ==============================================================================
set -euo pipefail

REPO="mr-ceo7/clipcloud"
BRANCH="${CLIPCLOUD_BRANCH:-main}"
UUID="clipcloud@mr-ceo7"
SUPPORTED_SHELLS="48 49"

say() { printf '%s\n' "$*"; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

say "=== Installing ClipCloud (GNOME extension) ==="

for cmd in gnome-shell gnome-extensions tar; do
    command -v "$cmd" >/dev/null 2>&1 || die "'$cmd' not found. ClipCloud needs GNOME Shell (${SUPPORTED_SHELLS// / or })."
done
shell_major="$(gnome-shell --version | grep -oE '[0-9]+' | head -1)"
case " $SUPPORTED_SHELLS " in
    *" $shell_major "*) ;;
    *) die "this is GNOME Shell $shell_major; ClipCloud currently supports GNOME Shell ${SUPPORTED_SHELLS// / and } only." ;;
esac

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# From a local clone, use it; otherwise download the source from GitHub.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/extension/$UUID/metadata.json" ]; then
    say "Installing from local repository..."
    src="$SCRIPT_DIR/extension/$UUID"
else
    say "Downloading ClipCloud from GitHub..."
    url="https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz"
    if command -v curl >/dev/null 2>&1; then curl -fsSL "$url" -o "$work/src.tar.gz"
    elif command -v wget >/dev/null 2>&1; then wget -qO "$work/src.tar.gz" "$url"
    else die "neither curl nor wget was found."; fi
    tar -xzf "$work/src.tar.gz" -C "$work"
    src="$(find "$work" -maxdepth 3 -type d -path "*/extension/$UUID" | head -1)"
    [ -n "$src" ] || die "downloaded archive does not contain the extension."
fi

gnome-extensions pack "$src" --extra-source=lib --out-dir="$work" --force >/dev/null
gnome-extensions install --force "$work/$UUID.shell-extension.zip"

# A freshly installed extension is unknown to a running Wayland session, so
# `gnome-extensions enable` can fail; fall back to the setting it would change.
if ! gnome-extensions enable "$UUID" 2>/dev/null; then
    current="$(gsettings get org.gnome.shell enabled-extensions)"
    case "$current" in
        *"'$UUID'"*) ;;
        "@as []"|"[]") gsettings set org.gnome.shell enabled-extensions "['$UUID']" ;;
        *) gsettings set org.gnome.shell enabled-extensions "${current%]}, '$UUID']" ;;
    esac
fi

say ""
say "ClipCloud is installed and enabled."
if gsettings get org.gnome.shell enabled-extensions | grep -q "clipboard-indicator@tudmotu.com"; then
    say ""
    say "Note: Clipboard Indicator is also enabled and uses the same Super+V shortcut."
    say "      To switch it off:  gnome-extensions disable clipboard-indicator@tudmotu.com"
fi
say ""
say "Next:"
if [ "${XDG_SESSION_TYPE:-}" = "wayland" ]; then
    say "  1. Log out and back in (Wayland loads new extensions at login)."
else
    say "  1. Press Alt+F2, type r, press Enter (or log out and back in)."
fi
say "  2. Click the clipboard icon in the top bar > Settings, and connect to your server."
say "     No server yet? See https://github.com/$REPO#run-your-server"
