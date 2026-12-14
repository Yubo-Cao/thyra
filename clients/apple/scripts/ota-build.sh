#!/bin/bash
# Build a development-signed Thyra.ipa on kitm: dist/Thyra.ipa and dist/build-info.json.
# Signing needs the login keychain, which ssh sessions cannot see, so over ssh this script reruns
# itself in the GUI session (Terminal.app) and waits for it.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
DIST=$ROOT/dist
LOG=$DIST/ota-build.log
mkdir -p "$DIST"
PUSH=0
if [[ "${THYRA_OTA_PUSH:-0}" == 1 ]]; then PUSH=1; fi

if [[ -n "${SSH_CONNECTION:-}" && -z "${THYRA_OTA_IN_GUI:-}" ]]; then
  rm -f "$DIST/.done" "$DIST/.failed"
  osascript -e "tell application \"Terminal\" to do script \"THYRA_OTA_IN_GUI=1 THYRA_OTA_PUSH=$PUSH THYRA_OTA_DERIVED='$ROOT/build/ota-dd' '$ROOT/scripts/ota-build.sh' > '$LOG' 2>&1 && touch '$DIST/.done' || touch '$DIST/.failed'; exit\"" >/dev/null
  echo "building in the GUI session; log: $LOG"
  for _ in $(seq 1 1800); do
    [[ -e "$DIST/.done" ]] && { tail -3 "$LOG"; exit 0; }
    [[ -e "$DIST/.failed" ]] && { tail -40 "$LOG"; exit 1; }
    sleep 1
  done
  echo "timed out"; exit 1
fi

BUILD=$(git rev-list --count HEAD)
COMMIT=$(git rev-parse --short HEAD)
if [[ "$PUSH" == 1 ]]; then
  xcodegen generate --spec project-push.yml >/dev/null
else
  xcodegen generate >/dev/null
fi
rm -rf "$DIST/Thyra.xcarchive" "$DIST/export"
xcodebuild -project Thyra.xcodeproj -scheme Thyra -configuration Release \
  -destination generic/platform=iOS -archivePath "$DIST/Thyra.xcarchive" \
  -derivedDataPath "${THYRA_OTA_DERIVED:-$HOME/Library/Caches/thyra-ota}" -allowProvisioningUpdates -skipPackagePluginValidation -skipMacroValidation \
  CURRENT_PROJECT_VERSION="$BUILD" archive | tail -5
cat > "$DIST/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>debugging</string>
  <key>teamID</key><string>2CXBZGAL4X</string>
  <key>signingStyle</key><string>automatic</string>
  <key>compileBitcode</key><false/>
  <key>thinning</key><string>&lt;none&gt;</string>
</dict></plist>
PLIST
xcodebuild -exportArchive -archivePath "$DIST/Thyra.xcarchive" -exportPath "$DIST/export" \
  -exportOptionsPlist "$DIST/ExportOptions.plist" -allowProvisioningUpdates | tail -3
cp "$DIST/export/Thyra.ipa" "$DIST/Thyra.ipa"
VERSION=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$DIST/Thyra.xcarchive/Products/Applications/Thyra.app/Info.plist")
printf '{"bundle_id":"fun.yubo.thyra","version":"%s","build":"%s","commit":"%s","built_at":"%s"}\n' \
  "$VERSION" "$BUILD" "$COMMIT" "$(date -u +%FT%TZ)" > "$DIST/build-info.json"
echo "ipa: $DIST/Thyra.ipa ($VERSION build $BUILD, $COMMIT)"
