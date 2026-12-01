#!/usr/bin/env bash
# Throwaway headless GNOME Shell for testing the extension. Everything (dconf,
# extensions, credentials, cache) lives under $NEST, so the real session and
# its settings are untouched.
#   scripts/dev/nested-shell.sh start <nestDir>   -> prints env to source
#   scripts/dev/nested-shell.sh stop  <nestDir>
set -euo pipefail
cmd=$1; NEST=$(realpath -m "$2")
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
case "$cmd" in
start)
    mkdir -p "$NEST"/{cfg,data/gnome-shell/extensions,cache,state}
    glib-compile-schemas "$ROOT/extension/clipcloud@mr-ceo7/schemas"
    # NEST_NO_LINK=1: leave ClipCloud out, e.g. to test install.sh
    [ -n "${NEST_NO_LINK:-}" ] || ln -sfn "$ROOT/extension/clipcloud@mr-ceo7" "$NEST/data/gnome-shell/extensions/clipcloud@mr-ceo7"
    ln -sfn "$ROOT/scripts/dev/unsafe-mode@clipcloud.test" "$NEST/data/gnome-shell/extensions/unsafe-mode@clipcloud.test"
    export XDG_CONFIG_HOME="$NEST/cfg" XDG_DATA_HOME="$NEST/data" XDG_CACHE_HOME="$NEST/cache" XDG_STATE_HOME="$NEST/state"
    unset WAYLAND_DISPLAY DISPLAY DBUS_SESSION_BUS_ADDRESS
    setsid dbus-run-session -- bash -c '
        # D-Bus-activated apps (e.g. the prefs window) must use the test display,
        # never GTK'"'"'s default wayland-0, which is the real session.
        export WAYLAND_DISPLAY=cc-nest GDK_BACKEND=wayland
        dbus-update-activation-environment WAYLAND_DISPLAY GDK_BACKEND
        echo "$DBUS_SESSION_BUS_ADDRESS" > "'"$NEST"'/bus"
        dconf write /org/gnome/shell/enabled-extensions "['"'"'unsafe-mode@clipcloud.test'"'"', '"'"'clipcloud@mr-ceo7'"'"']"
        dconf write /org/gnome/shell/disable-user-extensions false
        dconf write /org/gnome/shell/welcome-dialog-last-shown-version "'"'"'99'"'"'"
        flags=
        for f in --no-x11 --sm-disable; do # dropped in newer GNOME versions
            gnome-shell --help 2>/dev/null | grep -q -e "$f" && flags="$flags $f"
        done
        exec gnome-shell --headless --virtual-monitor 1280x800 --wayland-display cc-nest $flags
    ' > "$NEST/shell.log" 2>&1 &
    echo $! > "$NEST/pid"
    for _ in $(seq 1 100); do [ -s "$NEST/bus" ] && [ -S "${XDG_RUNTIME_DIR}/cc-nest" ] && break; sleep 0.2; done
    echo "export DBUS_SESSION_BUS_ADDRESS='$(cat "$NEST/bus")' WAYLAND_DISPLAY=cc-nest XDG_CONFIG_HOME='$NEST/cfg' XDG_DATA_HOME='$NEST/data' XDG_CACHE_HOME='$NEST/cache'"
    ;;
stop)
    [ -f "$NEST/pid" ] && kill -- -"$(cat "$NEST/pid")" 2>/dev/null || true
    rm -f "$NEST/pid" "$NEST/bus"
    ;;
esac
