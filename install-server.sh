#!/usr/bin/env bash
# ==============================================================================
# ClipCloud installer: sync server (run on the Linux server that will host it)
#   curl -fsSL https://raw.githubusercontent.com/mr-ceo7/clipcloud/main/install-server.sh | bash
#
# Needs Docker with the compose plugin. Settings can be passed as environment
# variables instead of answering prompts:
#   CLIPCLOUD_DOMAIN=clip.example.com   public hostname (DNS must point here)
#   CLIPCLOUD_MODE=https|proxy          https: bundled Caddy gets a certificate
#                                       proxy: you already run a reverse proxy
#   CLIPCLOUD_DIR=~/clipcloud-server    install location
# Running it again updates the server and keeps your settings and data.
# ==============================================================================
set -euo pipefail

REPO="mr-ceo7/clipcloud"
BRANCH="${CLIPCLOUD_BRANCH:-main}"
DIR="${CLIPCLOUD_DIR:-$HOME/clipcloud-server}"

say() { printf '%s\n' "$*"; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }
ask() { # ask "Question" default -> answer (reads the terminal even under curl | bash)
    local reply=""
    if [ -r /dev/tty ]; then read -r -p "$1 " reply < /dev/tty || true; fi
    printf '%s' "${reply:-$2}"
}
port_busy() { ss -ltnH 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$1\$"; }

say "=== Installing ClipCloud server into $DIR ==="

command -v docker >/dev/null 2>&1 || die "Docker is required: https://docs.docker.com/engine/install/"
docker compose version >/dev/null 2>&1 || die "the Docker compose plugin is required (docker compose)."
docker info >/dev/null 2>&1 || die "cannot talk to Docker. Add yourself to the docker group or run with sudo."
command -v openssl >/dev/null 2>&1 || die "openssl is required to generate the pairing secret."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/server/Dockerfile" ] && [ -f "$SCRIPT_DIR/deploy/docker-compose.yml" ]; then
    say "Using local repository..."
    src="$SCRIPT_DIR"
else
    say "Downloading ClipCloud from GitHub..."
    url="https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz"
    if command -v curl >/dev/null 2>&1; then curl -fsSL "$url" -o "$work/src.tar.gz"
    elif command -v wget >/dev/null 2>&1; then wget -qO "$work/src.tar.gz" "$url"
    else die "neither curl nor wget was found."; fi
    tar -xzf "$work/src.tar.gz" -C "$work"
    src="$(dirname "$(find "$work" -maxdepth 3 -type f -path '*/server/Dockerfile' | head -1)")/.."
    [ -f "$src/deploy/docker-compose.yml" ] || die "downloaded archive is incomplete."
fi

mkdir -p "$DIR/deploy"
rm -rf "$DIR/server"
cp -R "$src/server" "$DIR/server"
rm -rf "$DIR/server/node_modules" "$DIR/server/data" "$DIR/server/test"
cp "$src/deploy/docker-compose.yml" "$src/deploy/Caddyfile" "$src/deploy/.env.example" "$DIR/deploy/"

ENV="$DIR/deploy/.env"
fresh=0
if [ -f "$ENV" ]; then
    say "Keeping existing settings in $ENV"
else
    fresh=1
    domain="${CLIPCLOUD_DOMAIN:-}"
    [ -n "$domain" ] || domain="$(ask 'Public hostname for ClipCloud (e.g. clip.example.com):' '')"
    domain="${domain#https://}"; domain="${domain#http://}"; domain="${domain%%/*}"
    [ -n "$domain" ] || die "a hostname is required (set CLIPCLOUD_DOMAIN)."

    mode="${CLIPCLOUD_MODE:-}"
    if [ -z "$mode" ]; then
        if port_busy 80 || port_busy 443; then
            say "Ports 80/443 are already in use here, so another web server is running."
            mode="$(ask 'Use your existing reverse proxy (proxy) or the bundled Caddy (https)? [proxy]' proxy)"
        else
            mode="https"
        fi
    fi
    case "$mode" in https|proxy) ;; *) die "CLIPCLOUD_MODE must be https or proxy" ;; esac

    secret="$(openssl rand -base64 32)"
    profiles=""; [ "$mode" = https ] && profiles="https"
    sed -e "s|^PAIR_SECRET=.*|PAIR_SECRET=$secret|" \
        -e "s|^CLIPCLOUD_DOMAIN=.*|CLIPCLOUD_DOMAIN=$domain|" \
        -e "s|^COMPOSE_PROFILES=.*|COMPOSE_PROFILES=$profiles|" \
        "$DIR/deploy/.env.example" > "$ENV"
    for v in HTTP_PORT HTTPS_PORT CLIPCLOUD_BIND; do
        [ -n "${!v:-}" ] && { grep -v "^$v=" "$ENV" > "$ENV.tmp"; printf '%s=%s\n' "$v" "${!v}" >> "$ENV.tmp"; mv "$ENV.tmp" "$ENV"; }
    done
    chmod 600 "$ENV"
fi

say "Building and starting containers (first run takes a minute)..."
(cd "$DIR/deploy" && docker compose up -d --build --remove-orphans)

cid="$(cd "$DIR/deploy" && docker compose ps -q clipcloud)"
for _ in $(seq 1 60); do
    [ "$(docker inspect --format '{{.State.Health.Status}}' "$cid" 2>/dev/null)" = healthy ] && break
    sleep 1
done
[ "$(docker inspect --format '{{.State.Health.Status}}' "$cid")" = healthy ] || die "server did not become healthy. Check: cd $DIR/deploy && docker compose logs"

domain="$(sed -n 's/^CLIPCLOUD_DOMAIN=//p' "$ENV")"
profiles="$(sed -n 's/^COMPOSE_PROFILES=//p' "$ENV")"
bind="$(sed -n 's/^CLIPCLOUD_BIND=//p' "$ENV")"

say ""
say "ClipCloud server is running."
if [ "$profiles" = https ]; then
    say "  Address:  https://$domain  (Caddy fetches the certificate on first visit;"
    say "            the hostname's DNS must point at this server and ports 80/443 must be reachable)"
else
    say "  Point your reverse proxy for https://$domain at http://${bind:-127.0.0.1:8787}"
    say "  It must pass WebSocket upgrades on /ws and allow request bodies up to 20 MB."
fi
if [ "$fresh" = 1 ]; then
    say ""
    say "  Pairing secret (enter it when you set up your first device; it is also in $ENV):"
    say "    $(sed -n 's/^PAIR_SECRET=//p' "$ENV")"
fi
say ""
say "Update later by running this installer again. Data lives in the Docker volume clipcloud_clipcloud-data."
