#!/bin/sh
set -eu
if [ "$(id -u)" -ne 0 ] || [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
  echo "Usage: sudo scripts/install.sh /path/to/p0s-linux-binary" >&2
  exit 2
fi
if ! getent group docker >/dev/null; then
  echo "Install Docker first so the docker group exists." >&2
  exit 1
fi
getent group p0server >/dev/null || groupadd --system p0server
id p0server >/dev/null 2>&1 || useradd --system --gid p0server --home-dir /var/lib/p0server --shell /usr/sbin/nologin p0server
usermod -aG docker p0server
install -d -m 0700 -o p0server -g p0server /var/lib/p0server
mkdir -p /etc/caddy/conf.d
snippet=/etc/caddy/conf.d/p0server.caddy
if [ -L "$snippet" ]; then
  echo "Expected a regular Caddy snippet at $snippet" >&2
  exit 1
fi
if [ ! -e "$snippet" ]; then
  install -m 0644 -o p0server -g p0server /dev/null "$snippet"
else
  test -f "$snippet"
  chown p0server:p0server "$snippet"
  chmod 0644 "$snippet"
fi
install -m 0755 "$1" /usr/local/bin/p0s
install -m 0644 "$(dirname "$0")/p0server.service" /etc/systemd/system/p0server.service
systemctl daemon-reload
systemctl enable p0server.service
