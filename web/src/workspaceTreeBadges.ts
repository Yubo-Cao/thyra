import type { Workspace } from "./types";

export function workspaceDisplayName(workspace: Workspace): string {
  return workspace.label || workspace.workspace_id;
}

/**
 * What follows a workspace's name in the tree, as herdr-app shows it: only
 * what is unusual. The repository goes when the name already says it or the
 * row sits under its repository's checkout; the branch goes when the name
 * says it or it is `main`/`master`, where nearly every checkout is.
 * "config · spike", "config", "spike", or "".
 */
export function workspaceGitTail(workspace: Workspace, nested = false): string {
  const info = workspace.worktree;
  if (!info) return "";
  const name = workspaceDisplayName(workspace).trim().toLowerCase();
  const same = (text: string) => text.trim().toLowerCase() === name;
  const raw = info.git_status?.branch?.trim() ?? "";
  const branch =
    !raw || same(raw) || raw === "main" || raw === "master" ? "" : raw;
  const repo =
    nested || !info.repo_name || same(info.repo_name) ? "" : info.repo_name;
  return [repo, branch].filter(Boolean).join(" · ");
}
