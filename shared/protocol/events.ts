import type {
  ConversationInfo,
  ConversationItem,
  ConversationApproval,
  CollaborationDisplayOwner,
  CollaborationFocus,
  CollaborationSnapshot,
  Integer,
  PromptDraft,
  Pane,
  PaneLayout,
  Tab,
  Workspace,
} from "./models";

/** Known payloads inside HerdrEventMsg.data. Additional event names can arrive. */
export interface Events {
  "draft.changed": PromptDraft & { client_id: string };
  /**
   * The program has had this page's input up to `seq` for a moment, and all it
   * drew since was sent before this event. A slow program may still answer later.
   */
  "terminal.input_echo": {
    terminal_id: string;
    seq: Integer;
  };
  "agent_session.event": {
    pane_id: string;
    seq: Integer;
    type: string;
    info?: ConversationInfo;
    item?: ConversationItem;
    items?: ConversationItem[];
    id?: string;
    text?: string;
    approval?: ConversationApproval;
  };
  "workspace.created": { workspace: Workspace };
  "workspace.updated": { workspace: Workspace };
  "workspace.renamed": { workspace_id: string; label: string };
  "workspace.closed": { workspace_id: string; workspace?: Workspace };
  "workspace.focused": { workspace_id: string };
  "workspace.moved": {
    workspace_id: string;
    insert_index: Integer;
    workspaces: Workspace[];
  };
  "workspace.reordered": {
    workspace_ids: string[];
    before_workspace_id?: string;
    workspaces: Workspace[];
  };
  "tab.created": { tab: Tab };
  "tab.closed": { tab_id: string; workspace_id: string };
  "tab.focused": { tab_id: string; workspace_id: string };
  "tab.renamed": { tab_id: string; workspace_id: string; label: string };
  "pane.created": { pane: Pane };
  "pane.closed": { pane_id: string; workspace_id: string };
  "pane.exited": { pane_id: string; workspace_id: string };
  "pane.focused": { pane_id: string; workspace_id: string };
  "pane.moved": {
    previous_pane_id: string;
    previous_workspace_id: string;
    previous_tab_id: string;
    pane: Pane;
    created_workspace?: Workspace;
    created_tab?: Tab;
    closed_workspace_id?: string;
    closed_tab_id?: string;
  };
  "pane.agent_detected": {
    pane_id: string;
    workspace_id: string;
    agent?: string;
    released?: boolean;
    final_status?: string;
  };
  "pane.agent_status_changed": {
    pane_id: string;
    workspace_id: string;
    agent_status: string;
    agent?: string;
    title?: string;
    display_agent?: string;
    state_labels?: Record<string, string>;
  };
  "layout.updated": { layout: PaneLayout };
  "worktree.created": { workspace: Workspace; worktree: EventWorktree };
  "worktree.opened": {
    workspace: Workspace;
    worktree: EventWorktree;
    already_open: boolean;
  };
  "worktree.removed": {
    workspace_id: string;
    workspace?: Workspace;
    worktree: EventWorktree;
    forced: boolean;
  };
  "collaboration.updated": { snapshot: CollaborationSnapshot };
  collaboration_updated: { snapshot: CollaborationSnapshot };
  "collaboration.focus": { focus: CollaborationFocus };
  "collaboration.display": { display_owners: CollaborationDisplayOwner[] };
  "session.resync_required": Record<string, never>;
  "settings.terminal_transport.updated": { surface_codecs: boolean };
}

export interface EventWorktree {
  path: string;
  branch?: string;
  label: string;
  is_bare: boolean;
  is_detached: boolean;
  is_prunable: boolean;
  is_linked_worktree: boolean;
  open_workspace_id?: string;
}
