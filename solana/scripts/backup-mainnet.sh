#!/bin/bash
# macOS only. The system prompts for the password. No wallet CLI or network access.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
folder="$HOME/.config/agent-garden/mainnet"
files=(addresses.json deployer-keypair.json program-keypair.json)
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $# == 0 ]] || fail "Run this script without arguments. Use the macOS password dialog."
for dir in "$HOME/.config/agent-garden" "$folder"; do
  [[ -d "$dir" && ! -L "$dir" && $(stat -f '%u:%Lp' "$dir") == "$UID:700" ]] ||
    fail "Check ownership and private permissions on $dir."
done
shopt -s nullglob dotglob
entries=("$folder"/*)
[[ ${#entries[@]} == ${#files[@]} ]] || fail "Unexpected folder contents. Check the mainnet folder before backing up."
for file in "${files[@]}"; do
  path="$folder/$file"
  [[ -f "$path" && ! -L "$path" && $(stat -f '%u:%Lp:%l' "$path") == "$UID:600:1" ]] ||
    fail "Check ownership and permissions on $file."
done

dest="$HOME/AgentGarden-mainnet-$(date +%Y%m%d-%H%M%S).dmg"
[[ ! -e "$dest" && ! -L "$dest" ]] || fail "Backup already exists."
printf '%s\n' "Choose a unique password in the macOS dialog. Keep it separate from the backup."
/usr/bin/hdiutil create -quiet -encryption AES-256 -agentpass -format UDZO \
  -volname "AgentGarden Backup" -srcfolder "$folder" "$dest"
chmod 600 "$dest"
/usr/bin/hdiutil isencrypted "$dest" | grep -q '^encrypted: YES' || fail "Could not confirm disk image encryption."

point=$(mktemp -d /private/tmp/agentgarden.XXXXXXXX)
mounted=false
cleanup() {
  if [[ $mounted == true ]]; then
    /usr/bin/hdiutil detach -quiet "$point" || { echo "Eject AgentGarden Backup manually." >&2; return 1; }
  fi
  rmdir "$point" 2>/dev/null || true
}
trap cleanup EXIT
printf '%s\n' "Reopen the backup to verify it. Enter the same password if asked."
/usr/bin/hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$point" -agentpass "$dest"
mounted=true
for file in "${files[@]}"; do
  cmp -s "$folder/$file" "$point/$file" || fail "Backup verification failed for $file."
done
cleanup
trap - EXIT
printf 'Backup verified and ejected. Copy this encrypted file to an offline drive.\n%s\n' "$dest"
