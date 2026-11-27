#!/bin/sh
# mymac.sh – pure POSIX sh + curl CLI for bare iSH (iPhone Alpine Linux) without Node.js

BAKED_URL="__MYMAC_DEFAULT_URL__"
BAKED_TOKEN="__MYMAC_DEFAULT_TOKEN__"

PH_URL="__MYMAC_DEFAULT_""URL__"
PH_TOKEN="__MYMAC_DEFAULT_""TOKEN__"
RC_FILE="$HOME/.mymacrc.sh"

[ -f "$RC_FILE" ] && . "$RC_FILE"

SERVER_URL="${MYMAC_URL:-${RC_URL:-}}"
ADMIN_TOKEN="${MYMAC_TOKEN:-${RC_TOKEN:-}}"
[ -z "$SERVER_URL" ] && [ "$BAKED_URL" != "$PH_URL" ] && SERVER_URL="$BAKED_URL"
[ -z "$ADMIN_TOKEN" ] && [ "$BAKED_TOKEN" != "$PH_TOKEN" ] && ADMIN_TOKEN="$BAKED_TOKEN"
SERVER_URL="${SERVER_URL%/}"

TARGET="all"

need_curl() {
  command -v curl >/dev/null 2>&1 || { echo "curl required (iSH: apk add curl)"; exit 1; }
}

json_escape() {
  printf '%s' "$1" | awk '
    BEGIN { ORS=""; printf "\"" }
    {
      gsub(/\\/, "\\\\")
      gsub(/"/, "\\\"")
      gsub(/\t/, "\\t")
      if (NR > 1) printf "\\n"
      printf "%s", $0
    }
    END { printf "\"" }
  '
}

json_decode_str() {
  # Extracts string field "$1" from single-line JSON on stdin and unescapes \n, \t, \", \\
  awk -v key="$1" '
    {
      pat = "\"" key "\":\""
      idx = index($0, pat)
      if (!idx) next
      s = substr($0, idx + length(pat))
      out = ""
      n = length(s)
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (c == "\"") break
        if (c == "\\" && i < n) {
          i++
          nx = substr(s, i, 1)
          if (nx == "n") out = out "\n"
          else if (nx == "r") out = out ""
          else if (nx == "t") out = out "\t"
          else out = out nx
        } else {
          out = out c
        }
      }
      print out
    }
  '
}

api_get() {
  curl -fsSL -H "x-admin-token: $ADMIN_TOKEN" "$SERVER_URL$1"
}

api_post() {
  curl -fsSL -X POST -H "x-admin-token: $ADMIN_TOKEN" -H "Content-Type: application/json" -d "$2" "$SERVER_URL$1"
}

show_devices() {
  RAW=$(api_get "/api/devices") || return 1
  printf '%s' "$RAW" | awk '
    {
      s = $0
      count = 0
      while (match(s, /"hostname":"[^"]+"/)) {
        host = substr(s, RSTART + 12, RLENGTH - 13)
        osname = "darwin"
        rest = substr(s, RSTART)
        if (match(rest, /"os":"[^"]+"/)) osname = substr(rest, RSTART + 6, RLENGTH - 7)
        arch = "?"
        if (match(rest, /"arch":"[^"]+"/)) arch = substr(rest, RSTART + 8, RLENGTH - 9)
        ver = "?"
        if (match(rest, /"agentVersion":"[^"]+"/)) ver = substr(rest, RSTART + 16, RLENGTH - 17)
        printf "  * %s [%s/%s v%s]\n", host, (osname == "windows" ? "win" : "mac"), arch, ver
        count++
        s = substr(rest, 20)
      }
      if (count == 0) print "No devices registered yet."
    }
  '
}

run_cmd() {
  LINE="$1"
  ESC_TEXT=$(json_escape "$LINE")
  if [ "$TARGET" != "all" ] && [ -n "$TARGET" ]; then
    ESC_TGT=$(json_escape "$TARGET")
    PAYLOAD="{\"text\":$ESC_TEXT,\"target\":$ESC_TGT}"
  else
    PAYLOAD="{\"text\":$ESC_TEXT}"
  fi

  RESP=$(api_post "/api/cli/enqueue" "$PAYLOAD") || { echo "Request failed"; return 1; }

  # Extract all job IDs from JSON response
  IDS=$(printf '%s' "$RESP" | awk '
    {
      s = $0
      while (match(s, /"id":"[^"]+"/)) {
        print substr(s, RSTART + 6, RLENGTH - 7)
        s = substr(s, RSTART + RLENGTH)
      }
    }
  ')

  if [ -z "$IDS" ]; then
    echo "No matching devices accepted command."
    return 0
  fi

  for ID in $IDS; do
    TRIES=0
    while [ "$TRIES" -lt 120 ]; do
      POLL=$(api_get "/api/cli/result?id=$ID" 2>/dev/null)
      case "$POLL" in
        *'"done":true'*)
          HOST=$(printf '%s' "$POLL" | json_decode_str "hostname")
          TYPE=$(printf '%s' "$POLL" | json_decode_str "type")
          CODE=$(printf '%s' "$POLL" | sed -n 's/.*"exitCode":\([-0-9]*\).*/\1/p')
          OUT=$(printf '%s' "$POLL" | json_decode_str "output")
          if [ "$TYPE" = "screenshot" ] && [ "$CODE" = "0" ] && command -v base64 >/dev/null 2>&1; then
            FNAME="capture-${HOST:-device}-$(date +%s).jpg"
            printf '%s' "$OUT" | tr -d ' \n\r\t' | base64 -d > "$FNAME" 2>/dev/null && echo "[$HOST] saved $FNAME" || printf '[%s] exit %s\n%s\n' "$HOST" "$CODE" "$OUT"
          else
            printf '\n[%s] exit %s\n%s\n' "${HOST:-device}" "${CODE:-?}" "$OUT"
          fi
          break
          ;;
      esac
      TRIES=$((TRIES + 1))
      sleep 1
    done
    [ "$TRIES" -ge 120 ] && echo "[job $ID] timed out"
  done
}

handle_input() {
  CMD="$1"
  [ -z "$CMD" ] && return 0
  case "$CMD" in
    exit|quit) exit 0 ;;
    help|\?)
      echo "Commands: devices | use <@host|windows|mac|all> | clear | <shortcut or shell cmd> | exit"
      ;;
    devices|ls)
      show_devices
      ;;
    use\ *)
      TARGET="${CMD#use }"
      TARGET="${TARGET#@}"
      [ -z "$TARGET" ] && TARGET="all"
      echo "Target: $TARGET"
      ;;
    clear)
      api_post "/api/cli/clear" "{}" >/dev/null && echo "Queues cleared."
      ;;
    *)
      run_cmd "$CMD"
      ;;
  esac
}

need_curl

if [ "$1" = "login" ]; then
  [ -z "$2" ] || [ -z "$3" ] && { echo "Usage: $0 login <url> <ADMIN_TOKEN>"; exit 1; }
  cat > "$RC_FILE" <<EOF
RC_URL="${2%/}"
RC_TOKEN="$3"
EOF
  chmod 600 "$RC_FILE" 2>/dev/null || true
  echo "Saved credentials to $RC_FILE"
  exit 0
fi

if [ -z "$SERVER_URL" ] || [ -z "$ADMIN_TOKEN" ]; then
  echo "Not configured. Run: $0 login <server-url> <ADMIN_TOKEN>"
  exit 1
fi

if [ $# -gt 0 ]; then
  handle_input "$*"
  exit $?
fi

echo "mymac.sh connected to $SERVER_URL"
show_devices || true
while printf 'mymac (%s)> ' "$TARGET"; do
  IFS= read -r LINE || break
  handle_input "$LINE"
done
