#!/bin/bash
# Run after bun run build:web. Requires Chromium (playwright-core), Herdr,
# PipeWire, WirePlumber 0.5, pipewire-pulse, pactl, arecord and Python 3.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$(mktemp -d /tmp/thyra-audio.XXXXXXXX)
trap 'rm -rf "$root"' EXIT
mkdir -m 700 -p "$root/run" "$root/config/herdr" "$root/bin"
# No desktop service activation (in particular no portal FUSE mounts).
cat >"$root/session.conf" <<EOF
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=$root/run</listen>
  <policy context="default">
    <allow send_destination="*"/>
    <allow receive_sender="*"/>
    <allow own="*"/>
  </policy>
</busconfig>
EOF
# Even if ALSA normally records from hardware, keep arecord in this graph.
echo 'pcm.!default { type pipewire }' >"$root/.asoundrc"
# Resolve tools before hiding the real home, including mise shims.
ln -s "$(bun -e 'console.log(process.execPath)')" "$root/bin/bun"
ln -s "$(command -v herdr)" "$root/bin/herdr"
install -m 755 scripts/remote-mic/claude.py "$root/bin/claude"
printf 'onboarding = false\n[terminal]\ndefault_shell = "/bin/bash"\n' >"$root/config/herdr/config.toml"
python3 - "$root/tone.wav" <<'PY'
import array, math, sys, wave
with wave.open(sys.argv[1], "wb") as wav:
    wav.setparams((1, 2, 48000, 0, "NONE", ""))
    wav.writeframes(array.array("h", (int(9000*math.sin(i*0.04+12*math.sin(i*0.002))) for i in range(96000))))
PY
env -i HOME="$root" PATH="$root/bin:/usr/bin:/bin" GIO_USE_VFS=local CHROMIUM_PATH="${CHROMIUM_PATH:-}" LANG=C.UTF-8 SHELL=/bin/bash \
  PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}" \
  XDG_RUNTIME_DIR="$root/run" XDG_CONFIG_HOME="$root/config" XDG_STATE_HOME="$root/state" \
  PIPEWIRE_RUNTIME_DIR="$root/run" PULSE_SERVER="unix:$root/run/pulse/native" \
  DBUS_SYSTEM_BUS_ADDRESS="unix:path=$root/run/no-system-bus" \
  dbus-run-session --config-file="$root/session.conf" -- bun scripts/remote-mic/check.ts
