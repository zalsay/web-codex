#!/bin/sh
set -eu
umask 077

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
ROOT=$SCRIPT_DIR
SERVER_ENTRY=$ROOT/server/index.ts
RUN_DIR=$ROOT/.run
LOG_DIR=$ROOT/logs
PID_FILE=$RUN_DIR/server.pid
LOCK_DIR=$RUN_DIR/start.lock
LOG_FILE=$LOG_DIR/server.log

fail() {
  printf 'start.sh: %s\n' "$1" >&2
  exit 1
}

NODE_BIN=$(command -v node 2>/dev/null || true)
[ -n "$NODE_BIN" ] || fail 'Node.js 24+ is required; install Node.js and retry.'
NODE_MAJOR=$("$NODE_BIN" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || printf '0')
case "$NODE_MAJOR" in
  ''|*[!0-9]*) fail 'Could not determine the Node.js version; install Node.js 24+.' ;;
esac
[ "$NODE_MAJOR" -ge 24 ] || fail "Node.js 24+ is required (found $("$NODE_BIN" --version 2>/dev/null || printf unknown)); install or select Node.js 24+."

[ -d "$ROOT/node_modules" ] || fail 'Dependencies are missing; run npm install in the project directory.'
[ -f "$ROOT/node_modules/tsx/package.json" ] || fail 'Local tsx is missing; run npm install in the project directory.'
[ -f "$ROOT/dist/index.html" ] || fail 'Built web assets are missing; run npm run build in the project directory.'
[ -f "$SERVER_ENTRY" ] || fail 'Server entry is missing: server/index.ts.'
command -v lsof >/dev/null 2>&1 || fail 'The lsof utility is required to verify the server PID and listening port.'

for managed_dir in "$RUN_DIR" "$LOG_DIR"; do
  [ ! -L "$managed_dir" ] || fail "Refusing to use a symlink for managed directory: $managed_dir"
done
mkdir -p "$RUN_DIR" "$LOG_DIR"
chmod 700 "$RUN_DIR" "$LOG_DIR"
[ ! -L "$PID_FILE" ] || fail "Refusing to use a symlink for PID file: $PID_FILE"
[ ! -L "$LOG_FILE" ] || fail "Refusing to append to a symlink log file: $LOG_FILE"
touch "$LOG_FILE"
chmod 600 "$LOG_FILE"

# start.sh and restart.sh share this lifecycle lock. A restart may hand the
# lock to this child after verifying the parent PID and recorded owner.
LOCK_HELD_BY_PARENT=0
if [ -n "${MAC_CHAT_START_LOCK_OWNER:-}" ]; then
  case "$MAC_CHAT_START_LOCK_OWNER" in
    ''|*[!0-9]*) fail 'Invalid lifecycle lock handoff; no server was started.' ;;
  esac
  parent_pid=$(ps -p "$$" -o ppid= 2>/dev/null | tr -d '[:space:]' || true)
  if [ "$parent_pid" != "$MAC_CHAT_START_LOCK_OWNER" ] && [ "$$" != "$MAC_CHAT_START_LOCK_OWNER" ]; then
    fail 'Invalid lifecycle lock handoff; no server was started.'
  fi
  if [ ! -d "$LOCK_DIR" ] || [ -L "$LOCK_DIR" ] \
    || [ ! -f "$LOCK_DIR/owner" ] || [ -L "$LOCK_DIR/owner" ] \
    || [ "$(sed -n '1p' "$LOCK_DIR/owner" 2>/dev/null || true)" != "$MAC_CHAT_START_LOCK_OWNER" ]; then
    fail 'Invalid lifecycle lock handoff; no server was started.'
  fi
  LOCK_HELD_BY_PARENT=1
  unset MAC_CHAT_START_LOCK_OWNER
elif ! mkdir "$LOCK_DIR" 2>/dev/null; then
  fail "Another start.sh or restart.sh attempt is in progress, or a stale lifecycle lock remains: $LOCK_DIR"
else
  printf '%s\n' "$$" > "$LOCK_DIR/owner"
fi
cleanup_lock() {
  if [ "$LOCK_HELD_BY_PARENT" -eq 0 ] \
    && [ -d "$LOCK_DIR" ] && [ ! -L "$LOCK_DIR" ] \
    && [ -f "$LOCK_DIR/owner" ] && [ ! -L "$LOCK_DIR/owner" ] \
    && [ "$(sed -n '1p' "$LOCK_DIR/owner" 2>/dev/null || true)" = "$$" ]; then
    rm -f "$LOCK_DIR/owner"
    rmdir "$LOCK_DIR" 2>/dev/null || true
  fi
}
trap cleanup_lock 0
trap 'cleanup_lock; exit 1' HUP INT TERM

is_server_pid() {
  candidate_pid=$1
  case "$candidate_pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  kill -0 "$candidate_pid" 2>/dev/null || return 1
  command_line=$(ps -p "$candidate_pid" -o command= 2>/dev/null || true)
  case "$command_line" in
    *"--import tsx $SERVER_ENTRY") ;;
    *) return 1 ;;
  esac
  process_cwd=$(lsof -a -p "$candidate_pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)
  [ "$process_cwd" = "$ROOT" ]
}

owns_listening_port() {
  candidate_pid=$1
  candidate_port=$2
  case "$candidate_port" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$candidate_port" -ge 1 ] 2>/dev/null && [ "$candidate_port" -le 65535 ] 2>/dev/null || return 1
  lsof -nP -a -p "$candidate_pid" -iTCP:"$candidate_port" -sTCP:LISTEN -t 2>/dev/null | grep -qx "$candidate_pid"
}

health_url() {
  "$NODE_BIN" --env-file-if-exists="$ROOT/.env" -e '
    const net = require("node:net");
    let host = process.env.HOST ?? "127.0.0.1";
    let port = process.env.PORT || "8787";
    if (!host || /[\0\r\n]/.test(host) || !(net.isIP(host) || /^[A-Za-z0-9.-]+$/.test(host))) host = "127.0.0.1";
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) port = "0";
    if (host === "0.0.0.0") host = "127.0.0.1";
    if (host === "::") host = "::1";
    if (host.includes(":")) host = `[${host}]`;
    process.stdout.write(`http://${host}:${port}/api/session`);
  ' 2>/dev/null
}

is_ready() {
  candidate_pid=$1
  candidate_port=$2
  candidate_url=$3
  owns_listening_port "$candidate_pid" "$candidate_port" || return 1
  "$NODE_BIN" -e '
    const url = process.argv[1];
    const timer = setTimeout(() => process.exit(1), 1200);
    fetch(url, { signal: AbortSignal.timeout(1000) }).then(async (response) => {
      const body = await response.text();
      clearTimeout(timer);
      process.exit(body === "{\"authenticated\":false,\"requiresToken\":true}" && response.status === 200 ? 0 : 1);
    }).catch(() => { clearTimeout(timer); process.exit(1); });
  ' "$candidate_url" >/dev/null 2>&1
}

SERVER_PORT=$("$NODE_BIN" --env-file-if-exists="$ROOT/.env" -p 'process.env.PORT || "8787"' 2>/dev/null || true)
HEALTH_URL=$(health_url || true)

if [ -f "$PID_FILE" ]; then
  existing_pid=$(sed -n '1p' "$PID_FILE")
  if is_server_pid "$existing_pid"; then
    if is_ready "$existing_pid" "$SERVER_PORT" "$HEALTH_URL"; then
      printf 'Mac Chat server is already ready (PID %s).\n' "$existing_pid"
      printf 'Logs: %s\n' "$LOG_FILE"
      exit 0
    fi
    fail "A server process for this project already exists (PID $existing_pid) but is not ready on the configured port; not starting another instance. Check $LOG_FILE"
  fi
  # The recorded PID is stale or belongs to a different process. Never signal it.
  rm -f "$PID_FILE"
fi

cd "$ROOT"
SERVER_PID=$("$NODE_BIN" -e '
  const fs = require("node:fs");
  const { spawn } = require("node:child_process");
  const [root, entry, logFile] = process.argv.slice(1);
  let logFd;
  try {
    logFd = fs.openSync(logFile, "a", 0o600);
    const server = spawn(process.execPath, ["--env-file-if-exists=.env", "--import", "tsx", entry], {
      cwd: root,
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    server.once("spawn", () => {
      server.unref();
      fs.closeSync(logFd);
      process.stdout.write(`${server.pid}\n`);
    });
    server.once("error", () => {
      try { fs.closeSync(logFd); } catch {}
      process.stderr.write("start.sh: failed to create the detached server process.\n");
      process.exitCode = 1;
    });
  } catch {
    if (logFd !== undefined) { try { fs.closeSync(logFd); } catch {} }
    process.stderr.write("start.sh: failed to prepare the detached server process.\n");
    process.exitCode = 1;
  }
' "$ROOT" "$SERVER_ENTRY" "$LOG_FILE")
case "$SERVER_PID" in
  ''|*[!0-9]*) fail "Could not obtain the detached server PID; check $LOG_FILE" ;;
esac
printf '%s\n' "$SERVER_PID" > "$PID_FILE"

attempt=0
while [ "$attempt" -lt 60 ]; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    break
  fi
  if is_server_pid "$SERVER_PID" && is_ready "$SERVER_PID" "$SERVER_PORT" "$HEALTH_URL"; then
    printf 'Mac Chat server is ready (PID %s).\n' "$SERVER_PID"
    printf 'Logs: %s\n' "$LOG_FILE"
    exit 0
  fi
  attempt=$((attempt + 1))
  sleep 0.2
done

# Only signal a process whose command and working directory still prove it is
# the exact child entry point started above. A reused or foreign PID is untouched.
if is_server_pid "$SERVER_PID"; then
  kill -TERM "$SERVER_PID" 2>/dev/null || true
  wait_count=0
  while is_server_pid "$SERVER_PID" && [ "$wait_count" -lt 10 ]; do
    sleep 0.1
    wait_count=$((wait_count + 1))
  done
  if is_server_pid "$SERVER_PID"; then
    kill -KILL "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
fi
if [ -f "$PID_FILE" ] && [ "$(sed -n '1p' "$PID_FILE")" = "$SERVER_PID" ]; then
  rm -f "$PID_FILE"
fi
fail "Server did not become ready at /api/session; see $LOG_FILE for details. No credentials were printed."
