/** Integer representable exactly by all clients.
 * @asType integer
 * @minimum -9007199254740991
 * @maximum 9007199254740991
 */
export type Integer = number;
export type ConnectionLifecycleState =
  | "disconnected"
  | "connecting"
  | "ready"
  | "reconnecting"
  | "stopping"
  | "error";

export interface ConnectionSummary {
  id: string;
  label: string;
  source: string;
  is_default: boolean;
  state: ConnectionLifecycleState;
  generation: Integer;
  error?: { message: string };
  /** Present in profile-aware catalogs; optional during legacy bridge.status transition. */
  type?: "local" | "ssh";
  read_only?: boolean;
  auto_connect?: boolean;
  /** Local `herdr-core` socket path (empty means the default socket for `session`). */
  socket_path?: string;
  /** Named `herdr-core` session (empty means `default`). */
  session?: string;
  /** Optional remote machine name registered inside the target `herdr-core`. */
  machine?: string;
  ssh_destination?: string;
}

/** Who the bridge authenticated this page as. */
export interface BridgePrincipal {
  /** `guest`: an anonymous visitor who opened a read-only share link. */
  kind: "local" | "user" | "guest";
  role: "admin" | "member" | "guest";
  /** Host-wide capabilities; `host`: instance-admin actions. */
  capabilities?: "host"[];
  user: {
    id: string;
    name: string;
    display_name: string;
    role: "admin" | "member";
    /** Uploaded profile picture (`/avatars/<hash>.webp`). */
    avatar_url?: string | null;
  } | null;
  session_id?: string;
  /** What a guest's share link shows, and until when. */
  share?: {
    connection_id: string;
    workspace_id: string;
    pane_id: string | null;
    label: string | null;
    shared_by: string | null;
    shared_by_avatar?: string | null;
    expires_at: Integer;
  };
}

export interface BridgeHello {
  hello: true;
  socket?: string;
  bridge_protocol_version: Integer;
  /** Entry script of the frontend build the bridge serves now. */
  web_entry?: string;
  default_connection_id: string;
  /** Present when the default runtime is ready at upgrade. */
  default_connection_generation?: Integer;
  /** Presence participant id the bridge assigned to this page. */
  participant_id?: string;
  principal?: BridgePrincipal;
  /** Public listener: the tailnet origin of the direct path (directPath.ts). */
  direct_origin?: string;
  /** Public listener: the page may move to a data channel (rtcPath.ts). */
  rtc?: boolean;
  /** STUN URLs for that data channel. */
  rtc_ice_servers?: string[];
  capabilities: BridgeCapabilities;
}
export interface BridgeCapabilities {
  connection_id?: boolean;
  connection_scoped_http?: boolean;
  connection_runtime_generation?: boolean;
  /** The bridge serves agent sessions (shared/agentSession.ts). */
  agent_sessions?: boolean;
  prompt_drafts?: boolean;
  terminal_input_pipeline?: boolean;
  /** Numbered `terminal.input` and `terminal.key` are followed by `terminal.input_echo`. */
  terminal_input_echo?: boolean;
  terminal_frame_ack_notify?: boolean;
  terminal_frame_resume?: boolean;
  /** `pane.send_input` enforces `paste: false` and live `require_bracketed_paste`. */
  pane_send_input_paste_control?: boolean;
  /** /ws?events=compact omits presence and coalesces busy/idle updates. */
  compact_events?: boolean;
  remote_mic_channel?: boolean;
  remote_mic_start?: boolean;
  /** `pane.move` accepts another workspace as the destination. */
  pane_move_workspace?: boolean;
  /** `workspace.arrange` puts a workspace inside another (`parent`). */
  workspace_parent?: boolean;
  terminal_stream_ansi?: boolean;
  /**
   * `terminal.bytes` is the terminal's continuous VT output, not viewport
   * repaints: a delta applies to the current screen even when the frame size
   * changed, and only a frame without `base_seq` resets the screen.
   */
  terminal_stream_continuous?: boolean;
  /**
   * Viewers keep their own scrollback. `terminal.attach` accepts
   * `history_lines` to seed it from the main screen's history; every full
   * paint (first paint, resync, recovery) repeats it after a full reset, so a
   * viewer clears its scrollback on reset. Wheels on the main screen move that
   * local scrollback; `terminal.scroll` only reaches full-screen programs.
   */
  terminal_local_history?: boolean;
  /** Scroll-region (DECSTBM+SU/SD), sub-row cell-span diffs, minimal SGR, and ansi resume_seq. */
  terminal_stream_delta_v2?: boolean;
  /** Progressive cursor/bottom-first chunked initial and full terminal repaints. */
  terminal_stream_chunked?: boolean;
  /** Binary WebSocket terminal frames (0x01) with optional raw deflate and compact binary acks (0x02). */
  terminal_binary_frames?: boolean;
  /** Binary terminal frames (0x01) may carry RFC 7932 Brotli payloads (ext bit 4) when advertised via ?enc=br. */
  terminal_binary_brotli?: boolean;
  /** Binary terminal frames (0x01) may carry RFC 8878 Zstandard payloads (ext bit 5) when advertised via ?enc=zstd. */
  terminal_binary_zstd?: boolean;
  /** Bidirectional compressed JSON envelopes (0x03) using zstd, br, deflate, or dictlz over WS and WebRTC. */
  compressed_envelope?: boolean;
  /** RTT-aware adaptive inflight pacing, coalescing, and input-echo priority boost. */
  terminal_stream_adaptive?: boolean;
  /** terminal.attach applies host_theme inline without a separate terminal.host_theme RPC. */
  terminal_attach_host_theme?: boolean;
  [key: string]: unknown;
}

export interface HerdrEventMsg {
  connection_id: string;
  connection_generation?: Integer;
  event: string;
  /** Some Herdr events (e.g. pane.agent_status_changed) omit data.type. */
  data: Record<string, unknown>;
}

export interface FrameMetadata {
  terminal_id: string;
  width: Integer;
  height: Integer;
  full: boolean;
  /** Whether the pane application reports mouse input; set on every frame. */
  mouse_reporting?: boolean;
  /** Another viewer sizes this stream: mirror this frame's size. */
  follow?: boolean;
  /** Opaque identity from this terminal socket's advertised read-only resolver. */
  link_frame?: string;
  graphics?: TerminalGraphics;
  /** Absolute rows of a complete endpoint pane viewport. */
  history?: TerminalHistoryViewport;
}

/** Frame fields exposed to the existing browser presentation pipeline. */
export type TerminalFrame = FrameMetadata &
  Partial<
    Pick<
      ByteFrame,
      "bytes" | "frame_seq" | "base_seq" | "chunk_index" | "chunk_total"
    > &
      TerminalFrameParts &
      Pick<DeltaFrame, "changed">
  >;

export interface TerminalClipboard {
  terminal_id: string;
  /** Standard base64 text emitted by Herdr's Clipboard server message. */
  data: string;
}

export interface TerminalClosed {
  terminal_id: string;
  /**
   * `terminal_replaced`: Herdr gave the pane a new terminal (live handoff);
   * `terminal_gone`: Herdr no longer has it. Otherwise the stream just ended.
   */
  reason?: string;
  pane_id?: string;
  replacement_terminal_id?: string;
}

export type BridgeControlMsg = RemoteMicControl | PauseConnectionControl;

export interface RemoteMicControl {
  type: "remote_mic";
  channel: Integer;
  message?: string;
  code?: Integer;
  reason?: string;
}

export type RemoteMicServerMessage = MicReady | MicTranscript | MicError;
export interface MicReady {
  type: "ready";
  source: string;
}
export interface MicTranscript {
  type: "transcript";
  text: string;
}
export interface MicError {
  type: "error";
  message: string;
}
export interface RemoteMicClientMessage {
  type: "stop";
}

export type RemoteMicStatus = {
  available: boolean;
  /** Why the host cannot offer it (no PipeWire tools, not Linux, disabled). */
  reason?: string;
  /** Connections whose panes run on this host; others cannot hear it. */
  connections?: string[];
  /** Panes without their own voice input can dictate through Claude Code. */
  dictation?: boolean;
  /** The authorized prepare endpoint can warm a future take. */
  prepare?: boolean;
};

export interface PauseConnectionControl {
  type: "pause_connection";
  reason?: string;
}

export interface WorktreeInfo {
  repo_key: string;
  repo_name: string;
  repo_root: string;
  checkout_path: string;
  is_linked_worktree: boolean;
  // Added by Thyra when a linked worktree was created from a specific
  // workspace. Herdr itself currently exposes repository identity only.
  parent_workspace_id?: string;
  gui_settings_key?: string;
  git_status?: GitStatusSummary;
}

export interface GitStatusSummary {
  branch?: string;
  upstream?: string;
  ahead: Integer;
  behind: Integer;
  staged: Integer;
  unstaged: Integer;
  untracked: Integer;
  conflicted: Integer;
  dirty: boolean;
  error?: string;
}

export interface Workspace {
  workspace_id: string;
  number: Integer;
  label: string;
  focused: boolean;
  pane_count: Integer;
  tab_count: Integer;
  cwd?: string;
  /** The folder it is filed in, as a `/`-separated path. Instance admins only. */
  group?: string;
  /** The workspace it is nested in, whose folder it shares. Instance admins only. */
  parent?: string;
  active_tab_id?: string;
  agent_status: string;
  worktree?: WorktreeInfo;
  /** The caller's role here: owners share it, viewers only watch. */
  access?: WorkspaceAccess;
  /** What the bridge lets the caller do here (see capabilities.ts). */
  capabilities?: WorkspaceCapability[];
}

export type WorkspaceAccess = "owner" | "editor" | "viewer";
/** `edit`: layout, input, files and Git; `manage`: rename, close, share. */
export type WorkspaceCapability = "edit" | "manage";

export interface Tab {
  tab_id: string;
  workspace_id: string;
  number: Integer;
  label: string;
  focused: boolean;
  pane_count: Integer;
  agent_status: string;
}

/** What a memory limit did to a pane's process tree. */
export interface PaneMemoryIncident {
  processes: Integer;
  limit_bytes: Integer;
}

/** Work elsewhere whose end will prompt the pane's agent again. */
export interface PaneWait {
  kind: "slurm";
  /** The cluster, as the watch names it. */
  host: string;
  job_ids: string[];
  /** Unix milliseconds. */
  since?: Integer;
}

export type DraftTarget = {
  pane_id: string;
  terminal_id: string;
  terminal_created_ms: Integer;
  kind: "terminal" | "agent";
};

export interface DraftImage {
  ref: Integer;
  path: string;
}

export type PromptDraft = DraftTarget & {
  text: string;
  images: DraftImage[];
  revision: Integer;
  /** Unix milliseconds. Zero for a never-written draft. */
  updated_at: Integer;
};

export interface Pane {
  pane_id: string;
  terminal_id: string;
  /** Pair with terminal_id to distinguish reused core addresses. */
  terminal_created_ms?: Integer;
  workspace_id: string;
  tab_id: string;
  focused: boolean;
  cwd?: string;
  foreground_cwd?: string;
  agent?: string;
  agent_status: string;
  /** With status `background`: the turn is over, and these will start the next. */
  waiting_for?: PaneWait[];
  display_agent?: string;
  title?: string;
  terminal_title?: string;
  restore_error?: string;
  state_labels?: Record<string, string>;
  tokens?: Record<string, string>;
  agent_session?: AgentSessionRef;
  scroll?: {
    offset_from_bottom: Integer;
    max_offset_from_bottom: Integer;
    viewport_rows: Integer;
  };
  /** User-assigned pane name from `herdr pane rename`. */
  label?: string;
  /** Terminal title with agent spinners and status glyphs stripped. */
  terminal_title_stripped?: string;
  /**
   * Present while this pane's last process tree is known to have been killed
   * for exceeding its memory limit. A killed tree exits with no status and no
   * output, so without this the pane is indistinguishable from one whose agent
   * simply finished.
   */
  memory_incident?: PaneMemoryIncident;
  /** Herdr agent.list state-change sequence, scoped to this server lifetime. */
  state_change_seq?: Integer;
  /** Session file modification time in epoch milliseconds, from the bridge. */
  last_activity_at?: Integer;
  revision: Integer;
}

/** Pane layout coordinates may include fractional cells. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutPane {
  pane_id: string;
  focused: boolean;
  rect: Rect;
}

export interface LayoutSplit {
  id: string;
  direction: "right" | "down";
  ratio: number;
  rect: Rect;
}

export interface PaneLayout {
  workspace_id: string;
  tab_id: string;
  zoomed: boolean;
  area: Rect;
  focused_pane_id: string;
  panes: LayoutPane[];
  splits: LayoutSplit[];
}

export interface FileExplorerEntry {
  name: string;
  path: string;
  type: "directory" | "file" | "symlink";
  symlink_target_type?: "directory" | "file";
  symlink_status?: "internal" | "external" | "broken";
  size: Integer;
  mtime_ms: number;
  hidden: boolean;
  ignored?: boolean;
}

export interface FileExplorerList {
  workspace_id: string;
  repo_name?: string;
  checkout_path: string;
  root: string;
  path: string;
  entries: FileExplorerEntry[];
  truncated: boolean;
}

export interface FilePreview {
  workspace_id: string;
  repo_name?: string;
  checkout_path: string;
  root: string;
  path: string;
  // Omitted for regular files; "directory" targets have no previewable
  // content and always report a null text.
  type?: "file" | "directory";
  size: Integer;
  mtime_ms: number;
  text: string | null;
  binary: boolean;
  mime_type?: string;
  image_data_url?: string;
  truncated: boolean;
  resource_revision?: Integer;
  absolute_path?: string;
  etag?: string;
  editable?: boolean;
  writable?: boolean;
  pane_id?: string;
  scope?: "workspace" | "filesystem";
}
export interface FileStat {
  workspace_id: string;
  path: string;
  absolute_path: string;
  type: "file" | "directory";
  size: Integer;
  mtime_ms: number;
  etag: string;
  writable: boolean;
}
export interface SavedFile extends FileStat {
  created: boolean;
}

export type CollaborationParticipant = {
  participant_id: string;
  display_name: string;
  color: string;
  role: "owner" | "editor" | "viewer";
  activity: "active" | "idle" | "away";
  surface: string;
  workspace_id?: string;
  tab_id?: string;
  pane_id?: string;
  typing?: boolean;
  typing_expires_at_unix_ms?: Integer;
  updated_at_unix_ms: Integer;
  expires_at_unix_ms: Integer;
  /** Opaque bridge-assigned ids; keys of the snapshot's people/devices. */
  person_id?: string;
  device_id?: string;
};

/** A `collaboration.focus` event: one participant moved (ids only). */
export type CollaborationFocus = Pick<
  CollaborationParticipant,
  "participant_id" | "workspace_id" | "tab_id" | "pane_id" | "activity"
>;

/** How the bridge recognized a device (see docs/ARCHITECTURE.md). */
export type CollaborationIdentityMatch =
  | "tailscale"
  | "tailnet-address"
  | "cookie"
  | "device-hints";

export type CollaborationPerson = {
  display_name: string;
  color: string;
  avatar_url?: string;
};

export type CollaborationDevice = {
  name: string;
  os?: string;
  match?: CollaborationIdentityMatch;
};

/** This browser's identity as resolved by the bridge (`bridge.identity`). */
export type CollaborationSelfIdentity = {
  person_id: string;
  device_id: string;
  display_name: string | null;
  custom_name: boolean;
  color: string;
  device_name: string;
  match: CollaborationIdentityMatch;
  os?: string;
  avatar_url?: string;
  login?: string;
};

export type CollaborationPaneClaim = {
  pane_id: string;
  participant_id: string;
  acquired_at_unix_ms: Integer;
  updated_at_unix_ms: Integer;
  expires_at_unix_ms: Integer;
  protected_until_unix_ms?: Integer;
};

/**
 * The page that controls a pane: it types into it and its viewport sizes it
 * (see docs/ARCHITECTURE.md). Kept by the bridge; other pages follow.
 */
export type CollaborationDisplayOwner = {
  pane_id: string;
  participant_id: string;
  /** Always false; kept for older clients. */
  pinned: boolean;
  since_unix_ms: Integer;
};

export type CollaborationSnapshot = {
  participants: CollaborationParticipant[];
  pane_claims: CollaborationPaneClaim[];
  display_owners?: CollaborationDisplayOwner[];
  lease_ttl_ms: Integer;
  people?: Record<string, CollaborationPerson>;
  devices?: Record<string, CollaborationDevice>;
  /** The server's clock when it sent this; absent from an older server. */
  server_now_unix_ms?: Integer;
};
/** Complete placements; frame deltas may omit assets already sent to that viewer. */
export interface TerminalImageAsset {
  id: string;
  width: Integer;
  height: Integer;
  format: Integer;
  data: string;
}
export interface TerminalImagePlacement {
  asset: string;
  id: Integer;
  x: Integer;
  y: Integer;
  cols: Integer;
  rows: Integer;
  sourceX: Integer;
  sourceY: Integer;
  sourceWidth: Integer;
  sourceHeight: Integer;
  offsetX: Integer;
  offsetY: Integer;
  z: Integer;
}
export interface TerminalGraphics {
  assets: TerminalImageAsset[];
  placements: TerminalImagePlacement[];
}

export interface TerminalFrameParts {
  /** One self-contained styled line per screen row, without positioning. */
  rows: string[];
  /** Starts with TERMINAL_FRAME_TAIL_MARK. */
  tail: string;
}

export interface TerminalHistoryViewport {
  revision: Integer;
  top: Integer;
  total: Integer;
  cols: Integer;
  rows: Integer;
}

export type TerminalKeyName =
  | "Backspace"
  | "Enter"
  | "Left"
  | "Right"
  | "Up"
  | "Down"
  | "Home"
  | "End"
  | "PageUp"
  | "PageDown"
  | "Tab"
  | "BackTab"
  | "Delete"
  | "Insert"
  | "Esc"
  | "Char"
  | "F";
export type TerminalKeyKind = "press" | "repeat" | "release";

/**
 * @if {"properties":{"key":{"const":"Char"}}}
 * @then {"required":["char"]}
 * @else {"if":{"properties":{"key":{"const":"F"}}},"then":{"required":["fn"]}}
 */
export type TerminalKey = {
  key: TerminalKeyName;
  /** The unshifted character on the current layout, for `Char`.
   * @minLength 1
   * @maxLength 1
   */
  char?: string;
  /** Function key number, for `F`.
   * @asType integer
   * @minimum 1
   * @maximum 24
   */
  fn?: number;
  /** The character with Shift held, when Shift is held.
   * @minLength 1
   * @maxLength 1
   */
  shifted?: string;
  /** Text the key types (plain or Shift-only keys).
   * @minLength 1
   * @maxLength 32
   */
  text?: string;
  /** crossterm bit mask: Shift=1, Control=2, Alt=4, Super=8. Defaults to zero.
   * @asType integer
   * @minimum 0
   * @maximum 15
   */
  mods?: number;
  kind?: TerminalKeyKind;
};

export interface Scope {
  connection_id: string;
  connection_generation?: Integer;
}

/** Neither requests nor replies carry a jsonrpc version member. */
export interface RpcRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
  connection_id?: string;
  connection_generation?: Integer;
}
/** @not {"required":["id"]} */
export interface FrameAckNotification extends Partial<Scope> {
  method: "terminal.frame_ack";
  params: FrameAck;
}
/** @not {"required":["error"]} */
export interface RpcSuccess extends Partial<Scope> {
  id: string;
  result: unknown;
}
export interface RpcError {
  code?: "file_conflict";
  current_etag?: string;
  message: string;
}
/** @not {"required":["result"]} */
export interface RpcFailure extends Partial<Scope> {
  /** Absent when the request could not be identified. */
  id?: string;
  error: RpcError;
}

export type ChangedRow = [Integer, string];
/** VT bytes. A sequenced repaint with a base depends on that exact frame.
 * @if {"required":["base_seq"]}
 * @then {"required":["frame_seq"]}
 * @not {"anyOf":[{"required":["rows"]},{"required":["changed"]}]}
 */
export interface ByteFrame extends FrameMetadata {
  bytes: string;
  frame_seq?: Integer;
  base_seq?: Integer;
  /** 0-based index of a progressive full-frame chunk (0 = bottom/cursor priority band). */
  chunk_index?: Integer;
  /** Total chunks in this progressive full frame. */
  chunk_total?: Integer;
}
/** @not {"anyOf":[{"required":["bytes"]},{"required":["base_seq"]},{"required":["changed"]}]} */
export interface RowFrame extends FrameMetadata, TerminalFrameParts {
  frame_seq: Integer;
}
/** @not {"anyOf":[{"required":["bytes"]},{"required":["rows"]}]} */
export interface DeltaFrame extends FrameMetadata {
  frame_seq: Integer;
  base_seq: Integer;
  changed: ChangedRow[];
  tail?: string;
}
export type WireFrame = ByteFrame | RowFrame | DeltaFrame;
export interface FrameMessage extends Scope {
  terminal: WireFrame;
}
export interface ClipboardMessage extends Scope {
  terminal_clipboard: TerminalClipboard;
}
export interface ClosedMessage extends Scope {
  terminal_closed: TerminalClosed;
}
export interface ControlMessage {
  control: BridgeControlMsg;
}
export interface MessageBoardPush {
  type: "message_board.created" | "message_board.updated";
  message_id: string;
}
export interface MessageAttachment {
  label: string;
  kind: "url" | "file";
  url?: string;
  /** Host path. Opening it uses the reader's own file access. */
  path?: string;
  preview_url?: string;
  download_url?: string;
}
export interface MessageSource {
  connection_id?: string;
  workspace_id?: string;
  pane_id?: string;
}
export interface MessageOption {
  label: string;
  description?: string;
}
export interface MessageQuestion {
  /** Key of this question's answer in the reply. */
  id: string;
  prompt: string;
  detail?: string;
  type: "single" | "multiple" | "text";
  options?: MessageOption[];
  /** Single and multiple choice: also accept an answer in the owner's words. */
  other?: boolean;
  optional?: boolean;
}
export interface BoardMessage {
  id: string;
  owner_id: string;
  title: string;
  body: string;
  /** Missing on older servers: plain text. */
  format?: "text" | "markdown";
  priority?: "low" | "normal" | "high";
  reply_requested?: boolean;
  choices?: string[];
  questions?: MessageQuestion[];
  /** A complete page drawn in a sandbox. Lists leave it out and set has_html. */
  html?: string;
  has_html?: boolean;
  /** Plain text, or a JSON object when the message has questions or a page. */
  reply?: string;
  author_label: string;
  created_at: Integer;
  updated_at: Integer;
  pinned: boolean;
  read_at: Integer | null;
  archived_at: Integer | null;
  source?: MessageSource;
  attachments: MessageAttachment[];
}
export interface MessageBoardList {
  messages: BoardMessage[];
  unread_count: Integer;
  next_cursor: string | null;
}
export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}
export interface RelaySubscription {
  endpoint: string;
  keys: PushSubscriptionKeys;
}
export interface NotificationPreferences {
  agent_finished: boolean;
  agent_needs_input: boolean;
  agent_needs_approval: boolean;
  message: boolean;
}
export interface NotificationTarget {
  connection_id: string;
  connection_generation: Integer;
  workspace_id: string;
  pane_id: string;
  tab_id?: string;
  workspace_title?: string;
  tab_title?: string;
}
export interface NotificationEvent {
  /** Opaque, single-use challenge for pane actions. */
  id: string;
  kind:
    | "agent_finished"
    | "agent_needs_input"
    | "agent_needs_approval"
    | "message";
  title: string;
  body: string;
  target?: NotificationTarget;
  agent?: string;
  choices?: string[];
  priority?: "low" | "normal" | "high";
  message_id?: string;
  reply_requested?: boolean;
}
/** Encrypted as one Web Push record for paired devices. A missing event only refreshes the badge. */
export interface NotificationPush {
  profile_id: string;
  badge: Integer;
  notification?: NotificationEvent;
}
export type ServerPush =
  | NotificationPush
  | HerdrEventMsg
  | FrameMessage
  | ClipboardMessage
  | ClosedMessage
  | ControlMessage
  | MessageBoardPush;

export type FrameAck = {
  terminal_id?: string;
  /** Cumulatively acknowledges through the displayed frame. */
  seq?: Integer;
  /** Discard the delta base and send the newest complete frame. */
  resync?: boolean;
};
export type StreamEncoding = "rows" | "ansi";
export type HostTheme = {
  appearance: "dark" | "light";
  foreground: string;
  background: string;
  cursor?: string;
  palette?: string[];
};
export interface EndpointWelcome {
  generation: Integer;
  serverVersion: string;
  methods: string[];
  capabilities: string[];
}
export interface EndpointCreationSource {
  workspace_id: string;
  tab_id: string;
  pane_id: string;
  terminal_id: string;
}
export interface AgentSessionRef {
  source: string;
  agent: string;
  kind: string;
  value: string;
}
export interface AgentInfo extends Pane {
  name?: string;
  screen_detection_skipped?: boolean;
  launch_pending?: boolean;
  interactive_ready?: boolean;
  completion_seq?: Integer;
}

export interface TerminalHistoryData {
  text: string;
  truncated: boolean;
}
/** The original candidate and the path of an existing file. */
export interface ResolvedWorkspaceFile {
  absolute_path?: string;
  type?: "file" | "directory";
  line?: Integer;
  col?: Integer;
  end_line?: Integer;
  end_col?: Integer;
  candidate: string;
  path: string;
}

// Native transcript projection of the structured host stream in shared/agentSession.ts.
// Extra item types and fields are allowed so newer hosts remain readable.
export interface ConversationInfo {
  pane_id: string;
  kind: string;
  status: string;
  model?: string;
  error?: string;
}
export interface ConversationItem {
  id: string;
  type: string;
  text?: string;
  title?: string;
  status?: string;
  output?: string;
  command?: string;
  entries?: { text: string; status: string }[];
}
export interface ConversationApproval {
  id: string;
  title: string;
  detail?: string;
  options: { id: string; label: string; kind: string }[];
}
