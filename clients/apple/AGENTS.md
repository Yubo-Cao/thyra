# Thyra for iPad and iPhone (`clients/apple`)

Read `docs/DESIGN.md` first. Swift 6 strict concurrency, iOS 26 / macOS 26 package platforms.

## Build and test (kitm only)

```sh
cd clients/apple
(cd Packages/<Name> && swift test)            # package tests run on macOS; keep them platform-neutral
xcodegen generate                              # project.yml -> Thyra.xcodeproj (not committed)
xcodebuild -project Thyra.xcodeproj -scheme Thyra \
  -destination "platform=iOS Simulator,name=iPad Pro 13-inch (M5)" -derivedDataPath build/dd test
```

Also build for an iPhone simulator (`name=iPhone 18 Pro`). Use your own `-derivedDataPath` per worktree.
Device signing does not work from ssh (no keychain); `scripts/ota.sh` handles device builds from the GUI session.

## Rules

- Each package depends only on `SessionKit` plus its one third-party dependency. Do not change `SessionKit`'s
  public API without saying so in your final report; additive helpers are fine.
- UIKit/SwiftUI code is under `#if canImport(UIKit)` inside packages so `swift test` runs on macOS.
- Add unit tests with every parser, encoder, protocol or settings change. Keep `swift test` green.
- No secrets in settings.json or logs. Keys and passwords live in the Keychain.
- Never touch production Thyra on kitu or restart `herdr.service`. Test against a local Thyra/herdr or the
  fixtures in `Packages/ThyraKit/Tests`.
- Commits: imperative subject, no Claude/Codex/agent attribution lines of any kind.
