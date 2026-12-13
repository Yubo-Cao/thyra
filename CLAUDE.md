# Thyra

Follow [AGENTS.md](AGENTS.md) and, for native iOS and iPadOS work,
[clients/apple/AGENTS.md](clients/apple/AGENTS.md). The Apple app lives on
`main` in `clients/apple`. The `apple-client` branch is retired.

Change the protocol only in `shared/protocol`. Run `bun run protocol:gen`
from the repository root, commit all four outputs with the schema change,
and verify them with `bun run protocol:check`. See [the wire contract](docs/PROTOCOL.md).
