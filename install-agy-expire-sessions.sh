#!/bin/bash
# Install/reload just the nightly agy job. Preview with agy-expire-sessions.py --dry-run.
set -euo pipefail
repo="$(cd -- "$(dirname -- "$0")" && pwd -P)"
label=com.jpaddison.agy-expire-sessions
domain="gui/$(id -u)"
log_dir="$HOME/.local/share/agy-expire-sessions"
plist="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p "$HOME/.local/bin" "$HOME/Library/LaunchAgents" "$log_dir"
# Hard links for App Management and Background Tasks Management (newcomputer.bash).
ln -f "$repo/agy-expire-sessions.py" "$HOME/.local/bin/agy-expire-sessions.py"
ln -f "$repo/$label.plist" "$plist"
/usr/bin/plutil -lint "$plist"
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$label"
fi
launchctl enable "$domain/$label"
launchctl bootstrap "$domain" "$plist"
echo "Installed $label for 3:15am daily. Logs in $log_dir"
