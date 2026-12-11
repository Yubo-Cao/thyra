# SSH dependencies

SSHKit uses the SwiftPM manifests, Sources, Tests, README and license from these tags.
The baseline snapshot is a separate commit so that local changes can be compared or replayed.

| Package | Upstream tag | Revision |
| --- | --- | --- |
| Citadel | [orlandos-nl/Citadel 0.12.1](https://github.com/orlandos-nl/Citadel/tree/0.12.1) | `ae8562f895de06ccb86fdb1cbb65fd99c8976e12` |
| swift-nio-ssh | [Wellz26/swift-nio-ssh 0.3.8](https://github.com/Wellz26/swift-nio-ssh/tree/0.3.8) | `053c2aaa300c8c5bca0f3ed39b2eacfa6de07615` |

## Local changes

- swift-nio-ssh adds a client authentication offer and a challenge delegate for RFC 4256. The user authentication state machine reports partial success to that delegate and tracks the active method and one outstanding challenge. The packet parser uses that context to decode message 60. The serializer writes ordered answers in message 61. Zero-prompt rounds receive an empty response immediately.
- Citadel's manifest uses the adjacent swift-nio-ssh package. Its fixed-credential offer switch rejects an interactive offer, which requires the challenge delegate. SSHKit installs its delegate directly on the NIOSSH client configuration.
- SSHKit's transcript tests cover the wire format, negotiation and challenge handling. Run `swift test` in `Packages/SSHKit` when rebasing.

[RFC 4256](https://www.rfc-editor.org/rfc/rfc4256.html)
