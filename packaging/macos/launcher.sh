#!/bin/sh
set -eu
# Registration also covers a package installed before any user had signed in.
uid=$(id -u)
if ! launchctl print "gui/$uid/tv.getportico.server.service" >/dev/null 2>&1; then
 contents="$(cd -P -- "$(dirname -- "$0")/.." && pwd)"
 agents="$HOME/Library/LaunchAgents"
 logs="$HOME/Library/Logs/Portico"
 mkdir -p "$agents" "$logs"
 chmod 700 "$logs"
 plist="$agents/tv.getportico.server.service.plist"
 awk -v home="$HOME" '
{
  while ((idx = index($0, "__PORTICO_HOME__")) > 0) {
    $0 = substr($0, 1, idx - 1) home substr($0, idx + 16)
  }
  print
}' "$contents/Resources/launchd/tv.getportico.server.service.plist" > "$plist.tmp"
 chmod 644 "$plist.tmp"
 mv "$plist.tmp" "$plist"
 launchctl enable "gui/$uid/tv.getportico.server.service"
 launchctl bootstrap "gui/$uid" "$plist"
fi
open "${PORTICO_CONSOLE_URL:-http://127.0.0.1:32500/}"
