# Thyra Features

A Web/PWA client for a running [Herdr](https://herdr.dev) server.
[Install](./docs/DEPLOYMENT.md) · [Tutorial](./docs/TUTORIAL.md) ·
[Keyboard shortcuts](#keyboard-shortcuts)

## Workspace, Tab, and Split Navigation

- Create, rename, pin, switch, and close workspaces/tabs. Linked Git worktrees
  group under their repository; pins and collapsed groups stay in this browser.
- File workspaces in folders nested to any depth, such as `Research` and
  `Personal/School`. Drag a workspace or a whole folder onto a folder, before or
  after a row, or past the last row for the top level; or choose **Move
  to…** from its menu and pick a folder or type a new path. A folder's menu
  renames it, moves it, adds a workspace, or removes the folder and keeps its
  workspaces. A folded folder shows how many workspaces it holds and their
  agents. Folders are shared by all your devices; what is folded is remembered
  per browser. A folder exists while it holds a workspace, and only instance
  admins see or change folders.
- Put a workspace inside another one, to any depth: drag it onto the middle of
  the other's row, or choose it under **Move to…** (**Move into Workspace** on
  iPhone and iPad). It shows below its parent, shares its folder and moves with
  it. Fold the parent to hide it. Drop it beside another row, on a folder or
  past the last row to take it out. When a parent closes, what is inside it
  moves up a level and keeps running.
- On iPhone and iPad, long-press a workspace, folder or session and drag it.
  Dropping a
  session on a workspace moves it there while its program keeps running; a
  workspace left without sessions closes. The same moves are in the row's menu.
- A workspace holds tabs, and a tab is a split tree of terminals. The sidebar
  lists every workspace with each terminal (a session) in it by its own name:
  the name you gave it, the title its agent or program set (an agent's current
  task), else its folder. A session shows its agent's icon
  and status (Working, Background, Waiting for Slurm, Needs you, Done, Error) and who is looking
  at it. The icon acts the status out: Claude's critter scuttles and flips,
  Codex types and spins, and Cursor's cube tumbles and lets out a clicking pointer while
  working; they yawn and doze while waiting for jobs, wave when they need you,
  celebrate once when done, and topple on an error. They hold still when the
  system asks for reduced motion. A tab's name stands in small text right above its session's, in the same
  row, unless it is a workspace's only tab and has no name; a split tab's is a
  heading over its sessions, with their count. Select a session to show its tab
  with that terminal focused, or a heading to show the tab. Right-click or
  long-press a heading to rename or close the tab, or a session to open, watch,
  rename, or close the terminal, or to rename a tab it has to itself.
  **+** on a workspace opens a new tab there. A collapsed workspace shows its
  tab count and its agents' icons.
- Switching back to a terminal shows its last screen while live output catches
  up. Hover over a workspace, tab heading, or session with the mouse to prepare
  a read-only preview. Hovering leaves focus, input, and pane size unchanged.
- On the desktop the tab row is the page's only top bar: the sidebar toggle,
  the tabs, the focused pane's controls (its name first when the tab is
  split, then the take-control button, the agent/terminal switch, and the
  pane actions, folded into one **⋯** menu in narrow windows), then search,
  the browser, messages, the command menu, the application menu, and the
  Inspector toggle. The sidebar header holds the connection switcher; the
  version is in the application menu. Side by side, the focused split has an
  accent edge along its top.
- Double-click a tab, or the focused split's name in the tab row, to rename it
  in place: the name turns into a text field, Enter or clicking away saves,
  Escape cancels. An empty pane name clears it.
- Split a tab right/down, resize, focus neighboring splits, zoom, or close
  splits. Layout changes animate: a closed split fades out while its
  neighbours grow into its space, and terminals refit once the motion ends.
- In a split tab, drag the focused pane by its name in the tab row onto
  another pane: the centre swaps the two, an edge moves the pane to that side
  of the target. With a mouse or pen just drag; on a touch screen long-press
  the name first (a tap still focuses). Escape cancels. Editors and up only; not while zoomed
  or while a narrow view shows one split at a time.
- On phones, and in windows too narrow for a tab's splits side by side, the tab
  shows one split at a time under a mini-map of its layout: the active split
  is lit and agents show their status color. Tap a region to switch to that
  terminal.
- Search workspaces, worktrees, files, tabs, splits, and agents in the command
  menu. Enter a relative/absolute path to open a file.
- Collapse or expand the desktop sidebar with the button at the start of the
  tab row, the command menu, or `Cmd+B` / `Ctrl+Alt+B`; collapsed state and
  width stay in this browser.
- Desktop **Zen mode** hides app chrome. Hover the top edge to reveal the tab
  row or use **Exit Zen**; the sidebar restores its previous state on exit.

Every connection uses **Local navigation** per browser/connection: switching
workspaces or tabs never moves other clients. Reconnect preserves selections; reload
starts from Herdr's selection. Same-tab split focus, topology, and terminal sizes
remain shared. Creation preserves Herdr's cwd policy and requires a connected
source terminal, except for the first workspace in an empty session and the
[project launcher](#project-launcher), which always names its folder.
See [compatibility](docs/DEPLOYMENT.md#herdr-compatibility).

### Recent Tab Switcher

Switch across tabs and workspaces: the switcher lists the tabs of the 12 most
recently focused terminals, most recent first, plus the current tab. Use
Up/Down; release the opening modifier or press Enter to switch, Esc to cancel.
On macOS, hold Ctrl and repeat Tab (Shift reverses). Entries show the tab, its
workspace and folder, its agents with the most urgent status, and a split mark;
switching returns to the terminal last focused in that tab. Closed tabs leave
history. Press K while the switcher is open to start searching, even while
holding the opening modifiers (and Shift when cycling backwards).

### Tab and Agent Search

Press `Alt+K` or choose **Search tabs and agents** (the magnifier in the desktop tab row)
to search **every** open tab, including tabs you have never visited, and the
agents inside split tabs, listed under their tab; choosing an agent shows its
tab with that terminal focused. Filter on workspace, tab, folder, agent
name/status, or an agent's title; terms match in any order, all must match,
and results keep their recent-first order. Up/Down or Tab/Shift+Tab move,
Enter switches, `Alt+K` or Esc closes. Search never commits on a modifier
release, so it stays open while typing. K (including with the opening
modifiers held) or `Alt+K` inside the recent switcher converts it in place
without opening the command menu. The current tab stays listed for context,
but selection starts on the first entry a jump can reach.

### Project Launcher

Tap the folder button in the phone's floating controls (or run **Launch agent in folder** from the command menu), pick a folder, and tap **Claude**, **Codex**, or **Cursor**.
The folder list comes from the connected host, local or SSH: **Pinned** folders you add, remove, and reorder (**Edit**), then **Recent** folders ranked from your earlier launches, directories open in Herdr (workspace checkouts and pane working directories), and `zoxide query` when zoxide is installed on that host.
Duplicates, missing directories, the home directory, and `/` are left out of Recent; a pinned folder that disappears stays listed as missing until you unpin it.
Type a filter, an absolute or `~/` path, or browse the host's folders.
If an open workspace already works in that folder, the agent opens in a new tab there; otherwise a new workspace opens rooted at the folder.
Thyra focuses the new tab after the shell draws its prompt and types the configured command followed by Enter.
Edit commands under the launcher's settings button or **Configuration > Connection**. Every device shares the connection's pins, commands, and launch history.
The browser only chooses an agent, never the command text.
For Claude and Codex, the browser remembers your choice of [agent view](#agent-view) (the default where available) or terminal.
Cursor always opens in the terminal and defaults to Gemini 4 Neon Extra High with Run Everything (`--yolo`) enabled.

<!-- markdownlint-disable-next-line MD033 -->
<img src="docs/images/thyra-mobile-launcher.png" alt="Project launcher on a phone: pinned and recent folders, with agent buttons for the selected folder" width="300">

## Full Browser Terminal

- Server-rendered terminals support normal input, modified Enter, macOS editing
  keys, multiline paste, IME, and CJK punctuation.
- Scroll by wheel, trackpad, touch (one finger or two, with momentum after a quick release), or explicit half-page history shortcuts.
  The terminal follows pixel movement between rows when browsing scrollback.
  You can swipe the visible terminal even while the composer is open.
  Full page keys route to terminal apps or Herdr history; unavailable endpoint history controls explain missing support.
  With herdr-core each browser keeps its own scrollback, seeded with the pane's recent history: new output keeps your place while you read, and typing or **Back to live** returns to the live screen.
  Full-screen apps without mouse support, such as `less` and `man`, scroll too: with a Herdr that supports alternate scroll, each step becomes Up/Down arrow keys, as in a desktop terminal (Herdr's `[terminal] alternate_scroll = false` turns this off).
- Viewers and share-link guests browse a read-only copy of the last 1000 lines instead, so their scrolling never moves anyone else's view; scrolling back to the bottom, Escape, or **Back to live** returns to live output.
- Pane apps see the browser's terminal colors: OSC 10/11/4 queries and
  color-scheme reports (`?996n`, mode 2031) follow the page's terminal theme,
  so Codex and Claude Code (`/theme` auto) render for a light page and follow
  live light/dark switches, including the OS's under **System** or **Session**.
  With several devices open, panes use the colors of the device that last typed
  into or focused them. Codex re-reads on focus; restart it if it keeps the old
  scheme.
- Terminals render on the GPU (WebGPU, or WebGL2) with Ghostty's terminal core
  (restty), pixel-exact box drawing and Powerline glyphs, and the bundled Maple
  Mono NF CN's own programming ligatures (Nerd Font icons, CJK at exactly two
  cells). The font is sliced by unicode-range, so a page downloads only the
  chunks for characters it shows; emoji and symbols the font lacks use the
  system's fonts. Output appears as plain text first; the GPU terminal follows
  without resizing it.
- Settings > Appearance offers JetBrains Mono, Fira Code (both with their
  ligatures), Cascadia Mono, Iosevka, Source Code Pro, IBM Plex Mono and Noto
  Sans Mono as terminal fonts in every browser. Thyra serves them itself and
  downloads only the chosen one, after the terminal first draws; Maple Mono
  still draws CJK, icons and anything else the preset lacks.
- In a coding agent, drag to select visible text locally, double-click a word,
  triple-click a line, or Shift-click to extend. A single click reaches the
  program. Option-drag (macOS) or Shift-drag (elsewhere) sends the drag to the
  agent. In other mouse-aware apps such as Vim, use that modifier to select
  locally. Ordinary output needs no modifier.
- Releasing a selection copies it with HTML styles and
  links for rich-text destinations and plain text for editors. A path-only
  selection copies an absolute host path when the pane's directory is known. Selection freezes
  presentation until cleared. An agent that copies by itself (Claude Code) gets
  the finished drag too: its own copy, with the Markdown and unwrapped lines the
  screen does not show, replaces the first within a moment, and its highlight
  takes over so the screen moves again. In a full-screen agent, selection stops at the
  viewport edge. Click, type or scroll to clear it. In terminal history, drag
  to the edge or scroll while holding the button to select across screens.
  After release, scroll and Shift-click to extend.
- Paste images to upload them to the connected host and insert their paths.
  Prompt and mobile composer drafts show thumbnails during upload and until sent.
- Image paths in visible terminal output show compact previews that open in the
  Inspector when clicked. Native Kitty RGB, RGBA and PNG graphics render in the
  terminal and follow Herdr's scrolling and deletion. Sixel is not supported by
  the current Herdr/libghostty graphics pipeline.
  OSC 52 clipboard writes follow Herdr's foreground recipient, not proven source
  pane ownership; see [clipboard limits](docs/DEPLOYMENT.md#herdr-compatibility).
- `Cmd/Ctrl`-click HTTP(S) links to open a browser tab; click file/directory paths
  to preview them in the Inspector, including paths with spaces when
  quoted, bracketed (`Edit(src/foo bar.ts)`) or followed by `:line:col`, once
  the file exists. Dragging selects without opening.
  Touch uses long-press, then **Open link** or
  **File actions**. Nothing opens on hover or ordinary touch.

Herdr 0.9.1 supports read-only wrapped-link resolution; OSC 8 keeps explicit
full destinations. Viewport-clipped plain URLs cannot be recovered safely.
See [link contracts](docs/ARCHITECTURE.md#links).

### Prompt Editor

In the desktop layout, including tablets such as the iPad, agent panes (Claude Code, Codex, and other detected agents; never plain shells) can get a local prompt editor laid over the agent's own input box, so typing never waits for the connection. Only Send or Insert delivers the text to the terminal.
By default you type directly in the terminal, even on a slow connection. Turn on **Configuration > Behavior > Prompt editor** to use the local draft editor, or press Ctrl+Alt+P to toggle it for one pane. While it shows, letters you type go to it even when the terminal or nothing on the page has the keyboard, so none crosses the link into the agent's own box; Esc, Ctrl keys and an empty editor's Enter still reach the agent. A prompt that Claude Code suggests shows in the empty editor; Tab or → puts it in the draft. Ctrl+Alt+I gives the keyboard to the terminal until you use the editor again, and **Prompt editor gets typing first** under Behavior turns this off.
It finds Claude Code's and Codex's input box on screen and takes its place in the terminal's font and colors, one line tall when empty and growing upward with the draft to eight lines or 30% of the pane, whichever is smaller, before it scrolls; for other agents it docks at the pane bottom.
As it grows past the agent's box, the terminal moves up by the same rows, so the agent's newest output stays in view just above the editor (the oldest rows and the footer under the box go out of view instead); it settles back when the draft shrinks, is sent, or the editor hides. The pane keeps its size, so the agent does not reflow.
While the agent asks for a choice (a permission prompt, a question form, a picker or startup menu, recognized from Herdr's `blocked` status, a missing input box, or numbered options and menu key hints on screen) or has text in its own box (recalled history, a slash command, an interrupted prompt), the editor steps aside and keys go to the terminal; it returns, with its draft, when the box is empty again.

- Enter (or `Cmd+Enter` / `Ctrl+Enter`) sends the draft: one line is typed and then Enter pressed, several lines go as one paste and then Enter; Shift+Enter and Alt+Enter break the line. With an on-screen keyboard, whose Return has no Shift, Return breaks the line and the send button sends.
- With an empty draft and no pending image, non-typing keys go straight to the agent, including Esc, Enter, `Ctrl+Enter`, Tab, arrows, function keys and Ctrl or Alt combinations. After `Ctrl+X`, the next key can even be a printable character. The prefix expires after 1.5 seconds or when focus leaves the editor. At a choice prompt, digits and y/n also go to the agent.
- While the editor is visible, pasting text or images and dropping images anywhere in the pane focuses the editor and inserts at its caret. Images appear immediately, in paste order. You can send once all uploads finish.
- Esc goes to the IME during composition. It dismisses search, extra cursors or a selection first. Otherwise it goes to the agent, even when idle, and keeps your draft. While the agent works, `Ctrl+C` without selected text interrupts it. `Ctrl+S` never opens the browser's Save dialog.
- The plain field is usable immediately. Opening the active pane's editor loads CodeMirror after startup and carries over text, images, focus and selection. Data Saver and 2G keep the plain field. Tablets can use the rich editor and phones keep the mobile composer.
- In live preview, moving into bold, italic, strikethrough, inline code or a link reveals just that element's Markdown. Headings, lists, clickable tasks, quotes, rules, highlighted code blocks and simple tables render in place. The Markdown you type is what you send.
- With a draft, hold Ctrl or Cmd and press `B`, `I`, `K` or `E` to wrap text in bold, italic, a link or inline code. Brackets, backticks and asterisks also wrap selected text. Paste a URL over selected text to make a link. A line break continues lists and quotes, and another on an empty item exits. Tab and Shift+Tab indent and outdent. Multiple cursors (`Cmd/Ctrl+D`, Alt+click, Shift+Alt+drag, `Ctrl+Shift+L`) and find (`Cmd/Ctrl+F`) stay available.
- `Cmd/Ctrl+Click` opens a link. Markdown images and bare image paths resolve from the pane's directory. Click a picture for full size or Alt+click a Markdown image to edit its source. Images move, copy and delete as single units. Pasted images use `[Image #N]` placeholders, numbered per pane, and sending replaces each with its uploaded path. Codex's `[image N …]` form works too. The browser remembers each pane's last 30 pastes so recalled placeholders find their images again. Unknown numbers refer to the most recent pastes in order.
- `Ctrl+Alt+P` or the pane's button in the tab row shows or hides it for the pane, and `Ctrl+Alt+I` moves focus between the terminal and the editor; clicking the terminal types into the terminal.
  The desktop editor and mobile composer share a draft for each terminal. Thyra saves unsent text and uploaded image paths in your tab and in the server account database. Drafts follow you across devices signed in as the same user. An open editor with a draft reopens on refresh.
  Sending or clearing removes the draft across devices. The server also removes drafts when the terminal closes or after 30 days without edits. Viewers and guests have no stored drafts. An upload still in progress may be lost on refresh.
- On a touch-first device the editor takes focus only when tapped, and a send button stands in for the shortcut; once a hardware keyboard is detected (a shortcut, a navigation key, or a key press outside a text field), it focuses itself as on a desktop.

### Shell Command Line

Shell panes in the desktop layout with [shell integration](docs/DEPLOYMENT.md#shell-integration) can edit commands locally over the real prompt.
**Configuration > Behavior > Shell command line** offers Auto, On, and Off.
Auto turns on above a median bridge round-trip time of 60 ms and turns off below 40 ms.
The editor appears only at an available shell prompt while you hold input control; drafts and cached history stay in memory.

- Enter executes; Shift+Enter or Alt+Enter inserts a newline. Unclosed quotes, substitutions, and trailing backslashes also make Enter insert a newline.
- Tab completes commands and paths. Arrow keys select suggestions; Enter or Tab accepts.
- Up/Down searches prefix-matched history at the first/last line; Ctrl+R searches history. Right/End accepts a history suggestion, and Alt+Right accepts one word.
- Ctrl+C clears a draft, then forwards an interrupt when empty. Ctrl+] pastes the draft into the real shell without executing it.
- Esc closes a popup first, then hides a nonempty draft until the next prompt. Empty-draft terminal controls pass through.

## Agent View

A pane whose Claude Code or Codex runs as an agent session shows an application view in place of the agent's terminal UI: the transcript, the requests it waits on, and a prompt box.
The switch among the pane's controls in the desktop tab row changes that pane between the agent view and its terminal; the agent view is the default, and the choice lasts for the page.
The view appears only where the bridge runs agent sessions, and its code loads with the first pane that shows one.

- **Transcript.** Prompts and replies as Markdown, replies while they stream: text keeps its shape as it arrives (an open code fence, bold run or table is drawn as it will end up), code blocks have a copy button, and an image in a reply stays a link.
  Code (fenced blocks, inline code, commands, tool input and output, diffs) is in the terminal's font, the one chosen in settings.
  Fenced blocks are coloured by their language once the fence closes, commands as shell, and diffs by the file's extension, in the theme's colours; each language loads the first time code needs it, and code shows plain until then.
  A finished reply has a **Copy as Markdown** button under it (on hover; always on touch).
  A table has tools over its corner (on hover; always on touch): **Copy** puts tab-separated text and an HTML table on the clipboard, so a spreadsheet pastes it as cells; the menu beside it copies the table as Markdown or downloads it as CSV, Excel (`.xlsx`) or Markdown.
  Copying a selection that spans formatting puts Markdown on the clipboard as its text (headings, lists, emphasis, links, code with its language, tables), with the formatted HTML beside it; a selection inside code copies the code as it is.
  A prompt shows the images sent with it where they stood in its text; a click opens one full size, and one that cannot be loaded (its file is gone from the host, or is not yours to read) shows as its `[Image #N]` placeholder.
  Thinking is a dimmed row that shows its latest line while it streams.
  Tool calls are one-line rows with an icon for the kind of call (command, edit, read, search, fetch, task), its title, and its state; a row opens to the command, the input, the output, and each changed file as a diff under its path.
  Clicking a diff's path opens the file in the [Inspector](#workspace-inspector). Plans are checklists, and notices and errors read inline.
- **Following.** The view stays at the newest output while it streams.
  Scrolling up stops that; **Jump to latest** (or scrolling back down) resumes it.
  A long session mounts only the items around what is on screen and slides that window as you scroll.
- **Earlier conversations.** A session with nothing in it yet lists the conversations its agent has stored for the working directory, newest first, under **Continue a previous conversation**: each with its title and when it was last active.
  Conversations held in the agent's terminal UI are among them.
  Five show at first, and a button shows the rest, up to the 30 most recent.
  Choosing one loads its transcript, and the session continues that conversation; Claude Code restarts for it, so the session reads as starting for a moment.
  If the agent refuses, the reason appears under the conversation; sending a prompt instead starts a new conversation.
  A session started with the agent's own resume arguments (`thyra agent claude --continue`, `thyra agent claude --resume <id>`, `thyra agent codex resume --last`) comes up with its transcript the same way.
  A session whose `thyra agent` process was started by a build without this has no list.
- **Going back.** Hovering a prompt (or focusing into it) shows three buttons over its corner; on a touch screen a long press opens them as a menu.
  **Rewind** takes the conversation back to just before the prompt: after a confirmation, the agent forgets the prompt and everything after it, and the transcript ends there.
  **Edit** does the same and puts the prompt, with its images, in the box to be changed and sent again.
  **Branch** leaves this session as it is and opens a new pane beside it whose session continues a copy of the conversation from just before the prompt, with the prompt waiting in its box; **Branch from here**, under the newest reply, copies the whole conversation.
  Files the agent changed stay as they are.
  The buttons wait while a turn runs, and show only on prompts the agent can go back to: a prompt sent into a running turn is part of that turn.
  Restored conversations offer them too; a session whose `thyra agent` process was started by a build without them has none.
- **Approvals.** A request is pinned above the prompt box until it is answered, with the command or the diff in question and a button for each answer the agent offers (allow, allow always, deny); Shift+Tab from an empty prompt box reaches them.
- **Prompt box.** The box edits like the [prompt editor](#prompt-editor), in the transcript's type: a plain field at once, then live-preview Markdown (headings, bold, `code`, lists, links, highlighted fenced code, multiple cursors, find), prefetched on fast 4G or loaded on first use, on phones too. What is sent is the exact text typed.
  Enter (or `Cmd+Enter` / `Ctrl+Enter`) sends; Shift+Enter and Alt+Enter break the line.
  With an on-screen keyboard Return breaks the line and the send button sends.
  A prompt sent while a turn runs waits until the turn ends: it shows above the box, where it can be taken back into the box to edit (one without images) or removed, and it is kept through page reloads. The menu beside the send button sends it into the running turn instead, or stops the turn and sends it.
  The stop button, or Esc in the box, interrupts the turn; Page Up/Down in an empty box page the transcript.
  Tab leaves an empty box; in a draft the live preview indents with it, and Esc then Tab leaves.
  The microphone dictates at the caret, and each agent view saves its own draft and uploaded image paths separately from the terminal composer.
- **Images.** Paste an image, drop image files on the box, or use the image button, which on a phone opens the camera or the photo library.
  Each image uploads to the host and shows as a picture in the text, in place of an `[Image #N]` placeholder; while it uploads it waits in a strip under the text, and sending waits for it. Deleting the picture removes the attachment.
  An image over 3.5 MiB, or in a format other than PNG, JPEG, GIF or WebP, is redrawn in the browser first: long edge at most 2000 pixels, JPEG unless it has transparency, and smaller again while it is still too large. One the browser cannot read is refused.
  A prompt takes up to 10 images, which reach the agent as image input in the order they appear, and it may consist of images alone.
  Under the plain field the placeholders show as text and the pictures stay in the strip.
- **Session line.** Under the box: the mode, the model and the reasoning effort (menus when the agent offers choices, usable before the first prompt; a change holds from the next turn), how much of the context window is in use, and a button that compacts the conversation, as typing `/compact` does.
  The pane's controls in the tab row show the session's state: starting, working, needs approval, or ended.
- **Viewers** follow the transcript and see open requests, without the prompt box, the answer buttons, the prompt buttons, or the list of earlier conversations.
  A session whose agent has exited stays readable, with its error shown and the box disabled.
- **Phones.** The prompt box sits above the keyboard, answers are full-width buttons, and pane swipes and the floating controls work as over a terminal; the terminal composer and shortcut grid stay with the terminal view.

## Workspace Inspector

The Inspector previews files beside the terminal. Open it with the Inspector
button, `Cmd+Shift+B` / `Ctrl+Alt+Shift+B`, the workspace or command menu, or a
terminal file link.

- Browse the containing folder and open text, Markdown, HTML, images, PDFs,
  audio, and video. Use `Up` and `Down` in the file list, or `Left` and `Right`
  to step through images.
- Terminal code links show text at the requested line while VS Code starts.
  The Inspector switches once that file is open. **Open in VS Code** and
  **Back to preview** let you choose the view on supported connections.
- Dock right or bottom, resize, or expand. Closing returns to the originating
  tab. The last three editor folders stay loaded as you switch workspaces.
- **Upload files** copies files into the checkout root. **Open VS Code in a
  new tab** gives the editor the full window.

Terminal links such as `README.md:74` and `src/main.ts:42:5-44:10` resolve on
the host, starting in the pane's working directory. Workspace viewers and
share guests can preview files only inside the checkout.

On iPhone and iPad, tap a link to open the Inspector without changing the
terminal size. Use File Actions to find text, jump to a line (Cmd+L), copy
the path, share a file, or download it to Files. Choose Edit to change a
writable text file and Save (Cmd+S) to write it. If another edit arrived,
choose Reload, Overwrite, or Keep Editing.

Use **Insert Image** above the terminal or on its keyboard toolbar to paste
a clipboard image, choose photos or files, or take a picture. Cmd+V also
works with an image-only clipboard. The app pastes the uploaded paths into
the active pane. On the web, paste or drop PNG or JPEG files on the terminal.
The host removes uploads older than seven days on the next image upload.

The [VS Code integration](docs/DEPLOYMENT.md#vs-code-inspector) runs as the
host user and is available to instance admins on local connections.

## Agent Awareness

- See recognized agents and working/background/blocked/done/idle/error status;
  focus their terminals from the sidebar's workspace tree, switcher, command
  menu, or notifications. *Background* means the agent's turn ended while
  shells or helpers it started still run; its task completes when they do.
- Find an agent across workspaces with `Alt+K` ([Tab and Agent
  Search](#tab-and-agent-search)).
- **Menu > Configuration > Integrations** installs, updates, or uninstalls
  Herdr's bundled integrations with confirmation, not agent applications.
  Changes affect the connected server user across sessions, including SSH.
  Restart agent sessions if reporting has not started. Version metadata uses
  Herdr's API with a same-host CLI fallback; “available” means bundled, not an
  online release. See [integration version lookup](docs/ARCHITECTURE.md#agent-integrations).

Idle recency reads only session-file modification times, never transcript
contents, for **Codex, Claude, Kimi, Grok Build, Pi, Muse Code, and Antigravity
CLI**. SSH connections use Herdr-reported paths and Pi ID lookups remotely and
never search local files for a remote pane.

### Agent Message Board

Open **Agent messages** from the shell to read durable agent handoffs, with an unread count and pinned messages above the newest messages.
Each card contains a title, a plain text or Markdown body, author, timestamps, optional source context, and artifact links or files.
A card can also ask: one tap choices, a form of single choice, multiple choice and text questions, or a page the agent wrote itself. Your answer goes back to the agent once.
Agents send cards from a terminal with `thyra show report.html`, `thyra ask "Ship it?" --option Yes --option No` and `thyra card --html page.html`.
On iPhone and iPad the **Inbox** button lists the same cards. A notification for a single file opens the file at once. HTML files run their scripts and load the files beside them.
Pin or unpin a card, mark it read or unread, or archive it; the archive view lets you restore it.
New messages show a dismissible notice with an action to open the board.
Reloading or reconnecting refreshes the board without repeating notices for older messages.

Messages belong to your inbox and survive terminal/session closure and server restarts.
Switch to the attachment's source connection to open a file in the Inspector.
A missing connection, workspace, or file is unavailable while the message stays visible.
Shared-view guests cannot access the board.
See [agent setup](docs/DEPLOYMENT.md#agent-message-board) for MCP and remote API configuration.

### Agent Browser

When agents drive a headed Chromium on the Thyra host, the globe button among an agent pane's controls in the tab row (on phones, in the floating controls; or **Open agent browser** in the command menu) shows that browser live, including extension popups and system dialogs such as a password manager or Duo.
Opening it brings the pane's tab forward: the one the agent handed over for review, else its newest; with several tabs, the picker in the header switches between them.
On a desktop the remote screen follows the view's size; on a phone it scales to fit, taps click, and the keyboard button types into the page.
When an agent hands a tab over for review, admins get a notice and, with **Agent needs input** enabled, a notification; **Open browser** opens the view.
Instance admins only, for the default connection when it is local; the button is hidden otherwise, and the view says so in one line when the display is not running.
See [setup](docs/DEPLOYMENT.md#agent-browser).

## Git Worktree Lifecycle

Open **Worktree Lifecycle** from a workspace menu or the command menu to:

- Create a linked worktree from `origin`'s freshly fetched default branch,
  without changing the source branch or dirty files; discover/open existing
  worktrees. The default branch is queried from the remote, not cached `origin/HEAD`;
  an unavailable remote or unresolved default branch stops creation.
- Inspect paths, open/closed state, branch status, and uncommitted counts.
- Focus, pull, or remove with confirmation, process cleanup, and preservation
  of residual files when safe removal fails.

Worktree creation fetches the advertised default commit by its object ID
without rewriting remote-tracking refs or `FETCH_HEAD`. Stale tracking-ref
names do not block creation, which uses the resolved commit rather than a ref
that another fetch could change.

## Mobile and PWA

- **Configuration > Appearance > Layout** selects Automatic/Mobile/Desktop.
  Automatic defaults to 768 CSS px (adjustable 320–2560); `?layout=mobile`,
  `desktop`, or `auto` overrides saved mode until a menu choice clears it.
  Agent/workspace panel order is saved separately for each layout.
- Touch reads output without opening the keyboard. Tap the last rows (where
  agent input boxes sit) or **Open device keyboard** to type; a tap higher up
  dismisses it without input. Long-press selects text and copies it on
  release; handles adjust and recopy. **Copy** and link actions stay
  available; **Done**/Esc exits.
  Scroll first to select older output. Selection freezes the displayed frame,
  not the connection.
- Pinch the terminal with two fingers to change its font size on this browser; the size shown while pinching applies on release.
  On a pane this device sizes, the new grid resizes it once; on a pane another device displays, pinching only magnifies the scaled view, two fingers pan it (and scroll the terminal once it reaches its top or bottom edge), and the pane is never resized.
  The percentage appears while pinching and for a moment after; tap it to restore the default size.
- Swipe sideways with two fingers across the terminal area to move between terminals, which sit side by side in workspace order, then tab order, then split order within the tab, wrapping from the last to the first.
  Dragging the content right reveals the previous terminal on the left; dragging it left reveals the next one on the right.
  The revealed area shows that terminal's screen as this browser last drew it, or else its last lines, fetched once and never attaching, resizing, or focusing anything until the switch; its name card stands in while they load.
  The destination's agent icon, name, and ID wait in the revealed top corner and fill with the accent once releasing would switch: past half the width, or past a quarter with a fast flick.
  Anything shorter springs back, and a quick second swipe while the first settles moves on again, opening only the final terminal.
  With reduced motion the content stays put, the destination fades in, and a brief banner names it.
  Two fingers still pinch to zoom and scroll vertically: a changing finger distance is a pinch, mostly vertical travel scrolls, and only a mostly horizontal drag at a steady distance swipes.
  On a magnified view that follows another device's size, a horizontal drag pans first; a swipe starts once the view is already at that edge.
  **Configuration > Behavior > Terminal swipe** switches to three or four fingers or turns it off, and **Reverse swipe direction** makes dragging right move to the next terminal.
  Three fingers take the gesture over from iOS's three-finger undo/redo while a text field is focused, though iOS may still show its own edit banner.
  Four-finger mode on an iPad requires turning off **Settings > Multitasking & Gestures > Gestures** (four- and five-finger app switching), which otherwise receives the swipe.
- The floating controls (workspaces, launcher, tabs, composer, view switcher) start in the lower right corner; drag any of their buttons to move them out of the way.
  They move together, stay on screen below the workspace list's top bar, and return to the corner when dropped next to it.
  The place is remembered in this browser; the **✕** button still folds them down to one button, which can be dragged the same way.
- The default grid holds latching **Ctrl**/**Alt**/**Shift**, Ctrl+C/D/R, Esc,
  Tab, Enter, arrows, and PgUp/PgDn.
- **Ctrl**, **Alt**, and **Shift** in the shortcut grid apply to the next key
  typed or tapped (Ctrl then `c` sends Ctrl+C, Shift then Tab sends Shift+Tab);
  double-tap to lock one on, tap again to release.
- Customize the floating `2×8` grid and up to four side buttons under
  **Configuration > Behavior > Mobile terminal shortcuts**. The Tabs sheet
  works when the tab strip is hidden.
- On a phone only the workspace list has the top bar (connection, people,
  browser, messages, command menu, application menu); the terminal and
  Inspector views run to the top edge, under the tab strip when the workspace
  has several tabs. Splitting, zooming and closing are in the command menu,
  and watching, renaming and closing a terminal in its menu in the list.
- **Voice typing** is always one tap away: the microphone among the pane's
  controls in the tab row (desktop) or the floating microphone beside **Open device keyboard** (phones
  and tablets) dictates without opening the composer. Recognized text collects
  in a preview; **Insert** tidies it and types it into the pane, **Send** also
  presses Enter, and tapping the microphone again equals **Insert**. On a
  keyboard, hold **Ctrl+Alt+M** to talk and release to insert, or tap it to
  start and tap again to insert; Enter sends and Esc discards
  (**Configuration > Behavior > Keyboard shortcuts** can rebind it). The WebRTC voice activity
  detector finds speech after the browser's noise suppression, and the whole
  dictation is recognized once more in one request when you stop.
  Recognition falls back from cloud to local, a personal dictionary fixes
  names and terms, and the finished dictation is tidied by a language model
  (**Configuration > Behavior > Voice cleanup**).
- Select **Host microphone** or press **Ctrl+M** in a pane on
  the Thyra host to speak into the agent's own voice input from another
  computer. Thyra streams this browser's microphone to a virtual PipeWire
  source that is the host's default mic only while you talk, and holds the
  agent's voice key in the pane (repeating it like a held key); press
  **Ctrl+M** again to let go. It works with text already in the
  prompt; the words go in at the cursor.
  It needs a Linux host with PipeWire (`pw-cat`, `pw-metadata`), a secure
  origin, and the right to type into the pane. For Claude Code, bind the key
  in `~/.claude/keybindings.json` and use hold mode in `~/.claude/settings.json`:
  `{ "bindings": [{ "context": "Chat", "bindings": { "f12": "voice:pushToTalk" } }] }`
  and `"voice": { "enabled": true, "mode": "hold", "autoSubmit": false }`
  (tap mode only starts with an empty prompt; `autoSubmit: true` sends the
  words instead of leaving them in the prompt to edit).
  Panes whose agent has no voice input of its own (Codex, Cursor, Gemini,
  a shell) dictate with Claude Code instead: a hidden Claude Code on the host
  transcribes, and **Ctrl+M** again pastes the text into the pane without
  sending it. It needs `claude` on the host (`THYRA_TRANSCRIBER=off` turns
  it off and `THYRA_TRANSCRIBER_CLAUDE` names another binary). The active pane
  can start it before you press the button. It exits after 30 idle minutes. Panes on
  another computer dictate the same way, since their agent cannot hear the
  host microphone. Where the host cannot dictate, **Ctrl+M** starts Thyra's
  own voice typing instead.
- The composer supports IME, dictation, voice input, multiline text, and images.
  Its microphone dictates into the draft instead of the terminal. **Insert**
  does not execute; **Send** adds one Enter. Drafts sync with the desktop prompt editor. Closing a pane, tab or workspace with an unsent draft asks before discarding it.
- Install as a PWA for an app window; a bundled Nerd Font supplies terminal
  icons. **PWA is not offline access**: Thyra must remain reachable.
  See [installation steps](README.en.md#install-as-a-pwa).

<!-- markdownlint-disable-next-line MD033 -->
<img src="docs/images/thyra-mobile-terminal.png" alt="Phone terminal with the shortcut grid open and Ctrl latched for the next key" width="300">

## Remote, Multi-Client, and Operations

- Shared local/SSH profiles have independent browser selection. Disconnecting
  does not stop Herdr. SSH forwarding requires Linux/macOS; Windows supports
  native local profiles. [Connection setup](docs/DEPLOYMENT.md#multiple-and-remote-herdr-connections).
- Browsers receive pushed events; inspect client counts or pause/resume clients.
  **Configuration > Behavior > Task notifications** independently enables
  input-required/completed alerts. **Background push** works without an active
  page; **Active page only** does not. Delivery is best-effort.
  [Web Push setup and revocation](docs/DEPLOYMENT.md#web-push-notifications).
- **Watch** an agent (bell among its controls in the tab row, or **Watch** in its sidebar
  menu) to hear a chime when it finishes (rising) or needs input (repeated),
  plus its toast, even while it is in view or task notifications are off.
  Watched agents show a bell in the sidebar; the choice is kept per browser.
- The avatars in the desktop tab row (the phone's top bar) show who is connected; their popover lists each
  person with their picture and devices, and pane rows and tabs show the
  avatars of the people looking at them. Set your own name and picture there
  (**Upload picture**, **Remove picture**): signed-in people change their
  account's picture, and direct local use keeps one on the server.
- **Watch on one device, type on another.**
  A terminal has one controller, which types into it and sets its size, and any number of viewers, which follow.
  Looking never resizes: opening, switching to, focusing or previewing a terminal, selecting its text and scrolling a shell's own history all show it at its current size, scaled down to fit, with every split of the tab live.
  Whatever reaches the program takes control: typing, pasting, speaking, and clicks or scrolls in a program that receives them (Claude Code, vim). The terminal then fits that window and refits as the window or the phone keyboard changes, and the other devices follow.
  To take control without typing, press the size icon in the tab row (its tooltip names the controller) or **Fit here** in the corner of a view that does not fit, on phones too.
  Another person's terminal is view only until you take control, which they hold for at least 15 seconds after they take it.
  Switching tabs, hiding a page or disconnecting keeps the current grid. A [returning device](docs/ARCHITECTURE.md#one-controller-many-viewers) resumes control only at the size it left. Typing in herdr-app takes control there, and this window follows until it is used again.
  The shared screen supports pinch zoom and pan. While following on the desktop, the lines button switches the live view to a text preview that uses no terminal frames.
- Choose light/dark/system appearance, accents, built-in terminal themes,
  and UI text size (80%–150%). Preferences stay in this browser.
- The interface is available in English and Simplified Chinese. **Language**
  under **Configuration > Appearance** defaults to **Auto**, which follows the
  browser's language; changing it reloads the page. The login page follows the
  browser's `Accept-Language`.
- **Configuration > Connection > Terminal incremental transport** saves a shared
  per-connection setting on the server. It reduces Herdr-to-Thyra traffic,
  briefly reconnecting displays without stopping tasks; older servers retain
  their transport.
- Manage [user services](docs/DEPLOYMENT.md#run-as-a-user-service), use
  checksum-verified standalone updates under a supported supervisor, and probe
  `/health` or `/healthz`.

**Direct local use of a loopback listener skips login.**
Proxied and non-loopback access logs in with a passkey, except tailnet users recognized by Tailscale behind a local proxy, who get admin accounts.
Configured [sign-in providers](docs/DEPLOYMENT.md#sign-in-providers) add **Continue with Google**, **Microsoft**, **GitHub**, your organization's OpenID Connect single sign-on, and emailed codes to the login page.
Workspace owners share a workspace from its context menu (**Share workspace…**) as viewer, editor, or owner; viewers watch and browse history, and one person at a time controls a pane (**Take control**).
The same dialog's **Links** create anonymous read-only links to the workspace or one pane (copied once, 1 hour to 7 days, optional use limit, revocable); guests see a **Read-only** badge with **Leave shared view** and never type.
Someone already signed in who opens a link keeps their own account unless they choose **Open as guest**.
Instance admins run accounts on the [admin page](docs/DEPLOYMENT.md#sign-in-providers), `/admin`: roles, invitations, sign-up, and each account's sign-in methods, where they bind several verified email addresses at once or a Tailscale login and remove any method.
Viewers and guests see no action they cannot use: menus, buttons, shortcuts and the command menu follow the capabilities the bridge reports for each workspace, and host-wide actions (new workspaces, worktrees, the project launcher, connections) appear only for instance admins.
Editing a terminal is shell access on the host; read [Security](./SECURITY.md) before sharing.

![Configuration dialog on the Appearance tab: theme, accent, text size, terminal font, language, and layout](docs/images/thyra-desktop-settings.png)

## Keyboard Shortcuts

Open **Menu > Configuration > Behavior > Keyboard shortcuts** for the searchable
reference/editor. Automatic detects your platform; explicit/custom presets
support up to three bindings per action, unassignment, reset, and JSON
export/import. Editing built-ins creates a custom copy. Changes save immediately
and sync to same-origin tabs; conflicts are rejected.

Common defaults (Linux/Android exceptions follow):

| Action | macOS / iOS | Windows / Linux / Android |
| --- | --- | --- |
| Command menu | `Cmd+K` | `Ctrl+Alt+K` |
| Sidebar | `Cmd+B` | `Ctrl+Alt+B` |
| Workspace Inspector | `Cmd+Shift+B` | `Ctrl+Alt+Shift+B` |
| Expand / restore Inspector (desktop) | `Cmd+Option+Enter` | `Ctrl+Alt+Shift+Enter` |
| Zen mode (desktop) | `Cmd+Shift+Z` | `Ctrl+Alt+Z` |
| Full screen, capturing browser shortcuts | `Ctrl+Cmd+F` | `F11` |
| Larger / smaller / default text and UI size | `Cmd+=` / `Cmd+-` / `Cmd+0` | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| Recent tab switcher | `Ctrl+Tab` | `Ctrl+Alt+J` |
| Search tabs and agents | `Alt+K` | `Alt+K` |
| Create tab / close split or tab | `Cmd+T` / `Cmd+W` | `Ctrl+Alt+T` / `Ctrl+Alt+W` |
| Previous / next tab | `Cmd+Option+Left/Right` | `Alt+Shift+Left/Right` |
| Focus neighboring split | `Cmd+Ctrl+Arrow` | `Ctrl+Shift+Arrow` |
| Split right / down | `Cmd+D` / `Cmd+Shift+D` | `Ctrl+Alt+D` / `Ctrl+Alt+Shift+D` |
| Zoom / restore split | `Cmd+Shift+Enter` | `Ctrl+Alt+Enter` |
| Voice typing (hold to talk, tap to toggle) | `Ctrl+Option+M` | `Ctrl+Alt+M` |
| Host microphone: speak to the agent (press to start, again to send) | `Ctrl+M` | `Ctrl+M` |
| Numbered tab | `Ctrl+1…9` | `Ctrl+Alt+1…9` |
| Numbered command menu action | `Option+1…9` | `Alt+1…9` |
| Workspaces | `Ctrl+Shift+W` | `Ctrl+Alt+O` |
| Send composer or prompt editor | `Cmd+Enter` | `Ctrl+Enter` |
| Show / hide the prompt editor; focus terminal or editor | `Ctrl+Option+P` / `Ctrl+Option+I` | `Ctrl+Alt+P` / `Ctrl+Alt+I` |
| Copy terminal selection | `Cmd+C` | `Ctrl+Shift+C` / `Ctrl+Insert` |
| Terminal paste | `Cmd+V` | `Ctrl+V` (also `Ctrl+Shift+V` on Linux) |
| Open terminal links / file paths | `Cmd+Click` | `Ctrl+Click` |

Linux/Android uses `Ctrl+Alt+Shift+T` for new tabs, `Ctrl+Alt+Shift+D` to split
right, and `Ctrl+Alt+Shift+S` to split down, avoiding desktop-reserved bindings.
Letter/number bindings use physical keys. Browsers/OSes can intercept shortcuts;
choose alternatives in the editor or use menus.

With a local agent selection, `Ctrl+C` or `Cmd+C` copies again. Otherwise plain `Ctrl+C` remains terminal input. Page/half-page
navigation and modified Enter are configurable. Every other key reaches the pane
as a native terminal sends it, in the encoding the application asked for (Kitty
keyboard protocol included). On macOS, unbound `Cmd` chords reach the pane as
Super, and the left `Option` key acts as Alt (choose left, right, both or off in
the shortcut editor). In Chromium, `F11` (`Ctrl+Cmd+F` on macOS) or **Capture
keyboard** in the shortcut editor goes full screen and hands browser chords such
as `Ctrl/Cmd+W/T/N` to the terminal; press the shortcut again or hold Escape to
leave. Other browsers just go full screen. Native editing/IME/app keys
remain available; remapped paste requires the Clipboard API. Touch shortcuts
have a separate editor. Esc dismisses transient UI; Tab/arrows navigate controls,
except in the tab switcher's search, which keeps typing in its field.
