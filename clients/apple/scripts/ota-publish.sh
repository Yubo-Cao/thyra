#!/bin/bash
# Publish Thyra.ipa as an over-the-air install page on the tailnet artifact server.
# Usage: ota-publish.sh <Thyra.ipa> <build-info.json> [slug]
# Open the page (or scan its QR code with the iPhone/iPad camera, on Tailscale) and tap Install.
set -euo pipefail
IPA=$1; INFO=$2; SLUG=${3:-thyra-ios}
SERVER=${ARTIFACT_SERVER:-https://art.yubo.fun}
BASE="$SERVER/a/$SLUG"
read -r VERSION BUILD COMMIT BUILT < <(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["version"], d["build"], d["commit"], d["built_at"])' "$INFO")
OUT=$(mktemp -d)/$SLUG
mkdir -p "$OUT"
cp "$IPA" "$OUT/Thyra.ipa"
cat > "$OUT/manifest.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
  <key>assets</key><array><dict>
    <key>kind</key><string>software-package</string>
    <key>url</key><string>$BASE/Thyra.ipa?build=$BUILD</string>
  </dict></array>
  <key>metadata</key><dict>
    <key>bundle-identifier</key><string>fun.yubo.thyra</string>
    <key>bundle-version</key><string>$VERSION</string>
    <key>kind</key><string>software</string>
    <key>title</key><string>Thyra</string>
  </dict>
</dict></array></dict></plist>
PLIST
INSTALL="itms-services://?action=download-manifest&url=$BASE/manifest.plist"
qrencode -t SVG -m 2 -o "$OUT/qr.svg" "$BASE/"
cat > "$OUT/index.html" <<HTML
<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Install Thyra</title>
<style>
body{font:17px -apple-system,system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f5f5f7;color:#1d1d1f}
@media(prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}}
main{text-align:center;padding:24px}
a.install{display:inline-block;margin:20px 0;padding:14px 36px;background:#0a84ff;color:#fff;text-decoration:none;font-weight:600;font-size:20px}
img{width:220px;height:220px;background:#fff;padding:8px}
small{opacity:.6;display:block;margin-top:12px}
</style></head><body><main>
<h1>Thyra</h1>
<div>$VERSION (build $BUILD) &middot; $COMMIT</div>
<a class="install" href="$INSTALL">Install</a>
<div><img src="qr.svg" alt="QR code for this page"></div>
<small>Scan with the iPhone or iPad camera (Tailscale on). Built $BUILT.</small>
</main></body></html>
HTML
export ARTIFACT_SERVER=$SERVER ARTIFACT_AGENT=${ARTIFACT_AGENT:-claude-code}
if artifact versions "$SLUG" >/dev/null 2>&1; then
  artifact publish "$OUT" --update "$SLUG" --no-spa
else
  artifact publish "$OUT" --slug "$SLUG" --no-spa --name "Thyra iOS"
fi
echo "Install page: $BASE/"
