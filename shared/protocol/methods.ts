import type {
  BoardMessage,
  MessageBoardList,
  ConversationInfo,
  ConversationItem,
  ConversationApproval,
  ResolvedWorkspaceFile,
  TerminalHistoryData,
  AgentInfo,
  CollaborationDisplayOwner,
  CollaborationPaneClaim,
  CollaborationParticipant,
  CollaborationSelfIdentity,
  CollaborationSnapshot,
  ConnectionSummary,
  EndpointCreationSource,
  EndpointWelcome,
  FileExplorerList,
  FilePreview,
  FileStat,
  SavedFile,
  FrameAck,
  HostTheme,
  Integer,
  NotificationPreferences,
  RelaySubscription,
  DraftTarget,
  DraftImage,
  PromptDraft,
  Pane,
  PaneLayout,
  StreamEncoding,
  Tab,
  TerminalKey,
  Workspace,
} from "./models";

/** Field names here are the actual JSON keys, including legacy camelCase results. */
type Empty = Record<string, never>;
type Ok = { ok: boolean };
type HerdrOk = { type: "ok" };
type PaneId = { pane_id: string };
type TerminalTarget = { terminal_id?: string };
type WorkspaceFilter = { workspace_id?: string };
type Direction = "left" | "right" | "up" | "down";
type SplitDirection = "right" | "down";
type LayoutChange = { changed: boolean; reason?: string; layout: PaneLayout };
type CreateParams = {
  cwd?: string;
  label?: string;
  focus?: boolean;
  env?: Record<string, string>;
};

export type DeviceHints = {
  platform?: string;
  language?: string;
  timezone?: string;
  standalone?: boolean;
};
type FileLocation = {
  pane_id?: string;
  workspace_id: string;
  path: string;
  scope?: "filesystem" | "workspace";
};
/** Numbers a page's input, rising, to be told by `terminal.input_echo` when the screen reflects it. */
type InputNumber = { seq?: Integer };
type DisplayOwners = { display_owners: CollaborationDisplayOwner[] };
type SnapshotResult = {
  type?: "collaboration_snapshot";
  snapshot: CollaborationSnapshot;
};

/**
 * One entry per RPC. The first sentence documents the operation. Failures are
 * returned as RpcFailure (including authorization, routing and Herdr errors).
 */
export interface Methods {
  /**
   * Read the caller's prompt for a live terminal. Missing drafts have empty text and images.
   * @throws Requires input access and a matching terminal instance.
   */
  "draft.get": {
    params: DraftTarget;
    result: PromptDraft;
  };
  /**
   * Replace the caller's prompt. Empty text clears the draft.
   * @throws Requires input access, a matching terminal, valid images and at most 256 KiB of UTF-8 text.
   */
  "draft.set": {
    params: DraftTarget & {
      text: string;
      images: DraftImage[];
      client_id: string;
    };
    result: PromptDraft;
  };
  /** Start a configured agent in a folder, optionally targeting a specific open workspace. */
  "launcher.launch": {
    params: {
      path: string;
      agent: "claude" | "codex" | "cursor";
      view?: "gui" | "terminal";
      workspace_id?: string;
    };
    result: { pane_id: string; start_error?: string };
  };
  /** Read a pane's conversation and follow sequenced changes until unsubscribe. */
  "agent_session.subscribe": {
    params: PaneId;
    result: {
      info: ConversationInfo;
      items: ConversationItem[];
      approvals: ConversationApproval[];
      seq: Integer;
    };
  };
  /** Stop following this conversation. */
  "agent_session.unsubscribe": { params: PaneId; result: Ok };
  /** Submit a prompt to a live conversation. */
  "agent_session.send": { params: PaneId & { text: string }; result: Ok };
  /** Stop the current turn. */
  "agent_session.interrupt": { params: PaneId; result: Ok };
  /** Answer a pending question using one of the host's current options. */
  "agent_session.approve": {
    params: PaneId & { approval_id: string; option_id: string };
    result: Ok;
  };
  /** Return this bridge's VAPID public key for notification pairing. */
  "bridge.notifications_key": {
    params: Empty;
    result: { applicationServerKey?: string };
  };
  /** Subscribe this socket and refresh its optional Web Push registration. */
  "bridge.notifications_register": {
    params: {
      device_id: string;
      profile_id: string;
      subscription?: RelaySubscription;
      preferences: NotificationPreferences;
      foreground: boolean;
      viewing: string[];
    };
    result: { badge: Integer; relay: boolean };
  };
  /** Report this browser subscription's currently visible pane, if any. */
  "bridge.notifications_view": {
    params: { endpoint: string; connection_id?: string; pane_id?: string };
    result: Ok;
  };
  /** Open a notification in the owner inbox and mark the message read. */
  "bridge.message_open": {
    params: { message_id: string };
    result: BoardMessage;
  };
  /** Answer an owner inbox message once and mark it read. */
  "bridge.message_reply": {
    params: { message_id: string; reply: string };
    result: Ok;
  };
  /** List the caller's inbox, pinned first and then newest first. */
  "message_board.list": {
    params: { archived?: boolean; limit?: Integer; cursor?: string };
    result: MessageBoardList;
  };
  /** Pin, archive or mark one inbox message. */
  "message_board.update": {
    params: {
      id: string;
      pinned?: boolean;
      read?: boolean;
      archived?: boolean;
    };
    result: BoardMessage;
  };
  /** Respond only while the referenced agent prompt remains unchanged. */
  "pane.notification_action": {
    params: {
      pane_id: string;
      notification_id: string;
      action: "approve" | "deny" | "reply";
      text?: string;
    };
    result: Ok;
  };
  /** Round-trip heartbeat, answered by the bridge process. */
  "bridge.ping": { params: Empty; result: Ok };
  /** Identify this socket's person and device. Fails when its identity is unavailable.
   * @throws The bridge could not identify this client.
   */
  "bridge.identity": {
    params: {
      hints?: DeviceHints;
      legacy_profile?: { display_name?: string; color?: string };
    };
    result: { identity: CollaborationSelfIdentity; migrated: boolean };
  };
  /** Report clients, devices, attached terminals and the caller's visible connections. */
  "bridge.status": {
    params: Empty;
    result: {
      clients: Integer;
      devices: Integer;
      terminals: { terminal_id: string; viewers: Integer }[];
      default_connection_id: string;
      connections: ConnectionSummary[];
    };
  };
  /** List connection profiles visible to the principal. Use their current generations on scoped calls. */
  "connections.list": {
    params: Empty;
    result: { default_connection_id: string; connections: ConnectionSummary[] };
  };

  /** List visible workspaces enriched with checkout status and endpoint advertisements. */
  "workspace.list": {
    params: Empty;
    result: {
      type?: "workspace_list";
      workspaces: Workspace[];
      endpoint_availability?: Record<string, EndpointWelcome | null>;
    };
  };
  /** Create a workspace. An attached browser source must still refer to the same pane.
   * @throws Herdr could not create the workspace, or the browser source moved or disconnected.
   */
  "workspace.create": {
    params: CreateParams & {
      /** The folder to file it in (see `workspace.arrange`). */
      group?: string;
      source_workspace_id?: string;
      browser_source?: EndpointCreationSource | null;
    };
    result: {
      type?: "workspace_created";
      workspace: Workspace;
      tab: Tab;
      root_pane: Pane;
    };
  };
  /** Rename the identified workspace.
   * @throws The workspace no longer exists.
   */
  "workspace.rename": {
    params: { workspace_id: string; label: string };
    result: { type?: "workspace_info"; workspace: Workspace };
  };
  /** File workspaces in folders and reorder them. A folder is a `/`-separated path
   * that exists while a workspace is filed under it; "" is the top level.
   * With `before_workspace_id` the listed workspaces also move, in the listed
   * order, in front of that one, or to the end when it is null.
   * With the capability `workspace_parent`, `parent` nests a workspace in
   * another one, whose folder it then shares; "" takes it out. Left out, it
   * stays nested unless its folder is no longer its parent's. What is nested in
   * a workspace moves with it, and moves up when that workspace closes.
   * @throws A listed workspace or parent no longer exists, or a workspace would
   * be inside itself.
   */
  "workspace.arrange": {
    params: {
      workspaces: Array<{
        workspace_id: string;
        group: string;
        parent?: string;
      }>;
      before_workspace_id?: string | null;
    };
    result: HerdrOk;
  };
  /** Close a workspace. Herdr can require explicit confirmation to close a group.
   * @throws The workspace belongs to a group that must be closed explicitly.
   */
  "workspace.close": {
    params: { workspace_id: string; close_group?: boolean };
    result: HerdrOk;
  };
  /** List tabs, optionally within one workspace. */
  "tab.list": {
    params: WorkspaceFilter;
    result: { type?: "tab_list"; tabs: Tab[] };
  };
  /** Create a tab and its root pane. A browser source must belong to the target workspace.
   * @throws The workspace or attached creation source is unavailable.
   */
  "tab.create": {
    params: CreateParams &
      WorkspaceFilter & { browser_source?: EndpointCreationSource };
    result: { type?: "tab_created"; tab: Tab; root_pane: Pane };
  };
  /** List panes and their current terminal identities. */
  "pane.list": {
    params: WorkspaceFilter;
    result: { type?: "pane_list"; panes: Pane[] };
  };
  /** Read the target tab's split geometry in terminal cells. */
  "pane.layout": {
    params: { pane_id?: string };
    result: { type?: "pane_layout"; layout: PaneLayout };
  };
  /** Split beside the target pane. Herdr uses target_pane_id for the split target.
   * @throws The target pane or requested working directory is unavailable.
   */
  "pane.split": {
    params: CreateParams &
      WorkspaceFilter & {
        target_pane_id?: string;
        direction: SplitDirection;
        ratio?: number;
      };
    result: { type?: "pane_info"; pane: Pane };
  };
  /** Set the pane's custom label. A null label clears it.
   * @throws The named pane no longer exists.
   */
  "pane.rename": {
    params: PaneId & { label: string | null };
    result: { type?: "pane_info"; pane: Pane };
  };
  /** Close a pane and its terminal.
   * @throws The named pane no longer exists.
   */
  "pane.close": { params: PaneId; result: HerdrOk };
  /** Move a split boundary in the given direction and return the resulting layout.
   * @throws The pane or resize direction is invalid.
   */
  "pane.resize": {
    params: { pane_id?: string; direction: Direction; amount?: number };
    result: {
      type?: "pane_resize";
      resize: LayoutChange & PaneId & { focused_pane_id: string };
    };
  };
  /** Zoom or restore the pane. The default mode toggles. */
  "pane.zoom": {
    params: { pane_id?: string; mode?: "toggle" | "on" | "off" };
    result: {
      type?: "pane_zoom";
      zoom: LayoutChange &
        PaneId & {
          focused_pane_id: string;
          zoomed: boolean;
          zoom_changed: boolean;
          focus_changed: boolean;
        };
    };
  };
  /** Exchange two named panes. The bridge rejects directional swaps.
   * @throws Both source_pane_id and target_pane_id must name visible panes.
   */
  "pane.swap": {
    params: { source_pane_id: string; target_pane_id: string };
    result: {
      type?: "pane_swap";
      swap: LayoutChange & {
        source_pane_id: string;
        target_pane_id?: string;
        focused_pane_id: string;
      };
    };
  };
  /** Move a pane beside another pane of its tab (`tab`), or with the capability
   * `pane_move_workspace` to the end of a workspace (`workspace`): the only pane
   * of its tab brings the tab, one of a split gets its own. Its program keeps
   * running. A workspace left empty closes. Only instance admins may name a
   * workspace.
   * @throws The pane, target pane or workspace no longer exists.
   */
  "pane.move": {
    params: PaneId & {
      focus?: boolean;
      destination: {
        type: "tab" | "workspace";
        tab_id?: string;
        target_pane_id?: string;
        split?: SplitDirection;
        position?: "before" | "after";
        workspace_id?: string;
      };
    };
    result: {
      type?: "pane_move";
      move_result: { changed: boolean; pane: Pane; target_layout: PaneLayout };
    };
  };
  /** Focus the neighboring pane, returning whether focus moved.
   * @throws The pane or direction is invalid.
   */
  "pane.focus_direction": {
    params: { pane_id?: string; direction: Direction };
    result: {
      type?: "pane_focus_direction";
      focus: LayoutChange & {
        source_pane_id: string;
        focused_pane_id?: string;
      };
    };
  };
  /** Send literal text to the addressed pane.
   * @throws The pane is unavailable or another participant holds its input claim.
   */
  "pane.send_text": { params: PaneId & { text: string }; result: HerdrOk };
  /** Send paste or typed text and/or named keys in order using the pane's input modes.
   * @throws The pane is unavailable or another participant holds its input claim.
   */
  "pane.send_input": {
    params: PaneId & {
      text?: string;
      keys?: string[];
      /** When false, write `text` as plain typed bytes instead of bracketed paste. Default true. */
      paste?: boolean;
      /** Require live bracketed-paste mode (DECSET 2004) before writing any bytes. */
      require_bracketed_paste?: boolean;
    };
    result: HerdrOk;
  };
  /** List agents, with last_activity_at when a native session file could be identified. */
  "agent.list": {
    params: Empty;
    result: { type?: "agent_list"; agents: AgentInfo[] };
  };

  /** Open a viewport. With frame_delta or explicit encoding, acknowledge sequenced frames. Stale terminal identities fail and may receive terminal_closed.
   * @throws Missing terminal_id, invalid surface dimensions or encoding, and failed endpoint negotiation are errors.
   */
  "terminal.attach": {
    params: {
      terminal_id: string;
      pane_id?: string;
      cols?: Integer;
      rows?: Integer;
      surface_cols?: Integer;
      surface_rows?: Integer;
      /** Follow the shared grid without claiming geometry until this page takes the display. */
      preserve_size?: boolean;
      /** `take` when a person opens the pane: control it unless another client is typing there. `join` only resumes this device's own claim. Applies before the first frame and respects edit access. */
      display?: "take" | "join";
      follow?: boolean;
      host_theme?: HostTheme;
      frame_delta?: boolean;
      /** Last applied row frame retained for this terminal. A miss repaints in full. */
      resume_seq?: Integer;
      /** Keep a silent player ready while attached to a writable local pane. */
      prepare_mic?: boolean;
      encoding?: StreamEncoding;
      min_frame_interval_ms?: FrameInterval;
      /** Enable scroll-region, sub-row cell-span, and minimal-SGR VT deltas (plus ansi resume_seq). */
      delta_v2?: boolean;
      /** Stream large full repaints in bottom/cursor-first chunks up to this byte budget (0 disables). */
      chunk_bytes?: ChunkBytes;
      /** Deliver frames as compact binary WS frames (0x01) and accept compact binary acks (0x02). */
      binary?: boolean;
      /** Enable server RTT-aware adaptive congestion control, input boost, and spinner throttling. */
      adaptive?: boolean;
      /** With terminal_local_history: lines of main-screen history above the screen in every full paint, to seed this viewer's own scrollback. */
      history_lines?: AttachHistoryLines;
    };
    result: {
      ok: boolean;
      endpoint: EndpointWelcome | null;
      controls_display?: boolean;
    };
  };
  /** Grant a host mic channel. With remote_mic_start, start after authorization in the same request. */
  "terminal.remote_mic": {
    params: {
      terminal_id: string;
      mode?: "agent" | "dictate";
      start?: boolean;
    };
    result: { channel: Integer };
  };
  /** Release this viewer's attachment. Omitting terminal_id selects its most recent attachment. */
  "terminal.detach": { params: TerminalTarget; result: Ok };
  /** Configure an attached sequenced stream. A changed encoding or resync starts with a complete repaint. An absent stream returns ok=false.
   * @throws Invalid encoding, interval, paused or resync values fail before changing the stream.
   */
  "terminal.stream": {
    params: TerminalTarget & {
      encoding?: StreamEncoding;
      min_frame_interval_ms?: FrameInterval;
      paused?: boolean;
      resync?: boolean;
      delta_v2?: boolean;
      chunk_bytes?: ChunkBytes;
      binary?: boolean;
      adaptive?: boolean;
    };
    result: { ok: boolean; minIntervalMs?: Integer; paused?: boolean };
  };
  /** Write nonempty standard base64 input. Malformed data or a missing attachment fails.
   * @throws Invalid base64, empty input or a missing attachment fails.
   */
  "terminal.input": {
    params: TerminalTarget & { data: Base64Input } & InputNumber;
    result: Ok;
  };
  /** Send 1 to 256 semantic keys. Herdr encodes them for the pane's keyboard mode. Invalid keys fail.
   * @throws Malformed key events or a missing attachment fails.
   */
  "terminal.key": {
    params: TerminalTarget & { keys: TerminalKeys } & InputNumber;
    result: Ok;
  };
  /** Resize a pane viewport. Another display owner or sizing viewer can cause a successful skip.
   * @throws The terminal is detached or its attachment changed.
   */
  "terminal.resize": {
    params: TerminalTarget & { cols?: Integer; rows?: Integer };
    result: {
      ok: boolean;
      skipped?: boolean;
      reason?: "follow" | "display_owner";
    };
  };
  /** Deliver a wheel or page key to the pane, or scroll its history. Missing attachments fail.
   * @throws No live terminal is attached.
   */
  "terminal.scroll": {
    params: TerminalTarget & {
      direction?: "up" | "down";
      lines?: Integer;
      column?: Integer;
      row?: Integer;
      source?: "wheel" | "page-key" | "history";
    };
    result: Ok;
  };
  /** Acknowledge frame_seq in seq or request a complete repaint with resync. May omit id when terminal_frame_ack_notify is true. */
  "terminal.frame_ack": { params: FrameAck; result: Ok };
  /** Take control of a pane on input or an explicit request: its input claim and its size move to this page together. Join after reconnect without displacing the controller. Release gives control up. Detach and disconnect keep the grid. Pin is a deprecated alias of take.
   * @throws The device, pane or action is unavailable.
   */
  "terminal.display": {
    params: PaneId & {
      action: "pin" | "take" | "join" | "release";
      /** Legacy: automatic releases are ignored; takes treat it as absent. */
      automatic?: boolean;
    };
    result: DisplayOwners;
  };
  /** Focus an attached terminal unless another device owns its display.
   * @throws The terminal is detached or the attachment changed during focus.
   */
  "terminal.focus": {
    params: TerminalTarget;
    result: { ok: boolean; skipped?: boolean };
  };
  /** Read local-view scrollback as ANSI text. Lines must be between 1 and 1000.
   * @throws The pane, history reader or requested line count is invalid.
   */
  "terminal.history": {
    params: PaneId & { lines?: HistoryLines };
    result: TerminalHistoryData;
  };
  /** Read up to 200 plain-text lines without sending pane input.
   * @throws The pane, preview reader or requested line count is invalid.
   */
  "terminal.preview_text": {
    params: PaneId & { lines?: PreviewLines };
    result: TerminalHistoryData;
  };
  /** Set host colors for the attached viewer. Invalid foreground, background or appearance fails.
   * @throws Appearance or RGB colors are invalid.
   */
  "terminal.host_theme": { params: HostTheme; result: Ok };
  /** Resolve the link under a zero-based cell of link_frame. A stale frame or out-of-range cell fails.
   * @throws The frame changed, the cell is outside the viewport, or the terminal is detached.
   */
  "terminal.link.resolve": {
    params: TerminalTarget & { frame: string; row: Integer; col: Integer };
    result: {
      uri?: string | null;
      url: string | null;
      regions: { row: Integer; start_col: Integer; end_col: Integer }[];
    };
  };

  /** Read the current presence and pane-control snapshot. */
  "collaboration.list": { params: Empty; result: SnapshotResult };
  /** Refresh this socket's presence. The bridge assigns identity and role. */
  "collaboration.update": {
    params: Partial<CollaborationParticipant>;
    result: SnapshotResult;
  };
  /** Try to take control of a pane. An existing protected claim may deny takeover. */
  "collaboration.claim": {
    params: PaneId & {
      participant_id?: string;
      takeover?: boolean;
      protect_ms?: Integer;
    };
    result: {
      type?: "collaboration_claim";
      granted: boolean;
      claim: CollaborationPaneClaim;
    };
  };
  /** Release this participant's pane claim. */
  "collaboration.release": {
    params: PaneId & { participant_id?: string };
    result: { type?: "collaboration_released"; released: boolean };
  };
  /** List one directory in the checkout or host filesystem.
   * @throws The workspace or requested directory is unavailable.
   */
  "file.list": {
    params: {
      workspace_id: string;
      path?: string;
      scope?: "filesystem" | "workspace";
      pane_id?: string;
      show_hidden?: boolean;
      preview?: boolean;
    };
    result: FileExplorerList;
  };
  /** Read a bounded file preview from the selected workspace or host path.
   * @throws The workspace, path or preview is unavailable.
   */
  "file.read": {
    params: FileLocation & { inspector?: boolean };
    result: FilePreview;
  };
  /** Inspect the current file version without downloading its contents.
   * @throws The requested path is unavailable.
   */
  "file.stat": {
    params: FileLocation;
    result: FileStat;
  };
  /** Save UTF-8 text with an optimistic version check.
   * @throws file_conflict includes current_etag when the target still exists.
   */
  "file.write": {
    params: FileLocation & {
      content: string;
      expected_etag: string;
      force?: boolean;
    };
    result: SavedFile;
  };
  /** Store a bounded PNG or JPEG on the pane host.
   * @throws Invalid image, missing pane or denied input.
   */
  "pane.attach_image": {
    params: PaneId & { image_base64: string };
    result: { path: string };
  };
  /** Resolve candidate paths from terminal output to existing files.
   * @throws The workspace directory is unavailable.
   */
  "file.resolve": {
    params: {
      workspace_id: string;
      paths: string[];
      pane_id?: string;
      scope?: "workspace" | "filesystem";
    };
    result: {
      workspace_id: string;
      checkout_path?: string;
      files: ResolvedWorkspaceFile[];
    };
  };
}

/** @asType integer
 * @minimum 0
 * @maximum 10000
 */
type FrameInterval = number;
/** @asType integer
 * @minimum 0
 * @maximum 65536
 */
type ChunkBytes = number;
/** @asType integer
 * @minimum 1
 * @maximum 1000
 */
type HistoryLines = number;
/** @asType integer
 * @minimum 0
 * @maximum 10000
 */
type AttachHistoryLines = number;
/** @asType integer
 * @minimum 1
 * @maximum 200
 */
type PreviewLines = number;
/** @minItems 1
 * @maxItems 256
 */
type TerminalKeys = TerminalKey[];
/** @minLength 4
 * @pattern ^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$
 */
type Base64Input = string;
