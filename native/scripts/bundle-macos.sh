#!/bin/sh
# Builds "p0Code (GPUI).app" around the native client. See
# docs/operations/00_development.md#macos-app-bundle.
set -eu

APP_NAME="p0Code (GPUI)"
# Matches `APP_IDENTIFIER` in apps/p0-gpui; the Electron app is tw.yhw.p0code.
BUNDLE_ID="dev.p0code.gpui"
EXECUTABLE="p0-gpui"

usage() {
  cat <<'EOF'
Usage: native/scripts/bundle-macos.sh [options]

  --debug          bundle the debug build (default: release)
  --binary PATH    bundle this p0-gpui instead of building one
  --p0d PATH       embed this p0d (default: build one with Go for this machine)
  --no-p0d         embed no p0d; the app looks for an installed one
  --no-sidecar     do not record this checkout's Node server in Info.plist
  --icon PNG       1024px icon source (default: the desktop app's)
  --sign IDENTITY  codesign identity (default: -, ad hoc)
  --out DIR        output directory (default: release/ at the repository root)

The app keeps its own data in ~/.p0code-gpui (database, p0d, logs, worktrees), apart from the
main p0Code app's ~/.p0code. Nothing here reads or writes the main app's folder.
EOF
}

die() {
  printf 'bundle-macos: %s\n' "$1" >&2
  exit 1
}

warn() {
  printf 'bundle-macos: warning: %s\n' "$1" >&2
}

root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
profile=release
binary=
p0d=
embed_p0d=1
sidecar=1
icon="$root/assets/prod/black-macos-1024.png"
identity=-
out="$root/release"

while [ $# -gt 0 ]; do
  case $1 in
    --debug) profile=debug ;;
    --no-p0d) embed_p0d=0 ;;
    --no-sidecar) sidecar=0 ;;
    --binary | --p0d | --icon | --sign | --out)
      [ $# -ge 2 ] || die "$1 needs a value"
      case $1 in
        --binary) binary=$2 ;;
        --p0d) p0d=$2 ;;
        --icon) icon=$2 ;;
        --sign) identity=$2 ;;
        --out) out=$2 ;;
      esac
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
  shift
done

version=$(awk -F'"' '/^\[/ { section = $0 }
  section == "[workspace.package]" && /^version[ \t]*=/ { print $2; exit }' \
  "$root/native/Cargo.toml")
[ -n "$version" ] || die "no workspace version in native/Cargo.toml"

if [ -z "$binary" ]; then
  [ "$(uname -s)" = Darwin ] || die "building needs macOS; pass --binary to assemble elsewhere"
  command -v cargo >/dev/null 2>&1 || die "cargo not found"
  if [ "$profile" = release ]; then
    (cd "$root/native" && cargo build -p p0-gpui --release)
  else
    (cd "$root/native" && cargo build -p p0-gpui)
  fi
  binary="${CARGO_TARGET_DIR:-$root/native/target}/$profile/$EXECUTABLE"
fi
[ -f "$binary" ] || die "no p0-gpui binary at $binary"

if [ "$embed_p0d" = 1 ] && [ -z "$p0d" ]; then
  case $(uname -m) in
    arm64 | aarch64) arch=arm64 ;;
    *) arch=amd64 ;;
  esac
  if command -v go >/dev/null 2>&1; then
    bash "$root/apps/p0d/scripts/build.sh" "darwin/$arch"
    p0d="$root/apps/p0d/dist/darwin-$arch/p0d"
  else
    warn "Go not found, so no p0d is embedded; the app needs one in ~/.p0code-gpui/bin (or pass --p0d)"
    embed_p0d=0
  fi
fi
if [ "$embed_p0d" = 1 ]; then
  [ -f "$p0d" ] || die "no p0d binary at $p0d"
fi

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

# p0d splits `--legacy-server` itself: inside double quotes only \" and \\ escape.
quote_arg() {
  printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
}

# A Finder launch has no checkout as its working directory and almost nothing on PATH, so the
# app cannot find the Node server p0d runs unless Info.plist names it.
legacy_server=
if [ "$sidecar" = 1 ]; then
  entry="$root/apps/server/dist/bin.mjs"
  # The real executable, not a version manager's shim, which needs a PATH to work.
  node=$(cd "$root" && node -p 'process.execPath' 2>/dev/null) || node=
  if [ -f "$entry" ] && [ -n "$node" ]; then
    legacy_server="$(quote_arg "$node") \"--title=p0code-backend\" $(quote_arg "$entry")"
    legacy_server="$legacy_server \"--mode\" \"web\" \"--no-browser\""
    # The server serves these to people it reaches over a relay: a guest's page and an agent's
    # sign-in page. Without them it answers 503.
    if [ ! -f "$root/apps/server/dist/client/index.html" ] && [ ! -f "$root/apps/web/dist/index.html" ]; then
      warn "no web app built, so guest links and agent sign-in pages will not load (vp run --filter p0 build)"
    fi
  else
    warn "no Node server recorded (needs node and apps/server/dist/bin.mjs); opened from Finder, the app only works with a p0d already running"
  fi
fi

mkdir -p "$out"
out=$(CDPATH='' cd -- "$out" && pwd)
app="$out/$APP_NAME.app"
if [ -e "$app" ] && [ ! -f "$app/Contents/MacOS/$EXECUTABLE" ]; then
  die "$app exists and is not a bundle this script made"
fi
stage=$(mktemp -d "$out/.bundle.XXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
# Assembled under its final name, so codesign sees an app bundle.
staged="$stage/$APP_NAME.app"
contents="$staged/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources"

cp "$binary" "$contents/MacOS/$EXECUTABLE"
chmod 755 "$contents/MacOS/$EXECUTABLE"
if [ "$embed_p0d" = 1 ]; then
  mkdir -p "$contents/Resources/p0d"
  cp "$p0d" "$contents/Resources/p0d/p0d"
  chmod 755 "$contents/Resources/p0d/p0d"
fi

icon_key=
if command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  [ -f "$icon" ] || die "no icon source at $icon"
  iconset="$stage/icon.iconset"
  mkdir "$iconset"
  for size in 16 32 128 256 512; do
    sips -z "$size" "$size" "$icon" --out "$iconset/icon_${size}x${size}.png" >/dev/null
    double=$((size * 2))
    sips -z "$double" "$double" "$icon" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
  done
  iconutil -c icns "$iconset" -o "$contents/Resources/icon.icns"
  rm -rf "$iconset"
  icon_key='
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>'
else
  warn "sips and iconutil are macOS tools; the bundle has no icon"
fi

environment_key=
if [ -n "$legacy_server" ]; then
  environment_key="
  <key>LSEnvironment</key>
  <dict>
    <key>P0D_LEGACY_SERVER</key>
    <string>$(xml_escape "$legacy_server")</string>
  </dict>"
fi

# gpui's Metal shaders target macOS 12; a p0d built with the Go in apps/p0d/go.mod needs 13.
if [ "$embed_p0d" = 1 ]; then
  minimum=13.0
else
  minimum=12.0
fi

# The usage strings cover the commands that terminals and agents run, which macOS attributes to
# this app and refuses without them. The client itself records nothing.
cat >"$contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleName</key>
  <string>$APP_NAME</string>
  <key>CFBundleDisplayName</key>
  <string>$APP_NAME</string>
  <key>CFBundleIdentifier</key>
  <string>$BUNDLE_ID</string>
  <key>CFBundleExecutable</key>
  <string>$EXECUTABLE</string>
  <key>CFBundleShortVersionString</key>
  <string>$version</string>
  <key>CFBundleVersion</key>
  <string>$version</string>$icon_key
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.developer-tools</string>
  <key>LSMinimumSystemVersion</key>
  <string>$minimum</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>$APP_NAME lets commands run by terminals and coding agents control other apps.</string>
  <key>NSCalendarsUsageDescription</key>
  <string>Commands you run in $APP_NAME may need access to your calendars.</string>
  <key>NSCalendarsFullAccessUsageDescription</key>
  <string>Commands you run in $APP_NAME may need to read and write your calendar events.</string>
  <key>NSCalendarsWriteOnlyAccessUsageDescription</key>
  <string>Commands you run in $APP_NAME may need to add events to your calendars.</string>
  <key>NSCameraUsageDescription</key>
  <string>$APP_NAME lets commands run by terminals and coding agents use the camera.</string>
  <key>NSLocalNetworkUsageDescription</key>
  <string>$APP_NAME connects to devices on your local network for commands run by terminals and coding agents.</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>$APP_NAME lets commands run by terminals and coding agents use the microphone.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>$APP_NAME lets commands run by terminals and coding agents capture the screen.</string>$environment_key
</dict>
</plist>
EOF
printf 'APPL????' >"$contents/PkgInfo"

# macOS ties Screen Recording and Accessibility grants to the signature. Nested code is signed
# before the bundle that seals it.
if command -v codesign >/dev/null 2>&1; then
  if [ "$embed_p0d" = 1 ]; then
    codesign --force --sign "$identity" --identifier "$BUNDLE_ID.p0d" "$contents/Resources/p0d/p0d"
  fi
  codesign --force --sign "$identity" "$staged"
  codesign --verify --strict "$staged"
else
  warn "codesign not found; the bundle is unsigned"
fi

rm -rf "$app"
mv "$staged" "$app"
# Launch Services rereads Info.plist when the bundle's modification time moves.
touch "$app"
printf '%s\n' "$app"
