#!/bin/bash
# Build a development-signed Thyra.ipa on kitm: dist/Thyra.ipa and dist/build-info.json.
# With --testflight, build the variant for other people (project-testflight.yml), signed for App Store
# Connect, as dist/Thyra-testflight.ipa. testflight-upload.sh sends it to Apple.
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
MODE=${1:-}
[[ -z "$MODE" || "$MODE" == --testflight ]] || { echo "usage: ota-build.sh [--testflight]"; exit 2; }

if [[ -n "${SSH_CONNECTION:-}" && -z "${THYRA_OTA_IN_GUI:-}" ]]; then
  rm -f "$DIST/.done" "$DIST/.failed"
  osascript -e "tell application \"Terminal\" to do script \"THYRA_OTA_IN_GUI=1 THYRA_OTA_PUSH=$PUSH '$ROOT/scripts/ota-build.sh' $MODE > '$LOG' 2>&1 && touch '$DIST/.done' || touch '$DIST/.failed'; exit\"" >/dev/null
  echo "building in the GUI session; log: $LOG"
  for _ in $(seq 1 1800); do
    [[ -e "$DIST/.done" ]] && { tail -3 "$LOG"; exit 0; }
    [[ -e "$DIST/.failed" ]] && { tail -40 "$LOG"; exit 1; }
    sleep 1
  done
  echo "timed out"; exit 1
fi

# Optional App Store Connect API key, so -allowProvisioningUpdates can create and refresh
# profiles without an Xcode account: THYRA_ASC_KEY_ID / THYRA_ASC_ISSUER_ID (and optionally
# THYRA_ASC_KEY_PATH), from the environment or ~/.config/thyra-signing.env.
[[ -f "$HOME/.config/thyra-signing.env" ]] && source "$HOME/.config/thyra-signing.env"
AUTH=()
if [[ -n "${THYRA_ASC_KEY_ID:-}" && -n "${THYRA_ASC_ISSUER_ID:-}" ]]; then
  AUTH=(-authenticationKeyPath "${THYRA_ASC_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_$THYRA_ASC_KEY_ID.p8}"
    -authenticationKeyID "$THYRA_ASC_KEY_ID" -authenticationKeyIssuerID "$THYRA_ASC_ISSUER_ID")
fi
BUILD=$(git rev-list --count HEAD)
COMMIT=$(git rev-parse --short HEAD)
METHOD=debugging
SIGNING='<key>signingStyle</key><string>automatic</string>'
NAME=Thyra
if [[ "$MODE" == --testflight ]]; then
  METHOD=app-store-connect
  # The API key may not sign in Apple's cloud: use our own distribution certificate, in its own keychain
  # so that nothing asks for the login password, and the "Thyra App Store" profile. Both last a year.
  security unlock-keychain -p "$(cat "$HOME/.config/thyra-signing/keychain-password")" "$THYRA_DIST_KEYCHAIN"
  SIGNING='<key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>'$THYRA_DIST_SHA1'</string>
  <key>provisioningProfiles</key><dict><key>fun.yubo.thyra</key><string>Thyra App Store</string></dict>'
  NAME=Thyra-testflight
  xcodegen generate --spec project-testflight.yml >/dev/null
elif [[ "$PUSH" == 1 ]]; then
  xcodegen generate --spec project-push.yml >/dev/null
else
  xcodegen generate >/dev/null
fi
rm -rf "$DIST/Thyra.xcarchive" "$DIST/export"
xcodebuild -project Thyra.xcodeproj -scheme Thyra -configuration Release \
  -destination generic/platform=iOS -archivePath "$DIST/Thyra.xcarchive" \
  -derivedDataPath "${THYRA_OTA_DERIVED:-$HOME/Library/Caches/thyra-ota}" -allowProvisioningUpdates ${AUTH[@]+"${AUTH[@]}"} -skipPackagePluginValidation -skipMacroValidation \
  CURRENT_PROJECT_VERSION="$BUILD" archive | tail -5
cat > "$DIST/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>$METHOD</string>
  <key>teamID</key><string>2CXBZGAL4X</string>
  $SIGNING
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>thinning</key><string>&lt;none&gt;</string>
</dict></plist>
PLIST
xcodebuild -exportArchive -archivePath "$DIST/Thyra.xcarchive" -exportPath "$DIST/export" \
  -exportOptionsPlist "$DIST/ExportOptions.plist" -allowProvisioningUpdates ${AUTH[@]+"${AUTH[@]}"} | tail -3
cp "$DIST/export/Thyra.ipa" "$DIST/$NAME.ipa"
VERSION=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$DIST/Thyra.xcarchive/Products/Applications/Thyra.app/Info.plist")
[[ "$MODE" == --testflight ]] && { echo "ipa: $DIST/$NAME.ipa ($VERSION build $BUILD, $COMMIT)"; exit 0; }
printf '{"bundle_id":"fun.yubo.thyra","version":"%s","build":"%s","commit":"%s","built_at":"%s"}\n' \
  "$VERSION" "$BUILD" "$COMMIT" "$(date -u +%FT%TZ)" > "$DIST/build-info.json"
echo "ipa: $DIST/Thyra.ipa ($VERSION build $BUILD, $COMMIT)"
