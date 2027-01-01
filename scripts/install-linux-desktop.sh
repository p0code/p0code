#!/bin/sh
# Shared by the Linux CLI and p0d archives. Never ask for privileges at server startup.
set -eu
mode=${P0CODE_LINUX_DESKTOP:-auto}
[ "$mode" != 0 ] || exit 0
missing=
for tool in Xvfb icewm xterm xdotool dbus-run-session xsetroot import; do
  command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
done
[ -n "$missing" ] || exit 0

if command -v apt-get >/dev/null 2>&1; then
  set -- apt-get install -y --no-install-recommends xvfb icewm xterm xdotool dbus-daemon imagemagick xfonts-base x11-xserver-utils
elif command -v dnf >/dev/null 2>&1; then
  set -- dnf install -y xorg-x11-server-Xvfb icewm xterm xdotool dbus-daemon ImageMagick xsetroot
elif command -v pacman >/dev/null 2>&1; then
  set -- pacman -S --needed --noconfirm xorg-server-xvfb icewm xterm xdotool dbus imagemagick xorg-xsetroot
else
  printf 'For Agent Desktops, install these tools on the Linux host:%s\n' "$missing" >&2
  exit 0
fi
if [ "$(id -u)" != 0 ]; then set -- sudo "$@"; fi
printf 'Agent Desktops needs Linux packages. Install with\n  %s\n' "$*" >&2
if [ "$mode" != 1 ]; then
  # curl | sh has the installer on stdin. Never read a line from that stream.
  [ -t 2 ] && ( : </dev/tty ) 2>/dev/null || exit 0
  printf 'Install them now? [Y/n] ' >&2
  read -r answer </dev/tty || exit 0
  case "$answer" in ''|y|Y|yes|YES) ;; *) exit 0 ;; esac
fi
"$@" </dev/null
