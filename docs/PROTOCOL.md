# WebSocket protocol

The bridge sends a hello on `/ws`, followed by RPC replies and server pushes. Requests have a nonempty string `id`, a `method` and named `params`. Connection-scoped requests also carry `connection_id` and the catalog's `connection_generation`. The reply echoes the scope and carries either `result` or `error.message`. New clients should read capabilities again on each hello.

The published [OpenRPC document](../protocol/thyra.openrpc.json) describes the native-client RPC surface. Thyra's envelope predates JSON-RPC 2.0. OpenRPC's `x-hello`, `x-push` and `x-events` extensions identify unsolicited messages and known event payloads. Each method's `x-error` describes its message-only wire error. Herdr may add event names and payload fields.

## Editing the contract

TypeScript declarations in [shared/protocol](../shared/protocol/) are the source of truth. They keep the server and browser directly type-checkable and compile to draft-07 JSON Schema for runtime validation.

1. Add shared payloads to `models.ts` and an entry to `Methods` in `methods.ts`. Use the exact wire spelling, document the operation and its failure cases, and mark optional and nullable fields separately. For a named push event, add its data to `events.ts`.
2. Run `bun run protocol:gen`. The pinned `ts-json-schema-generator` extracts JSON Schema. The emitters in [scripts/protocol](../scripts/protocol/) produce the OpenRPC document, TypeScript method types, Swift Codable types and C# System.Text.Json records. The native emitters preserve tuple layout and open-ended string values. Commit all four outputs.
3. Use the generated types in the handler and client. Test representative JSON with `componentValidator` in `scripts/protocol/validate.ts`, which compiles components with Ajv. Run `bun run protocol:check` to compare all outputs byte for byte. Precommit and CI run the same check. The OpenRPC header uses the `x-generated` extension so the file stays valid JSON.

The native Apple app in `clients/apple` and the Windows client in `clients/windows` share this contract on `main`. Keep fields in declaration order because Swift initializers use that order. The generator reads a fixed list of source files in [its TypeScript configuration](../scripts/protocol/tsconfig.json) and formats TypeScript and JSON with the pinned Biome version.

## Sequenced ANSI output

When `hello.capabilities.terminal_stream_ansi` is true, request `"encoding":"ansi"` on `terminal.attach` or `terminal.stream`. On an existing attachment, `terminal.stream` can switch encodings without reopening the terminal. Explicit `"encoding":"rows"` selects row updates. An attach that omits `encoding` retains its original behavior, including row updates when `frame_delta:true`.

Decode `terminal.bytes` from standard base64 and feed the decoded UTF-8 VT bytes directly to the terminal. A sequenced frame without `base_seq` repaints the whole viewport. A delta rewrites changed rows and restores the cursor. Its `base_seq` must equal the last applied `frame_seq` for this connection generation and terminal. Sequence numbers can skip. An empty byte string still carries metadata and advances the sequence. The `full` flag describes the underlying endpoint frame.

Acknowledge applied frames with `terminal.frame_ack` and `{terminal_id, seq}`. The hello capability `terminal_frame_ack_notify` allows an acknowledgement without an ID or reply. On a missing base, discard the delta and request `{terminal_id, resync:true}`. Both encodings share per-viewer pause, minimum frame interval and acknowledgement windows. Resync, a changed viewport size and switching encodings establish a new full base. Graphics, history and link metadata travel alongside the bytes.
