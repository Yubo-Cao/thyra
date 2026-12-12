# Thyra iOS log collector

The collector binds to loopback on port 9458. Tailscale Serve provides HTTPS and tailnet access on port 9448. Restrict access to that port through the tailnet policy to devices allowed to submit **and read** diagnostics.

On the collector host, run these commands from this directory with Python 3.9 or newer installed.

```sh
install -Dm644 collector.py ~/.local/lib/thyra-ios-log-collector/collector.py
install -Dm644 thyra-ios-log-collector.service ~/.config/systemd/user/thyra-ios-log-collector.service
systemctl --user daemon-reload
systemctl --user enable --now thyra-ios-log-collector.service
tailscale serve --bg --https=9448 http://127.0.0.1:9458
```

Set the iOS Debug collector URL to `https://kitu.tail104cf.ts.net:9448/log`. Batches use UTF-8 NDJSON, with up to 256 JSON objects, 4 KiB per line and 64 KiB per request. A successful append returns HTTP 204. Delivery is at least once while retained on the device. The record ID identifies retries.

Files live in `~/.local/state/thyra-ios-logs/YYYY-MM-DD.jsonl`, grouped by UTC receipt date. The host owner controls retention. Read across day boundaries with `curl -fsS 'http://127.0.0.1:9458/tail?n=200'` or use the tailnet HTTPS address. The tail limit is 1,000 records.

For local testing, run `python3 -m unittest -v` in this directory. For a separate test instance use `python3 collector.py --directory /tmp/thyra-log-test --port 9460`.
