#!/usr/bin/env bash
# ==============================================================================
# ClipCloud uninstaller: removes the GNOME extension from this machine.
#   bash uninstall.sh            keep this machine's pairing and cache
#   bash uninstall.sh --purge    also delete pairing, cache and settings
# History on your server and other devices is not touched. To cut this machine
# off from the server, remove it in Settings > Devices on another device.
# ==============================================================================
set -euo pipefail
UUID="clipcloud@mr-ceo7"

echo "=== Uninstalling ClipCloud ==="
gnome-extensions disable "$UUID" 2>/dev/null || true
if gnome-extensions uninstall "$UUID" 2>/dev/null; then
    echo "Extension removed."
else
    rm -rf "${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$UUID"
    echo "Extension files removed."
fi

if [ "${1:-}" = "--purge" ]; then
    rm -rf "${XDG_CONFIG_HOME:-$HOME/.config}/clipcloud" "${XDG_CACHE_HOME:-$HOME/.cache}/clipcloud"
    dconf reset -f /org/gnome/shell/extensions/clipcloud/ 2>/dev/null || true
    echo "Pairing, cache and settings deleted."
else
    echo "Pairing and cache kept (run with --purge to delete them)."
fi
