#!/usr/bin/env bash
set -euo pipefail

# One-command deployment for the standalone 24/7 Muse Auto-Approval Daemon
# Usage:
#   bash scripts/deploy-muse-approval-daemon.sh <user@host> [ssh_port] [remote_dir]
#   bash scripts/deploy-muse-approval-daemon.sh --sync-only <user@host> [ssh_port] [remote_dir]

SYNC_ONLY=0
if [[ "${1:-}" == "--sync-only" ]]; then
  SYNC_ONLY=1
  shift
fi

TARGET="${1:-}"
SSH_PORT="${2:-22}"
REMOTE_DIR="${3:-~/muse-approval-daemon}"

if [[ -z "$TARGET" ]]; then
  echo "Usage:"
  echo "  bash scripts/deploy-muse-approval-daemon.sh <user@host> [ssh_port] [remote_dir]"
  echo "  bash scripts/deploy-muse-approval-daemon.sh --sync-only <user@host> [ssh_port] [remote_dir]"
  exit 1
fi

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="$PROJECT_DIR/data"
CLOUD_JSON="$DATA_DIR/muse-cloud.json"
RULES_JSON="$DATA_DIR/muse-approval-rules.json"

if [[ ! -f "$CLOUD_JSON" ]]; then
  echo "Error: $CLOUD_JSON not found. Please sign in at least one Muse account in Tynk first." >&2
  exit 1
fi

if [[ ! "$TARGET" =~ ^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$ ]]; then
  echo "Error: Invalid SSH target '$TARGET' (expected user@host)" >&2
  exit 1
fi
if [[ ! "$SSH_PORT" =~ ^[0-9]+$ ]] || (( SSH_PORT < 1 || SSH_PORT > 65535 )); then
  echo "Error: Invalid SSH port '$SSH_PORT'" >&2
  exit 1
fi
if [[ ! "$REMOTE_DIR" =~ ^(~|/)[a-zA-Z0-9._/-]*$ ]] || [[ "$REMOTE_DIR" == *".."* ]]; then
  echo "Error: Invalid remote directory '$REMOTE_DIR'" >&2
  exit 1
fi

SSH_OPTS=(-F /dev/null -p "$SSH_PORT" -o StrictHostKeyChecking=accept-new)
SCP_OPTS=(-F /dev/null -P "$SSH_PORT" -o StrictHostKeyChecking=accept-new)
if [[ "$(uname -s)" == "Darwin" ]]; then
  SSH_OPTS+=(-o UseKeychain=yes)
  SCP_OPTS+=(-o UseKeychain=yes)
fi
if [[ -n "${SSH_IDENTITY_FILE:-}" ]]; then
  SSH_OPTS+=(-i "$SSH_IDENTITY_FILE")
  SCP_OPTS+=(-i "$SSH_IDENTITY_FILE")
fi

resolve_remote_dir() {
  ssh "${SSH_OPTS[@]}" -- "$TARGET" bash -s -- "$REMOTE_DIR" <<'RESOLVE_EOF'
set -euo pipefail
dir="$1"
case "$dir" in
  "~") printf '%s\n' "$HOME" ;;
  "~/"*) printf '%s/%s\n' "$HOME" "${dir#\~/}" ;;
  /*) printf '%s\n' "$dir" ;;
  *) echo "Invalid remote dir" >&2; exit 1 ;;
esac
RESOLVE_EOF
}

if [[ "$SYNC_ONLY" -eq 1 ]]; then
  echo "Syncing muse-cloud.json & muse-approval-rules.json to $TARGET:$REMOTE_DIR/data/ ..."
  RESOLVED_DIR="$(resolve_remote_dir)"
  ssh "${SSH_OPTS[@]}" -- "$TARGET" bash -s -- "$RESOLVED_DIR" <<'MK_EOF'
set -euo pipefail
mkdir -p "$1/data" && chmod 700 "$1/data"
MK_EOF
  scp "${SCP_OPTS[@]}" -- "$CLOUD_JSON" "$TARGET:$RESOLVED_DIR/data/muse-cloud.json"
  if [[ -f "$RULES_JSON" ]]; then
    scp "${SCP_OPTS[@]}" -- "$RULES_JSON" "$TARGET:$RESOLVED_DIR/data/muse-approval-rules.json"
  fi
  ssh "${SSH_OPTS[@]}" -- "$TARGET" bash -s -- "$RESOLVED_DIR" <<'RELOAD_EOF'
set -euo pipefail
chmod 600 "$1/data/muse-cloud.json"
[[ ! -f "$1/data/muse-approval-rules.json" ]] || chmod 600 "$1/data/muse-approval-rules.json"
(sudo -n systemctl reload-or-restart muse-approval-daemon 2>/dev/null || systemctl reload-or-restart muse-approval-daemon 2>/dev/null || systemctl --user reload-or-restart muse-approval-daemon 2>/dev/null || pkill -HUP -f 'approval-daemon.js' 2>/dev/null || true)
RELOAD_EOF
  echo "✅ Synced Muse accounts & approval rules to $TARGET."
  exit 0
fi

echo "1/4 Building server..."
cd "$PROJECT_DIR"
npm run build --workspace=server

STAGE_DIR="$(mktemp -d)"
ARCHIVE="$STAGE_DIR/muse-approval-bundle.tar.gz"
trap 'rm -rf "$STAGE_DIR"' EXIT

BUNDLE="$STAGE_DIR/bundle"
mkdir -p "$BUNDLE/dist/muse-cloud" "$BUNDLE/node_modules" "$BUNDLE/data"

cat > "$BUNDLE/package.json" <<'EOF'
{
  "name": "muse-approval-daemon",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node dist/muse-cloud/approval-daemon.js"
  }
}
EOF

cp "$PROJECT_DIR/server/dist/data-dir.js" "$BUNDLE/dist/"
cp "$PROJECT_DIR/server/dist/net-proxy.js" "$BUNDLE/dist/"
cp "$PROJECT_DIR/server/dist/cloud-command.js" "$BUNDLE/dist/"
cp "$PROJECT_DIR/server/dist/muse-cloud/"*.js "$BUNDLE/dist/muse-cloud/"

# Copy pure-JS zod dependency directly (no npm install needed on remote server)
if [[ -d "$PROJECT_DIR/node_modules/zod" ]]; then
  cp -R "$PROJECT_DIR/node_modules/zod" "$BUNDLE/node_modules/zod"
elif [[ -d "$PROJECT_DIR/server/node_modules/zod" ]]; then
  cp -R "$PROJECT_DIR/server/node_modules/zod" "$BUNDLE/node_modules/zod"
else
  echo "Error: Could not locate zod in node_modules" >&2
  exit 1
fi

cp "$CLOUD_JSON" "$BUNDLE/data/muse-cloud.json"
if [[ -f "$RULES_JSON" ]]; then
  cp "$RULES_JSON" "$BUNDLE/data/muse-approval-rules.json"
fi
chmod 700 "$BUNDLE/data"
chmod 600 "$BUNDLE/data/"*.json

tar -czf "$ARCHIVE" -C "$BUNDLE" .

echo "2/4 Uploading minimal daemon bundle to $TARGET:$REMOTE_DIR (via private SSH stream)..."
RESOLVED_DIR="$(resolve_remote_dir)"
ssh "${SSH_OPTS[@]}" -- "$TARGET" bash -s -- "$RESOLVED_DIR" <<'STREAM_EOF' < "$ARCHIVE"
set -euo pipefail
umask 077
mkdir -p "$1"
tar -xzf - -C "$1"
chmod 700 "$1/data"
chmod 600 "$1/data/"*.json 2>/dev/null || true
STREAM_EOF

echo "3/4 Installing isolated Node 24 (if needed) and configuring service..."
ssh "${SSH_OPTS[@]}" -- "$TARGET" bash -s -- "$RESOLVED_DIR" "${MUSE_PROXY_DEFAULT:-}" <<'REMOTE_EOF'
set -euo pipefail
REMOTE_DIR="$1"
DEFAULT_MUSE_PROXY="${2:-}"
NODE_VERSION="24.16.0"

mkdir -p "$REMOTE_DIR"
chmod 700 "$REMOTE_DIR/data"
chmod 600 "$REMOTE_DIR/data/"*.json 2>/dev/null || true

# Resolve or install isolated Node 24 under $REMOTE_DIR/node
NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [[ "$MAJOR" -ge 24 ]]; then
    NODE_BIN="$(command -v node)"
  fi
fi

if [[ -z "$NODE_BIN" && -x "$REMOTE_DIR/node/bin/node" ]]; then
  NODE_BIN="$REMOTE_DIR/node/bin/node"
fi

if [[ -z "$NODE_BIN" ]]; then
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) NODE_ARCH="x64" ;;
    aarch64|arm64) NODE_ARCH="arm64" ;;
    *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
  esac
  NODE_TAR="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
  echo "Downloading isolated Node.js v${NODE_VERSION} (${NODE_ARCH})..."
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TAR}" -o "/tmp/${NODE_TAR}"
  rm -rf "$REMOTE_DIR/node"
  mkdir -p "$REMOTE_DIR/node"
  tar -xJf "/tmp/${NODE_TAR}" -C "$REMOTE_DIR/node" --strip-components=1
  rm -f "/tmp/${NODE_TAR}"
  NODE_BIN="$REMOTE_DIR/node/bin/node"
fi

echo "Using Node: $NODE_BIN ($("$NODE_BIN" -v))"

if [[ ! -f "$REMOTE_DIR/.env" ]]; then
  cat > "$REMOTE_DIR/.env" <<ENVEOF
# Optional outbound proxy (e.g. your US static IP proxy address).
# Supports http://, https://, socks5://, socks5h:// (with optional user:pass).
MUSE_PROXY=${DEFAULT_MUSE_PROXY:-}
MUSE_FORCE_ALL_SESSIONS=1
TYNK_DATA_DIR=./data
ENVEOF
  chmod 600 "$REMOTE_DIR/.env"
fi

# Helper watchdog script (useful for non-systemd environments)
cat > "$REMOTE_DIR/run-watchdog.sh" <<WDEOF
#!/usr/bin/env bash
set -u
cd "$REMOTE_DIR"
while true; do
  "$NODE_BIN" "$REMOTE_DIR/dist/muse-cloud/approval-daemon.js" >> "$REMOTE_DIR/daemon.log" 2>&1
  sleep 5
done
WDEOF
chmod 700 "$REMOTE_DIR/run-watchdog.sh"

# Install systemd service (root, passwordless sudo, user systemd, or watchdog fallback)
RUN_USER="$(id -un)"
UNIT_CONTENT="[Unit]
Description=Tynk Muse 24/7 Auto-Approval Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$REMOTE_DIR
EnvironmentFile=$REMOTE_DIR/.env
ExecStart=$NODE_BIN $REMOTE_DIR/dist/muse-cloud/approval-daemon.js
ExecReload=/bin/kill -HUP \$MAINPID
Restart=always
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target"

if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]] && [[ "$(id -u)" -eq 0 ]]; then
  printf '%s\n' "$UNIT_CONTENT" > /etc/systemd/system/muse-approval-daemon.service
  systemctl daemon-reload
  systemctl enable muse-approval-daemon.service
  systemctl restart muse-approval-daemon.service
  echo "MODE=systemd-root"
elif command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]] && sudo -n true 2>/dev/null; then
  printf '%s\n' "$UNIT_CONTENT" | sudo tee /etc/systemd/system/muse-approval-daemon.service >/dev/null
  sudo systemctl daemon-reload
  sudo systemctl enable muse-approval-daemon.service
  sudo systemctl restart muse-approval-daemon.service
  echo "MODE=systemd-sudo"
elif command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]] && systemctl --user status >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  printf '%s\n' "$UNIT_CONTENT" | sed '/^User=/d; s/^WantedBy=multi-user.target/WantedBy=default.target/' > "$HOME/.config/systemd/user/muse-approval-daemon.service"
  systemctl --user daemon-reload
  systemctl --user enable muse-approval-daemon.service
  systemctl --user restart muse-approval-daemon.service
  loginctl enable-linger "$RUN_USER" 2>/dev/null || true
  echo "MODE=systemd-user"
else
  pkill -f "$REMOTE_DIR/run-watchdog.sh" 2>/dev/null || true
  pkill -f "$REMOTE_DIR/dist/muse-cloud/approval-daemon.js" 2>/dev/null || true
  nohup "$REMOTE_DIR/run-watchdog.sh" >/dev/null 2>&1 &
  echo "MODE=watchdog"
fi
REMOTE_EOF

echo ""
echo "4/4 ✅ Deployment complete!"
echo ""
echo "Next steps on $TARGET:"
echo "  1. Set your US exit proxy in $REMOTE_DIR/.env:"
echo "       ssh -p $SSH_PORT $TARGET \"nano $REMOTE_DIR/.env\""
echo "     (set MUSE_PROXY=socks5://user:pass@US_IP:PORT or http://user:pass@US_IP:PORT)"
echo "  2. Restart & verify outbound US IP + Muse watchers in logs:"
echo "       ssh -p $SSH_PORT $TARGET \"systemctl restart muse-approval-daemon && journalctl -u muse-approval-daemon -n 30 -f\""
echo "  3. Whenever you refresh a Muse cookie on Mac later, re-sync in 1 second:"
echo "       bash scripts/deploy-muse-approval-daemon.sh --sync-only $TARGET $SSH_PORT $REMOTE_DIR"
