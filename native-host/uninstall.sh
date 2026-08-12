#!/bin/bash
# Removes the Ping Tool native-messaging helper registration and installed copy.
HOST_NAME="com.pingtool.host"

TARGETS=(
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  "$HOME/Library/Application Support/Google/Chrome Beta/NativeMessagingHosts"
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
)

for T in "${TARGETS[@]}"; do
  F="$T/$HOST_NAME.json"
  if [ -f "$F" ]; then rm -f "$F"; echo "Removed $F"; fi
done

rm -rf "$HOME/Library/Application Support/PingToolHelper"
echo "Removed helper install dir."
rm -f "$HOME/Library/Logs/PingToolHelper.log"
echo "Done."
