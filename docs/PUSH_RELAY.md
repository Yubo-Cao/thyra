# Push relay

A self-hosted backend sends Web Push to an iPhone or iPad without an Apple account, APNs key or inbound listener. The publisher runs one relay for each APNs environment. The publisher must deploy the origin configured in the app before pairing works.

## Pair a sender

In a push-enabled build, allow notifications and open **Settings > Notifications > Push Senders**.

* For Thyra, connect over HTTPS and choose **Pair** beside a server. The app obtains its VAPID key with `bridge.notifications_key` and submits the subscription with `bridge.notifications_register` over that session. The server stores the subscription under the authenticated owner. Guests cannot enroll. Keep the bridge's VAPID file and account database private. See [bridge configuration](DEPLOYMENT.md#apple-push-notifications).
* For another backend, verify its uncompressed P-256 VAPID public key with its operator. Enter the key and a recognizable name, choose **Grant Notifications**, then **Copy Subscription**. Deliver that JSON privately to the operator. The local clipboard item expires in two minutes. A grant has its own encryption keys and allows alerts only.
* **Refresh** shows counts and last acceptance times, including test sink deliveries. These are not device receipts. **Rotate** replaces the endpoint and encryption keys. Give external senders a new copy. **Revoke** disables further pushes immediately when the relay confirms. An in-flight message may still arrive. If an endpoint expired, a server's key changed, or a profile moved to another origin, revoke and pair again. Deleting a server profile or logging out does not revoke a grant.

### Minimal non-Thyra sender

Install `npm install web-push`. Generate a keypair once under a private account, then give only the public key to the device owner.

```sh
umask 077
node -e 'const fs=require("node:fs"), k=require("web-push").generateVAPIDKeys(); fs.writeFileSync("vapid.json",JSON.stringify(k),{flag:"wx"}); console.log(k.publicKey)'
```

Save the returned JSON as `subscription.json` with mode 0600. Run this as a CommonJS script, using your actual contact address.

```js
const push = require("web-push")
const keys = require("./vapid.json")
const subscription = require("./subscription.json")
const payload = { title: "Build complete", body: "All checks passed", thread: "builds" }
push.sendNotification(subscription, JSON.stringify(payload), {
  vapidDetails: { subject: "mailto:ops@example.org", ...keys },
  TTL: 900, urgency: "normal", topic: "builds"
}).then(r => console.log(r.statusCode)).catch(e => console.error(e.statusCode))
```

For an internet-facing enrollment form, validate the exact relay origin and endpoint path before sending. Disable redirects. Keep subscriptions and credentials out of logs, including exception objects. Dispose of subscriptions on 404 or 410, shorten on 413, and back off on 429 or 503.

## Trust and delivery

The app generates a separate P-256 ECDH private key and 16-byte authentication secret per grant. The [shared Keychain](https://developer.apple.com/documentation/security/sharing-access-to-keychain-items-among-a-collection-of-apps/) stores the private key, auth secret and local sender binding with device-only access after first unlock. The approved backend gets the endpoint, public `p256dh` and `auth`. [RFC 8291](https://www.rfc-editor.org/rfc/rfc8291#section-3.4) requires the sender to know `auth`. Only the private key stays exclusively on the device. The relay receives neither encryption keys nor auth secret during pairing.

The [RFC 8030 sending API](https://www.rfc-editor.org/rfc/rfc8030#section-5) accepts POST at the opaque endpoint with TTL in seconds, optional Urgency and Topic, `Content-Encoding: aes128gcm` and [RFC 8292 VAPID](https://www.rfc-editor.org/rfc/rfc8292#section-4). A single encrypted record is required. The relay checks ES256 against the stored key, exact public origin audience and expiry within 24 hours. A valid request gets 201 with a Location after APNs acceptance or a sink drop. There is no delivery receipt or durable retry queue. TTL zero disables storage, larger TTLs cap at 28 days. Low urgencies use priority 5. Topic collapse IDs are scoped to a subscription.

**Size limit.** APNs permits 4096 bytes for the entire JSON envelope, including base64 and fallback text. The relay returns 413 if the serialized envelope would exceed that limit. Keep plaintext below 2750 UTF-8 bytes with standard padding. This is a deliberate exception to [RFC 8030 section 7.2](https://www.rfc-editor.org/rfc/rfc8030#section-7.2), which requires accepting 4096-byte request bodies. Splitting an authenticated record across independent alerts would lose atomic delivery.

* Senders never receive APNs tokens. The publisher sees tokens, sender public keys, VAPID contact, traffic timing, sizes, topic and client addresses. Apple sees the delivery envelope. Neither needs plaintext. The device renders previews, including potential terminal output. Use **Show Previews > When Unlocked** for sensitive content.
* A leaked endpoint alone cannot authenticate. VAPID tokens are bearer credentials for an origin during their validity and do not sign the body. Use TLS. A hostile relay can drop, reorder or replay traffic and display arbitrary system alerts. It cannot construct new authenticated content without the grant's encryption material. Revoke a grant if its subscription JSON leaks. Replace a compromised VAPID key and re-pair.
* The [notification service extension](https://developer.apple.com/documentation/usernotifications/modifying-content-in-newly-delivered-notifications) renders local sender names. Unknown keys, damaged records and timeouts leave a generic alert. Thyra categories map to the app's registered actions. External grants cannot choose these categories or route input. Badge-only updates use encrypted background pushes (`X-Thyra-Badge: 1`) and may be throttled by iOS.
* Remote actions require a user gesture, a fresh decryption matching the displayed prompt, and the paired profile, origin and backend public key. They use the authenticated backend connection. The bridge checks the live challenge, access, generation, pane and screen before consuming a prompt once. The message board enforces owner and single reply. The relay has no action API. A compromised originating server remains a trusted endpoint for its own data.

## Run the publisher service

Install Bun 1.4.1 or newer and run `bun install --frozen-lockfile` from the checkout root. Use a dedicated account with a private writable state directory. With no APNs configuration, the service accepts valid pushes and drops them. Set both key settings to enable delivery. Invalid partial configuration stops startup.

```sh
export RELAY_DB=/var/lib/push-relay/relay.sqlite
bun services/push-relay/cli.ts serve
# In another shell with the same RELAY_DB
bun services/push-relay/cli.ts stats
```

The package executable is `push-relay` (or run `bun services/push-relay/cli.ts`). Run `push-relay send-test /private/test.json` **on the sender** with a mode-0600 JSON file containing `subscription` and `vapidDetails` as in the example. Use a copy/paste grant for this generic test. Keep sender secrets off the relay.

| Environment | Default |
| --- | --- |
| RELAY_HOST, RELAY_PORT | 127.0.0.1, 9460 |
| RELAY_ORIGIN | http://127.0.0.1:9460 for local testing, set to an HTTPS origin without trailing slash for deployment |
| RELAY_DB | relay.sqlite in working directory |
| RELAY_MAX_BYTES | 4096 ciphertext bytes, subject to the smaller final envelope limit |
| SUBSCRIPTION_BURST, SUBSCRIPTION_PER_MINUTE, SUBSCRIPTION_DAILY | 10, 10, 500 |
| SENDER_BURST, SENDER_PER_MINUTE, SENDER_DAILY | 100, 100, 10000 across all subscriptions for the key |
| APNS_KEY_PATH, APNS_KEY_ID | unset |
| APNS_TEAM_ID, APNS_TOPIC | 2CXBZGAL4X, fun.yubo.thyra |
| APNS_ENVIRONMENT | sandbox or production, defaults to sandbox |

Each valid send attempt reserves one token and one UTC daily unit in both SQLite buckets atomically. Refill is continuous. The app registers with `PUT /devices/{id}` using a random 256-bit bearer secret. The initial ID is base64url SHA-256 of its base64url text. The service verifies that proof on creation and stores a separate verifier. The same secret authorizes token updates, secret rotation, GET statistics and PUT/DELETE at `/devices/{id}/subscriptions/{randomId}`. PUT binds `applicationServerKey` and can atomically replace an old ID via `replaces`. The app rotates credentials on registration after 30 days or on request. One installation may have 64 active grants. APNs unregistration invalidates all subscriptions for that token.

Enrollment proves control of an installation secret. Anyone can generate one. Rate-limit enrollment and failed requests at the edge, monitor disk usage and restrict administrative access. Consider App Attest with single-use challenges or DeviceCheck for stronger installation checks. These are optional and not implemented. Protect APNs tokens as sensitive identifiers. Separate sandbox and production hosts, keys and databases.

### systemd and reverse proxy

Install the executable and checkout read-only under `/opt/thyra`. Store configuration in a root-owned environment file and make the .p8 readable only to the service user. For example, use `RELAY_ORIGIN=https://push.thyra.yubo.fun`, `RELAY_DB=/var/lib/push-relay/relay.sqlite`, `APNS_KEY_PATH=/etc/push-relay/apns.p8`, and the actual `APNS_KEY_ID`.

```ini
[Unit]
Description=Thyra push relay
After=network-online.target

[Service]
User=push-relay
StateDirectory=push-relay
StateDirectoryMode=0700
WorkingDirectory=/var/lib/push-relay
EnvironmentFile=/etc/push-relay/relay.env
ExecStart=/usr/local/bin/bun /opt/thyra/services/push-relay/cli.ts serve
UMask=0077
Restart=on-failure
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
```

Terminate HTTPS at the proxy. Preserve Authorization, TTL, Urgency, Topic and Content-Encoding. Do not log URLs, headers, payloads or keys. Disable proxy error logs that include request paths. Example Caddy configuration with access logging left off:

```caddy
push.thyra.yubo.fun {
    reverse_proxy 127.0.0.1:9460
}
```

Allow outbound HTTP/2 TLS to `api.sandbox.push.apple.com:443` or `api.push.apple.com:443`. ES256 provider tokens refresh after 50 minutes. Back up the active database with SQLite's online backup command (`sqlite3 relay.sqlite ".backup '/private/relay.backup'"`). Encrypt backups, protect the key separately, and stop the service before restoring. A stale backup can revive revoked grants or old device credentials. Reconcile revocations before reopening traffic, or start empty and re-enroll devices.

## Apple signing

1. In [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources/identifiers/list) on team `2CXBZGAL4X`, choose Identifiers > + > App Groups. Register `group.fun.yubo.thyra`.
2. Under Identifiers > + > App IDs > App, [register explicit IDs](https://developer.apple.com/help/account/identifiers/register-an-app-id/) for `fun.yubo.thyra` and `fun.yubo.thyra.NotificationService` or edit existing entries. Enable App Groups on both. Configure each to include the registered group and save. Enable Push Notifications on the containing app. The extension receives the app's alerts through the system and needs the group, with no independent push token or topic.
3. Under Keys > +, [create an APNs authentication key](https://developer.apple.com/help/account/keys/create-a-private-key/). Configure the correct environment and topic `fun.yubo.thyra`. Record the Key ID and download the .p8 once. Secure the backup and install it only on the publisher service.
4. Under Profiles > +, select iOS App Development, select the explicit app ID, signing certificate and registered devices, generate and install. Repeat for the extension. Generate matching distribution profiles for both IDs for distribution. Regenerate profiles after changing capabilities. Xcode automatic signing can manage these profiles.
5. Plain `xcodegen generate` in `clients/apple` and `clients/apple/scripts/ota-build.sh` at the repo root keep the wildcard configuration without the extension. For a development push build use `xcodegen generate --spec project-push.yml` or `THYRA_OTA_PUSH=1 clients/apple/scripts/ota-build.sh`. Set `PUSH_RELAY_ORIGIN` on both targets through the project settings. For distribution use the push spec, `PUSH_ENVIRONMENT=production`, the production relay origin and distribution signing. Check the signed entitlements on both products.
6. On a physical device allow notifications, pair a sender, background the app, and send a test. Verify the sender name, fallback, app routing, revocation and single-use actions. The test sink and simulator cannot verify Apple delivery.
