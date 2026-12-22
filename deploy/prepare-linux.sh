#!/bin/sh
set -eu
umask 077
test "$(id -u)" -eq 0
test ! -e /etc/mac-chat
test ! -e /var/lib/mac-chat
test ! -e /etc/systemd/system/mac-chat.service
useradd --system --user-group --home-dir /var/lib/mac-chat --shell /usr/sbin/nologin mac-chat
install -d -m 0700 /etc/mac-chat
install -d -m 0700 -o mac-chat -g mac-chat /var/lib/mac-chat /var/lib/mac-chat/.codex /var/lib/mac-chat/workspace
install -m 0644 /opt/web-ssh/current/deploy/mac-chat-linux.service /etc/systemd/system/mac-chat.service
{
  printf '%s\n' 'TRANSPORT=local' 'CODEX_CONNECTION=stdio' 'HOST=10.0.0.127' 'PORT=18089' 'COOKIE_SECURE=1'
  printf '%s\n' 'MAC_LABEL=EliteMini' 'CODEX_CWD=/var/lib/mac-chat/workspace' 'PROJECTS_ROOT=/var/lib/mac-chat/workspace'
  printf '%s\n' 'CODEX_BIN=/usr/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex'
  printf 'WEB_AUTH_TOKEN='
  openssl rand -hex 32
} > /etc/mac-chat/service.env
systemctl daemon-reload
