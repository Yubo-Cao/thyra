import type { EventWorktree as ExistingWorktree } from "../../shared/protocol/generated";
export type { EventWorktree as ExistingWorktree } from "../../shared/protocol/generated";
export type {
  WorktreeInfo,
  GitStatusSummary,
  Workspace,
  WorkspaceAccess,
  WorkspaceCapability,
  Tab,
  PaneMemoryIncident,
  Pane,
  Rect,
  LayoutPane,
  LayoutSplit,
  PaneLayout,
  FileExplorerEntry,
  FileExplorerList,
  FilePreview,
} from "../../shared/protocol/generated";

export interface WorktreeList {
  type: "worktree_list";
  source: {
    repo_key: string;
    repo_name: string;
    repo_root: string;
    source_checkout_path: string;
    source_workspace_id?: string;
  };
  worktrees: ExistingWorktree[];
}

export type GitDiffKind =
  | "staged"
  | "unstaged"
  | "untracked"
  | "conflicted"
  | "branch";

export interface GitDiffEntry {
  path: string;
  old_path?: string;
  kind: GitDiffKind;
  status: string;
  additions?: number;
  deletions?: number;
}

export interface GitDiffSummary {
  workspace_id: string;
  repo_name?: string;
  root: string;
  mode?: "working" | "branch-main";
  base?: string;
  entries: GitDiffEntry[];
}

export interface GitDiffFile {
  workspace_id: string;
  root: string;
  path: string;
  kind: GitDiffKind;
  diff: string;
  truncated: boolean;
  /** Both sides of a binary image change, as data URLs, when requested. */
  old_image?: string;
  new_image?: string;
}
