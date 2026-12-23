# Thyra for iPad and iPhone (`clients/apple`)

Read `docs/DESIGN.md` first. Swift 6 strict concurrency, iOS 26 / macOS 26 package platforms.

## Shared protocol

The iOS and iPadOS app ships from `main`. The `apple-client` branch is retired.
Change wire definitions only in [shared/protocol](../../shared/protocol/).
From the repository root run `bun run protocol:gen`, then `bun run protocol:check`.
Commit all four outputs together. Use the generated `ThyraRPC` types in ThyraKit,
including for host microphone and pane display messages. See [the protocol guide](../../docs/PROTOCOL.md).

## Build and test (kitm only)

```sh
cd clients/apple
for package in ThyraKit TerminalKit SessionKit SSHKit LocalShell; do
  swift test --package-path "Packages/$package" || break
done
xcodegen generate                              # project.yml -> Thyra.xcodeproj (not committed)
# Set DEVICE_ID to a shutdown simulator from xcrun simctl list devices.
(
  set -e
  clone=$(xcrun simctl clone "${DEVICE_ID:?}" "Thyra tests $$")
  trap 'xcrun simctl delete "$clone"' EXIT
  xcodebuild -project Thyra.xcodeproj -scheme Thyra \
    -destination "platform=iOS Simulator,id=$clone" -derivedDataPath build/dd test
)
```

Run on both iPad Pro 13-inch (M5) and iPhone 18 Pro clones. Use your own
`-derivedDataPath` per worktree. Live integration tests require disposable
loopback services. Leave their port variables unset for offline tests.

From the root of a full `main` checkout, run `clients/apple/scripts/ota-build.sh`
to archive a development-signed IPA. It uses the checked-out commit and its
history for the build number and delegates signing to the GUI session over SSH.
Publishing is a separate step.

For other people, `ota-build.sh --testflight` then `testflight-upload.sh`. That variant
(`project-testflight.yml`) has no preset server, no default log collector and no
over-the-air update check. Put nothing private in it. Keep `App/Sources/PrivacyInfo.xcprivacy`
in step with the required-reason APIs the code calls.

## Rules

- Each package depends only on `SessionKit` plus its one third-party dependency. Do not change `SessionKit`'s
  public API without saying so in your final report; additive helpers are fine.
- UIKit/SwiftUI code is under `#if canImport(UIKit)` inside packages so `swift test` runs on macOS.
- Add unit tests with every parser, encoder, protocol or settings change. Keep `swift test` green.
- No secrets in settings.json or logs. Keys and passwords live in the Keychain.
- Never touch production Thyra on kitu or restart `herdr.service`. Test against a local Thyra/herdr or the
  fixtures in `Packages/ThyraKit/Tests`.
- Commits: imperative subject, no Claude/Codex/agent attribution lines of any kind.
