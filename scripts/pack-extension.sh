#!/usr/bin/env bash
# Builds dist/clipcloud@mr-ceo7.shell-extension.zip for installing on any GNOME 48 machine.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EXT="$ROOT/extension/clipcloud@mr-ceo7"
glib-compile-schemas --strict "$EXT/schemas"
mkdir -p "$ROOT/dist"
gnome-extensions pack "$EXT" --extra-source=lib --out-dir="$ROOT/dist" --force
echo "built $ROOT/dist/clipcloud@mr-ceo7.shell-extension.zip"
