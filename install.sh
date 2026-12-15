#!/bin/bash
# Registers the TermTabs native messaging host with Firefox and Chromium-based browsers for the current
# user, on macOS and Linux. Pass --uninstall to remove it again.
set -euo pipefail

repo_dir=$(cd "$(dirname "$0")" && pwd)
host_path="$repo_dir/host/termtabs_host.py"
manifest_name="termtabs.json"

case "$(uname -s)" in
    Darwin)
        firefox_dir="$HOME/Library/Application Support/Mozilla/NativeMessagingHosts"
        chromium_profile_dirs=(
            "$HOME/Library/Application Support/Google/Chrome"
            "$HOME/Library/Application Support/Chromium"
            "$HOME/Library/Application Support/BraveSoftware/Brave-Browser"
        )
        ;;
    Linux)
        firefox_dir="$HOME/.mozilla/native-messaging-hosts"
        chromium_profile_dirs=(
            "$HOME/.config/google-chrome"
            "$HOME/.config/chromium"
            "$HOME/.config/BraveSoftware/Brave-Browser"
        )
        ;;
    *)
        echo "TermTabs supports macOS and Linux only." >&2
        exit 1
        ;;
esac

if [ "${1:-}" = "--uninstall" ]; then
    for dir in "$firefox_dir" "${chromium_profile_dirs[@]/%//NativeMessagingHosts}"; do
        if [ -f "$dir/$manifest_name" ]; then
            rm "$dir/$manifest_name"
            echo "Removed $dir/$manifest_name"
        fi
    done
    exit 0
fi

if ! /usr/bin/python3 -c 'import sys; sys.exit(sys.version_info < (3, 9))' 2>/dev/null; then
    echo "TermTabs needs Python 3.9 or newer at /usr/bin/python3." >&2
    echo "On macOS, install the Command Line Tools with: xcode-select --install" >&2
    exit 1
fi
chmod +x "$host_path"

# Chrome derives an unpacked extension's ID from the manifest's public key
chrome_extension_id=$(/usr/bin/python3 - "$repo_dir/extension/manifest.json" <<'EOF'
import base64, hashlib, json, sys
key = json.load(open(sys.argv[1]))["key"]
digest = hashlib.sha256(base64.b64decode(key)).hexdigest()[:32]
print("".join(chr(ord("a") + int(c, 16)) for c in digest))
EOF
)

write_manifest() {
    local dir=$1 allowed=$2
    mkdir -p "$dir"
    cat > "$dir/$manifest_name" <<EOF
{
  "name": "termtabs",
  "description": "TermTabs pty host",
  "path": "$host_path",
  "type": "stdio",
  $allowed
}
EOF
    echo "Wrote $dir/$manifest_name"
}

write_manifest "$firefox_dir" '"allowed_extensions": ["termtabs@bywatersolutions.com"]'

# Only browsers that have been run, so this doesn't create folders for browsers that aren't installed
for profile_dir in "${chromium_profile_dirs[@]}"; do
    if [ -d "$profile_dir" ]; then
        write_manifest "$profile_dir/NativeMessagingHosts" "\"allowed_origins\": [\"chrome-extension://$chrome_extension_id/\"]"
    fi
done
