#!/bin/sh
set -eu
if [ "$#" -ne 2 ]; then
  echo "Usage: scripts/build.sh arm64|amd64 /absolute/output/path" >&2
  exit 2
fi
case "$1" in arm64|amd64) ;; *) exit 2 ;; esac
case "$2" in /*) ;; *) echo "Use an absolute output path" >&2; exit 2 ;; esac
cd "$(dirname "$0")/.."
mkdir -p "$(dirname "$2")"
# The web portal is embedded in the binary.
pnpm --dir web run build
CGO_ENABLED=0 GOOS=linux GOARCH="$1" go build -trimpath -ldflags="-s -w" -o "$2" .
cd "$(dirname "$2")"
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$(basename "$2")" > "$2.sha256"
else
  shasum -a 256 "$(basename "$2")" > "$2.sha256"
fi
