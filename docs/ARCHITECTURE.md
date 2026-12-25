# Architecture

Thyra's system contracts. See [Features](../FEATURES.md) for UI behavior,
[Deployment](./DEPLOYMENT.md) for configuration, and [Security](../SECURITY.md)
for the trust model. The [WebSocket protocol](./PROTOCOL.md) describes RPCs, push messages and terminal stream encodings.

## System overview

```text
Browser (React + Vite)
   | same-origin HTTP / WebSocket
   v
Bridge (Bun + TypeScript) -- node:net --> Herdr sockets
```

Browsers cannot open Unix sockets or Windows named pipes. The bridge connects
`herdr.sock` (NDJSON control) and `herdr-client.sock` (binary terminal traffic),
serves the frontend, and owns authentication, local/SSH runtimes, host operations,
notifications, health, and updates. React owns presentation and browser-local
preferences; the terminal engine (restty) displays Herdr-rendered output, not a
bridge-owned PTY.

Browser RPC sends `{ id, method, params }` and receives `{ id, result }` or
`{ id, error }`. Subscribed events use `{ event: ... }`; downstream traffic also
carries connection identity. Subscription acknowledgements trigger snapshots;
events during refresh queue another refresh. This reconciles missed changes,
not an atomic or replayable event log.

## Agent message board

`shared/messageBoard.ts` defines the durable inbox contracts.
The bridge owns persistence in its SQLite database; records are independent of Herdr session lifetime and browser storage.
The owning principal determines the inbox, and submitted connection/workspace/pane identifiers describe provenance only.
Guests have no inbox access.

The bridge-global `message_board.list`, `message_board.get`, `message_board.create`, and `message_board.update` operations share validation and persistence with the agent HTTP transport.
IDs and timestamps are server assigned; updates address only records owned by the caller and another owner's ID is not found.
Lists are bounded and paginated, ordered by pins then descending creation time with an ID tie-breaker.
Idempotency keys are scoped to the owner and agent credential; a retry returns the persisted message without a second new-message event.
Owner-filtered events identify changed records; browser reconnect refreshes durable state without replaying old notices.

Attachments contain plain HTTP(S) links or workspace file references, never trusted markup.
A message holds at most one of `choices`, `questions` or `html`. The server checks a form's answers against its questions before storing them, and an agent credential can never write a reply.
A custom page is untrusted: clients draw it in a sandbox with an opaque origin and no credentials, and its only way out is `thyra.reply(value)`, stored as JSON. A page can call it without a tap, so its reply is not proof of the owner's consent.
The public listener's content security policy also applies to such a page in the browser, so its scripts do not run there. The Apple app is not affected.
The agent endpoint turns a source that names only a terminal (`HC_TERMINAL_ID`) into its connection, workspace and pane.
A file reference does not authorize reading a file: opening it uses the current connection lease and existing workspace authorization and preview sandbox.
Archiving and workspace closure preserve the message and its references.
Agent credentials grant only selected board operations for one inbox, expire, can be revoked, and are stored as hashes.
See [deployment](./DEPLOYMENT.md#agent-message-board) for the transport and setup commands.

## Connection isolation

A bridge-global `ConnectionManager` owns shared profiles and independent
`ConnectionRuntime` instances. Each runtime owns its transport, viewers,
subscriptions, clipboard ownership, services, caches, and reconnect lifecycle.
Render streams open only while viewed. Disconnect/removal stops the runtime and
SSH tunnel, not Herdr or its workspaces.

- Downstream RPC/HTTP requires an immutable connection ID, runtime generation,
  and request-local ready-runtime lease. Replies, events, frames, and clipboard
  pushes carry that identity; HTTP streams recheck it per chunk.
- Replacement retires leases before publishing status. Already-dispatched effects
  may finish on the original host, but retired results cannot publish. Explicit
  malformed, unknown, stale, or unready identities fail without fallback.
  Omitted identities and legacy HTTP aliases are a bounded, logged compatibility
  path for older single-connection clients only.
- Authentication, health, updates, client accounting, and profile management are
  bridge-global and independent of downstream readiness. Global RPC rejects
  misleading connection fields. Starts/stops serialize; shutdown is bounded;
  one failed runtime does not block healthy connections or management.
- Browser caches, storage, mount keys, notifications, and async actions are
  connection-scoped. Switching connections retires the browser lease; same-ID
  runtime replacement clears active and inactive sessions before IDs can recur.

## Terminal endpoints

### Negotiation and transport

Thyra requires Herdr 0.9 (protocol 22), checked at the control probe, and
streams every terminal over an endpoint.
[Compatibility](./DEPLOYMENT.md#herdr-compatibility) defines supported versions
and clipboard limitations.

Herdr 0.9.0 endpoints require generation 1 and exact codecs
`shell.snapshot.v1`, `shell.surface.v1`, `shell.input.semantic.v1`, and
`shell.blob.v1`. Unknown generations/codecs fail closed. Attachment waits for the
initial snapshot; each viewer crops its pane from the shared tab surface.

Capabilities belong to **each terminal socket**, are renegotiated on reattach,
and are checked again at dispatch:

| Capability | Contract |
| --- | --- |
| `pane.focus` | Required for attachment; absence fails the attach. |
| `pane.scroll` | Gates explicit history scrolling, not semantic page keys. |
| `tab.create`, `workspace.create` | Gate creation on the existing source endpoint. |
| `health_check` | Enables ping/pong; input and resize are core codec operations. |
| `surface_interest`, `presentation_effects_fence` | Do not authorize surface-setting or fencing controls. |

Endpoint hellos opt into `surface_delta` and `surface_reuse` by default, unless
disabled; each requires a matching welcome capability. Full surfaces, legacy patches,
Base64-bincode deltas, and JSON reuse controls share a connection-local baseline
before cropping. Legacy patches update named panes and replace the cursor
(including `null`); delta/reuse replaces pane, cursor, hyperlink, and scroll
metadata. Geometry changes require a full surface.

Decoders bound collections and validate boot/projection/surface revisions, spans,
and hyperlink indices. Invalid updates close the stream and clear its baseline;
viewers reattach for a fresh full frame rather than keep stale output. Herdr
plugin popups are decoded to keep the surface in sync but not presented.
Kitty graphics are not presented.

Herdr can move a shell to another tab when its pane exits. The bridge checks `pane.list` as soon as it receives a batch of pane exits, pane/tab/workspace closures or missing-surface hints. Later hints share one trailing check after 50 ms or when the in-flight check completes, whichever is later. Only confirmed disappearance or replacement retires a viewed terminal and disconnects its endpoint. A live pane absent from a zoomed surface stays attached without a focus request. An exited pane still listed gets one more check after 250 ms.
When the last pane of an exiting workspace disappears, the bridge emits `workspace.closed` and revokes its grants and share links. It deduplicates native and inferred closures for five seconds per connection and workspace.

A Herdr restart or live handoff keeps pane ids but gives every pane a new terminal id, and drops every endpoint stream.
When a stream closes under live viewers, the bridge looks its pane up in `pane.list` (retrying for about 8 seconds while Herdr is unreachable) and sends `terminal_closed` with `reason: "terminal_replaced"`, `pane_id` and `replacement_terminal_id`, or `reason: "terminal_gone"`; a takeover or dropped socket keeps the plain reason and the browser re-attaches the same id.
The browser moves the pane to its new terminal at once, attaches it and refreshes its snapshot, and never re-attaches a replaced id.
An unknown terminal on attach is resolved the same way (the supplied `pane_id` can identify a replacement but grants no authority), and for 10 minutes an attach of a retired id is answered from memory without opening an endpoint.
When the event subscription recovers, the bridge re-resolves every terminal a viewer holds, forgets cached protocol and authorization locations, and browsers refresh.

`settings.terminal_transport.get/update` persists `surface_codecs` per connection
in `settings.json`. Changes close that runtime's endpoint displays and broadcast
`settings.terminal_transport.updated`; viewers reattach with fresh baselines.
Queued attachments reread settings. Configuration closes do not consume takeover
retries; tasks and other runtimes are unaffected. This is a
shared preference, not an authorization boundary.

These codecs reduce **Herdr-to-bridge** traffic. On the bridge-to-browser leg,
a viewer that attaches with `frame_delta: true` receives endpoint repaints as
row updates (`shared/terminalFrame.ts`, `server/src/bridge/terminal-frame-stream.ts`).
Each frame carries `frame_seq`. A full frame sends every styled row in `rows`
plus the cursor `tail`. A row update names its `base_seq` and sends only
`changed` rows, plus `tail` when the cursor changed. Frames identical to the
last one sent to that viewer are not sent. The browser acknowledges each frame
with `terminal.frame_ack { terminal_id, seq }`. At most four frames or 16 KiB
are unacknowledged per viewer and terminal; newer frames replace the pending
one, so a slow link skips to the newest screen instead of queueing repaints.
A missing base makes the browser send `terminal.frame_ack { resync: true }` and
the bridge answers with a full frame. A 10 s acknowledgement timeout releases
the window. Viewers that do not opt in keep base64 `bytes` repaints.

The browser and Windows client negotiate adaptive ANSI deltas on bridges
that advertise them. For a plain append or single backspace at a visible
cursor, the bridge compares both screen grids and can send the literal edit
alone. After input, these small edits can use the four-frame window even
when latency has reduced the repaint rate. The byte limit still applies.
Sparse updates spanning multiple chunks preserve untouched rows and the
compression dictionary.

When the default runtime is ready, hello includes `default_connection_generation`
so clients can address it without a `connections.list` request. Clients that
do not display collaboration state can connect with `/ws?events=compact` to
omit collaboration events and receive the latest plain working or idle state
per pane in a 200 ms window. Prompts and completion remain immediate.

With `terminal_frame_resume`, a client retaining decoded rows across reconnects
can pass their `resume_seq` to `terminal.attach`. The bridge matches the sequence,
principal and `client_session` within the same warm terminal. It keeps at most
four detached screens per terminal, each up to 64 Ki UTF-16 code units.
The initial update includes fresh metadata and graphics even when no rows
changed. Resizes, cache misses and ordinary attaches send a full frame.

The browser requests atomic ANSI deltas so a large scroll can move a band
without clearing the grid for a progressive repaint. It retains up to eight
recent terminal previews (12 megapixels total) in page memory, scoped to a
connection generation, pane, and terminal. A screen taken on departure is
eligible for 60 seconds. After 90 ms of mouse hover, a cold pane can supply
a five-second preview through a passive read: `terminal.preview_text` from
herdr-core, whose `terminal.history` scrolls a full-screen program for every
viewer. These pixels are display-only. The first live draw replaces them. A separate bounded
checkpoint holds the exact ANSI repaint and deltas plus the compression
dictionary. Only a matching server base allows replay. A full response
supersedes the checkpoint.

The acknowledgement is one-way: the browser sends
`{ method: "terminal.frame_ack", params, connection_id, connection_generation }`
without an `id`, and the bridge routes and authorizes it like the request but
sends nothing back, neither a result nor an error (`handleOneWay` in
`server/src/rpc/dispatch.ts`). Only methods in `ONE_WAY_RPC_METHODS` may omit
the `id`. The browser uses this form when the hello's `capabilities` name
`terminal_frame_ack_notify`; otherwise, and for resync requests, it sends the
same method as a request with an `id`, which the bridge answers with `{ ok }`.
A viewer may thin only its own stream: `min_frame_interval_ms` (0–10000, on `terminal.attach` or `terminal.stream`) sends at most the newest frame per interval, and `terminal.stream { paused: true }` sends none until it is resumed (sending only changed rows when dimensions still match, or a full frame when `{ resync: true }` or resized). Detached terminals stay warm in a bounded LRU background pool (default 10 min TTL, 24 terminals) so switching back reuses the live Herdr endpoint and cached frame without reconnecting.
Full repaints (attach, resize, resync) are never held back, and other viewers of the same terminal keep their rate.
The browser writes only changed rows into the terminal while its viewport is unchanged.

Each browser reports its terminal colors with `terminal.host_theme`
(`appearance`, `foreground`, `background`, 16-color `palette`). A terminal's
endpoint client forwards the colors of the browser that last drove it (the
first viewer, then whoever types or focuses it) as Herdr `ClientShellHostTheme`
updates (default colors, palette, then appearance), including right after each
welcome, so a Thyra client promoted to foreground never resets panes to an
empty host theme and another device's mode never repaints panes that this one
is using. Herdr answers OSC 10/11/4 and `?996n` and sends `?997` reports from
its foreground client's theme. A light/dark change also blurs and refocuses the
pane once so apps that re-probe colors on focus pick it up. The **Session**
appearance follows `session.appearance` only when Herdr's background is not a
built-in Thyra terminal theme (a Herdr TUI's outer terminal); otherwise it
follows the system.

Messages of at least 128 bytes use negotiated WebSocket compression with
per-connection context for WebKit compatibility, so repeated rows and poll
replies compress against earlier messages. Clipboard payloads stay
uncompressed. Inbound decompression is shared with client context takeover
disabled; backpressure and generation checks still apply.

**Peer-to-peer bridge sockets.** On the public listener the hello carries
`rtc: true` (and `rtc_ice_servers`) for signed-in accounts (not share-link guests, who should not learn the server's addresses). `bridge.rtc_offer`
`{sdp}` takes a complete offer and returns a complete answer `{sdp}`
(non-trickle ICE). Each WebSocket may own one peer connection, the bridge at
most 64; a channel that has not opened within 10 seconds, or that stays silent
for 120 seconds, is closed. When the ordered, reliable channel `thyra` opens,
`RtcSocket` (`server/src/bridge/rtc-transport.ts`) stands in for a Bun
`ServerWebSocket` with a copy of the negotiating socket's data (principal,
client context, client session, so the same presence participant) and the
regular WebSocket handlers drive it: it gets its own hello, joins the socket
set that RPC routing, terminal streams, presence, `bridge.status` counts and
session revocation iterate, and outlives the WebSocket. `getBufferedAmount`
is the channel's `bufferedAmount` and `drain` fires below 256 KiB, so the
send, coalescing and slow-client rules above apply unchanged. Every message
crosses the channel as chunks of at most 16 KiB behind a one-byte header
(more, binary, close; `shared/rtcFrames.ts`); a close chunk carries the close
code and reason, so a revoked session ends the channel with the same 4001.
Before switching, the page times a `bridge.ping` on the data channel while
keeping the WebSocket active. It stays on the socket if the probe fails,
takes over five seconds, or exceeds the median socket round trip by more
than the larger of 30 ms and 20%. Otherwise the page (`web/src/rtcPath.ts`,
lazily `rtcTransport.ts`) adopts the channel
as its socket without leaving `connected` or advancing its generation,
re-attaches terminals and shell subscriptions once on the channel's hello,
and closes the WebSocket after the replies it still owed arrive. A channel
that closes takes the normal WebSocket reconnect path.

### Geometry, input, and selection

`terminal.attach` supplies pane `cols`/`rows` and optionally tab
`surface_cols`/`surface_rows` (both integers in 1..65535). Tab dimensions include
pane borders, not app chrome; surface feedback corrects stale hints. Repaints clip wide characters and cursors to
the viewer's viewport; browsers reject oversized frames after shrinking.

The web stage keeps every pane of the visible tab mounted in one absolutely
placed cell whatever the mode (one pane, splits, a zoomed split, or one split
at a time under the split map on narrow screens), so a mode change never
remounts or reattaches a terminal; hidden cells stay attached at the box they
would be shown at. A layout change (a split opening or closing, a program
exiting, a zoom, a change from herdr-app) animates for 220 ms along an
ease-out cubic (`web/src/paneStage.ts`, `web/src/app/paneStageMotion.ts`):
siblings grow into the freed space while the closed pane fades and shrinks
out above them, and a new pane grows in. A moving pane's terminal keeps its
pre-motion size inside its clipping cell, so it refits and sends
`terminal.resize` once, after the motion settles. Narrow views switch the
shown split without motion (the pane swipe animates its own), and
`prefers-reduced-motion` turns the motion off.

A full-screen agent keeps its own transcript, so a scroll asks it for rows by
wheel. `detectBandShift` compares successive screens to find which rows scroll
and by how many; the rest (prompt, status, pinned header) is chrome. Rows that
leave the band are remembered on both sides of it across panes in a bounded LRU
store (web uses `CrossPaneScrollStore` in `termglide/scroll`; Apple uses its
native `TuiTranscriptCache` retaining immutable cell runs only, never live
UIKit views, keyed by profile, runtime generation, terminal address, creation
timestamp, and stream incarnation), and `locateScreen`
re-anchors the screen in them when a later gesture starts after new output or
pane switches. A scroll over remembered rows is drawn at once with strict
zero-blank coverage (clamped synchronously to available pixels), while uncached
travel pipelines ahead within overlap-safe bounds, persists boundary expiration
timestamps across gestures, observes late redraws after RTT spikes without
bouncing back, and detaches expired late-redraw observers cleanly. Main-screen
local scrollback shares `LocalScrollModel` across web and Apple: boundaries drop
outward remainder for immediate 1:1 reversal, adjacent offscreen rows are
materialized before translating the canvas, live read-ahead maintains >= 2x
screen height contiguous coverage, any revision change drops off-viewport cached
rows so bounded rollovers refresh from live restty before painting, and rows
inherited across attachments on a shared web cache lose authoritative live
status until verified. Background refresh uses platform-appropriate passive
paths that yield to active scrolling, skip passive web previews (both periodic
and hover prefetch) under Data Saver or 2G (`idlePrefetchAllowed()`), and apply
failure backoff plus never-attempted priority and stalest-pane FIFO rotation
across both single-slot and multi-slot scheduling: web schedules
`terminal.preview_text` via `BackgroundRefreshPlanner` (capped at 200 lines per
response, so tall terminals receive up to `200 - rows` prior lines from passive
previews until live read-ahead runs), while Apple uses `ScreenPreloader`
read-only passive attachments (`follow: true`, `preserve_size: true`) bounded by
shared `termglide` history budgets, refresh concurrency, unbounded wait-age
fairness, and a globally stalest-pane slot; it waits for any in-flight passive
attach to settle before detaching while the server bridge sequences
`terminal.attach`/`terminal.detach` per socket before async lookups so an
out-of-order passive attach can never replace a foreground writable stream,
records preload runtime context so parked runtime changes discard stale replays,
waits for explicit initial-paint completion markers (`?9001[hl]` on continuous
streams), never exposes truncated replays on `requestRepaint()`, and discards
incomplete replays on timeout. On iOS/iPadOS, users can also manually hook up
the terminal keyboard and shortcut accessory bar (`Esc`, `Tab`, `Ctrl`, arrows)
from the floating button, toolbar/session menu, or `prefix+k` even when no
prompt box is present on screen (such as Claude Code `/status` or modal views).

Predictive echo uses `termglide/echo` and is on by default. Auto mode enables
above a median round trip of 60 ms and disables below 40 ms. Text on its way
is underlined only above 60 ms. Claude Code, Codex and Cursor prompts wrap by
rules checked against recordings (`packages/termglide/tests/multiline.json`). Hardware keys and committed
IME text appear in a separate overlay, leaving the VT buffer and input
queue unchanged. The editor and echo share `termglide/agents` prompt
detection. On a multi-line prompt with a hidden cursor, the overlay moves
the application's inverse block by the predicted text's cell width.
Unchanged redraws retain pending edits. Confirmation removes each matching
prefix. A mismatch, blur, selection or expiry clears the preview.

Root CSS zoom scales the UI. Terminals cancel it and scale their fonts directly,
keeping cell measurements, IME, selection, and mouse input in viewport CSS pixels.
Popover positioning likewise cancels zoom and reapplies it to content.

Terminals render with restty (libghostty-vt in WASM, drawn with WebGPU or WebGL2, text shaped with ligatures) behind `web/src/terminalEngine.ts`; `patches/restty@*.patch` exposes the internals Thyra uses and disables terminal clipboard reads and replies.
Coding ligatures shape a run of same-styled punctuation cells once with the font each cell picks, and are used only when they keep one cell-wide glyph per character, so every glyph stays on its cell; runs end at the cursor, the selection and a font-slice change, and `TerminalEngine`'s `ligatures` option turns them off.
The engine loads in parallel with the first attach: its JavaScript (about 0.24 MiB Brotli) and its WASM core, which the build ships as a fingerprinted `.wasm` asset (`web/vite.restty.ts`, about 0.26 MiB Brotli) that compiles while it streams; the service worker precaches both.
Until it draws, the latest screen shows as text in the bundled font and already takes input: hardware keys go through the semantic key path, paste through Thyra's handler, and on-screen keyboard or IME text through the byte path.
That preview keeps the SGR colours and emphasis and is spaced to the grid's cells; it covers the canvas and goes inside the frame where the engine first draws everything it shows, so the swap neither blanks nor moves the text.
Startup warmups and the service worker's precache wait for the engine and the first frame (up to three minutes), so they never share a slow link with either; the worker itself takes control at the first frame, so the engine and fonts the page loads next are cached as they arrive.
It shapes text from font files: only the regular Latin slices gate the first frame; slices for other characters on screen follow it (the text preview stays up until they arrive), and bold, italic and the CSS faces of the other slices wait for startup to settle (`terminalFonts.ts`).
The core slices are listed in `shared/terminalFontStylesheet.ts`; the rest are resolved through a compact slice manifest (`shared/terminalFontManifest.ts`, generated beside the stylesheets by `scripts/build-terminal-font.ts`) that is fetched once, when a character outside the core first appears, and shared by every terminal.
The same manifest declares the CSS faces (`FontFace`), so the app never loads the full `@font-face` stylesheet; the embedded editor still links it.
Coverage fonts follow, loaded as their characters appear (`scripts/build-terminal-emoji-font.py`): emoji and symbols or scripts the bundled font lacks draw with the browser's own fonts, emoji in color, the rest in the cell's color; a text-default symbol draws in color only with U+FE0F ("❤️").
The grid before the engine loads uses the bundled font's nominal metrics, which match the engine's, so loading never changes `cols`/`rows`.
A font preset (`appearance.ts`) is self-hosted under `/assets/fonts/presets/` (`scripts/build-terminal-font-presets.py`) and leads the engine's font list, with the bundled font behind it for what it lacks; there is no Local Font Access path.
Its faces download only after startup settles, or at once when the user picks it, so the first frame draws in the bundled font unless the preset is already in the page or the service worker's cache; when it arrives the grid refits to its metrics and the new size goes to Herdr (`onMetricsChange`).

Input waits for readiness and revalidates attachment/session/runtime leases;
it is never replayed into a replacement terminal. Disconnect rejects pending
requests and invalidates clipboard ownership.

- Hardware keys are taken in the capture phase on the terminal host, before the
  engine encodes them, and sent with `terminal.key` as semantic keys: the
  physical key's unshifted layout character, the shifted character, the text it
  types, Shift/Ctrl/Alt/Super, and press/repeat/release. The bridge forwards
  them as `ClientShellPaneInput` key events and Herdr encodes each one for the
  pane's keyboard protocol (legacy, modifyOtherKeys, Kitty flags), so Ctrl+/ is
  `0x1f` in a shell and `CSI 47;5u` in a Kitty-keyboard app, as from Ghostty.
  IME composition, dead keys, paste and on-screen keyboards keep the
  `terminal.input` byte path; both share one ordered queue per terminal
  (`web/src/terminalInputBatcher.ts`).
  Input is pipelined when the hello's `capabilities` name
  `terminal_input_pipeline`: each call is sent at the end of the tick it was
  typed in, merged with other input of that tick, without waiting for the
  previous reply. The bridge runs the `terminal.input` and `terminal.key`
  requests of one socket and terminal strictly in arrival order
  (`server/src/rpc/input-order.ts`), whatever order their authorization and
  pane-control checks settle in, and still answers each one, so a refused
  keystroke fails its own call. At most 32 calls stay unanswered; further
  input waits for a reply and merges into one call. The order holds per
  socket, so input typed after a move to the data channel waits for the
  replies the WebSocket still owes. Without the capability one call is in
  flight and input typed meanwhile merges into the next.
  A paste or composer send uses pane-addressed methods, which the bridge
  orders per pane rather than with terminal input, so the browser never
  overlaps them: it starts after every earlier call was answered and later
  input waits for its reply.
  The hidden input keeps the text IMEs commit until a real key, paste or line
  break, so an IME that reselects and replaces it (voice input's cleanup,
  reconversion, autocorrect) reaches the pane as backspaces over the changed
  tail plus the new text instead of a second copy.
  On macOS, Cmd belongs to Thyra's bindings and native
  copy/paste; other Cmd chords reach the pane with Super, except the browser's
  reload/address/tab/window/zoom/find/select-all chords, which the opt-in exclusive keyboard
  (fullscreen plus Keyboard Lock, Chromium only) hands to the pane too. The
  Option-as-Alt setting (left by default) sends Option+f as Alt+f.
- With `terminal_input_echo`, input carries a rising `seq`. Once the core has
  taken it and the program has had 50 ms, the bridge sends what is queued and
  then `terminal.input_echo` with that `seq`. Predictive echo uses it to tell a
  screen that is still behind from one that disagrees.
- With `terminal_local_history` (herdr-core), each viewer keeps the main
  screen's scrollback in its own engine, as any terminal does. `terminal.attach`
  asks for `history_lines` (2000 lines; 500 on phones and tablets), and every
  full paint resets the engine and seeds that history again; the engine keeps
  up to 10,000 lines (2000 on touch devices) as output goes on. On the main
  screen of a program that does not track the mouse, wheel, touch and page keys
  move this scrollback locally with the smooth scrolling below, and nothing goes
  to the bridge. New output keeps a scrolled-back screen where it is; input of
  any kind or **Back to live** returns to the live screen. The browser never
  reads herdr-core history from a passive path: `terminal.history` makes `hc`
  scroll a full-screen program to collect it.
- Full PageUp/PageDown sends semantic input for Herdr to route by PTY mode;
  explicit half-page history uses `pane.scroll`, even in mouse-aware apps.
  On herdr-core both page the local scrollback on the main screen and reach a
  full-screen program as PageUp/PageDown through `terminal.scroll`.
- Wheel and touch scrolls (`source: "wheel"`) reach a mouse-reporting app as wheel input.
  Over a full-screen app without mouse reporting (the surface's `alternate_screen_active`, e.g. `less`, `man`), Herdr builds advertising the `alternate_scroll` endpoint capability get the wheel too, at most 8 lines per request, and turn it into that many Up/Down cursor keys in the app's cursor key mode, as terminals do in alternate scroll mode.
  Herdr alone decides keys versus scrollback from the app's DECSET 1007 and its `[terminal] alternate_scroll` setting (default on); without the capability, or on the normal screen, the wheel scrolls Herdr's history with `pane.scroll`.
  Only the pane's writer sends wheel input: the bridge turns anyone else's scroll into history.
  herdr-core has no `pane.scroll`: its bridge routes `terminal.scroll` by the program's modes, sending wheel reports to a program tracking the mouse and up to 8 cursor keys to a full-screen program without it, and nothing on the main screen, whose history is the viewer's.
- Herdr keeps one history position per pane, shared by every viewer, so a read-only viewer (workspace viewer or share-link guest) never sends `terminal.scroll` (the bridge refuses it).
  Its first scroll up reads the last 1000 lines with `terminal.history` (`pane.read`, `recent`, ANSI: Herdr's passive snapshot, never input) into a second, input-less terminal over the live one, at the live terminal's size, font and colors.
  Scrolling back to the bottom, Escape, End, or **Back to live** closes it; the live stream never stops.
  On herdr-core a viewer scrolls its own local scrollback instead and never reads history.
- Mouse cells are zero-based and pane-local. Only an in-pane press owns a drag;
  subsequent positions clamp to edges. Reporting changes/closure cancel ownership.
- The browser and Apple clients share `termglide/scroll` (`LocalScrollModel`,
  `ScrollFollower`, plus shared history-budget and concurrency policies; web
  additionally uses `CrossPaneScrollStore` and `BackgroundRefreshPlanner` while
  Apple pairs `TuiTranscriptCache` with `ScreenPreloader`) for local history
  and full-screen apps. Touch and trackpad pixels follow the displayed cell
  size, including follow scale. Touch releases use momentum and carry speed
  into quick repeat flicks. Trackpads supply their own momentum. Stepped wheels
  ease by about three rows.
- The gesture sets the visible position, strictly clamped to materialized rows
  so neither main-screen nor TUI scrolling ever exposes a blank strip. During a
  gesture the client matches the scrolling band across app redraws (including
  late replies observed passively after RTT spikes) and saves departing rows on
  both edges; the overscan layer prepares its backing strip before translating
  the band while keeping the prompt pinned, and holds one zero-offset settle
  frame while the engine repaints. Idle panes skip row hashing and canvas
  capture (expired late-redraw observers snap before reading the device grid or
  capturing the canvas); main-screen live idle prefetch runs through cancellable
  idle callbacks against contiguous 2x live coverage bounds, web passive
  background refreshes use `terminal.preview_text` (up to 200 lines per
  response) with target-pane geometry and unconditional foreground
  mutation-generation guards across all terminal modes, and Apple passive
  preloads attach read-only (`follow: true`, `preserve_size: true`) without
  disrupting live viewers, clean up failed attach registrations, and require
  complete initial paints before exposing a replay.
- Each display tick can send one signed batch of wheel input at the pointer
  cell, split into ordered `terminal.scroll` requests of at most eight lines
  each without waiting for replies. Modified wheels can still use the
  terminal's mouse encoder. Local scrollback reads adjacent rows directly
  from the engine.
- In a mouse-reporting coding agent, the browser holds a primary press. A
  release within four CSS pixels replays both reports at the press through
  the engine's mouse encoder. A drag selects locally unless Option on macOS
  or Shift elsewhere routes it to the program. Shift-click extends a retained
  range. Full-screen apps have no absolute history positions and the scroll
  follower can lose overlap, so these selections stay within the held screen.
- Browser selection holds the latest repaint until cleared. Session changes
  retire pending presentation; replay never sends input. Edge-drag, or a wheel
  over an existing selection, promotes it to absolute history rows and reads one
  overlapping viewport at a time, retaining immutable cells for the complete
  copied range. New output may change the content revision; each new viewport
  must reproduce the captured rows it overlaps (the live bottom page excepted),
  otherwise history shifted and further requests stop with captured text kept.
  Release, blur, lost mouse-up, resize, or reset stops edge scrolling; after
  release, wheel scrolling keeps the range and Shift-click extends it.
- Finished selections are copied inside the releasing gesture (mouseup,
  touchend, handle pointerup) because WebKit rejects clipboard writes outside
  user activation. A drag handed to a mouse-aware app reserves a
  `ClipboardItem` write at mouseup that its later OSC 52 copy fulfills.
  A local selection protects its copy from late OSC 52 writes while selected
  and for four seconds after copying. A new app drag starts a fresh reservation.
  Clipboard writes carry both plain text and HTML. Native visible selections
  copy the engine's cell colors and styles; agent-owned drag copies render sanitized Markdown.
  History outside the active buffer retains text and detected links. Ordinary
  OSC 52 writes keep their original plain payload, including source code.

### Links

Local detection scans soft-wrapped text with cell coordinates. File detection
also considers bounded, indented continuations because endpoint cell repaints
lack soft-wrap metadata; inferred paths must resolve within the pane's workspace.
Blank lines separate contexts. Local URL detection never guesses missing tails.
Paths with spaces or Windows separators come from context: quotes, brackets, or
a path start extended over single spaces. They and any word-split prefix of them
link only after `file.resolve` finds the file.
Unicode prose punctuation can delimit paths. Resolved local files are validated
against connection/pane scope and the displayed text, so unrelated repaints do
not retire their actions. Links the bridge resolves follow the same rule: a
click checks only the link's own rows (plus the row beside an edge it touches,
which a wrap could continue), and a failed lookup never drops links found locally. A repaint keeps the hovered link and
re-evaluates it at most every 200 ms, after the previous lookup answers. Scrolls
and resizes drop it, and rows without a hovered link are never looked up again.

Endpoint repaints carry an opaque `link_frame` identity, stable across identical,
cursor-only, and focus-only surfaces. Content, hyperlink, viewport/scroll, or input
changes issue a new one. Identical repaints do not rewrite the terminal, keeping
native link IDs and in-progress clicks intact. The bridge keeps the last 16
frames replaced within 3 s (and always the newest) so a lookup can name the frame
the browser displayed while the pane keeps repainting; resize, reconnect, or a
vanished pane forgets them all.

`terminal.link.resolve` verifies attachment ownership and that the named frame is
still kept. OSC 8 uses that frame's hyperlink table. Herdr's optional plain-text
resolution reads only current content, so it runs on that exact socket with the
newest frame's content revision and scroll offset, and the answer stands for the
named frame only if every row it depends on (the regions, plus the row beside an
edge they touch) shows the same text and targets in both frames. Coordinates are
zero-based **cropped-pane display cells**, never surface origins or CSS pixels.
Hover probes are bounded and independently timed out. Hover never activates.
The bridge sends `pane.link.resolve` and history `pane.scroll` through the
Herdr control socket. Sending either through the pane's endpoint shell can
make that shell the tab's geometry controller on a simple mouse move or swipe.

Herdr 0.9.1's `pane.link.resolve` returns inclusive visible regions, not URLs.
Thyra reconstructs complete HTTP(S) targets, including wrapped/wide cells,
but rejects ambiguous viewport-clipped URLs. It never calls `pane.link.activate`,
which can invoke host plugin handlers. OSC 8 retains explicit destinations even
for partial labels. Local `file://` targets require decoded absolute host paths
and empty/`localhost` authorities; network hosts, UNC paths, credentials,
queries/fragments, malformed encoding, and control characters are rejected.
Other URI schemes are not opened.

Async lookups recheck the link's rows, buffer, geometry, navigation, and connection state,
even while selection freezes presentation. Once clicked, a file menu survives
ordinary output but closes on connection/workspace/navigation changes. Web links
open in the browser; files use the pane's workspace, not later global focus.

Touch long-press resolves the original touched cell, with at most one upstream
probe, then requires an explicit **Open link** or **File actions** gesture.
Selection edits, cancellation, multitouch, scrolling, frame changes, resize, and
reconnect retire lookups. Unsafe explicit OSC 8 targets and failed endpoint touch
reads never fall back to URL-looking labels.

## Shell input service

The connection-scoped `shell.submit`, `shell.history`, `shell.complete`, and
`shell.subscribe` RPCs require the same pane write and input-writer authority as
`pane.send_input`. Only `shell.submit` claims an idle pane. Opening the editor,
reading history and requesting completions leave the claim alone. Types live in `shared/shell.ts`. `shell.subscribe {pane_id,
enabled?: boolean}` returns a `ShellInputState` snapshot; subscribed sockets
receive `{event: "shell.state", data: ShellInputState}` in the usual connection
envelope. Delivery rechecks current grants and claims. No command or history
text is included in state events.

Interactive Bash, Zsh, and Fish hooks atomically publish private state files.
Thyra checks file ownership, mode, live PID, and `pane.process_info.shell_pid`.
A prompt is available only while its shell owns the foreground process group,
with no subsequent input or submission. Known alternate-screen state from
endpoint frames also blocks availability. Filesystem events are
coalesced and a periodic scan recovers missed notifications. Raw input is tied
to the prompt file at dispatch, including binary terminal input, so a delayed
watcher cannot accidentally clear dirty state.

`shell.submit {pane_id, seq, text, execute}` revalidates the process and prompt,
reserves the pane, normalizes Unicode line separators (`\u2028`/`\u2029`) before
multiline checks, and sends bracketed paste followed by CR when requested.
Without bracketed paste, multiline input and control bytes are rejected.
Prompt-editor paste submissions over `pane.send_input` execute as a single
serialized server-side transaction per terminal (shared across `pane.send_input`,
`pane.send_key(s)`, `pane.notification_action`, `terminal.key`, and
`terminal.scroll`, with `pane_send_input_paste_control` advertised in `BridgeCapabilities` so clients
fail closed on mixed-version servers for multiline/control inserts that require
`require_bracketed_paste: true`): the bridge requires fail-closed
stream-generation mode synchronization before mode-sensitive writes, enforces
live bracketed paste server-side on any insert-only (`keys: []`) paste or
`pane.send_text` containing line breaks or control characters (preserving
literal characters for `pane.send_text`), strips nested/overlapping
bracketed-paste markers in linear time (rejecting non-empty marker-only payloads
before dispatching body or keys), enforces `require_bracketed_paste: true`
before both body and trailing submit keys, writes the paste, waits on a
`terminal.get` control-socket fence plus a 200 ms quiet period, rechecks stream
generation and terminal modes, and then sends semantic Enter (tagging confirmed
post-write failures—including errors on the final Enter write or mid-gap loss of
required bracketed paste—with `[partial_submission]`). Because `herdr-core` does
not expose a PTY gate-delivery acknowledgement RPC, the `terminal.get` fence
plus an active/post-timeout `terminal.read` stitch guard (`[terminal_busy]`
while a Thyra invasive history read is active, and for up to 30 s afterward
until a post-initial soft-reset `\x18\x1b[!p` or full-reset `\x18\x1bc` ->
`?9001[hl]` recovery repaint arrives — parsed in one streaming pass so coalesced
initial+recovery chunks are caught without mistaking a split initial attachment
paint for recovery, and using a shared `TerminalStitchTracker` across bridge and
adapter so a recovery paint arriving during a subsequent active read clears the
earlier timeout deadline while keeping the active read guarded) prevents
coalescing with Thyra's own timed-out invasive history reads, but cannot observe
a stitch gate held by an external client outside Thyra. On confirmed
`[partial_submission]` errors clients leave the draft cleared so retries never
double-paste; on ambiguous post-dispatch transport/protocol errors (including
malformed RPC replies) both web Terminal and Agent composers preserve the draft
and images separately for explicit Restore/Dismiss reconciliation before
retrying (rechecking pending reconciliation inside the per-terminal serial queue
before wire dispatch, merging concurrent uncertain failures, remapping colliding
image references on Restore and in-flight upload completion, preserving
persistent-key drafts/uncertain submissions across connection switches, and
keeping rejected dictation in the composer draft), while Apple validates
`pane.send_input` `type == "ok"` (and `ok != false`) and routes malformed or
uncertain post-dispatch replies into `PartialSubmission` so its outbox never
auto-replays or advances queued prompts until reconciled. On `shell.submit`, a
pre-write `[bracketed_paste_required]` rejection unblocks the pane only if no
concurrent raw input advanced the pane revision in the meantime (otherwise
downgrading the block to `dirty`).
An uncertain write remains unavailable until another prompt; it is never
retried automatically. Validation and Herdr's PTY write are separate operations,
so they cannot provide an atomic guarantee against input sent outside Thyra.
The state files are not a security boundary against another process of the same
OS user, which can already control that user's shells.

`shell.history` imports Bash, Zsh, and Fish history once per file and incrementally
ingests the JSONL spool with a durable SQLite offset. Results deduplicate command
text and rank exact prefixes before frequency, recency, and current-directory
matches. `query` accepts a case-insensitive subsequence; `cwd` filters stored
entries. `latest: true` returns up to 2,000 recent distinct entries for a local
browser cache. Import files are limited to 32 MiB; spool ingestion reads up to
8 MiB per request and retains incomplete trailing records.

`shell.complete {pane_id, line, cursor}` returns UTF-16 replacement offsets and
up to 200 items from shell keywords/builtins, executable PATH entries, files,
directories, and Git branches. Each source has a 150 ms response budget.
Completion uses the validated shell's cwd and reported PATH, with `/proc`
environment fallback; request parameters never select a filesystem cwd.
Git runs with explicit argv, never a command string. Shell-native completion,
live aliases/functions, and nested SSH shells are not completion sources.

## Browser navigation and creation

`browserNavigation.ts` projects each browser's own workspace, tab and pane
selection into the UI fields; workspace and tab switches never move Herdr's
focus. Snapshots supply topology, not subsequent navigation; stale layouts and
results cannot overwrite newer selections. Topology changes, terminal
dimensions, and native same-tab pane focus remain shared.

Active selection/clicks send `terminal.focus` through the attached `pane.focus`
endpoint. Focus restores after split attachment, not on routine frames/snapshots.
Requests serialize per browser across endpoint lanes; superseded selections are
discarded and ownership/leases rechecked. Same-tab cursor ownership remains shared.

Creation uses explicit context and `focus: false`; returned IDs are adopted only
while the initiating selection and lease remain current. The bridge validates
and strips Thyra-only `browser_source`, then uses the existing endpoint's
serialized focus/scroll lane without another endpoint or focus call. Omitting
synthetic cwd preserves Herdr's `terminal.new_cwd`; explicit cwd wins. Shared
same-tab focus still controls the `follow` source.

Missing source attachments fail. Only first-workspace bootstrap uses control
creation, serializing an empty-topology check per runtime. Competing requests
retry when topology becomes nonempty. A 20-second admission deadline covers
readiness, validation, and queuing: expired undispatched mutations never execute;
dispatched timeouts report uncertain completion, requiring inspection before retry.

The project launcher's `launcher.launch { path, agent }` is the one other control-API creation.
It always passes an explicit cwd, so no source terminal or `terminal.new_cwd` policy is involved, and it uses `focus: false` (the initiating browser then selects the returned pane).
The bridge accepts only a known agent ID, expands `~` with the runtime host's home, and checks that the path is a directory on that host before creating anything.
It adds a tab to the workspace whose checkout (or, failing that, most panes) is that folder, or creates a workspace there, waits up to three seconds for the shell to draw output, then sends the server-configured command with `pane.send_input` and Enter.
A failed send is returned as `start_error` next to the created tab rather than hiding it.

## Workspace resource ownership

A **checkout** owns the Inspector's dock and size; a workspace supplies routing,
a tab a return location, and a pane optional path context. Repository groups
are not merged working trees.

Git resource keys pair endpoint-qualified `worktree.gui_settings_key` with the
normalized checkout path, scoped by connection. Blank keys fall back to the
trimmed repository key, which cannot distinguish endpoints; enriched identities
do not inherit fallback state. Persistent keys exclude runtime generations.
Non-Git resources use workspace identity.

Actions capture the originating workspace. A vanished workspace can rebind only
to the same checkout; missing paths never fall back to siblings. Terminals stay
mounted across Inspector changes.

## VS Code Inspector

The Inspector embeds VS Code Web from the host's `code serve-web`, which runs
with `--server-base-path /vscode` on loopback (`THYRA_VSCODE_URL`). Thyra
proxies `/vscode/` and its WebSockets on the same origin, so the editor rides
the session cookie, the tailnet and public listeners, and the Cloudflare
tunnel. Requests keep the browser's `Host` (the workbench names its remote
by it) and lose Thyra's cookies and forwarding headers; responses may be
framed only by this origin. WebSocket upgrades need this origin's `Origin`.

VS Code serves its static files (`/vscode/<quality>-<commit>/static/`)
uncompressed and without validators. The proxy keeps a Brotli or gzip copy of
each text file in memory (96 MB, least recently used first out), answers
repeat and `If-None-Match` requests itself, and marks every static file
`immutable`, since the URL names the build. A request with
`Cache-Control: no-cache` reloads the copy. The workbench page is rewritten to
load the sliced terminal font (`shared/terminalFontStylesheet.ts`) and to take
`Thyra Mono` as the default `editor.fontFamily` through the workbench's
`configurationDefaults`; VS Code settings override it.

`vscode` and `vscode.status` are `host`-scoped: the editor is a shell as the
host user. `GET /api/vscode` lists the connections whose Herdr runs on this
host. Workspace previews and uploads are routed through their connection.
The page keeps up to three editor iframes in a fixed document order, one per
folder. Moving an iframe reloads it.

VS Code Web's bundled workbench script exports nothing a framing page can
call. The workbench page therefore loads the script as `workbench.js?thyra=1`,
and the proxy's copy of that URL (`server/src/vscode/workbench-script.ts`)
stores VS Code's embedder API on the editor's window as `thyraWorkbench` once
the workbench has started (`shared/vscodeWorkbench.ts` names both). To open a
file in a folder whose editor is running, the page calls that API's
`commands.executeCommand("_workbench.open", <vscode-remote URI>, ...)`
(`web/src/components/vscodeEditor.ts`), which opens a pinned editor at the
requested line without reloading. A cold frame can name the file in its
`payload` query. The Inspector shows the native text preview until the
workbench API and the open text model are available.

The Inspector lists the selected directory through `file.list` and reads
text through `file.read`. Raw preview URLs carry the connection generation,
workspace, scope, and file path. The path layout preserves relative
references, and HTTP validators revalidate cached bytes on each use.
HTML runs scripts in an opaque-origin iframe. Its short-lived read grant
carries the browser's live workspace authority to relative asset requests
that have no session cookie. Directory metadata polling refreshes edits and
referenced assets while previews are visible.

## Filesystem browsing

Workspace file previews, listings, resolution, stat, download, raw assets and
editor saves check the canonical target against the checkout. This includes
absolute and home-relative paths, symlinks, and the parent of a new file.
A named `pane_id` must belong to the workspace. Relative paths try the foreground
working directory, then the pane working directory, then the checkout.
Only callers eligible for input can use pane directories outside the checkout.
The runtime home and its ancestors never become extra roots. A raw URL may
encode the pane in its scope segment so relative HTML resources retain it.
Whole-workspace guests and viewers have read-only checkout access. A pane-only
link grants no workspace file access. See the [trust model](../SECURITY.md#trust-model).
Each admin host
filesystem request explicitly sends `scope: "filesystem"` with an absolute host
path or `~`/`~/...`; the bridge expands `~` with the runtime host's home (the
bridge user locally, the remote shell's `$HOME` over SSH, cached per host), and
replies confirm scope and return absolute paths. The mode is view-local, not a
persisted permission: each explorer remembers its mode and directory in memory
for the page session only, and retired responses cannot replace a new view.
Search filters loaded entries only.

`file.list`, `file.read`, download, upload, delete, and `file.mkdir` accept both
scopes. Upload targets an explicit directory and accepts files up to 128 MiB,
refused from `Content-Length` or while the body streams; delete and `file.mkdir` target an
entry inside an existing parent. `file.mkdir` takes `kind: "directory" | "file"`,
creates one empty entry, and fails when the name exists. Deleting the checkout
root, a filesystem root, or the host home directory itself is refused.

File-manager requests resolve one scope per call (`fileScope` in
`server/src/workspace/files.ts`): workspace paths are sanitized and joined to
the checkout, filesystem paths are expanded and normalized, and both become
absolute host paths before an operation runs. Operations that need host tools
run one bash script on the host owning the files (`file-host.ts`): the bridge
host for local connections, the SSH destination otherwise. Tools are detected
per host with `command -v` and cached for five minutes.

`file.rename` (`path`, `name`: one path component) and `file.transfer`
(`paths`, `destination` folder, `mode: "move" | "copy"`, `conflict: "fail" |
"rename" | "replace"`) answer the new paths in the request's form. Moving into
the source folder is a no-op, a folder never moves or copies into itself, the
checkout root, a filesystem root and the host home never move, symlinks are
copied as links, and `rename` makes `name copy.ext` (copies) or `name (2).ext`
(moves). Local hosts use `node:fs` (a cross-device move copies, then removes);
SSH hosts run one script per request with `mv`/`cp -RPp`.

`file.trash` (`paths`) moves entries to the host's trash and answers an opaque
`token` per entry; `file.restore` (`tokens`) moves them back, refusing when the
original path exists again. Tokens live in the bridge's memory for a day and
restore only through the connection runtime, workspace and scope that trashed
them. Linux and BSD hosts use the freedesktop.org trash: the home trash
(`$XDG_DATA_HOME/Trash`) on the same device, otherwise `$topdir/.Trash-$uid` on
the file's mount (falling back to a cross-device move into the home trash),
with a `.trashinfo` written first with `O_EXCL` and removed again if the move
fails. macOS uses `~/.Trash` and other hosts `$XDG_DATA_HOME/thyra/trash`
(`%LOCALAPPDATA%\thyra\trash` for a Windows bridge).

`file.extract` (`path`, optional `destination` folder) and `file.compress`
(`paths`, `format: "zip" | "tar.gz"`, optional `name`) start a job and answer
its `job_id`; `file.job` reports `state` (`running`, `done`, `failed`,
`canceled`), `files`, `bytes`, `total_bytes` (when the format lists sizes) and
the new path as `result`, and `file.job_cancel` stops it. Jobs belong to the
connection runtime and are found only with the workspace that started them;
at most four run at once per connection, and finished jobs are kept for ten
minutes. `file.tools` reports, per archive
format, `true` or the tool to install, and which thumbnail kinds the host can
make. Extraction (`file-archive.ts`) lists the entry names first and refuses
any absolute, drive-letter or `..` name and more than 100,000 entries (and,
for zip and 7z, more than 8 GiB uncompressed); unpacks with the host's tool
into `mktemp -d` beside the destination while a monitor checks entry count and
`du` size every 0.3 s against the same limits; then refuses any symlink whose
target is absolute or lexically leaves the staging folder, drops FIFOs,
sockets and device nodes, and renames the folder to `<archive stem>` (or
`<stem> (2)`). Compression archives paths relative to the selection's common
folder into a temporary file that is renamed when complete. Cancel and every
failure kill the tool and delete the staging folder or temporary file; over
SSH the remote script cleans up on the hang-up or broken pipe.

`GET .../file/thumbnail` (`workspace_id`, `path`, `scope`, `size`, `mtime`,
`bytes`) returns a WebP of at most 64, 128 or 256 px, or `204` when the file
has none. Raster images (PNG, JPEG, WebP, GIF, BMP) decode in the bridge with
`Bun.Image`, with a 144-megapixel cap; over SSH, files up to 4 MiB cross the
link as-is, larger ones and HEIC/AVIF/TIFF need vips or ImageMagick on the
host, videos need ffmpegthumbnailer or ffmpeg, and PDFs pdftoppm. Requests to
one SSH host within 25 ms share one session (up to 12 files). Results are
cached on disk under `$XDG_CACHE_HOME/thyra/thumbnails` (`THYRA_THUMBNAIL_CACHE_DIR`
overrides; empty disables), keyed by host, path, listing mtime and size and box,
pruned to 192 MiB once it passes 256 MiB; failures are remembered for five
minutes. The URL carries the listing's mtime, so responses are cached privately
for a week. The browser asks only for tiles within a screen of the viewport;
small SVGs (64 KiB) use the inline download URL instead.

File and folder icons are Material Icon Theme's SVGs, emitted unchanged by
`web/vite.fileIcons.ts` under `/assets/file-icons/<hash of every icon>/` and
fetched per icon on first display. Its name, extension and folder-name rules
are the lazy `virtual:file-icons` chunk (about 16 KiB gzip), loaded when a file
manager first renders; rows show a generic icon until it arrives.

Downloads retain the preview scope and pane. Relative Markdown links
and images resolve beside their source. Explorer caches are separate from lazy
UI code. Mermaid previews share a lazy
renderer, strip wrappers/metadata only for detection, and retain original source.
Terminal graphics use the endpoint's retained Kitty scene, including binary
full/delta frames and JSON reuse frames. The bridge retains exact u64 asset
identities and crops placements to the selected pane on an 8-by-16 virtual pixel
grid, scaled to the browser's actual cells. Frames carry complete placements;
acknowledged frame streams send asset bytes only when newly needed, and resend
them on full refresh. The browser rehydrates assets on receipt, before presentation
coalescing, so skipped repaints and reconnects cannot drop image uploads.
The browser presents the scene with its matching text frame, decodes RGB/RGBA/PNG
assets with bounded pixel counts, and releases images when placements disappear.
Printed image paths use the existing connection-scoped file preview RPC. Composer
attachments use object URLs for local files and the connection's image resolver
for uploaded paths after a refresh. Failed sends restore attachments.
Because uploads live outside the workspace, the bridge records the uploader,
connection, path hash and content digest for 30 days, renewed on draft saves.
An editor without host access can preview only their own matching upload from
a pane they can type into. Supplying a path in a draft grants no file access.

Prompt drafts use the [draft protocol](PROTOCOL.md#prompt-drafts) and the private
account database. The key contains the authenticated principal, connection,
core terminal address, creation time and composer kind. A layout pane can move
and a terminal address can be reused. The server checks the live mapping and
input rights without claiming the pane. A clear deletes the content and leaves
only version metadata. Terminal closure and the 30-day expiry sweep remove both.

The web client mirrors edits in tab-scoped sessionStorage, clears that cache on
sign-out and sends changes after 300 ms of inactivity or when leaving the page.
It compares restored edits by timestamp and live updates by server revision.
A pending edit or IME composition takes precedence over an incoming change and
is saved when editing settles. Submission still checks the current connection
lease and live terminal. Older bridges keep page-local behavior.

Images are inert elements; SVG is never inserted into the app DOM, and direct
SVG responses carry a sandbox CSP blocking scripts and external resources.

Inline HTML downloads use an enforcing scripts-disabled response CSP,
including on direct navigation. The server embeds workspace CSS, images and fonts
as data URLs; Bun's CSS bundler resolves imports and asset URLs. Relative paths
resolve beside their document or stylesheet; root-relative paths resolve within
its workspace. Realpath checks reject resources outside that workspace. HTTPS
stylesheets and their CSS imports are loaded directly by the browser, not fetched
by the bridge; protocol-relative stylesheet URLs use HTTPS. Stylesheet links use
`no-referrer`, and document-supplied referrer metadata is removed. CDN requests
expose the viewer's IP address and are not covered by workspace read limits.
Scripts, forms, embedded documents, external images/fonts and HTTP stylesheets
are blocked. Missing or unsupported workspace resources are omitted. Ordinary
downloads retain original bytes.

HTML and each workspace stylesheet are limited to 512 KiB, each workspace
image/font to 5 MiB, and a preview to 64 resource paths and 10 MiB of resource
bytes. Resource-bearing style processing is limited to 256 blocks/attributes,
with a 20 MiB embedding/output budget. Local and SSH readers check size and read
at most the limit plus one byte to detect growth; oversized previews return
HTTP 413. HTML requests have a 120-second HTTP idle timeout for preparation over
SSH. The source view and downloads remain available.
These limits do not bound decoded image memory or browser rendering cost. User
links and deliberate copy/drag into other controls remain untrusted user actions.

## File editing

`file.stat` reports size, modification time, kind, write eligibility and the
same metadata etag as `file.read`. Preview URLs use a numeric `resource_revision`
derived from this etag. `file.write` takes UTF-8 content up to 5 MiB and
`expected_etag` (empty for a new file). It writes beside the canonical target,
preserves the mode and checks the version before renaming the temporary file.
A mismatch returns `file_conflict` and the current etag if the file exists.
Explicit overwrite sends `force: true`. The version check and rename are separate
operations, so an external process can still race a save.

`pane.attach_image` requires pane input rights. It accepts base64 PNG or JPEG
bytes up to the prompt image limit and returns a private path on the pane host.
Uploads live under `~/.cache/thyra/uploads` and old files are pruned on upload.
The browser uses this RPC for small PNG and JPEG pastes. Above 16 KiB it
uses the same connection-scoped HTTP upload as the composer and Windows,
keeping the raw file off the ordered keyboard stream. This route writes
private files under `/tmp` on the target host. The client sends the quoted
paths through ordinary pane paste. Deleting draft text leaves pending
uploads in place until they finish or the draft is explicitly discarded.

Direct terminal pastes serialize image batches in gesture order. Ordinary
typing and Backspace remain live while the upload runs. Plain Enter is
suppressed while a batch is pending. The three most recent local previews
reuse object URLs to avoid sending the same file back over the network.

## Agent activity

`agent.list` adds optional `last_activity_at` from session-file mtime without
parsing transcripts. Checks have bounded concurrency and a 1.5-second budget;
missing metadata never removes agents. Remote IDs needing local directory search
stay unresolved. Idle ordering uses mtime, then Herdr state-change sequence,
without browser activity history.

## Agent integrations

`integration.list` keeps Herdr's targets and installation states authoritative.
Missing versions are supplemented by read-only `herdr integration status` on the
selected host: locally for local connections, or through that connection's SSH
account. The CLI binary version must match the running server's `ping` version;
per-agent state and any existing version fields must agree before merging.
The bridge/SSH account must use the same agent configuration environment as Herdr.
RPC metadata is never overwritten, and a `current` state alone does not imply an
available version. CLI commands have five-second timeouts; missing binaries,
failed SSH commands, malformed output, and version mismatches leave missing
metadata unknown without failing the list. There is no remote-to-local fallback.

## Agent sessions

`shared/agentSession.ts` defines the contract: a session's info, its transcript items, open approvals, the snapshot a page starts from, and the events that follow it.
A session is the structured view of a coding agent that runs under `thyra agent <claude|codex>` in a Herdr pane, and is addressed by that pane's ID.

**Host.** `thyra agent` (`server/src/agent-session/host.ts`) is the pane's foreground program: it spawns and owns the agent process, turns the agent's protocol into contract items, and keeps the session in memory.
It lives in the pane, not in the bridge, so a session survives every bridge restart and deploy.
A pane hosts one session; a second host for the same pane refuses to start.
The host ends, killing the agent, on Ctrl+C, SIGTERM or SIGHUP (the pane closing), and when the agent ends by itself with success.
An agent that crashes leaves the host running with status `exited` and `error`, so the transcript stays readable until the pane closes or the host is interrupted.
The pane shows a plain running log (prompts, answers, one line per tool call, approval notices) with control characters removed, and no terminal UI.

**Default arguments.** Every way of starting a session (the launcher's `gui` view, `thyra agent <kind>` typed into a pane, a resume) ends in `thyra agent`, which applies the deployment's `THYRA_AGENT_CLAUDE_ARGS` or `THYRA_AGENT_CODEX_ARGS` (`server/src/agent-session/default-args.ts`) when its arguments choose nothing but the conversation (none, `resume …`, `--resume …`, `--continue`): the defaults come first, split as a shell would, then the given arguments.
A pane's shell does not inherit the service's environment, so the host reads the variables from its own environment over the service environment file (`THYRA_CONFIG_PATH`, else `~/.config/thyra/thyra.env`).

**Modes.** A session's `modes` are its permission levels, and each label says both what the agent asks first and what it may touch, so a mode that never asks but is sandboxed does not read as full access; the page translates the labels it knows (`web/src/components/agentView/agentModes.ts`) and shows other hosts' labels as given.

**Bounds.** A session keeps at most `AGENT_SESSION_ITEM_LIMIT` items and 2 MiB of transcript text; past either, the oldest items go, never the newest 20.
Tool output is cut to `AGENT_TOOL_OUTPUT_LIMIT` keeping its start and end, a file's patch to 64 KiB at a line boundary with the cut hunk's header recounted, and a prompt may be `AGENT_PROMPT_LIMIT` long.
A prompt attaches at most `AGENT_PROMPT_IMAGE_LIMIT` images of at most `AGENT_PROMPT_IMAGE_MAX_BYTES` each; see [prompt images](#prompt-images).

**Host link.** Each host listens on a Unix socket (mode 0600) named `<key>-<pane>.sock`: `key` is the first 12 hex digits of the SHA-256 of the pane's Herdr control socket path (resolved through symlinks), and `pane` is the URI-encoded pane ID.
The directory is `THYRA_AGENT_SOCKET_DIR`, else `$XDG_RUNTIME_DIR/thyra/agents`, else `${XDG_STATE_HOME:-~/.local/state}/thyra/agents`; it must be a real directory owned by the user with mode 0700, and the bridge reads no other.
Traffic is newline-delimited JSON.
The host greets every connection with `{type: "hello", protocol: 1, pane_id, herdr_socket, pid, snapshot}` and then sends `{type: "event", event}` for each later event; the bridge sends `{type: "action", id, action: "send" | "unqueue" | "interrupt" | "approve" | "set_mode" | "set_model" | "set_effort" | "compact" | "history" | "resume" | "rewind" | "fork", ...}`, each answered by `{type: "result", id, error?, value?}` (`value` is what `history` and `fork` answer with).
The protocol number stays 1 across builds, because hosts keep running their binary through deploys and the bridge drops a host that reports another number; a host says what it serves beyond the first four actions in its info (`can_resume`, `can_attach_images`, `can_set_model`, `can_queue`, `can_compact`, `can_rewind`), and the bridge refuses the rest for a host without the flag.
A `send` action may carry `images: [{path}]`: paths only, which the host reads itself.
A host replaces a socket file nobody listens on; the bridge deletes one that refuses connections and is older than five seconds.

**Relay.** The bridge (`server/src/agent-session/relay.ts`) serves the sessions of the default connection when its Herdr runs on this host, like the [agent browser](#agent-browser); other connections have none.
It scans the directory on change and every three seconds, connects to sockets carrying its Herdr's key, and keeps a copy of each session current by applying the host's events in order; an event out of order drops the link, and the next scan reconnects for a fresh snapshot.
A host counts as a session only while Herdr's `pane.process_info` lists its process in the foreground of the pane it names, checked at connection and every ten seconds: a pane's ID changes when it moves to another workspace and may later name another pane.
A session ends when its link closes; a restarted bridge rebuilds everything from the sockets.

**RPC.** `agent_session.list` returns `{sessions}` (empty on connections without sessions).
`agent_session.subscribe {pane_id}` returns the snapshot and starts `agent_session.event` for that pane on the calling socket until `agent_session.unsubscribe {pane_id}`, the session's end, or the socket closing.
`agent_session.send {pane_id, text, images?, delivery?}`, `agent_session.unqueue {pane_id, prompt_id}`, `agent_session.interrupt {pane_id}`, `agent_session.approve {pane_id, approval_id, option_id}`, `agent_session.set_mode {pane_id, mode}`, `agent_session.set_model {pane_id, model}`, `agent_session.set_effort {pane_id, effort}`, `agent_session.compact {pane_id}`, `agent_session.resume {pane_id, session_id}` and `agent_session.rewind {pane_id, item_id}` return `{ok: true}` or the host's refusal as the error.
`agent_session.history {pane_id}` returns `{sessions: AgentStoredSession[]}`; see [stored conversations](#stored-conversations).
`agent_session.fork {pane_id, item_id?}` returns the new pane as `launcher.launch` does (`{pane_id, command, start_error?, ...}`); see [rewinding and branching](#rewind-and-branch).
Both notifications use the connection envelope: `{connection_id, connection_generation, event: "agent_session.event", data: AgentSessionEvent}` and `{..., event: "agent_session.changed", data: {sessions}}`.
`agent_session.changed` goes to every page when a session appears, ends or changes status, at most once per 25 ms.
The hello's `capabilities.agent_sessions` is `true` when the bridge serves these methods.

**Authorization.** Listing and subscribing need read access to the pane; a list and `agent_session.changed` hold only the sessions of panes the caller may read, filtered like pane lists, and each event delivery rechecks the subscriber's access.
Acting needs what `pane.send_input` needs: the editor role and the pane's input claim, which an unclaimed pane grants to the caller.
`agent_session.history` needs the editor role and no claim: the titles of a directory's other conversations are not part of what the pane shows, so viewers and share-link guests do not get them.
`agent_session.rewind` and `agent_session.fork` need what acting needs; the pane a fork opens is split off the session's pane, which that role may do anyway, and the calling page gets its input like a page that launched it.
`agent_session.unsubscribe` only affects the calling socket.

**Events.** `seq` rises by one per event; a snapshot's `seq` is the last event it reflects, and it never holds text a later `delta` would repeat.
Streamed text is announced at once and then at most every 40 ms per session, and always before the next event of another type.
`status` is `running` from a prompt until the agent has finished every prompt it was given, and `awaiting_approval` while a running turn has an open approval.
`interrupt` does nothing in an idle session.
Denying a tool call marks its item `denied` and stops the turn, as the agents' own interfaces do.
A `reset` event replaces the whole transcript with the items it carries and closes every approval; a host sends it when the session starts continuing a stored conversation, and when it rewinds.

<a id="prompt-queue"></a>
**Prompt queue.** A prompt sent while a turn runs goes as its `delivery` says (`AgentPromptDelivery`): `queue` holds it in the host, `steer` writes it to the agent at once (what a send without `delivery` does, and all a host without `can_queue` does), and `interrupt` holds it ahead of the others and interrupts the turn.
Held prompts are `info.queued` (`{id, text, images?, at}`), in sending order; each time the session becomes `idle` the host sends the first as a turn of its own, and it then shows as a `user` item like any prompt.
A queued prompt is also held while earlier ones wait, so prompts never overtake each other; one that cannot be sent adds an error notice and the next one goes.
The queue lives in the host, so it survives page reloads and bridge restarts, and ends with the agent process.
`agent_session.unqueue` takes a held prompt back by its `id`, refused once it has gone; a page that edits a queued prompt unqueues it and puts its text back in the box.
In an idle session every delivery sends at once.

**Model, effort and compaction.** `info.models` lists the models `agent_session.set_model` takes (`{id, label, description?, efforts?}`), `info.efforts` the reasoning efforts of the current model that `agent_session.set_effort` takes, and `info.model` and `info.effort` what the next turn runs with; a host fills them in before the first prompt when the agent can say, and both changes hold from the next turn.
Changing the model keeps the effort when the new model takes it; otherwise the agent's choice for that model applies.
`agent_session.compact` summarizes the conversation as the agent's own `/compact` does, refused while a turn runs; the session is `running` while it compacts, and a `notice` item ("Conversation compacted.") marks the place.
A prompt that is exactly `/compact` does the same in both agents.

<a id="stored-conversations"></a>
**Stored conversations.** A host keeps its transcript in memory only; what outlives it is the conversation the agent stores itself, and a session can continue one with its transcript restored.
`agent_session.history` lists at most `AGENT_SESSION_HISTORY_LIMIT` conversations stored for the session's working directory, newest first, without the one the session is in, whether a Thyra session or the agent's terminal UI held them.
`agent_session.resume` continues one in the session: one `reset` event carries its transcript, within the usual [bounds](#agent-sessions) and with each item at the time it was stored with, and an `info` event with the new `agent_session_id` follows.
It is refused while a turn is running or an approval is open.
`session_id` must be a plain ID (letters, digits, `-` and `_`, not starting with `-` or `_`, at most 128 characters), because the host uses it as a command-line argument and a file name; the bridge and the host both check it.
Starting a session with the agent's own resume arguments restores the transcript the same way before the session first becomes `idle`.
A resumed conversation runs with the model and mode the session's arguments choose; a mode switched to earlier in the session does not carry over.
`info.can_resume` is `true` on hosts that serve both calls, and the bridge refuses them for a host without it, since a host of an older build would never answer.

<a id="rewind-and-branch"></a>
**Rewinding and branching.** A `user` item the agent can go back to carries `ref`, the agent's own name for the prompt: Claude Code's message UUID, or the ID of the Codex turn the prompt started.
A prompt sent while a turn runs is taken into that turn and has none, and neither has a Codex prompt that came from another client; restored transcripts carry refs the same way as live ones.
`agent_session.rewind` takes the conversation back to just before such a prompt: the agent drops the prompt and everything after it from the conversation it stores, and one `reset` event carries the items before the prompt.
`agent_session.fork` leaves the session as it is: the host answers with the arguments after `thyra agent <kind>` that start a session on a copy of the conversation, from just before `item_id` or, without one, from where it stands; the bridge splits the session's pane to the right, in the session's directory, and types `<this Thyra executable> agent <kind>` and those arguments into the new pane, each quoted for the shell.
The arguments keep the session's own (model, permission flags) and replace the ones that choose a conversation; a fork from before the first prompt is a new conversation.
The bridge accepts at most 64 arguments of at most 4096 characters without control characters.
Both are refused while a turn is running, and the bridge refuses them for a host without `info.can_rewind`.
Neither changes files: what the agent edited stays edited.
The page puts the prompt the fork was taken before into the new pane's prompt box, and an edit (a rewind from the page's Edit button) puts it into the session's own box.

<a id="prompt-images"></a>
**Prompt images.** `agent_session.send` takes `images: AgentPromptImage[]`, each `{path}` naming a file the connection's `/upload-image` endpoint stored on the host; the agent gets them as image input, and the prompt's `user` item lists them in `images`.
`[Image #N]` in the text names the Nth image, from 1, and with images the text may be empty.
The bridge accepts only paths the upload handler makes (`isUploadedImagePath` in `server/src/http/image-upload.ts`: its directory and a `herdr-img-<time>-<32 hex digits>.<extension>` name), so a page cannot have the host read any other file.
The host then checks each file itself on the open file: opened without following a symlink, a regular file, owned by the host's user, at most `AGENT_PROMPT_IMAGE_MAX_BYTES`, and starting with the signature of a PNG, JPEG, GIF or WebP file.
The media type comes from those bytes, never from the file's name.
One failing image refuses the whole prompt with an error that names it by number, and nothing reaches the agent.
A host without `can_attach_images` in its info predates prompt images and would send the prompt without them, so the bridge refuses a prompt with images for it.
Both agents shrink large images themselves before the model sees them; the size limit bounds what a host reads and writes for one prompt, not what the agents can take.
The pane's log shows the count (`[2 images]`), and a restored transcript shows a Codex prompt's images again when their paths are upload paths, and a Claude prompt's as the `[Image #N]` text of the prompt.

**Claude Code.** The host runs `claude -p --input-format stream-json --output-format stream-json --include-partial-messages --replay-user-messages --verbose --permission-prompt-tool stdio`, then the caller's arguments, and speaks the CLI's control protocol on the same pipes: `initialize`, `can_use_tool` requests answered from approvals, `interrupt`, `set_permission_mode`, `set_model`, `apply_flag_settings` and `get_settings`.
It adds `--allow-dangerously-skip-permissions` unless the caller passed `--dangerously-skip-permissions`, so a session starts in the permission mode of the user's Claude settings or command line and can switch among the modes `default`, `acceptEdits`, `plan` and `bypassPermissions`.
Claude Code runs tools without a sandbox in every mode, so `bypassPermissions` (what `--dangerously-skip-permissions` starts in, as the CLI's `init` message reports) is labelled full access.
A prompt steered into a turn is written to the CLI at once, which steers or queues it; the CLI's `command_lifecycle` messages and prompt echoes tell when each prompt was taken.
The models are the `models` of the `initialize` answer, one per `resolvedModel` (aliases such as `default` and `opus` name the same model; the alias's `displayName` wins over the default's), each with its `supportedEffortLevels` when `supportsEffort`; a model is shown and chosen by its resolved ID, which `set_model {model}` accepts and answers with `{model}`.
The model and effort before the first turn, and after each change, are `applied.model` and `applied.effort` of `get_settings`; an effort is set with `apply_flag_settings {settings: {effortLevel}}` (what `--effort` sets), which the CLI accepts silently for a level it does not know, so the host reads the settings back.
Compacting sends `/compact` as a prompt: the CLI reports `status: compacting`, then a `compact_boundary` system message, which becomes the notice.
A child started for `agent_session.resume` starts with the model and effort of the user's settings and arguments again.
A prompt with images is a user message whose content is the text block (left out when the text is empty) followed by one base64 `image` block per image, the order the terminal UI stores a prompt with pasted images in; the CLI acknowledges it by the message's `uuid` like any other prompt.
`Bash` becomes a `command` tool; `Edit`, `MultiEdit` and `Write` become `edit` tools whose `diffs` are built from the call's old and new text and replaced by the patch the CLI reports once the edit ran; `Task` and `Agent` become `task` tools.
`TodoWrite` updates one `plan` item per turn instead of a tool item.
Messages of a sub-agent (those naming a parent tool call) never enter the transcript: its tool calls show as progress lines in the parent task's `output` until the task's result replaces them.
An approval offers allow, always allow when the CLI suggests a rule or mode change (sent back as `updatedPermissions`), and deny; `AskUserQuestion` with one single-choice question becomes an approval whose options are the answers, and other dialogs are refused so the agent asks in text.

Claude Code stores each conversation as `<session ID>.jsonl` under `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<name>/` (`server/src/agent-session/claude-stored.ts`).
`<name>` is the working directory's real path (symlinks resolved) with every character outside `A-Z`, `a-z` and `0-9` replaced by `-`; past 200 characters it is the first 200, a `-` and a hash of the path.
History orders the files by modification time and reads the first 64 KiB and the last 128 KiB of each: a conversation's title is its last `custom-title` entry, else its last `ai-title` entry, else the first prompt the user typed, else its latest prompt (the `last-prompt` entry).
Files with none of these, empty files and sub-agent files are left out.
A transcript is the chain that ends at the last entry written, followed back through `parentUuid`, so a branch abandoned by a rewind is not shown.
A compaction boundary starts a new chain; its `logicalParentUuid` (or the head of its preserved segment) leads into the history before it, which is shown too.
Results of tool calls made in parallel hang off the chain and are added by their call IDs.
Sub-agent (`isSidechain`) and injected (`isMeta`) entries are skipped; the rest go through the handlers that show the same messages live, so titles, diffs and plans match, a slash command shows as the prompt `/name arguments`, and a call without a stored result shows as `failed`.
A prompt the CLI took while a turn was running is stored as a `queued_command` attachment of that turn, not as a `user` entry, and is restored at that place without ending the turn.
Item times follow the entries' timestamps and never run backwards.
The file is read in 1 MiB pieces, once for the links of every entry and once for the entries of the newest items, so restoring does not load a file whole.
`--resume <id>`, `--resume=<id>` and `-r <id>` restore that conversation at startup.
`--continue` and `-c` become `--resume` with the directory's newest stored conversation, so what is shown is what continues; with none stored they are dropped and a notice says so.
A `--resume` without an ID (the terminal UI's picker) is dropped, and a value that is not an ID is left to the CLI without restoring a transcript.
`agent_session.resume` replaces the CLI process, since one process holds one conversation: the host stops the child, starts another with `--resume <id>` in place of any earlier `--resume`, `--continue`, `--fork-session`, `--resume-session-at` or `--session-id` and with every other argument kept, and the session is `starting` until the new child answers `initialize`.
The replaced child's exit is not the session's; a new child that cannot resume the conversation ends the session with its error.
A rewind is the control request `rewind_conversation` with `target_message_uuid` (the prompt's UUID, which the host gives each prompt it writes) and `last_seen_user_message_uuid` (the newest prompt's), in the running CLI; the CLI answers `rewound: true` or a reason, and one answering `turn_running` (it closes a turn a moment after the turn's result) is asked again up to four times, 250 ms apart.
The CLI stores the cut as a `last-prompt` entry with `rewound: true` and `leafUuid` naming the entry the conversation now ends at (none for a rewind to the start), and a transcript ends there until a later entry is written.
A fork is `--resume <id> --fork-session`, and from before a prompt also `--resume-session-at <uuid>` naming the prompt's `parentUuid` in the stored file, the entry the conversation stood at just before it; a prompt without a parent forks into a new conversation.
A session started with `--resume-session-at` restores the transcript that ends at that entry.

**Codex.** The host runs `codex app-server` and speaks its JSON-RPC: `initialize`, `thread/start` in the pane's directory, `turn/start` per prompt, `turn/steer` for a prompt during a turn (falling back to `turn/start` when the turn has just ended), and `turn/interrupt`.
A prompt's input is its `text` item (left out when the text is empty and images are attached) followed by one `localImage` item per image, which Codex reads from the file.
Thread items map to transcript items (`commandExecution` to `command`, `read` or `search` tools by its parsed actions, `fileChange` to an `edit` tool with one diff per file, MCP and collaboration calls to `other` and `task`), `turn/plan/updated` to one `plan` item per turn, and notifications of other threads (sub-agents) are ignored.
Approval requests for commands, file changes and permissions become approvals with the decisions the server offers; denying a command or a file change answers `cancel`, and denying a permission request grants nothing.
A mode is a pair of approval policy and sandbox (`server/src/agent-session/codex-modes.ts`): `read-only` (`on-request`, read-only sandbox), `untrusted`, `on-request` and `never` (each with the workspace-write sandbox), and `full-access` (`never`, `danger-full-access`: `--yolo`).
`never` still runs commands in the workspace sandbox, which allows no writes outside the workspace, no network and no new privileges (`sudo` fails).
The current mode is what `thread/start`, `thread/resume` and `thread/settings/updated` report (`approvalPolicy` and `sandbox`/`sandboxPolicy`); a pair no named mode covers is offered as a mode of its own, `<policy>+<sandbox>`.
A chosen mode is sent with the next `turn/start` as `approvalPolicy`, plus `sandboxPolicy` when the sandbox changes, and holds from that turn on; switching back to a kind of sandbox the thread reported reuses that policy, keeping `config.toml`'s writable roots and network access.
A session runs in full access unless its arguments choose an approval policy or a sandbox (`-a`, `-s`, `--yolo`, `-c approval_policy=…`, `-c sandbox_mode=…`); whichever of the two they leave out comes from `~/.codex/config.toml`, as do all other defaults.
The models are `model/list` without its `hidden` ones, read once the thread is open, with each model's `supportedReasoningEfforts`; a chosen model and effort go as `model` and `effort` on the next `turn/start`, which Codex keeps for later turns, and a new model whose efforts lack the current one takes its `defaultReasoningEffort`.
`thread/start`'s `reasoningEffort` and `thread/settings/updated`'s `effort` say the current effort.
Compacting is `thread/compact/start {threadId}`: Codex runs it as a turn of its own (`turn/started`, a `contextCompaction` item, `turn/completed`), and a `/compact` prompt is sent as that request.
`thyra agent codex` accepts `-m`, `-s`, `-a`, `-C`, `-c`, `--enable`, `--disable`, `--strict-config`, `--yolo`, `resume [<id> | --last]` and `fork <id> [--last-turn <turn>]`, and refuses any other argument.

History is `thread/list` for the session's directory, sorted by `updated_at` and answered from Codex's index (`useStateDbOnly`), because repairing the index from every rollout file takes many seconds on a long history; a thread's title is its name, else its first prompt.
Resuming reads the thread's turns with `thread/turns/list` (newest first, 20 a page, until the transcript's item limit), maps their items like the live `item/*` notifications, and calls `thread/resume` with `excludeTurns` and the model, sandbox and approval policy of the session's arguments, on the same app-server.
A call a stored turn left without an outcome takes the turn's: `done` in a completed turn, else `failed`.
`resume <id>` starts the session in that thread, `resume --last` in the directory's newest (or a new one, with a notice, when none is stored), and a bare `resume` (the terminal UI's picker) in a new one.
`fork <id> [--last-turn <turn>]` starts it in a copy that `thread/fork` (`lastTurnId`, inclusive) makes of the stored thread, shown like a resumed one; Codex copies a thread another process holds open.
A rewind is `thread/revert` with `beforeTurnId` the prompt's turn, and a fork from before a prompt names the turn before it, read from `thread/turns/list` without items.
Codex gives a thread one writer: a thread open in another Codex process, such as its terminal UI, is refused with Codex's error until that process has let go of it, which takes a few minutes after the terminal UI closes.

**Herdr status.** The host reports the pane's agent to Herdr over the control socket with `pane.report_agent` (`source: "thyra:agent"`, the agent's name, `idle`, `working`, or `blocked` with the approval's title, and a rising `seq`) and `pane.release_agent` when the agent ends, so the workspace tree and [task notifications](#task-notifications) treat the pane like one running the agent's terminal UI.
The agent process runs without `HERDR_ENV`, which keeps Herdr's own hook integration from claiming the pane's agent session (Herdr would then ignore the host's reports), and with `HERDR_AGENT` naming the agent.
Herdr therefore holds no native agent session for such a pane: [agent activity](#agent-activity) has no session file for it, and a Herdr restart does not resume it.

**Launcher.** `launcher.launch` takes `view: "gui" | "terminal"` (default `terminal`).
`gui` types `<this Thyra executable> agent <agent>` into the new pane, followed by the arguments of the configured command when that command starts with the agent's own name, else by the bridge's `THYRA_AGENT_CLAUDE_ARGS` or `THYRA_AGENT_CODEX_ARGS` (the [default arguments](#agent-sessions) `thyra agent` would apply itself), and is refused on connections without sessions.
The executable is the running binary's absolute path, or Bun and the entry script when the bridge runs from source.

## Voice input

The AudioContext is created and resumed synchronously in the tap handler, before any `await`, because iOS Safari only starts audio during a user gesture; an interrupted context (calls, app switches) resumes when the page is visible again.
Capture requests the browser's WebRTC audio processing (noise suppression, echo cancellation, automatic gain control).
The AudioContext runs at the device rate, because browsers resample a 48 kHz microphone into a 16 kHz context without adequate filtering and recognition accuracy suffers; the AudioWorklet applies a windowed-sinc low-pass filter, downsamples to 16 kHz, and runs voice activity detection.
Detection uses the WebRTC VAD (libfvad from the pinned `@echogarden/fvad-wasm` build, mode 3) on 20 ms frames together with an adaptive energy threshold: a frame is voiced only when both agree, because energy alone accepts typing and broadband noise and the WebRTC VAD alone accepts quiet steady noise.
Worklets cannot fetch, so the main thread passes the 20 KiB WASM as bytes and the worklet compiles it synchronously; if that fails, detection falls back to energy alone.
A segment commits after 500 ms of trailing silence, needs 320 ms of voiced audio, is forced out at 12 s, and is dropped unless it lasts 650 ms and reaches RMS 0.006 or peak 0.025; the speech threshold adapts to the background level between utterances.
Segments are posted in order as canonical 16 kHz mono PCM16 WAV to bridge-global `POST /api/voice/transcribe`, which validates the header, bounds size (300 s) and concurrency, and tries each configured provider in order until one succeeds.
Segment transcripts are a live preview. On stop, when a session produced more than one segment, its speech-only audio (segments joined by 250 ms of silence, up to 300 s) is recognized again as one request, and that transcript replaces the preview, because recognizers lose context at segment boundaries; if the pass fails, the segment transcripts stand.
The personal dictionary (Aoide's `dictionary.yaml` format) is re-read when its file changes; its terms go to OpenAI as the transcription prompt, optionally to ElevenLabs as keyterms, and to cleanup as hints, and confirmed aliases are replaced in every transcript and cleanup result.

Pane voice typing follows Aoide's speak-then-commit flow: transcripts collect in a preview, and stopping cleans the whole dictation once through `POST /api/voice/cleanup` and sends it with `pane.send_input` like a composer Insert (Send adds Enter).
The active pane also listens for the `voice.pushToTalk` shortcut in the window capture phase, ahead of the terminal: a press held at least 350 ms is push-to-talk and its release inserts, a shorter tap starts dictation that the next press inserts, and while dictating Enter sends and Escape discards.
The key press is the gesture that unlocks audio, and a release that arrives while the microphone is still opening stops it as soon as it is ready.
If the send fails, the text is kept in that pane's composer draft.
In the composer, transcripts are inserted at the caret, and the composer records the contiguous range one session wrote.
On stop, the cleanup result replaces that range only if the draft still holds the raw dictation at the recorded offset, so edits made while tidying are never overwritten.

Cleanup keeps the recognized text instead of the model's rewrite when the rewrite keeps under 45% of the word characters (for inputs of at least 25), under half of the English words (for at least five), changes the digits (ignoring added list markers), or drops a dictionary term that was spoken; the bridge logs which check fired.
The capture code loads on first use; unmounting the pane or closing the composer releases the microphone.

### Host microphone

The Host microphone button starts on primary pointer down, and `terminal.remoteMic` (Ctrl+M) starts on key down. Both use the same stream (`shared/remoteMic.ts`, `server/src/voice/remote-mic.ts`, `web/src/voice/remoteMic.ts`).
`GET /api/remote-mic` reports availability and local connections to any session. When an active writable pane can use the mic, the page may POST to the same URL with `connection_id`, `terminal_id` and optional `mode=dictate`. This uses the stream's terminal write policy. Preparation can start the transcriber without pressing F12 and feed silence to a low-priority source. It leaves the configured default alone and skips the source unless the configured mic is the effective default. A writable local viewer can request `prepare_mic` on `terminal.attach` to retain the player across takes and for 30 seconds after the last such viewer leaves. A take claims that player and its pacing clock. The bridge discards a starved standby or one with a backlog from the previous speaker. A new press can interrupt a drain, but a replacement waits for process exit because WirePlumber resolves nodes by name. Browser capture begins only on user activation.

On an established bridge, `remote_mic_channel` advertises the `terminal.remote_mic` RPC. Each press needs terminal input permission, the current connection generation, and a local connection unless dictating. The reply grants one start on that socket for five seconds. With `remote_mic_start`, a confirmed press can include `start: true` to consume the grant immediately after the reply. The bridge buffers up to one second of incoming PCM during setup. The ordered WebRTC data channel or WebSocket carries binary packets with a zero byte, an operation byte (start, audio, stop or close), a big-endian 32-bit channel ID and optional PCM. Server messages and close codes arrive as `remote_mic` controls. Ending a take leaves the bridge connected. Disconnecting invalidates grants and ends the take.
During transport negotiation, before the first RTC ping returns, or with an older bridge, the page uses `GET /ws/mic?connection_id=…&terminal_id=…` (strict origin check, editor or better, same locality rules). This socket carries PCM directly, with JSON control messages.
The page streams 10 ms frames of 16 kHz mono s16le PCM (at most one second per frame). The bridge answers with `ready` after the source becomes the default or `error` on failure. Close codes are 4100 (another page took over), 4101 (failure), 4102 (no audio for 15 s) and 4103 (shutdown).
The bridge plays PCM through `pw-cat` as an `Audio/Source` node named `thyra_remote_mic` with a 10 ms latency request and `node.always-process` so queued audio is consumed before a recorder links. The pacer starts with a 30 ms lead, tolerates 10 ms of jitter before padding with silence and drops bursts over a second ahead.
The bridge writes the node's name to `default.configured.audio.source` with `pw-metadata` and waits until WirePlumber reports it as `default.audio.source`. A metadata monitor tracks both values while the player is warm, with direct reads as a fallback. On stop the bridge restores the previous configured value (or deletes the key) unless someone chose another default meanwhile. A direct handoff can transfer responsibility for restoration to the next take. Closing `pw-cat`'s input removes the node when standby ends.
Shutdown restores the default too, synchronously at process exit; a crashed bridge leaves only the configured name, which WirePlumber skips while the node is absent.
The page streams first and starts holding the voice key (F12, `REMOTE_MIC_VOICE_KEY`) through `terminal.key` only after `ready`, so the agent's recorder opens the new default. Holding means pressing it every 80 ms (`REMOTE_MIC_REPEAT_MS`), because Claude Code's hold mode stops 200 ms after the last repeat; tap mode is not used because it ignores the key once the prompt has text. On the second press it keeps streaming 140 ms, stops the repeats, and keeps the source 500 ms longer before closing. A failed press stops the session.

For panes whose agent is not Claude Code, and for every pane on another connection (its agent cannot hear the host's PipeWire), the page requests `mode=dictate` and holds no key. The bridge's transcriber (`server/src/voice/claude-transcriber.ts`) runs a hidden Claude Code in a Bun pseudo-terminal, cwd `~/.local/state/thyra` (its folder trust dialog is answered once), with `--settings` forcing hold mode without auto-submit or hooks and `--strict-mcp-config`. `ready` waits until that instance is holding F12. The page's stop command makes the bridge let go, wait for the instance's output to go quiet (meters and "Transcribing…" redraw constantly), and press Ctrl+G: EDITOR is a script that copies the prompt to a file and empties it, so the prompt is empty for the next take. The bridge sends `transcript` and closes; the page pastes the text like the composer's Insert. A socket closed early cancels the take with Escape and empties the prompt. Ctrl+M falls back to Thyra's voice typing when `/api/remote-mic` says the host is unavailable, or `dictation` is false and the pane would dictate.
Leaving the pane or unmounting it finishes a recording and cancels a pending start. Losing the stream releases the key and microphone. A new press can use the reconnected bridge.

## Task notifications

Each runtime tracks agent transitions through per-pane subscriptions and periodic
reconciliation, even without browsers. Initial state is silent; snapshots cannot
overwrite newer events. Transitions emit once; disposal stops observation and
queued sends recheck the owning lease.

The bridge turns these transitions and new owner inbox messages into
`NotificationEvent` records in the shared protocol. Each pane and each inbox
can raise eight alerts per minute. Browser subscriptions report the visible
pane by endpoint. Apple devices fetch the VAPID public key with
`bridge.notifications_key` and register preferences, viewed panes and an
optional Web Push subscription with `bridge.notifications_register`. Live
foreground sockets take precedence per owner and device. Other paired devices
use the same encrypted delivery queue as browsers, with a separate native
payload and a fixed [publisher relay](PUSH_RELAY.md) origin. The publisher
alone holds the APNs signing key. The service extension decrypts alerts
using the grant's device-only private key. The app rechecks the remote
ciphertext, displayed content and local profile before routing actions.
A badge counts visible outstanding approvals and unread, unarchived messages.

The server reads a passive terminal snapshot for the preview. Recognized Claude
and Codex menus offer one-time approval or denial. `pane.notification_action`
requires pane input access, a matching live challenge and an unchanged screen
and agent state. Challenges expire after 30 minutes or on runtime replacement.
`bridge.message_open` marks the caller's message read. `bridge.message_reply`
records a single owner answer for the agent to retrieve by ID. The board
credential cannot write an answer. Message source IDs never authorize input.

Web Push persists private VAPID keys and device subscriptions. Authenticated
same-origin HTTP manages enrollment/revocation; encrypted sends use a provider
allowlist, ten-second deadline, four concurrent requests, and a bounded
256-delivery memory queue. Failures/overflow are logged, not durably replayed.
The Service Worker checks connection generation when routing clicks; enrolled
pages suppress duplicate local notifications. See [delivery limits](./DEPLOYMENT.md#web-push-notifications).

## Agent browser

`server/src/browser/agent-browser.ts` serves the default connection when it runs without SSH, and only instance admins (`browser.*` in the HTTP policy).
`GET /ws/browser` (strict origin check, like `/ws`) opens one connection to the VNC Unix socket per WebSocket and copies binary frames both ways; either side closing closes the other, and revoked sessions close like other sockets.
`GET /api/browser?pane=` reports the socket's presence, the proxy's event stream state, and the pane's tabs; `POST /api/browser/activate?pane=&target=` fronts a tab only if the proxy lists it for that pane, defaulting to the latest pending review, else the latest tab.
The bridge follows the proxy's `/events` stream and turns a transition to `review: pending` into a `thyra.browser.review` event for admin sockets and a Web Push of kind `review` (the `blocked` preference) whose target carries `view: "browser"`.
Review states are remembered per stream, so repeats are quiet; the proxy never replays, so a reconnect starts fresh.

## Browser collaboration and terminal ownership

Each browser page receives an ephemeral participant ID, which keeps tabs, windows, and separate browser sessions distinct for pane claims while allowing one participant session to hold claims on several panes.
The bridge assigns it: a page opens `/ws?client_session=<random per page load>`, and the bridge derives `web-<keyed hash of the device cookie and that nonce>` and returns it as `participant_id` in the hello.
Reconnects of the same page keep the id (and its claims); other browsers cannot reproduce it.
The bridge replaces `participant_id` and `role` (`editor`) in every `collaboration.*` call, so a page can update, claim, release, or leave only as itself; claiming needs the editor role on the pane's workspace ([single writer](#trust-boundary)).
Presence reports include the active workspace, tab, and pane.
Who a participant is (person and device) is decided by the bridge, not the page; see [collaborator identity](#collaborator-identity).

Browsers group presence by person and list each person's devices ("Yubo · iphone, liveopt"); every tab or browser context of one device collapses into that device.
Sidebar session rows and the phone tab sheet show one avatar per person looking at one of their terminals (this page excluded, hidden pages ignored, real Herdr TUI clients included) and mark the holder of a terminal's input claim with an accent ring and keyboard badge.
These are derived in the browser from the presence snapshot, which the bridge already forwards at most once per second, so they add no traffic.

Focus changes skip that throttle: when a page's workspace, tab, pane, or visibility changes, the bridge sends a `collaboration.focus` event with only those ids at once, and browsers patch their latest snapshot.
The bridge overlays the latest forwarded focus on every snapshot it sends, so a throttled snapshot never moves an avatar back.
A closed socket leaves its participants at once instead of waiting for the 45-second lease, unless the page already reconnected on another socket.

### One controller, many viewers

A pane has one controller at a time. It alone types into the pane and sizes
it; every other page is a viewer that follows its grid. Two records carry
this, and the bridge moves them together: the input claim
(`collaboration.claim`), which keeps other people out, and the display owner
(`terminal.display`), whose viewport sizes the grid. Taking the display also
claims input, from the same person's other pages even during protection. A
controller that loses the display with no successor loses its claim. The
first write to an unclaimed pane also claims it, the first write after opening
a pane moves the claim from the person's other page, and a claim starts with a
15-second takeover protection against other people. The bridge applies
[single writer](#trust-boundary) checks to input and control operations: a
different person's claim blocks input, resizing and focus until **Take
control** succeeds.

The bridge shares one render stream per terminal. For older clients
without display claims, the first eligible viewer sizes the stream until it
leaves. A change of viewer at unchanged dimensions replays the new follow
flag even on a quiet terminal.

Viewing never resizes a terminal. Every pane of the visible tab stays
attached, and opening, switching to or previewing a tab or pane (and a
non-focused split, or a phone looking at a pane it is not typing in) follows
the terminal's real grid, scaled down or letterboxed to fit. The web client
attaches with the measured grid and `display: "join"`, which
only resumes this device's own claim and never takes a vacant pane or
displaces another viewer. A terminal nobody has sized yet (a new split)
takes the first viewer's viewport. A pane is taken only by input that
reaches its program: typing, keys, paste, IME, mic use, and mouse presses and
scrolls while the program tracks the mouse or shows the alternate screen.
Scrolling the main screen's local scrollback and drag-selecting through
history are viewing. **Take control** or the **Fit here** chip on a
letterboxed view take a pane without input. A take first sends the page's
viewport with `terminal.resize` (recorded as the follower's viewport and
skipped), so the grid moves once. Focus, layout and visibility
changes never request a transfer.

The Apple app shows one pane at a time, so opening it is a choice of device:
it attaches with `display: "take"` when a person opens a pane, returns to it or
brings the app forward, and with `join` when it reconnects by itself. Such an
open takes a vacant pane, and one that this person's other client only has
open. It leaves the pane to a client that is attached and had typing there in
the last 15 seconds, and to another person who holds its claim; the app then
follows and offers **Fit to Screen**, and typing still takes control from the
same person's client. Previews never attach. Claims do not survive a bridge
restart: an app that controlled the pane before it reconnected takes it again
if nobody else has.

A returning owner (a tab switch, a reconnect) resumes control while the grid
is still the one it left, and refits it when its own viewport changed
meanwhile, as when a phone's keyboard closes. Another page of the same device
resumes only at that exact grid. When something else sized the terminal
meanwhile, the bridge forgets the claim and the page follows until it is used
again.

The bridge reads `herdr-core`'s SIZE_CONTROL markers on every stream. When
another `herdr-core` viewer (herdr-app, another bridge) takes the terminal by
typing, focusing or resizing there, so that none of this bridge's streams
leads and the grid moved or one lost the lead, every page here follows the
real grid and the pane's controller is dropped. While
`herdr-core` has not yet confirmed a resize that hands the lead to this
bridge's own viewer, the check waits. Pages
without display claims become passive so they cannot take it straight back.

Detaching a terminal or losing presence keeps its owner. On socket close the
bridge retains the private device identity for ten minutes (set
`THYRA_DISPLAY_GRACE_MS` in milliseconds). A reconnect on that device can
resume the same grid silently. Another eligible client can act immediately.
Expiry clears the owner and leaves the grid untouched until new activity.
An explicit `release` (older clients)
offers control to the most recently active eligible controller still
attached; their automatic releases have no effect and their `pin` is a `take`.

Records live in connection runtime memory. A change broadcasts `collaboration.display` immediately. The event, display RPC results and presence snapshots carry `display_owners` (pane, participant and timestamp; `pinned` is always false). Resolve the participant through the snapshot's device list. Private device keys stay on the bridge.

Clients that cannot take control attach with `preserve_size: true`. A cold stream starts from the remembered grid or Herdr layout. The bridge skips follower resize and focus even without a controller.

`herdr-core` applies a writable viewer's resize at once and reapplies that viewer's size when it types or focuses. The bridge therefore attaches followers as `resumed` at the shared grid (a cold follower at its own viewport, which `herdr-core` applies only to a terminal nobody has sized) and keeps every follower stream's size at the grid with a FACTS `size`, which does not make it the viewer `herdr-core` follows, so follower input never moves it. Frames report that grid. A resync (`terminal.stream` `resync` or a binary ack) reattaches the viewer's stream at the same size and sends its styled first paint as the new full base.

Mirrors receive live frames with `follow: true` and scale the shared grid to
fit. Pinch zoom magnifies and pans the mirror locally. A sizing page refits
once at the end of a pinch. A desktop mirror can switch to a text preview that pauses frames and polls `terminal.preview_text` for the last 60
lines every 1.5 seconds while visible. The bridge strips ANSI from Herdr's
passive `pane.read` snapshot. On herdr-core it calls `terminal.read` with
`scroll: false` when the core's hello lists `read_scroll`: the screen plus the
history the core holds, never input to a full-screen program. An older core is
asked for its screen alone.

Herdr selects a geometry controller per tab. Thyra shares one endpoint
shell per terminal among all browsers. The latest display claim in a split wins.
Without a claim the latest live sizing viewport supplies the size.
The bridge verifies shared tab membership on both surfaces and routes cursor
focus through the sizing shell. Other shells mirror its full surface with
shell-only resizes that leave input and focus untouched. A follower joining a
known split starts at that surface. Each shell streams its actual pane crop.
Activating a mirrored pane at its current grid needs no resize.
Herdr builds advertising the `input_geometry` endpoint capability accept `input_claims_geometry` in the hello and an `endpoint.input-geometry.v1` control (`{"claims_geometry": bool}`), ordered with pane input on the same socket.
The bridge sends the control only when the value changes: `false` before input from a device that may not size the pane, `true` before the display owner's.
Older Herdr ignores both, and such input moves Herdr's size owner to Thyra's shell as before.

The bridge first forwards `collaboration.*` calls to the Herdr control socket.
Herdr versions without that API return an unknown-method response, which selects
a bridge-local lease map with the same response shape. If a stock direct client
or another bridge already controls the terminal, the browser falls back to
observe mode and does not evict it until the user takes control.

Herdr lists every client-socket shell as a `tui:<client id>` participant, including the bridge's own endpoint shells (terminal sessions).
Herdr does not tell a shell its id, so the bridge brackets each of its handshakes with `collaboration.list` calls and records the new `tui:` id; a window claims ids only when there are no more of them than its concurrent bridge handshakes, so a real client attaching at the same moment stays visible.
Recorded ids are shared by every profile using the same client socket, reset when the endpoint boot ID changes, and removed from forwarded events and collaboration RPC results, so browsers see only other browsers and real Herdr clients.

### Collaborator identity

The bridge resolves every WebSocket to a device and a person when it upgrades and when the page calls `bridge.identity`:

- **Client address.** The socket peer, unless the peer is a trusted reverse proxy (`THYRA_TRUSTED_PROXIES`, loopback by default).
  From a trusted proxy, `X-Forwarded-For` is read from the right, skipping trusted hops, so a client cannot choose its address; `X-Real-IP` is used only without `X-Forwarded-For`.
  Forwarded headers from any other peer are ignored. The address is used only for identity, never for authentication.
- **Account.** A logged-in page's person is its account, whatever the device; its account display name is the default name.
- **Tailscale (preferred).** A tailnet address (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) belongs to one node, so `whois` through the tailscaled LocalAPI socket or the `tailscale` CLI names the device (node StableID and MagicDNS name) and, for user-owned nodes, the person (login, display name, profile picture).
  Lookups are cached per address for five minutes (30 seconds for misses), time out after 1.5 seconds, and fail soft.
  Without `whois`, a tailnet address still identifies one device, but no person.
- **Fallback.** A random `thyra_device` cookie (HttpOnly, `SameSite=Lax`, 400 days, `Secure` over HTTPS or behind an HTTPS proxy) is issued with the first page or WebSocket handshake and identifies one browser context.
  Contexts that cannot share cookies, such as an iOS home screen app and Safari, are matched to one device only when a new cookie context reports the same OS, screen size, and time zone (and no conflicting model, OS version, or language) as exactly one device seen from the same client address in the last 12 hours.
  This is a likely, not certain, match; the same address alone never merges devices, because home and office NATs share one public address among many devices.
  Without Tailscale the person is the device.
  Hints are the User-Agent, User-Agent Client Hints where offered, screen size, time zone, language, and display mode; there is no canvas, audio, or font fingerprinting.

The bridge replaces the name and color of each `collaboration.update` it forwards to Herdr with the resolved profile: a custom name stored on the server for the person (or device), else the Tailscale display name, else the page's device-based default.
A person's picture is the account's; without an account (direct local use), `bridge.identity_profile` takes `avatar` (base64 WebP or JPEG, checked like account pictures, or null to remove) and stores the file beside the account pictures; else the Tailscale profile picture.
Browser-stored names from earlier versions are migrated once on connect.
Presence snapshots sent to browsers gain opaque `person_id`/`device_id` fields and one `people` and one `devices` table; they never contain client addresses, cookie values, or other people's logins, and a page learns its own login only from `bridge.identity`.
Herdr TUI participants are labelled `Herdr TUI` on the Herdr host.
`bridge.status` reports distinct `devices` beside browser `clients`; **Pause other browsers** still pauses every other browser connection, including other tabs on this device.

Identity state lives in `~/.config/thyra/identities.json` (`THYRA_IDENTITY_PATH` overrides), mode `0600`: device records with keyed hashes of client addresses, custom profiles, and the key for opaque ids.

## SSH transport

Each runtime supervises one OpenSSH process forwarding both sockets into a private
temporary directory. Readiness requires control `ping` and render handshake.
Transient failures retry six times with cancellable backoff capped at 30 seconds,
reset after 30 seconds stable-ready. Authentication, host-key, and permanent
protocol failures do not retry. Post-ready exit retires the generation first.
CLI SSH uses the same probes without persistence or automatic retry.

Only OpenSSH aliases or `user@host` are accepted, after `--` with fixed options.
Host-key checks remain enabled; service authentication is noninteractive. OpenSSH
configuration owns credentials/options. Stderr is bounded/sanitized. Cleanup
removes owned paths only after confirmed child exit; otherwise it preserves them
and reports failure. Host operations share this boundary; see [connection setup](./DEPLOYMENT.md#multiple-and-remote-herdr-connections).

## Prothyra host

Prothyra, the owner's iPad browser (WKWebView), injects `window.prothyra = { version, capabilities }` at document start in every frame.
`web/src/prothyra.ts` reads it once; without a `capabilities` array the page is in an ordinary browser, and the version is never read.
Each capability enables one behaviour; without it Thyra behaves as in Safari.

- `lifecycle.resume`: the app dispatches `prothyra:resume` on `window` when it returns to the foreground, and Thyra runs the recovery `visibilitychange`, `focus`, and `online` run.
  A socket waiting out its reconnect backoff connects at once; a connected one gets a single heartbeat ping and reconnects only if neither the reply nor any other message arrives in time; the metadata refresh coalesces with any in flight; terminals repaint and re-attach only if their attach was lost.
  The event does not arm the last-resort reload, which needs a measured hidden period.
- `clipboard.read`: the app answers `navigator.clipboard` reads without a prompt, so the native paste chord (Cmd+V) reads through the Clipboard API, images included, instead of leaving the paste to WebKit's paste event; a paste event that arrives during that read is dropped.
- `keyboard.fullCapture`: every key reaches the page, so the shortcut editor warns only about operating-system chords. The terminal still leaves the browser's Command chords (reload, find, select all and the like) to the page as in Safari; only exclusive keyboard mode sends them to the pane as Super. Default bindings are unchanged.

Thyra does not consult `clipboard.write`.
Prothyra reports a macOS user agent and `navigator.maxTouchPoints` 0 while `(pointer: coarse)` matches; Thyra keeps its touch UI there, and terminal density follows the layout (viewport width or the layout preference), not the pointer.

## Distribution model

Production embeds frontend assets and Bun into one executable; targets need no
Bun/Node.js. Builds use the `thyra` release identity across binaries, archives,
checksums, and manifests. Missing or invalid manifests fail closed without archive
discovery. Publication requires exactly the six platform asset sets.

## Web delivery and caching

Caching contract (`server/src/http/static-files.ts`):

| Response | `Cache-Control` | Login and cookies |
| --- | --- | --- |
| `/assets/**` (Vite output, terminal font slices, WebAssembly) | `public, max-age=31536000, immutable` | Served to everyone on every listener before any session work; never `Set-Cookie` |
| Missing `/assets/**` | `no-store` (a `404`, never the SPA entry) | Same |
| Icons, `/favicon.ico`, `/manifest.json` | `no-cache, must-revalidate` | Same |
| `index.html`, the service worker, `/thyra-assets.json` | `private, no-cache, must-revalidate` | Need a login; tailnet login may set the session cookie here |
| Login, enrollment and share pages, API responses | `no-store` | |

Everything under `/assets/` is content-addressed; never write an unfingerprinted file there.
Because those files are public open-source bundles with identical bytes and `ETag` on both listeners, Cloudflare caches them for the public listener (see [Cloudflare edge caching](./DEPLOYMENT.md#cloudflare-edge-caching)); the primary listener routes them (`static.asset` in `http-policy.ts`) before authentication, so tailnet login sets its cookie on navigations, API calls and the WebSocket upgrade only.
Revalidated files carry a strong per-encoding `ETag`, so revalidation costs a `304`.
Text files of at least 1 KiB are sent as Brotli (quality 11) or else gzip with `Vary: Accept-Encoding`, compressed once per file version off the event loop.
At startup the bridge compresses the entry document's assets and the build's `boot` list (the terminal view's static closure, the terminal engine with its Brotli dictionary chunk, and the font stylesheets and slice manifest) before the first request.

The first screen downloads only the entry and the terminal view's closure (its chunk, plus one `terminal-shared` chunk for the small modules lazy surfaces also use), which the entry requests first thing, before the interface catalog and the first render; the page opens its WebSocket before that, so the socket does not queue behind those chunks for a browser's six HTTP/1.1 connections.
The build emits no link preloads (`build.modulePreload: false`: no `<link rel="modulepreload">` for the entry's imports or a lazy chunk's JS dependencies; a lazy chunk's CSS still loads before it).
WebKit keeps a `modulepreload` or `preload` whose download was cut off failed across reloads of that tab, and the module never loads there again, while a failed `import()` or stylesheet loads again after a reload.
Everything else waits for the terminal engine and the first terminal output (`startupGate.ts`): bold and italic font slices, the CSS faces of the CJK and icon slices when idle, warmups, prefetches and the service worker's precache.
The gate's fallback for output that never comes starts only once a terminal attach has completed, so it cannot expire while the terminal code is still downloading.
Zstandard and compression dictionaries are not offered: WebKit supports neither, and quality-11 Brotli is smaller than zstd for these bundles.

The build splits long-lived vendor code into `vendor-react`, the lazy `vendor-terminal` (the terminal engine), `vendor-ui` (only UI-library modules the entry loads eagerly) and the lazy `vendor-aria` (React Aria for overlays) chunks, so an app-only update does not re-download them (`web/vite.chunks.ts`).
Chunks that import from the entry still change with it.
It also writes `thyra-assets.json` with a build `version`, every file under `/assets/`, the `boot` list, and the `precache` list: the entry and terminal closures, the terminal engine and its WASM core, the core font stylesheet with its regular and bold slices, and the font slice manifest.

### Service worker

Production pages that are not yet controlled register one service worker, `/task-notifications-sw.js` at scope `/`, after the `load` event and the first terminal frame (`startupGate.ts`); it also handles Web Push, so there is never a second worker.
The worker holds no build-specific code, so a deploy does not replace it; it follows builds through `/thyra-assets.json`.
Once active it claims open pages; the page then asks it to copy the assets it loaded before control from the HTTP cache (`only-if-cached`, falling back to `force-cache` because WebKit can miss a file it has just loaded); once startup settles the worker downloads the rest of the build's `precache` list one file at a time (through the HTTP cache).
- `/assets/*` GETs without a query or `Range` are cache-first in `thyra-assets-v1`; misses are cached on first use, and a page request joins a precache download of the same file.
  A miss is downloaded whole before the page gets it; a dropped connection, a body cut off midway or a `5xx` is downloaded again after 0.5, 1.5, 4 and 8 seconds, a `404` is final.
  WebKit never fetches a module script again once it failed in a page, so without this one cut-off chunk (a slow link, iPadOS suspending a backgrounded app) would break that part of the page until a reload.
  Only `200` same-origin, non-redirected, non-HTML responses marked `immutable` are stored.
- Navigations to `/` or `/index.html` without a query are stale-while-revalidate: the cached shell in `thyra-shell-v1` answers at once when the files it loads (entry script, stylesheet) are in `thyra-assets-v1`, and the network response replaces it for the next load.
  A build deployed in between therefore starts one load later, or on the reload described under [Deploys and open pages](#deploys-and-open-pages).
  When the network answers such a navigation with a redirect, `401` or `403` (signed out, or the app moved), the worker deletes the cached shell and navigates the window again so the network's answer applies; other errors and a missing network leave the cached shell in place.
  Without a cached shell the network response is returned unchanged; a cached shell whose files are not all cached answers only when the network fails or has not answered within 4 seconds.
  Only `200` same-origin, non-redirected HTML is stored as the shell.
- Every other request (API routes, `/ws`, `/login`, `/enroll`, `/s/` share pages, navigations with a query, file previews, non-GET methods) bypasses the worker.
- When the stored shell changes, the worker fetches `/thyra-assets.json` and deletes cached assets used by neither the new build nor the two builds before it.
  Activation deletes every other `thyra-*` cache; bump the cache names when the stored format or strategy changes.

A warm load therefore transfers only the entry document (or its `304`), revalidations of the icons and web manifest, and API and WebSocket data.

### Deploys and open pages

The hello carries `web_entry`, the entry script of the build the bridge serves.
A deploy restarts the bridge, so every open page reconnects; one whose own entry script differs shows a "new version" toast with **Reload page** instead of reloading by itself (an in-app update, which restarts and reloads on its own, is excluded).
It also asks the worker to prepare the update: the worker stores the new shell, so the reload starts the new build from the cache, and precaches the new build's `precache` list in the background.

A page left running on an older build must still be able to lazy-load its chunks.
The worker keeps the cached assets of the two builds before the current one, and the bridge answers `/assets/` misses from an on-disk archive (`server/src/http/asset-archive.ts`): after each start it copies the running build's files there (existing names are skipped) and keeps the newest five builds.
The standalone binary archives under `~/.config/thyra/asset-archive` by default; `THYRA_ASSET_ARCHIVE_DIR` moves or disables it.
A chunk that is in neither place, or whose download failed, is imported once more after a second once the page is visible and online (Chromium and Firefox fetch it again; WebKit keeps the failure), and the lazy loader then reloads the page once per component (`lazyWithReload.ts`), except while the page is navigating away (the direct path).
A second failure stays inside the surface's `LazyBoundary`: a pane shows **Reload page** in place of its terminal or agent view instead of the whole app failing.
Optional layers (delegated tooltips, overlay scrollbar thumbs) never reload the page: a failed download leaves them out of that page, without a notice.
Idle prefetching runs only in a page a service worker controls, and waits while the page is hidden, so a suspended app does not cut off a prefetch.
In-app web views (WKWebView, such as the Prothyra iPad browser) have no service worker, so nothing there downloads a cut-off file again; their surfaces load when they open, with the page in front.
When the entry script itself, or a file it imports, fails to download, an inline script in `index.html` reloads the page once it is visible and online (guarded by `sessionStorage`, cleared when the entry loads); a second failure shows **Reload page** instead of a blank page.
A stale shell can also run one load after a deploy when the network is slower than the fallback timeout; that page offers the reload as above.

## Trust boundary

Thyra runs as one operating-system user; accounts and workspace grants decide what each person sees and may change, not what a shell they may type into can do.
See [Security](../SECURITY.md#trust-model) for the roles and the outer access controls.

Each HTTP request is classified before routing (`server/src/http/request-access.ts`): its effective host and scheme (from `X-Forwarded-Host`/`-Proto` only for trusted proxies), whether it was proxied, and whether it is direct local use.
Unknown hosts are refused; `/ws` and non-GET/HEAD requests require an allowed `Origin` unless local; `/api` reads refuse foreign initiators.

**Principals.** `server/src/auth/principal.ts` resolves every request to a principal: `local` (direct use of a loopback listener, an instance admin without an account), a `user` from the `thyra_session` cookie, or a `user` from tailnet login, which maps a proxied tailnet address through Tailscale `whois` (the identity service's cache) to an account, creating and linking it (identity `tailscale`/login) on first sight, and issues a session cookie on that response or WebSocket upgrade.
A live share-link guest cookie yields a `guest` principal (see share links below) only when the request has no account (local use, session cookie or tailnet login), or when the browser also carries `thyra_as_guest=1` (`__Host-` on the public listener), which redemption sets only for an explicit "Open as guest"; an account in the same browser otherwise keeps its own authority.
A session whose privilege epoch is older than its user's is rotated to a new id on its next request.
`requireLogin(req, access)` returns the principal and cookie headers, or the login redirect/401, for listeners that require an account.
Passkey registration and login (`server/src/auth/passkeys.ts`, `@simplewebauthn/server`) use discoverable credentials; the relying party is the effective host name, and challenges are single-use and held in memory for five minutes.
**Sign-in providers.** `server/src/auth/providers.ts` turns email (Resend), GitHub, Google, Microsoft and one generic OpenID Connect provider on from their variables (and `auth-providers.env`); `sign-in-routes.ts` serves the email code and link, OAuth start, callback, confirmation and poll, and invitation routes, and `sign-in.ts` maps a verified identity to an account (by subject; by verified address only when both sides are verified; otherwise "no access" or a new member, when the sign-up setting in the `settings` table is `open` or lists the verified address's domain; it is read at every sign-in).
OAuth goes through arctic's `OAuth2Client` with PKCE; a flow is a row keyed by its state, the starting page holds its poll secret and pairing number, a callback with the flow cookie signs that browser in, and one without asks first and leaves the session for the poll.
Google, Microsoft and OIDC identities come from the OpenID Connect userinfo endpoint; an address counts as verified only with `email_verified: true` (Microsoft never sends it). The OIDC provider's endpoints come from its issuer's discovery document (cached for an hour, never downgraded from HTTPS), and its subjects are stored as `<issuer>#<sub>`, so another issuer never matches them.
`account-routes.ts` serves the account page: profile, avatar (WebP or JPEG up to 256x256 and 128 KiB, stored under its SHA-256 in `avatars/` beside the database and served with an immutable cache), sign-in methods with last-method protection, other sessions, and invitations by email.
A profile change closes the account's sockets with 4003 so presence picks up the new name and picture.
`admin-routes.ts` serves the instance admin page's API, `/api/admin/*` (wire types in `shared/admin.ts`, `host` scope): accounts with their methods and sessions, role, disable, remove and sign-out-everywhere through the same store calls as `thyra user` and `thyra session`, one account's sign-in methods with binding verified addresses (all or none) and Tailscale logins through the store calls `thyra user add` and `thyra user link` use, and removal by method id, instance invitations listed, revoked (removing a still-pending account) and resent by public id, and the sign-up setting.
It refuses demoting, disabling or removing the caller's own account, removing an account's last sign-in method without `allowLast` (and the caller's own at all), and any change that leaves no enabled admin with a way to sign in, even for local use, which stays an admin only on the host.
The page itself is the application shell at `/admin` and below (`admin.page`, admins only; others get a redirect to `/`): `main.tsx` then loads only the lazy `AdminPage` chunk, without the workspace store, socket or terminal, and the page moves between the overview and `/admin/users/<id>` with the History API.
The login and enrollment pages are small server-rendered documents outside the application bundle; their strings travel in a JSON data block and their logic is the same-origin `/auth/passkey.js`, so they need no inline script under the public listener's CSP.

**Account database.** `server/src/accounts/` keeps a `bun:sqlite` database (`thyra.db`, WAL, mode `0600`) with numbered migrations in `PRAGMA user_version`:

| Table | Contents |
| --- | --- |
| `users` | id, unique name, display name, instance role (`admin`/`member`), disabled flag, privilege epoch, avatar file (content hash) |
| `identities` | `(provider, subject)` linked to a user: `tailscale`/login, `email`/address, `github`/user id, `google`/`sub`; address, whether it is verified, picture URL |
| `sessions` | SHA-256 of the cookie value, public id, user, method, epoch, user agent, created/last seen/expiry |
| `passkeys` | credential id, user, COSE public key, counter, transports, RP ID, name |
| `enrollments` | SHA-256 of single-use enrollment secrets, user, expiry |
| `workspace_grants` | `(connection, workspace id, user)` with `owner`/`editor`/`viewer` and who granted it |
| `share_links` | public id, SHA-256 of the link secret, connection, workspace, optional pane, role (`viewer` only), label, creator, expiry, max uses, uses, revocation time |
| `guest_sessions` | SHA-256 of a guest cookie value, public id, link, user agent, created/last seen/expiry (the link's) |
| `email_codes` | mailed sign-in and verification codes: SHA-256 of the 6-digit code and of the link secret, address, purpose, attempts, expiry (10 minutes), use |
| `oauth_flows` | GitHub/Google/Microsoft/OIDC flows in progress: SHA-256 of state and poll secret, PKCE verifier, intent (`login`/`link`), pairing number, status and result |
| `invites` | public id, SHA-256 of invitation secrets, invited account, address, inviter, expiry (7 days) |
| `settings` | instance settings changed at runtime as JSON (`signup`: policy and domains) |
| `tailnet_sso_codes` | SHA-256 of single-use tailnet sign-in codes, user, PKCE challenge, return origin, expiry (60 seconds) |
| `audit_log` | account, session, passkey, grant and share-link changes (bounded) |

Every change to a user's role, grants or status bumps its privilege epoch.
The server checks `PRAGMA data_version` every second, so changes made by the CLI apply at once: sockets of ended sessions close with code 4001 and sockets whose epoch changed close with 4003 and reconnect under the new authority.
A principal's agent-browser VNC and VS Code sockets close together with its page sockets, on the periodic check and on logout, profile change and guest expiry alike.
Herdr keeps workspace ids across restarts and live handoff (they are restored from the session snapshot), so grants name the workspace id; a `workspace.closed` event deletes the workspace's grants and revokes its share links, because Herdr may reuse the id of a closed workspace.

**Share links.** `server/src/accounts/share-links.ts` issues anonymous read-only links, `<base>/s/<id>#<secret>`: a 256-bit secret shown once and stored as its SHA-256, scoped to one workspace or one of its panes, always with the viewer role, valid for 5 minutes to 30 days (24 hours by default), optionally limited in uses.
The landing page `/s/<id>` is server-rendered like the login page; `/auth/passkey.js` reads the fragment, drops it from the address bar and, when the visitor opens the view, posts `{id, secret}` to `/api/share/redeem`.
A visitor already signed in (checked without starting a session) is offered **Open with my account**, which just opens Thyra, or **Open as guest**, which posts `as_guest: true`; redemption without it answers `409 signed_in` for a signed-in browser and creates nothing.
`POST /api/logout` from the effective guest (no account, or `thyra_as_guest`) ends that guest session on the server and clears both guest cookies; otherwise it logs the account out.
Redemption compares digests in constant time (unknown ids cost the same), counts the use atomically, and creates a guest session whose `thyra_guest` cookie (`__Host-thyra_guest` on the public listener) resolves to a `guest` principal (no account) until the link expires or is revoked; a browser redeeming a link it already watches keeps its session and use.
Failed redemptions are rate-limited per client address like passkey attempts, and create, redeem, leave and revoke are audited without secrets.
Revocation deletes the link's guest sessions and expiry is checked every second, so both close guest sockets with 4001 within a second; the page then lands on a "Shared view ended" notice served in place of the login page.
Owners and admins list, create and revoke links over `/api/share-links` (the **Share workspace** dialog) and `thyra share`.

**Authorization.** Every WebSocket method and HTTP route has an entry in `server/src/authz/policy.ts` or `server/src/authz/http-policy.ts`; anything else is refused before routing.
An entry names a class (`read`, `write`, `admin`, `dangerous`), a scope (`session`, `workspace`, `list`, `host`, and for HTTP also `public`, `connection`, `editor`), and for workspace methods `resolve(params)`, which names the workspace, tab, pane or terminal the request acts on.
`authorize()` in `server/src/authz/authorize.ts` applies it after connection routing: `admin`, `dangerous` and `host` entries need an instance admin; every id a request names must resolve to a workspace where the caller holds the entry's minimum role (viewer for reads, editor for writes, owner for renaming, closing and sharing).
Pane and tab ids carry their workspace (`w1:p3`); terminal ids are located through a per-connection map loaded from `pane.list`, marked stale by structural events, and reloaded at most once a second for unknown ids; ids it cannot place are refused for members.
Terminal methods without `terminal_id` act on the socket's current terminal, which the bridge fills in before authorizing.
An entry may also `check(params)` the request's shape: `pane.swap` must name both panes (write on each), and `pane.move` must name a pane, a target pane and the tab holding both (`destination.type: "tab"`), so browsers rearrange panes only inside one tab and never create or cross tabs or workspaces.
A share-link guest holds the viewer role on its link's workspace only, and reaches only the `session` methods and routes marked `guest` (no profile, passkeys, sessions, push or voice); a link narrowed to one pane admits only requests that name that pane, its terminal or its tab, never workspace-wide ones such as files and Git.
The interface offers only what this table allows: `server/src/authz/capabilities.ts` derives `capabilities` from it, `edit` (as `pane.split`) and `manage` (as `workspace.close`) on every workspace the caller lists, and `host` (as `workspace.create`) on the principal in the hello and `/api/auth/me`.
The browser hides or disables menus, buttons, shortcuts and command-menu entries that need a capability the caller lacks (`web/src/capabilities.ts`), with no role lists of its own; the bridge still refuses them.
A test compares the decisions for an instance admin, a workspace owner, editor and viewer, an outsider, a guest and a pane-scoped guest over every table entry with a reviewed matrix, so a new method or route fails until its row is added, and another test fails when a method the server dispatches or `web/src` calls has no entry.
Cross-workspace results and events are filtered per principal (`server/src/authz/filters.ts`): workspace, tab, pane and agent lists (workspaces gain the caller's `access` role), presence snapshots, claims and display owners (`collaboration.display` events and `terminal.display` results too), bridge status and connection lists (no profile details), and forwarded Herdr events, which pass, are filtered, become a bare `session.resync_required`, or are dropped (unknown events without a workspace are dropped).
For a pane-scoped guest the same filters keep only the pane, the tab holding it and the workspace, shrink `pane.layout` to the one pane, pass events about only that pane, resync on ones that reshape it, and drop the rest; its presence updates never name another place.
A workspace's folder is a `/`-separated path in `group` on its space in the shared `herdr-app` document, so there are no folder records to orphan or clean up. herdr-app preserves the per-space fields it does not read (since 2026-11-10); unknown top-level fields would be dropped. `workspace.arrange` sets paths and order in one write, and a change by any client arrives as `workspace.reordered`. Folders are the admins' own organization: the filters remove `group` for everyone else.

Web Push subscriptions record their account and receive only notifications for workspaces it may see; guests cannot subscribe.
Routine host-level calls a member's page makes (`terminal.host_theme`) get a fixed harmless answer instead of an error.

**Single writer.** The bridge mirrors each connection's pane claims from every collaboration snapshot and from the results of the claim, release and leave calls it makes.
`writer` entries (`terminal.input`, `terminal.key`, `pane.send_*`, `pane.paste`, `terminal.focus`, `terminal.resize`, `terminal.display` except release) are refused while another principal's participant holds the pane; input to an unclaimed pane first claims it for the caller with 15 seconds of protection.
`collaboration.claim` needs the editor role, protection is capped at 15 seconds, and a workspace owner's or admin's takeover first releases a protected claim.
`terminal.scroll` from a caller who may not write stays in Herdr's history.
The [controller](#one-controller-many-viewers) rules compose with these checks inside the terminal bridge: only a person who may control a pane can take its display, and that person's own devices hand control to whichever one they use.

**Listeners.** Each listener has a fixed kind (`server/src/http/listener.ts`) that is threaded into the request-access policy and tailnet login: the primary listener is `tailnet` (tailnet login on) or `local`, and `THYRA_PUBLIC_LISTEN` binds a `public` listener.
No header changes a request's kind.
On `public`, the policy accepts only `THYRA_PUBLIC_ORIGIN` as host and origin, is never local, treats the scheme as HTTPS, and takes the client address from `CF-Connecting-IP` of a trusted peer only (never loopback or tailnet values); tailnet login refuses anything but the `tailnet` kind and any request with Cloudflare headers.
The public router (`publicFetch` in `server/src/http/listener-fetch.ts`) rate-limits per client, then asks its `PublicAuthenticator` (`server/src/auth/public.ts`, interface in `server/src/http/public-auth.ts`) to serve the login, enrollment, passkey, share-link and logout routes and to resolve the principal from its own `__Host-thyra_session` or `__Host-thyra_guest` cookie.
It shares the account database and routes with the primary listener, but its authenticator has no local bypass and no tailnet login, and the primary listener's cookie name differs, so neither listener accepts the other's cookie.
**Tailnet sign-in** (`server/src/auth/tailnet-sso.ts`, `THYRA_TAILNET_SSO_URL`) bridges the two: the `tailnet` listener issues a code (`sso.code` for the public login page's silent CORS request, `sso.authorize` for the redirect flow) to the account that Tailscale `whois` names for the proxied connection, and the `public` listener redeems it (`sso.redeem`, `sso.callback` after `sso.start`) for its own session, and `sso.config` tells the public login page the tailnet origin, which its HTML never names (the redirect button appears only in a browser with an earlier tailnet sign-in, the `__Host-thyra_tailnet_device` cookie, or a refused Chrome Local Network Access prompt); each route answers `404` on the other listener kind.
Codes live in `tailnet_sso_codes`, bound to a PKCE challenge and `THYRA_PUBLIC_ORIGIN`, and are deleted by the redeeming `DELETE … RETURNING`, so a replay finds nothing; the primary listener skips its Origin allowlist only for `sso.code`, whose handler allows exactly the public origin.
Without a principal only those routes and fingerprinted assets are served and everything else is `401` or a redirect to `/login`; with one, requests go through the same HTTP and RPC authorization as on the primary listener.
Public responses add HSTS, a strict CSP (the SPA entry's inline scripts are allowed by hash), and `__Host-` cookies.

The browser accepts one unscoped bridge hello before other messages. Message kinds
are exclusive and validated; downstream events cannot inject reserved bridge
fields. NDJSON lines/acknowledgements are bounded; malformed terminal frames are
dropped. Observable HTTP traversal is rejected, but Bun may normalize dot segments
before routing; legacy aliases prevent distinguishing every such normalization.
