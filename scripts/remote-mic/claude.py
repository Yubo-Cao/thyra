#!/usr/bin/python3
"""Offline Claude Code PTY fixture. F12 opens two real default-input clients."""
import array
import json
import math
import os
from pathlib import Path
import select
import subprocess
import time
import tty

home = Path.home()
if not home.match("/tmp/thyra-audio.*") or os.getenv("PIPEWIRE_RUNTIME_DIR") != str(home / "run"):
    raise SystemExit("Run through scripts/remote-mic/check.sh")
hidden = "THYRA_TRANSCRIBER_OUT" in os.environ
if not hidden:
    subprocess.run(["herdr", "pane", "report-agent", os.environ["HERDR_PANE_ID"],
                    "--source", "probe", "--agent", "claude", "--state", "working"], check=True)

tty.setraw(0)
print("\u276f ", flush=True)
recorders = {}
last_key = 0
keys = b""
while True:
    readable, _, _ = select.select([0, *recorders], [], [], 0.05)
    for fd in readable:
        data = os.read(fd, 4096)
        if not data:
            raise SystemExit("audio or terminal closed")
        if fd == 0:
            keys += data
            if b"\x1b[24~" in keys:
                keys = b""
                last_key = time.monotonic()
                if not recorders:
                    for cmd in [
                        "pw-record --raw --rate 16000 --channels 1 --format s16 --latency 5ms -",
                        "arecord -q -t raw -f S16_LE -r 16000 -c 1 --period-time=10000 --buffer-time=40000",
                    ]:
                        proc = subprocess.Popen(["stdbuf", "-o0", *cmd.split()], stdout=subprocess.PIPE)
                        recorders[proc.stdout.fileno()] = (proc, bytearray(), {"client": cmd.split()[0]})
            if b"\x07" in keys and hidden:
                keys = b""
                prompt = home / "prompt"
                prompt.write_text("audio check")
                subprocess.run([os.environ["EDITOR"], prompt], check=True)
        else:
            proc, pcm, result = recorders[fd]
            pcm.extend(data)
            samples = array.array("h", data)
            if sum(x*x for x in samples) > 100**2 * len(samples):
                result.setdefault("signal", time.time_ns() / 1e6)
    if recorders and time.monotonic() - last_key > 0.2:
        for proc, pcm, result in recorders.values():
            proc.terminate()
            proc.communicate(timeout=2)
            samples = array.array("h", pcm)
            result["ms"] = len(samples) / 16
            result["rms"] = round(math.sqrt(sum(x*x for x in samples) / max(1, len(samples))))
            with (home / "records").open("a") as log:
                print(json.dumps(dict(result, hidden=hidden)), file=log)
        recorders.clear()
