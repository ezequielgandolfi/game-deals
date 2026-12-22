#!/usr/bin/env bash
# Installs game-deals as a systemd service on Debian or Ubuntu, from this checkout.
#
#   sudo ./deploy/install.sh
#   sudo ./deploy/install.sh --port 4300 --host 0.0.0.0 --api-key <ITAD key>
#   sudo ./deploy/install.sh --rescan 7
#
# Running it again deploys the checkout over the current install, keeping the database, config and API keys. On an
# update it asks whether to rescan recent deals, so games already stored get what the new version collects.
# The default port (4300) stays clear of zflow, which uses 4000 and 4100 on the same machine.
set -euo pipefail

NODE_MAJOR=24
OPT=/opt/game-deals
DATA=/var/lib/game-deals
ETC=/etc/game-deals
ENV_FILE="$ETC/game-deals.env"
UNIT=/etc/systemd/system/game-deals.service
SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

PORT=""
HOST=""
API_KEY=""
GG_KEY=""
RESCAN=""
UNINSTALL=false
PURGE=false

usage() {
  cat <<'EOF'
Usage: sudo deploy/install.sh [options]

  --api-key <key>   IsThereAnyDeal API key, only needed with "source": "itad" (replaces the stored one)
  --ggdeals-key <key>  GG.deals API key, turns on its prices (replaces the stored one)
  --port <port>     Port the pages are served on (default 4300; only used on the first install)
  --host <address>  Address to listen on (default 0.0.0.0; only used on the first install)
  --rescan <days>   After deploying, rescan the deals of the last <days> days and refresh their games' stats
  --no-rescan       Don't ask about a rescan
  --uninstall       Remove the service, keeping the database and config
  --purge           With --uninstall, also delete the database and config
EOF
}

info() { echo -e "\033[0;32m[game-deals]\033[0m $*"; }
die() {
  echo -e "\033[0;31m[game-deals]\033[0m $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --api-key) API_KEY="${2:-}" && shift ;;
    --ggdeals-key) GG_KEY="${2:-}" && shift ;;
    --port) PORT="${2:-}" && shift ;;
    --host) HOST="${2:-}" && shift ;;
    --rescan) RESCAN="${2:-}" && shift ;;
    --no-rescan) RESCAN=0 ;;
    --uninstall) UNINSTALL=true ;;
    --purge) PURGE=true ;;
    -h | --help) usage && exit 0 ;;
    *) usage >&2 && exit 1 ;;
  esac
  shift
done

[ "$(id -u)" -eq 0 ] || die "Run the installer as root: sudo $0"

if $UNINSTALL; then
  systemctl disable --now game-deals.service 2>/dev/null || true
  rm -f "$UNIT"
  systemctl daemon-reload
  rm -rf "$OPT"
  if $PURGE; then
    rm -rf "$DATA" "$ETC"
    userdel game-deals 2>/dev/null || true
    info "Removed game-deals with its database and config"
  else
    info "Removed game-deals. The database is kept in $DATA and the config in $ETC"
  fi
  exit 0
fi

[ "$(uname -s)" = Linux ] || die "game-deals installs on Linux only"
command -v systemctl >/dev/null && [ -d /run/systemd/system ] || die "game-deals runs as a systemd service, and systemd isn't running"
# shellcheck disable=SC1091
os="$(. /etc/os-release && echo "$ID ${ID_LIKE:-}|${PRETTY_NAME:-$ID}")"
[[ " ${os%%|*} " == *" debian "* || " ${os%%|*} " == *" ubuntu "* ]] ||
  die "This installer supports Debian and Ubuntu, not ${os#*|}"
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) die "game-deals runs on x86_64 and aarch64, not $(uname -m)" ;;
esac
[ -f "$SOURCE/src/main.ts" ] || die "Run the installer from a game-deals checkout"
[ -z "$PORT" ] || [[ "$PORT" =~ ^[0-9]+$ ]] || die "--port takes a number"

first_install=false
[ -f "$ENV_FILE" ] || first_install=true

# CheapShark only looks back 2500 hours (about 104 days). The first install skips the question: its first sync
# already loads the initial lookback.
valid_days() { [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" -le 104 ]; }
if [ -z "$RESCAN" ] && ! $first_install && [ -t 0 ]; then
  read -rp "Rescan recent deals, refreshing the stats of the games in them? [y/N] " answer
  if [[ "$answer" =~ ^[Yy] ]]; then
    while :; do
      read -rp "How many days back? [7] " RESCAN
      RESCAN="${RESCAN:-7}"
      valid_days "$RESCAN" && [ "$RESCAN" -gt 0 ] && break
      echo "Enter a number of days from 1 to 104"
    done
  fi
fi
[ -z "$RESCAN" ] || valid_days "$RESCAN" || die "--rescan takes a number of days from 1 to 104"

missing=()
for cmd in curl tar xz sha256sum ss; do command -v "$cmd" >/dev/null || missing+=("$cmd"); done
if [ ${#missing[@]} -gt 0 ]; then
  info "Installing system packages"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates tar xz-utils coreutils iproute2 >/dev/null
fi

if $first_install; then
  port="${PORT:-4300}"
  if ss -Hltn "sport = :$port" | grep -q .; then
    die "Port $port is already in use (zflow uses 4000 and 4100). Pick another one with --port"
  fi
fi

if ! id game-deals &>/dev/null; then
  info "Creating the game-deals user"
  useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin game-deals
fi
mkdir -p "$OPT" "$DATA" "$ETC"
chown game-deals:game-deals "$DATA"
chmod 750 "$DATA"

# Node is kept next to the app, so it doesn't depend on (or change) the system's or zflow's Node.
latest="$(curl -fsSL "https://nodejs.org/dist/latest-v$NODE_MAJOR.x/SHASUMS256.txt" |
  sed -n "s/.*node-v\([0-9.]*\)-linux-$arch.tar.xz\$/\1/p" | head -1)"
[ -n "$latest" ] || die "Couldn't find the latest Node $NODE_MAJOR release"
current="$("$OPT/node/bin/node" --version 2>/dev/null | tr -d v || true)"
if [ "$current" != "$latest" ]; then
  info "Installing Node $latest"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  name="node-v$latest-linux-$arch.tar.xz"
  curl -fsSL -o "$tmp/$name" "https://nodejs.org/dist/v$latest/$name" || die "Couldn't download Node $latest"
  curl -fsSL -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/v$latest/SHASUMS256.txt" || die "Couldn't download Node's checksums"
  (cd "$tmp" && grep " $name\$" SHASUMS256.txt | sha256sum -c --quiet -) || die "Node $latest failed its checksum"
  rm -rf "$OPT/node.new" && mkdir -p "$OPT/node.new"
  tar -xJf "$tmp/$name" -C "$OPT/node.new" --strip-components=1
  rm -rf "$OPT/node" && mv "$OPT/node.new" "$OPT/node"
fi

info "Deploying the app"
rm -rf "$OPT/app.new" && mkdir -p "$OPT/app.new"
cp -a "$SOURCE/src" "$SOURCE/package.json" "$SOURCE/config.example.json" "$OPT/app.new/"
chown -R root:root "$OPT/app.new"
rm -rf "$OPT/app" && mv "$OPT/app.new" "$OPT/app"

if [ ! -f "$ETC/config.json" ]; then
  install -m 644 "$SOURCE/config.example.json" "$ETC/config.json"
fi
if $first_install; then
  cat >"$ENV_FILE" <<EOF
# HOST and PORT win over the server section of config.json.
HOST=${HOST:-0.0.0.0}
PORT=$port
GAME_DEALS_CONFIG=$ETC/config.json
DB_PATH=$DATA/game-deals.db
ITAD_API_KEY=$API_KEY
GGDEALS_API_KEY=$GG_KEY
EOF
elif [ -n "$API_KEY" ]; then
  sed -i "s|^ITAD_API_KEY=.*|ITAD_API_KEY=$API_KEY|" "$ENV_FILE"
fi
if ! $first_install && [ -n "$GG_KEY" ]; then
  sed -i "/^GGDEALS_API_KEY=/d" "$ENV_FILE"
  echo "GGDEALS_API_KEY=$GG_KEY" >>"$ENV_FILE"
fi
chown root:game-deals "$ENV_FILE"
chmod 640 "$ENV_FILE"

# The service picks this up on its next sync and removes it once the rescan succeeds.
if [ -n "$RESCAN" ] && [ "$RESCAN" -gt 0 ]; then
  echo "$RESCAN" >"$DATA/rescan-days"
  chown game-deals:game-deals "$DATA/rescan-days"
  info "The service will rescan the last $RESCAN days of deals after it starts (progress: journalctl -u game-deals -f)"
fi

install -m 644 "$SOURCE/deploy/game-deals.service" "$UNIT"
systemctl daemon-reload
systemctl enable game-deals.service >/dev/null 2>&1
systemctl restart game-deals.service

# shellcheck disable=SC1090
. "$ENV_FILE"
check_host="$HOST"
case "$check_host" in 0.0.0.0 | :: | "") check_host=127.0.0.1 ;; esac
for _ in $(seq 1 30); do
  if curl -fsS -o /dev/null "http://$check_host:$PORT/health" 2>/dev/null; then
    address="$HOST"
    [ "$address" = 0.0.0.0 ] && address="$(hostname -I 2>/dev/null | awk '{print $1}')"
    info "game-deals is running at http://${address:-localhost}:$PORT"
    info "Settings: $ETC/config.json (then: sudo systemctl restart game-deals). Logs: journalctl -u game-deals -f"
    exit 0
  fi
  sleep 1
done
journalctl -u game-deals -n 30 --no-pager -o cat >&2 || true
die "game-deals didn't start. See: journalctl -u game-deals"
