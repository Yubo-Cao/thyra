# Thyra for iPad and iPhone: design

A native terminal for iPad and iPhone. It is not a browser. Three kinds of sessions share one terminal:

| Kind | Backend | Package |
| --- | --- | --- |
| `thyra` | herdr panes through a Thyra server (`/ws` JSON-RPC, see `docs/PROTOCOL.md`) | `ThyraKit` |
| `ssh` | SSH shells, exec, port forwards and SFTP (SwiftNIO SSH through Citadel) | `SSHKit` |
| `local` | An in-process, BusyBox-style shell over the app's own files | `LocalShell` |

## Layers

```
App (SwiftUI shell: sidebar, windows, settings, VS Code view)
 ├─ TerminalKit   TerminalSurface: SwiftTerm engine + UIKit view, hardware keys, soft-key bar, selection, themes
 ├─ ThyraKit      ThyraClient (WebSocket RPC), frame -> ANSI assembler, ThyraSession, workspace/agent model
 ├─ SSHKit        SSHConnection, SSHShellSession, KeyStore (Keychain / Secure Enclave), KnownHosts, forwards, ssh_config import
 ├─ LocalShell    parser (pipes, redirects, &&, ||, ;, globs, $VARS), Applet registry, LocalShellSession
 └─ SessionKit    TerminalSession, SessionEvent, TerminalKey, KeyEncoder, SessionProvider/Registry, profiles
```

Packages depend only on `SessionKit` (and their third-party library). The app wires them together through
`SessionRegistry`; nothing outside a provider switches on `SessionDescriptor.Kind`.

### Shared terminal behavior

TerminalKit runs [termglide](../../../packages/termglide/README.md) in one JavaScriptCore context.
The first grid to enter a window starts loading the bundled script on a background executor.
The main actor takes ownership when loading finishes, refreshes prompt detection and reuses cached
function handles. Each grid has its own echo and gesture state. Input goes directly to the session
during warmup. A script exception disables the context and leaves plain wheel scrolling and typing
available. Logs identify the failing operation without including terminal content.

The core owns prompt detection, typing previews, momentum and scroll-band tracking.
SwiftTerm supplies rendered rows, cell widths, styles and modes. UIKit supplies gesture samples,
converts its monotonic clock to milliseconds and paints the result. The follower retains integer
row IDs. Swift releases each snapshot strip when its last row leaves the cache.

Text is Maple Mono NF. It has no Chinese, Japanese or Korean, which come from PingFang SC:
Regular beside Regular and Semibold beside Bold, centered in two cells at the same size. That
gives both scripts about the same stroke, as the web's lighter Maple Mono NF CN does. PingFang
Light is thinner than the Latin text. Bundling the web's font would add about 18 MB per face.

## Contracts

- Every backend is a `TerminalSession` that emits `SessionEvent.output(Data)` VT bytes. Thyra frames become
  repaint sequences.
- Keys: the terminal view turns `UIPress`/`UIKey` into `TerminalKey`. Sessions with `prefersSemanticKeys`
  (Thyra) receive keys through `terminal.key` so Ctrl+/ arrives as Ctrl+/; others get `KeyEncoder` bytes.
- Text input (soft keyboard, IME, dictation, paste) arrives as `send(Data)` UTF-8, bracketed when the remote
  enabled bracketed paste.
- Automatic predictive echo turns on above 60 ms round-trip time and stays on down to 40 ms.
  With `terminal_input_echo`, the grid and the input writer share a sequence number for each edit.
  Batches carry the newest number. The session reader flushes preceding output to SwiftTerm before
  delivering an acknowledgement. Other sessions use termglide's timing. The grid reconciles against
  the viewport captured at SwiftTerm's frame callback so a reply cannot remove a preview before
  the grid draws it. During a partial redraw, moved rows retain their last readable cells.
  IME preedit stays local until commit.
- In supported full-screen Claude Code and Codex prompts, termglide sees all input rows and the
  screen height. It predicts wraps and line breaks from Shift-Return, Option-Return and Control-J,
  including accessory modifiers. Plain Return ends the preview. As the box grows, the overlay
  copies styled cells and rules, draws predicted text and moves the block or bar cursor.
  The overlay never edits the grid.
- The view measures its local `TerminalSize` independently of the remote frame. Warm the transport
  before layout, then attach with the measured grid. When a person opens a pane, returns to it or brings
  the app forward, the attach takes control unless another client is typing there now or another person
  holds the pane. A reconnect on its own joins, which resumes only this device's own display claim.
  Previewing never attaches. Otherwise the pane follows its real grid, scaled to fit. Typing, pasting, recording,
  a click or wheel the program receives, or Fit to Screen takes control; from then on the pane refits normally, including when the keyboard
  shows or hides, until another device takes it. See [one controller](../../../docs/ARCHITECTURE.md#one-controller-many-viewers).
  A parked renderer needs an independent base when rebound. Only the owner forwards grid changes.
  On iPhone, direct terminal input commits one grid after the software keyboard settles and ignores
  accessory-only changes and hardware keyboard notifications. The local prompt composer instead
  keeps the full grid and pans the viewport just enough to reveal the prompt. Dragging down reveals
  the clipped rows before scrolling history. Rotation and font changes still establish a new grid.
- Each window keeps one SwiftTerm grid per visible pane and one active text input. Changing the active
  pane moves the keyboard accessory. Each pane retains its ordered session reader. A new binding waits
  for an independent repaint before accepting deltas. SSH and local sessions retain their own engines and scrollback.
- A split tab has one local lead. Attach it with the projected pane grid and whole-tab surface before
  attaching preserve-size followers. Activation adopts the new lead's current frame and moves focus;
  it keeps the display only if this device already sized the tab. Only container or font changes resize
  the stage. The software keyboard translates it locally. Losing the display makes the whole stage follow.
  Fit to Screen applies to the tab. When a split closes, its siblings grow into the space along an
  ease-out cubic (200 ms, no motion with Reduce Motion) and each grid refits once when they settle.
- The automatic theme follows the window appearance. The default colors and ANSI palette match the web
  client. Report them with `terminal.host_theme` before attachment and on changes. The server associates
  the theme with the socket and Herdr answers color queries for the foreground viewer.
- A pane has one controller; every other device follows its grid and can pan and pinch it. There is no
  mode to choose. Switching tabs or backgrounding parks the stream.
- Drag vertically to pan a shared pane. At either edge, the same drag sends a wheel at the touched cell.
  A two-finger vertical drag goes directly to history. Pinch adjusts the font. History motion is presented
  in device pixels between whole-row repaints. The finger sets the position, then a flick decelerates
  at the native scroll rate to a whole row. A second flick can carry speed from the first. Trackpads
  supply their own momentum and Reduce Motion disables coasting. In a full-screen app such as Claude
  Code, wheel requests look ahead by the measured redraw delay. The view compares successive screens to
  find the scrolling band between pinned rows. It offsets that band by the difference between the
  gesture and the rows already drawn, filling its edges with cached strips of the engine's pixels, and
  clamps overscroll to cached coverage so late frames never expose a blank gap while the view waits. At
  rest the app scrolls back any surplus and the live grid takes over. Rows that left the band stay
  remembered on both sides of it, 2000 each, from one gesture to the next. The next gesture finds the screen among them again if output
  moved it. A screen is compared once two display ticks show it the same, so a half-written one is
  never taken for a scroll. The 100 nearest rows keep the engine's pixels, if the screen had settled
  when they left it, and the rest only styled text. Only the rows that show are laid out. A change of
  pane, size, font or theme drops them all. The view also remembers which end the app stopped
  answering at, so pushing into it cannot bounce.
- A tap on an inactive split tile only activates it. Hold its label to talk, or use the floating
  microphone with the keyboard hidden. The recording stays with its original pane until stopped.
  The shortcut prefix plus an arrow activates a neighboring pane. Narrow portrait phones stack a
  left/right pair. A mini-map switches panes when the split is too dense to show at once.
- A long press selects text locally in a coding agent even with mouse reporting
  enabled. On iPad, drag the pointer to select and copy, or hold Option to send
  the drag to the program. Pane identity or a visible prompt box identifies an agent.
  The rows on screen are copied at once. If this device controls the pane and the agent tracks
  drags, it then gets the same drag, and the text it copies itself (OSC 52) replaces the first
  when it is of the same passage. Its highlight takes over. A pane that follows another device
  keeps the first copy, since a click would take control.
- A link opens where it was tapped even if the pane has repainted since.
- A direct tap first focuses an unfocused terminal, including mouse-tracking programs, without taking
  the display. With focus, a tap can also send a mouse click, which takes control. Starting a recording takes the display. Microphone warmup and late transcript delivery leave it alone.

### Prompt drafts

For editable Thyra panes on a bridge advertising `prompt_drafts`, windows share a
terminal draft per server, connection, principal, terminal ID and creation time.
The live pane ID routes requests. A new socket or pane move reads the draft again
using the current connection generation. Older bridges, SSH and local shells
keep drafts in memory. See [Prompt drafts](../../../docs/PROTOCOL.md#prompt-drafts).

The composer saves after 300 ms of inactivity and flushes on backgrounding or
close. It ignores echoes and old revisions. A push updates an idle editor while
preserving its selection. Marked text and unsaved local edits take precedence.
Each edit atomically replaces a recovery file in Application Support with
complete protection until first unlock. After a restart, the newer timestamp
wins. Sending queues the expanded prompt and replaces the file with a pending
clear. The server acknowledgement removes the file.

Draft images use numbered `[Image #N]` references and uploaded host paths.
Previews use the scoped prompt-image download route. Sending or copying a
closed pane's unsent text expands known references to quoted paths and leaves
literal paths and unknown references intact.

## Extension points

- New session kind: implement `TerminalSession` + `SessionProvider`, register it in `AppEnvironment`.
- New local command: conform to `Applet` and register it in `AppletRegistry` (one file per applet group).
- New terminal engine: `TerminalKit.TerminalEngine` wraps SwiftTerm today; libghostty-vt can replace it.
- Settings are data: `Documents/settings.json` (editable in Files), decoding tolerates missing fields.
  Keybindings are command IDs mapped to chords, as in Prothyra's `Keymap`.

## UI

- Home lists workspaces by server, recent sessions, SSH hosts and the on-device shell.
  Use search to narrow the list, pull to refresh, tap a workspace header to toggle its tabs.
  Multi-tab workspaces start expanded. Home and overview share each workspace's
  collapse preference on this device across launches. Landing after a pane closes
  temporarily expands its workspace without changing that preference.
  A single-tab workspace opens directly. The disclosure button also expands it.
  Regular windows at least 600 points wide show workspace cards. Narrow windows and
  landscape phones use rows. Home and overview keep separate snapshots of the same session.
  Visible cards can read passive previews on activity changes at most once every five seconds
  per workspace card while the scene is active.
- Home, the overview and the iPad sidebar show each workspace as one session row per terminal.
  A tab's name stands in small muted text right above its session's, in the same row. A split
  tab's is a heading close above its sessions. A workspace's only tab goes unnamed until someone
  names it. Space sets tabs apart (8 pt), and workspaces more so (14 pt).
  A row shows the agent mark, the session's own name and the agent's status. A terminal goes by
  its label, the title its program set, its folder, then its agent, and never by its ID.
  Tap a heading to open its tab on the focused terminal, or a row to open that terminal.
  On home and in the overview the zoom lands on the row.
- Home and the iPad sidebar show the workspace folders of the web sidebar, nested to any depth.
  A folder folds on this device only. A workspace's menu moves it to a folder; a folder's menu
  renames, moves or removes it and keeps its workspaces open. Only instance admins get these.
  The overview stays one grid, in the same order.
- Statuses rank needs input, error, attention, working, background, done, sleeping and idle.
  Background means the turn ended while shells or helpers it started keep running.
  When Slurm jobs will prompt the agent again it reads Waiting for Slurm. The jobs are in the
  row's menu and accessibility value.
  A status the app does not know shows no mark.
- In session rows an agent's icon acts out its status, as on the web: the same creatures, moods and
  timing. `AgentCharacterView` builds each from layers and gives the render server its keyframes, so
  the app does no work per frame. The keyframes come from the web's `AgentCharacter.css`: after
  changing it run `bun run motion:gen` and commit `AgentCharacterMotion.swift` with it. Icons hold
  still off screen, in an inactive window, and with Reduce Motion, Low Power Mode or Low-Bandwidth Mode.
- Both devices open the terminal full screen. The glass pane bar has a back button,
  session status, file inspector, workspace overview and session menu. Swipe from the
  left edge to return home. Local shells and SSH use the native navigation bar.
- On iPad, open the sidebar from the bar, session menu or Control-Command-S. Escape
  dismisses the overlay. Pin it alongside the terminal in windows at least 1100 points wide.
  Only the dock reserves terminal width. Settings > Appearance > Show Session Tabs restores
  the optional tab strip on regular windows. Drag a session to another window or choose
  Move to New Window from its menu.
- The terminal captures external keyboard input except for app shortcuts. The default
  shortcut prefix is Control-Option-Command. Pinch with two fingers to change font size.
- Above the keyboard, tap Control, Option or Shift for the next key, double-tap to lock,
  and tap again to unlock. Shift-Tab sends back-tab. Swipe across the arrows to steer.
  On iPhone, More contains single-character keys and Insert Image when available.
  On iPad these actions stay inline.
- Automatic shows the native composer over an empty supported prompt on both iPhone and iPad,
  regardless of link speed. Manual waits for Compose and also supports a floating editor in a shell.
  Off leaves input to the terminal. The editor never reserves grid rows. Tapping the grid hides the
  editor and keeps its draft. With a hardware keyboard, Return sends a draft and Shift-Return
  adds a line. On the software keyboard Return adds a line to a draft.
  A composer that appears with a hardware keyboard attached takes the keyboard, unless a text
  field or the terminal has it. Settings > Network & Input > Composer Gets Typing First turns
  this off.
- Dictation goes to the pane unless the visible composer has a draft at microphone down.
  Image insertion targets the surface active when the picker opens. If a paste was acknowledged
  but submission failed, check the terminal before continuing the queue.
- Swipe horizontally with two or three fingers to cycle workspace sessions (Control-Command-Left/Right).
  Within a single workspace the gesture walks tabs, keeping split panes together. SSH and local shells use open tabs. On compact
  screens a one-finger horizontal swipe still switches open tabs. A vertical two-finger drag scrolls history.
  The window animates snapshots and reads terminal.preview_text for unmounted cards. Selection waits
  until the spring settles. An interrupted transition keeps its original owner. Escape or
  Command-period reverses a zoom. Other input during motion is discarded. Only painted
  renderers can be snapshotted. A card covers a new renderer until its first repaint or
  a one-second deadline.
- Swipe up with three fingers, tap the grid button or use Shift-Command-O for Workspace Overview.
  The current workspace returns to the visible pane. Other cards follow the home tap rules. Swipe down, tap outside or press Escape to close.
  Pinch with three fingers or choose Connections to return home. Recent sessions stay open.
  The overview and home measure their destinations while hidden. A top-aligned snapshot moves between
  the pane and the matching card or row. Only a committed selection can mount a new renderer.
- A confirmed pane exit stops input immediately. The final painted screen dissolves into
  the expanded workspace or, when it has gone, the home list. Reduce Motion uses a fade.
  Touching the screen finishes the effect and delivers that touch to the destination.
  Selection and display control wait for a session tap. Background exits leave navigation alone.
  Unsent text can be copied. A late transcript can also be inserted explicitly into a named pane.
  Startup and stream failures retry silently. When retries are exhausted or the
  connection subscription ends, the error and Reconnect appear on the affected tab.
- New Workspace creates a shell. New Session opens a shell or Cursor in the terminal,
  or starts a Claude Code or Codex conversation. The server launcher chooses the executable and arguments. Reopen a conversation
  from Session Actions. Each window follows the pane's sequenced transcript and approvals.
- The folder button or Shift-Command-I opens the pane's working directory and workspace files.
  A terminal path opens the corresponding preview, highlighting a supplied source line.
  Share downloads the original file (up to 64 MiB). HTML previews disable scripts and network loads.
  Snip selects a region of a PDF page, image or visible source. PDFKit renders the selected page
  coordinates, and image crops use native pixels. Mark up the result with PencilKit and copy, share
  or insert it with a source caption and optional note. Insert follows the opening tab's pane and
  uses its composer when visible. Viewers can copy and share.
  Web links open in Safari inside the app. Hold a link to copy, share or open externally.
- Native iOS 26 look (system Liquid Glass components), light and dark, icon-first, SF Symbols.
- VS Code: per SSH host, "Open VS Code" runs `VSCodeLaunch.defaultCommand` (or the profile's command) over
  SSH exec, forwards the port, and opens it in an in-app `WKWebView` window. Any forwarded port can be opened
  the same way. Thyra's own web UI is not embedded.

## Distribution for testing

`scripts/ota-build.sh` archives a development-signed IPA on kitm; `scripts/ota-publish.sh` publishes it, a `manifest.plist` and an
install page to the tailnet artifact server under a fixed slug (`https://art.yubo.fun/a/thyra-ios/`). Open it on
the iPhone or iPad (Tailscale on) and tap Install. Devices must be in the development profile.

## Not in v1

mosh, SFTP file editor, X11 forwarding, agent forwarding to the local shell, a real BusyBox binary
(iOS forbids fork/exec; applets run in-process instead), iCloud sync of profiles.
