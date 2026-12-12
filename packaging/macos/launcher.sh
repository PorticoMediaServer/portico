#!/bin/sh
set -eu
# Registration also covers a package installed before any user had signed in.
uid=$(id -u)
if ! launchctl print "gui/$uid/tv.getportico.server.service" >/dev/null 2>&1; then
 contents="$(cd -P -- "$(dirname -- "$0")/.." && pwd)"
 library="$HOME/Library"
 agents="$library/LaunchAgents"
 logs_parent="$library/Logs"
 logs="$logs_parent/Portico"
 plist="$agents/tv.getportico.server.service.plist"
 for path in "$library" "$agents" "$logs_parent" "$logs" "$plist"; do
  if [ -L "$path" ]; then
   echo "Refusing symlink path: $path" >&2
   exit 1
  fi
 done
 mkdir -p "$agents" "$logs"
 chmod 755 "$agents"
 chmod 700 "$logs"
 tmp_plist=$(mktemp "$agents/.tv.getportico.server.service.plist.XXXXXX")
 trap 'rm -f "$tmp_plist"' EXIT INT TERM
 cat "$contents/Resources/launchd/tv.getportico.server.service.plist" > "$tmp_plist"
 plutil -replace StandardErrorPath -string "$logs/startup-stderr.log" "$tmp_plist"
 plutil -lint "$tmp_plist" >/dev/null
 chmod 644 "$tmp_plist"
 mv -f "$tmp_plist" "$plist"
 trap - EXIT INT TERM
 launchctl enable "gui/$uid/tv.getportico.server.service"
 launchctl bootstrap "gui/$uid" "$plist"
fi
open "${PORTICO_CONSOLE_URL:-http://127.0.0.1:32500/}"
