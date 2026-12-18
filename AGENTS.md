# Repository Guidelines

## Project Structure & Module Organization

This repo contains a Bun-powered bridge and a React/Vite frontend for **herdr-core (`hc`)**.
Thyra talks directly and exclusively to `herdr-core` over its framed single-socket
or `ssh <dest> hc connect` stdio transport, sharing `doc("herdr-app")` with
`herdr-app` and using native OSC 7501 status events — **legacy Herdr v0.x
backend compatibility has been removed** (connection profiles use `version: 3`,
env vars are `HC_SOCKET`, `HC_SESSION`, `THYRA_SSH_HOST`, `THYRA_HC_MACHINE`,
and terminal identity uses `HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET`).
Frontend code lives in `web/src`, with reusable UI under `web/src/components`,
assets under `web/src/assets`, and styling split between `web/src/styles`
(theme tokens, base primitives, vendor overrides, app-shell layout) and
co-located `web/src/components/*.css` files (see the style organization
guidelines in `CONTRIBUTING.md`).
Server and bridge code lives in `server/src`. Release helpers live in `scripts/`.
Generated build output belongs in `web/dist`, `server/public`,
`server/src/public-files.gen.ts`, `server/thyra*`, and `dist/`; these paths
are ignored and should not be committed.

The native iOS and iPadOS app lives in `clients/apple` on `main`. The
`apple-client` branch is retired. Follow [the Apple guidelines](clients/apple/AGENTS.md)
for package tests, simulator builds and OTA builds from this checkout.

## Shared protocol

Change wire definitions only in [shared/protocol](shared/protocol/). Run
`bun run protocol:gen` at the repository root and commit the generated
TypeScript, Swift, C# and OpenRPC files together with the schema. Use those
types in clients and handlers. Keep UI state and validation outside generated
files. Run `bun run protocol:check` to verify byte-for-byte agreement. Precommit
and CI run the same check. See [the protocol guide](docs/PROTOCOL.md).

## Build, Test, and Development Commands

Install all Bun workspace dependencies from the repository root with
`bun install --frozen-lockfile` (Bun 1.4.1 or newer). The root `bun.lock` is the
only lockfile; shared TypeScript, Bun types, and lint/format tooling belong in
the root manifest. Keep runtime dependencies in their owning workspace.

- `bun run dev:web`: start the Vite frontend on port 5173.
- `bun run dev:server`: start the Bun bridge with hot reload.
- `bun run build`: build frontend assets and the default standalone server binary.
- `bun run build:linux-x64`: build the Linux x86-64 standalone binary.
- `bun run build:darwin-arm64`: build the macOS Apple Silicon binary.
- `bun run package:linux-x64`: build and emit both versioned and latest `tar.xz`
  archives and checksums in `dist/`.
- `bun run package:linux-arm64`, `package:darwin-x64`,
  `package:darwin-arm64`, `package:windows-x64`, and
  `package:windows-arm64`: package the other supported release targets.
- `bun run format [paths...]`: format the given paths with the pinned root
  Biome config, or all supported files when no paths are given.
- `bun run format:check [paths...]`: check formatting with the same path scope.
- `bun run lint`: lint JavaScript, TypeScript, and React code with Oxlint.
- `bun run test`: run all unit and server integration tests serially.
- `bun run test:quick`: run the same complete suite with four workers.
- `bun run typecheck`: build/embed web assets and run all TypeScript checks.
- `bun run typecheck:quick`: check types without rebuilding existing web assets.
  See [local validation](CONTRIBUTING.md#validation) for prerequisites and caching.
- `bun run precommit`: check protocol output, formatting, lint, types, and tests.

## Coding Style & Naming Conventions

Use TypeScript, React function components, and the existing CSS class naming
style. Format supported files with the root `biome.json`; do not rely on a
global or editor fallback formatter. Prefer small, focused components in
`web/src/components`. Keep manual edits ASCII unless the file already uses
non-ASCII text. Use existing store and bridge helpers before adding new
abstractions.

## Documentation Guidelines

`README.md` is the default, Simplified Chinese entry point; `README.en.md` is its
English mirror. Update both in the same change, keep the same sections, and use
the `-zh` Chinese-UI screenshots in `README.md`. Keep both concise. Use the README as the project entry point and
link to focused documents instead of embedding detailed operation or
implementation material. Put the feature tour and shortcuts in `FEATURES.md`,
deployment and configuration instructions in `docs/DEPLOYMENT.md`, and system
contracts in `docs/ARCHITECTURE.md`. Permanent docs describe current supported
behavior and contracts, not task status, plans, phases, dated verification logs,
or agent transcripts; keep those details in PRs, external artifacts, or Git
history. Add a focused document only when an enduring topic cannot fit an
existing home. Keep one canonical home per topic and link to it. When finishing
work, consolidate or delete stale status documents and repair their links.

## Testing Guidelines

Tests live beside their modules as `*.test.ts` and use `bun:test`. During local
iteration, run a related file with `bun test <path>` or use `bun run test:quick`.
Process-level tests need generated web assets; on a fresh checkout, run
`bun run typecheck` once after installing dependencies to generate them.
Automated tests do not launch browsers; validate affected UI and browser security
behavior manually against a real backend using the checklist in `CONTRIBUTING.md`.
Use Bun's fake timers for timer deadlines and events for socket readiness rather
than waiting out production timeouts; restore real timers in `finally`.
Run `bun run precommit` before committing; `test:quick` alone does not replace
its formatting, lint, and type checks.
The installed pre-commit hook runs this gate, so do not also run it manually
immediately before committing an unchanged revision. See the iteration workflow
in [local validation](CONTRIBUTING.md#validation).
For frontend-facing work, also run `bun run build:web`. Release work must package
and inspect every supported platform archive and checksum.

## Commit & Pull Request Guidelines

### Sync completed work to the owner's repository

The owner has requested that completed changes always be committed and pushed
to `https://github.com/Yubo-Cao/thyra` (`origin`), as
part of finishing a task. This is standing authorization to commit, integrate,
and push task changes to `main`; do not ask for push or merge
permission again unless the owner changes this instruction.
Thyra is independent and has no `upstream` remote. Do not add one or port
changes from other repositories without the owner asking.

- Verify the push destination before writing.
- Run the required checks, review the diff, and commit only the task's changes.
  Exclude secrets, generated assets/binaries, and unrelated local work.
- Default to syncing completed work directly to `origin/main`. If using a task
  branch, integrate it into `main` and push that branch. Fetch first,
  preserve remote changes, and verify that remote `main` matches local `main`.
- Do not create pull requests unless the owner explicitly requests one.
  Routine synchronization does not authorize tags or releases.
- Report the pushed branch/commit and any failed checks. If synchronization is
  blocked, preserve the local work and explain the failure rather than claiming
  `origin` is up to date. Never force-push or discard remote changes to sync.

Git history uses concise imperative messages, for example `Use built-in CLI
argument parser` or `Add command palette and release 0.0.3`. Keep commits
focused and mention user-visible behavior in the message when relevant. PR
descriptions should include a short summary and verification commands.
Screenshots are not required for UI changes; capture or upload them only when
explicitly requested. Do not commit screenshot files solely for PR review.

## Release Notes

GitHub Releases is the canonical release history. Notes are generated by GitHub
from merged pull requests using `--generate-notes` and the categories in
`.github/release.yml`; keep PR titles and labels accurate instead of maintaining
a shared release-log file. Preserve migration, security, breaking-change,
data-loss, and platform-compatibility guidance in permanent documentation linked
from the release notes. Leave detailed records in PRs, external artifacts, or
Git history.

Thyra connects to `herdr-core` (`hc`) on `PATH` or `~/.local/bin/hc` (or over SSH `hc connect` for remote profiles) and no longer pins or bundles legacy Herdr v0.x binaries.
Dispatch **Release** on `main` with `dry_run` to build every archive and run the installers on all six platforms without publishing.

Stable releases use separate prepare and publish phases:

1. Run the **Prepare Release** workflow with `X.Y.Z` or
   `patch`/`minor`/`major`. It updates the three `package.json` versions plus
   `herdr-plugin.toml` and opens a normal release PR.
   Review that PR and select **Approve workflows to run** to start CI for the
   bot-created PR. Wait for its checks to pass before merging; the workflow
   never merges or tags on its own.
2. Run the **Publish Release** workflow with the merged `X.Y.Z` version. It
   finds and verifies the matching release commit on `main`, creates the
   annotated `vX.Y.Z` tag there, and starts `.github/workflows/release.yml` on
   that tag, which publishes the GitHub release with generated notes.

For local preparation, `bun run release:prepare <X.Y.Z | patch | minor | major>`
updates the release files without committing, tagging, or pushing. The release
workflow submits those changes through a normal PR. It does not restrict
routine direct synchronization described above; ask for
release authorization before starting the release workflow.

## Notify or ask the owner

Use the configured `thyra_messages` MCP server for a handoff or a question that
needs a durable answer. Setup and scopes are in
[Agent message board](docs/DEPLOYMENT.md#agent-message-board). Task completion
and recognized terminal prompts already generate alerts, so avoid sending a
second copy. Keep secrets out of titles and bodies visible on lock screens.

Call `leave_message` with a stable `idempotency_key` per question. For example:

```json
{"title":"Choose the report format","body":"Which format should I export?","priority":"normal","reply_requested":true,"choices":["PDF","HTML"],"idempotency_key":"report-42-format"}
```

Use `low`, `normal`, or `high` priority. Omit choices for free text. Include
`source` with known `connection_id`, `workspace_id`, and `pane_id` to link back
to your pane. Keep the returned `id`. Read `get_message({"id":"..."})` with
the get scope or check `list_messages` for the matching record. Only its
`reply` field carries an answer. Wait between checks and continue independent
work. Never infer approval from delivery, read status, or silence.
Use `update_message` to pin or archive the record when appropriate.
