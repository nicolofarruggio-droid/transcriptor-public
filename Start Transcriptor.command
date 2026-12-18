#!/bin/bash
# Double-click to start Transcriptor on a Mac.
# Installs the dependencies, starts the app and opens the page in the browser.
# It never updates or resets the code: to get a newer version, run `git pull`
# yourself. Sessions and keys (the data folder) are never touched.

cd "$(dirname "$0")" || exit 1
URL="http://localhost:${PORT:-3000}"
echo ""
echo "  Transcriptor"
echo ""

echo "  Installing dependencies…"
if ! npm install --no-audit --no-fund --loglevel=error; then
  echo ""
  echo "  npm install failed: check your connection and try again."
  echo "  Press Enter to close."
  read -r
  exit 1
fi

# Already running (for example in another window): stop it and start again.
OLD=$(lsof -ti ":${PORT:-3000}" -sTCP:LISTEN 2>/dev/null)
if [ -n "$OLD" ]; then
  echo "  Transcriptor was already running: restarting it."
  kill $OLD 2>/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    lsof -ti ":${PORT:-3000}" -sTCP:LISTEN >/dev/null 2>&1 || break
    sleep 0.5
  done
fi

(sleep 2; open "$URL") &
echo "  Keep this window open while you use Transcriptor. To stop it: Ctrl + C, or close the window."
echo ""
npm start
