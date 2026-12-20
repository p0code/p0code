#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

export APP_VARIANT=production NODE_ENV=production CI=1 EXPO_NO_TELEMETRY=1 EXPO_NO_GIT_STATUS=1
export P0CODE_APK="${P0CODE_APK:-release}"
export P0CODE_BUILD_NUMBER="${P0CODE_BUILD_NUMBER:?Set the Android version code}"
export T3CODE_MOBILE_VERSION="${RELEASE_VERSION:?Set the release version}"
node_modules/.bin/expo prebuild --clean --platform android --no-install
cd android
./gradlew :p0-connect:testDebugUnitTest :p0-local-agent:compileDebugKotlin :app:assembleRelease \
  -Pandroid.enableBundleCompression=true -PreactNativeArchitectures="${ANDROID_ABIS:-arm64-v8a,x86_64}" --max-workers="${GRADLE_WORKERS:-4}"
