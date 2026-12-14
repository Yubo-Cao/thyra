#!/bin/bash
# Run the matrix on disposable clones, or reuse four completed result bundles:
# scripts/layout-shots.sh [SE.xcresult Pro.xcresult Pad11.xcresult Pad13.xcresult]
set -euo pipefail
out=${SHOTS_DIR:-/tmp/ipad-shots}
mkdir -p "$out"
out=$(cd "$out" && pwd)
tmp=$(mktemp -d)
clone=
source_id=
cleanup_device() {
    if [[ -n "$clone" ]]; then xcrun simctl delete "$clone"; clone=; fi
    if [[ -n "$source_id" ]]; then xcrun simctl delete "$source_id"; source_id=; fi
}
trap 'cleanup_device; rm -rf "$tmp"' EXIT

if [[ $# -eq 0 ]]; then
    cd "$(dirname "$0")/.."
    for key in $(env | cut -d= -f1 | grep -E '^(HERDR|THYRA)_'); do unset "$key"; done
    export HOME="$tmp/home" XDG_CONFIG_HOME="$tmp/config" XDG_STATE_HOME="$tmp/state"
    export XDG_CACHE_HOME="$tmp/cache" XDG_DATA_HOME="$tmp/data" XDG_RUNTIME_DIR="$tmp/run"
    mkdir -p "$HOME" "$XDG_RUNTIME_DIR"
    xcodegen generate
    xcrun simctl list devices available -j >"$tmp/devices.json"
    flags=(-project Thyra.xcodeproj -scheme Thyra -derivedDataPath "$PWD/build/layout-shots"
           -skipPackagePluginValidation -skipMacroValidation -parallel-testing-enabled NO)
    set --
    for device in se pro pad11 pad13; do
        case $device in
            se) name="iPhone SE (3rd generation)" ;;
            pro) name="iPhone 18 Pro" ;;
            pad11) name="iPad Pro 11-inch (M5)" ;;
            pad13) name="iPad Pro 13-inch (M5)" ;;
        esac
        source=$(python3 - "$tmp/devices.json" "$name" <<'PY'
import json, sys
devices = json.load(open(sys.argv[1]))["devices"]
print(next((d["udid"] for runtime in reversed(devices) for d in devices[runtime]
            if d["name"] == sys.argv[2] and d["state"] == "Shutdown"), ""))
PY
        )
        # Xcode no longer creates an SE by default. Never shut down a user's simulator.
        if [[ -z "$source" ]]; then
            source_id=$(xcrun simctl create "Thyra source $$" "$name")
            source=$source_id
        fi
        clone=$(xcrun simctl clone "$source" "Thyra layout $device $$")
        destination="platform=iOS Simulator,id=$clone"
        if [[ $device == se ]]; then
            xcodebuild "${flags[@]}" -destination "$destination" build-for-testing
        fi
        bundle="$tmp/$device.xcresult"
        xcodebuild "${flags[@]}" -destination "$destination" test-without-building \
            -only-testing:ThyraUITests/LayoutUITests/testLayoutMatrix -resultBundlePath "$bundle"
        set -- "$@" "$bundle"
        cleanup_device
    done
elif [[ $# -ne 4 ]]; then
    echo "Supply no arguments or result bundles in SE, 18 Pro, iPad 11, iPad 13 order." >&2
    exit 2
fi
for device in se pro pad11 pad13; do
    xcrun xcresulttool export attachments --path "$1" --output-path "$tmp/$device" >/dev/null
    shift
done
python3 - "$tmp" "$out" <<'PY'
import json, shutil, sys
from pathlib import Path

source, out = map(Path, sys.argv[1:])
devices = dict(se="iPhone SE (3rd generation)", pro="iPhone 18 Pro",
               pad11="iPad Pro 11-inch", pad13="iPad Pro 13-inch")
exported = set()
for device in devices:
    folder = source / device
    for test in json.loads((folder / "manifest.json").read_text()):
        for attachment in test["attachments"]:
            name = attachment["suggestedHumanReadableName"].split("_")[0]
            if name.startswith("matrix-"):
                path = f"{device}-{name[7:]}.png"
                shutil.copyfile(folder / attachment["exportedFileName"], out / path)
                exported.add(path)

html = ['''<!doctype html><meta charset="utf-8"><title>Thyra | Window layouts</title>
<style>
body {color-scheme:light dark;font:15px system-ui;margin:20px}
section,header {display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
header {position:sticky;top:0;background:Canvas;padding:12px 0;border-bottom:1px solid GrayText}
img {width:100%;display:block;border-radius:8px;outline:1px solid #8885}
h2 {margin-top:36px} h3 {font-weight:500}
</style><h1>Thyra</h1><header>''', *(f"<b>{d}</b>" for d in devices.values()), "</header>"]
missing = []
for direction in ("portrait", "landscape"):
    for style in ("light", "dark"):
        html.append(f"<h2>{direction.title()} &middot; {style.title()}</h2>")
        for page in ["empty","home","dense","search","terminal","local","overview","sidebar","docked","launcher",
                     *(f"{route}-{step}" for route in ("home","overview") for step in range(0,101,25))]:
            if page == "docked" and direction == "portrait":
                continue
            html.append(f"<h3>{page.title()}</h3><section>")
            for device in devices:
                if page in ("sidebar","docked") and not device.startswith("pad"):
                    html.append("<span>iPad only</span>")
                    continue
                path = f"{device}-{direction}-{style}-{page}.png"
                if path not in exported:
                    missing.append(path)
                html.append(f'<a href="{path}"><img loading="lazy" src="{path}" alt="{path}"></a>')
            html.append("</section>")
(out / "index.html").write_text("\n".join(html))
if missing:
    sys.exit("Missing screenshots: " + ", ".join(missing))
print(out / "index.html")
PY
