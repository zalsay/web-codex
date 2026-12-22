#!/bin/sh
set -eu
umask 077

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
ROOT=$SCRIPT_DIR
SERVER_ENTRY=$ROOT/server/index.ts
RUN_DIR=$ROOT/.run
LOG_DIR=$ROOT/logs
PID_FILE=$RUN_DIR/server.pid
LOG_FILE=$LOG_DIR/server.log
LOCK_DIR=$RUN_DIR/start.lock

fail() {
  printf 'restart.sh: %s\n' "$1" >&2
  exit 1
}

NODE_BIN=$(command -v node 2>/dev/null || true)
[ -n "$NODE_BIN" ] || fail 'Node.js 24+ is required; service was not stopped.'
NODE_MAJOR=$("$NODE_BIN" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || printf '0')
case "$NODE_MAJOR" in
  ''|*[!0-9]*) fail 'Could not determine the Node.js version; service was not stopped.' ;;
esac
[ "$NODE_MAJOR" -ge 24 ] || fail "Node.js 24+ is required (found $("$NODE_BIN" --version 2>/dev/null || printf unknown)); service was not stopped."

[ -d "$ROOT/node_modules" ] || fail 'Dependencies are missing; service was not stopped.'
[ -f "$ROOT/node_modules/tsx/package.json" ] || fail 'Local tsx is missing; service was not stopped.'
[ -f "$ROOT/dist/index.html" ] || fail 'Built web assets are missing; service was not stopped.'
[ -f "$SERVER_ENTRY" ] || fail 'Server entry is missing; service was not stopped.'
[ -f "$ROOT/start.sh" ] && [ ! -L "$ROOT/start.sh" ] && [ -r "$ROOT/start.sh" ] \
  || fail 'start.sh is missing or unreadable; service was not stopped.'
command -v lsof >/dev/null 2>&1 || fail 'The lsof utility is required; service was not stopped.'

for managed_dir in "$RUN_DIR" "$LOG_DIR"; do
  [ ! -L "$managed_dir" ] || fail "Refusing to use a symlink for managed directory: $managed_dir"
done
mkdir -p "$RUN_DIR"
chmod 700 "$RUN_DIR"
mkdir -p "$LOG_DIR"
chmod 700 "$LOG_DIR"
[ ! -L "$PID_FILE" ] || fail "Refusing to use a symlink for PID file: $PID_FILE"
if [ ! -f "$PID_FILE" ] && ls -ld "$PID_FILE" >/dev/null 2>&1; then
  fail "Refusing to use a non-regular PID file: $PID_FILE"
fi
[ ! -L "$LOG_FILE" ] || fail "Refusing to use a symlink log file: $LOG_FILE"
if [ ! -f "$LOG_FILE" ] && ls -ld "$LOG_FILE" >/dev/null 2>&1; then
  fail "Refusing to use a non-regular log file: $LOG_FILE"
fi
touch "$LOG_FILE" || fail "Could not prepare log file; service was not stopped: $LOG_FILE"
chmod 600 "$LOG_FILE" || fail "Could not secure log file; service was not stopped: $LOG_FILE"

# loadConfig validates the same startup settings as the server without opening
# the shared Codex daemon or creating a session. Do this before acquiring the
# lifecycle lock, and certainly before signaling a running service.
if ! SERVER_PORT=$(cd "$ROOT" && "$NODE_BIN" --env-file-if-exists="$ROOT/.env" --import tsx --input-type=module -e 'import { loadConfig } from "./server/config.ts"; process.stdout.write(String(loadConfig().port));' 2>/dev/null); then
  fail 'Configuration preflight failed; service was not stopped. Check .env and server configuration.'
fi
case "$SERVER_PORT" in
  ''|*[!0-9]*) fail 'Could not determine the configured server port; service was not stopped.' ;;
esac
[ "$SERVER_PORT" -ge 1 ] 2>/dev/null && [ "$SERVER_PORT" -le 65535 ] 2>/dev/null \
  || fail 'The configured server port is invalid; service was not stopped.'

# Share start.sh's lifecycle lock so starts and restarts cannot overlap. The
# lock is handed to start.sh only after verifying this process owns it.
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  fail "Another start.sh or restart.sh attempt is in progress, or a stale lifecycle lock remains: $LOCK_DIR"
fi
printf '%s\n' "$$" > "$LOCK_DIR/owner"
cleanup_lock() {
  if [ -d "$LOCK_DIR" ] && [ ! -L "$LOCK_DIR" ] \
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
  [ "$candidate_pid" -gt 1 ] 2>/dev/null || return 1
  kill -0 "$candidate_pid" 2>/dev/null || return 1
  command_line=$(ps -p "$candidate_pid" -o command= 2>/dev/null || true)
  case "$command_line" in
    *"--import tsx $SERVER_ENTRY") ;;
    *) return 1 ;;
  esac
  process_cwd=$(lsof -a -p "$candidate_pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)
  [ "$process_cwd" = "$ROOT" ]
}

process_is_live() {
  candidate_pid=$1
  case "$candidate_pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  process_state=$(ps -p "$candidate_pid" -o stat= 2>/dev/null | sed -n '1p' | tr -d '[:space:]')
  [ -n "$process_state" ] || return 1
  case "$process_state" in
    *Z*) return 1 ;;
  esac
  return 0
}

listening_pids() {
  lsof -nP -iTCP:"$SERVER_PORT" -sTCP:LISTEN -t 2>/dev/null || true
}

server_listen_ports() {
  lsof -nP -a -p "$1" -iTCP -sTCP:LISTEN -Fn 2>/dev/null \
    | sed -n 's/^n.*:\([0-9][0-9]*\)$/\1/p' | sort -u
}

existing_pid=''
if [ -f "$PID_FILE" ]; then
  existing_pid=$(sed -n '1p' "$PID_FILE")
  case "$existing_pid" in
    ''|*[!0-9]*) fail 'The recorded PID is malformed; service was not stopped.' ;;
    *[1-9]*) ;;
    *) fail 'The recorded PID is invalid; service was not stopped.' ;;
  esac
fi

managed_pid=''
if is_server_pid "$existing_pid"; then
  managed_pid=$existing_pid
elif [ -n "$existing_pid" ] && process_is_live "$existing_pid"; then
  printf 'Recorded PID %s is not this project server; leaving it untouched and delegating stale-record cleanup to start.sh.\n' "$existing_pid"
fi

# Never stop a project process while another process owns the configured
# listener (including a shared/reused port); never signal a foreign listener.
listeners=$(listening_pids)
for listener_pid in $listeners; do
  case "$listener_pid" in
    ''|*[!0-9]*) fail 'Could not safely identify the configured port listener; no process was signaled.' ;;
  esac
  if [ "$listener_pid" != "$managed_pid" ]; then
    fail "Configured port $SERVER_PORT is owned by a foreign process (PID $listener_pid); no process was signaled."
  fi
done

if [ -n "$managed_pid" ]; then
  # Recheck immediately before TERM: only the exact command suffix and cwd
  # established above are eligible. Never escalate to KILL.
  is_server_pid "$managed_pid" || fail "Project server PID $managed_pid changed identity; no process was signaled."
  managed_ports=$(server_listen_ports "$managed_pid")
  if ! kill -TERM "$managed_pid" 2>/dev/null; then
    if is_server_pid "$managed_pid"; then
      fail "Could not send TERM to project server PID $managed_pid."
    fi
  fi

  attempt=0
  while [ "$attempt" -lt 100 ]; do
    server_alive=0
    if process_is_live "$managed_pid"; then
      if is_server_pid "$managed_pid"; then
        server_alive=1
      else
        # The PID may exit between the liveness and identity checks. Only a
        # still-live different process is a reused PID.
        if process_is_live "$managed_pid"; then
          fail "PID $managed_pid changed identity while stopping; it was not signaled again."
        fi
      fi
    fi
    ports_free=1
    for candidate_port in $managed_ports $SERVER_PORT; do
      case "$candidate_port" in
        ''|*[!0-9]*) fail 'Could not safely identify a server listening port while stopping.' ;;
      esac
      port_listeners=$(lsof -nP -iTCP:"$candidate_port" -sTCP:LISTEN -t 2>/dev/null || true)
      for listener_pid in $port_listeners; do
        case "$listener_pid" in
          ''|*[!0-9]*) fail 'Could not safely identify a listening process while stopping.' ;;
        esac
        if [ "$listener_pid" != "$managed_pid" ]; then
          fail "A foreign process (PID $listener_pid) took port $candidate_port while stopping; it was not signaled."
        fi
        ports_free=0
      done
    done
    if [ "$server_alive" -eq 0 ] && [ "$ports_free" -eq 1 ]; then
      break
    fi
    attempt=$((attempt + 1))
    sleep 0.1
  done
  if [ "$attempt" -ge 100 ]; then
    fail "Timed out waiting for project server PID $managed_pid and port $SERVER_PORT to stop; it was not force-killed."
  fi
  printf 'Stopped project server (PID %s).\n' "$managed_pid"
else
  printf 'No running project server was recorded; starting with start.sh.\n'
fi

# A competing start may have won immediately before the shared lock was taken
# only if it was already in progress; the lock prevents that here. The child
# verifies the owner/parent handoff and leaves cleanup to this script.
MAC_CHAT_START_LOCK_OWNER=$$ sh "$ROOT/start.sh"
