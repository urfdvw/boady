#!/usr/bin/env bash
# Build the signed release APK and copy it to dist/android/boady.apk (the release is committed).
# Needs JDK 21 and the Android SDK (local.properties: sdk.dir=...), and the release key:
# keystore.properties + the .jks it names (git-ignored; keep a backup: every version must be
# signed with the same key, or users have to uninstall first).
set -euo pipefail
cd "$(dirname "$0")"
[ -f keystore.properties ] || { echo "keystore.properties missing: the release key is needed" >&2; exit 1; }
./gradlew --no-daemon -q testDebugUnitTest assembleRelease
mkdir -p ../../dist/android
cp app/build/outputs/apk/release/app-release.apk ../../dist/android/boady.apk
echo "dist/android/boady.apk"
