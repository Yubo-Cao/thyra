#!/bin/bash
# Export LayoutUITests attachments from the four simulator result bundles.
# Usage: scripts/layout-shots.sh SE.xcresult Pro.xcresult Pad11.xcresult Pad13.xcresult
set -euo pipefail
if [[ $# -ne 4 ]]; then
    echo "Expected result bundles in SE, 18 Pro, iPad 11, iPad 13 order." >&2
    exit 2
fi
out=${SHOTS_DIR:-/tmp/ipad-shots}
mkdir -p "$out"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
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
for device in devices:
    folder = source / device
    for test in json.loads((folder / "manifest.json").read_text()):
        for attachment in test["attachments"]:
            name = attachment["suggestedHumanReadableName"].split("_")[0]
            if name.startswith("matrix-"):
                shutil.copyfile(folder / attachment["exportedFileName"], out / f"{device}-{name[7:]}.png")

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
                if not (out / path).exists():
                    missing.append(path)
                html.append(f'<a href="{path}"><img loading="lazy" src="{path}" alt="{path}"></a>')
            html.append("</section>")
(out / "index.html").write_text("\n".join(html))
if missing:
    sys.exit("Missing screenshots: " + ", ".join(missing))
print(out / "index.html")
PY
