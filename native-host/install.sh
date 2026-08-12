#!/bin/bash
# Registers the Ping Tool native-messaging helper for Chrome, Brave and Chromium.
# Usage: ./install.sh <EXTENSION_ID>
#   Get <EXTENSION_ID> from chrome://extensions after loading the unpacked extension.
#
# The helper is COPIED into ~/Library/Application Support/PingToolHelper because
# macOS privacy protection (TCC) blocks browsers from launching executables that
# live under ~/Documents, ~/Desktop, or ~/Downloads — which shows up as
# "Native host has exited" the instant you click Start.

set -e

EXT_ID="$1"
HOST_NAME="com.pingtool.host"

if [ -z "$EXT_ID" ]; then
  echo "Usage: ./install.sh <EXTENSION_ID>"
  echo "  Load the extension at chrome://extensions (Developer mode > Load unpacked),"
  echo "  copy its ID, then run this script with that ID."
  exit 1
fi

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC_HOST="$SRC_DIR/ping_host.py"

if [ ! -f "$SRC_HOST" ]; then
  echo "Error: ping_host.py not found next to this script ($SRC_HOST)"
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1 && ! /usr/bin/python3 --version >/dev/null 2>&1; then
  echo "Error: no python3 found. Install it (e.g. 'xcode-select --install') and retry."
  exit 1
fi

# Copy the helper to a non-TCC-protected location and run it from there.
INSTALL_DIR="$HOME/Library/Application Support/PingToolHelper"
HOST_PATH="$INSTALL_DIR/ping_host.py"
mkdir -p "$INSTALL_DIR"
cp "$SRC_HOST" "$HOST_PATH"
chmod +x "$HOST_PATH"
echo "Helper installed to: $HOST_PATH"

MANIFEST=$(cat <<EOF
{
  "name": "$HOST_NAME",
  "description": "Ping Tool native helper",
  "path": "$HOST_PATH",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
EOF
)

TARGETS=(
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  "$HOME/Library/Application Support/Google/Chrome Beta/NativeMessagingHosts"
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
)

for T in "${TARGETS[@]}"; do
  PARENT="$(dirname "$T")"
  if [ -d "$PARENT" ] || [[ "$T" == *"/Google/Chrome/"* ]] || [[ "$T" == *"/Brave-Browser/"* ]]; then
    mkdir -p "$T"
    printf '%s\n' "$MANIFEST" > "$T/$HOST_NAME.json"
    echo "Registered -> $T/$HOST_NAME.json"
  fi
done

echo ""
echo "Done. Helper '$HOST_NAME' registered for extension ID: $EXT_ID"
echo "Reopen the Ping Tool popup and click Start — no browser restart needed."
echo "If it still fails, check the log: ~/Library/Logs/PingToolHelper.log"
