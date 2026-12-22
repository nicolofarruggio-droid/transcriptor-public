#!/bin/bash
# Double-click to try Interwyse on a Mac (test version, on this computer only).
# Installs the dependencies, starts the Interwyse server and opens the app in
# the browser. It uses the Soniox and Anthropic keys already saved in
# Transcriptor (or SONIOX_API_KEY / ANTHROPIC_API_KEY from the environment).
# It never updates or resets the code: to get a newer version, run `git pull`
# yourself. Interwyse sessions stay in the browser.

cd "$(dirname "$0")" || exit 1
PORT=8090
URL="http://localhost:$PORT"
echo ""
echo "  Interwyse (test version)"
echo ""

cd interwyse || exit 1
echo "  Installing dependencies…"
if ! npm install --no-audit --no-fund --loglevel=error; then
  echo ""
  echo "  npm install failed: check your connection and try again. Press Enter to close."
  read -r
  exit 1
fi

# The keys saved by Transcriptor (the data folder next to this file).
key() { node -e "try{const s=require(process.argv[1]);process.stdout.write(s[process.argv[2]]||'')}catch{}" "$(cd .. && pwd)/data/settings.json" "$1"; }
export SONIOX_API_KEY="${SONIOX_API_KEY:-$(key sonioxApiKey)}"
export ANTHROPIC_API_KEY="${ANTHROPIC_API_KEY:-$(key anthropicApiKey)}"
[ -z "$SONIOX_API_KEY" ] && echo "  Warning: no Soniox key (add it in Transcriptor's Settings): transcription will not work."
[ -z "$ANTHROPIC_API_KEY" ] && echo "  Warning: no Anthropic key (add it in Transcriptor's Settings): Find the answer will not work."

# A secret for the sign-in codes, created the first time and kept here.
mkdir -p data
[ -s data/secret ] || node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" > data/secret
export AUTH_SECRET="$(cat data/secret)"
export DEV_SHOW_CODES=1 HOST=127.0.0.1 PORT DATA_DIR=./data/db
# On your own computer only: Find the answer with Claude Opus 5.5 and the whole session (the public app uses Haiku 5.5).
export ANSWER_MODEL="${ANSWER_MODEL:-claude-opus-5-5}"

# Already running: restart it.
OLD=$(lsof -ti ":$PORT" -sTCP:LISTEN 2>/dev/null)
if [ -n "$OLD" ]; then
  echo "  Interwyse was already running: restarting it."
  kill $OLD 2>/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    lsof -ti ":$PORT" -sTCP:LISTEN >/dev/null 2>&1 || break
    sleep 0.5
  done
fi

(sleep 2; open -a "Google Chrome" "$URL" 2>/dev/null || open "$URL") &
echo "  Keep this window open while you use Interwyse. To stop it: Ctrl + C, or close the window."
echo "  The sign-in code is shown directly in the app (test version)."
echo ""
npm start
