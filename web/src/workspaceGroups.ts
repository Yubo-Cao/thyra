import {
  groupName,
  parentGroup,
  workspaceGroupPath,
} from "../../shared/workspaceGroup";
import type { Workspace } from "./types";
import { isWorkspacePinned } from "./workspacePins";
import { buildWorkspaceHierarchy } from "./worktree";

export type WorkspaceGroupNode = {
  kind: "group";
  path: string;
  name: string;
  nodes: WorkspaceTreeNode[];
  /** Every workspace shown beneath it, worktree children included. */
  workspaces: Workspace[];
};
export type WorkspaceTreeNode =
  | WorkspaceGroupNode
  | { kind: "workspace"; workspace: Workspace };

/** A row that can be dragged: a workspace or a whole folder. */
export type TreeItemRef = { workspaceId: string } | { group: string };
export type TreeDropPosition = "before" | "after" | "into";

export function treeItemKey(item: TreeItemRef): string {
  return "group" in item ? `group:${item.group}` : item.workspaceId;
}

/**
 * The sidebar's folders and workspaces. A folder stands where its first
 * workspace does in the shared order; pins lead their own folder. A linked
 * worktree shows under its checkout, wherever it was filed itself.
 */
export function buildWorkspaceTree(
  workspaces: Workspace[],
  pinned: ReadonlySet<string>,
) {
  const { topLevel, childrenByParent } = buildWorkspaceHierarchy(
    workspaces,
    pinned,
  );
  const nodes: WorkspaceTreeNode[] = [];
  const groups = new Map<string, WorkspaceGroupNode>();
  const groupOf = new Map<string, string>();
  const ensureGroup = (path: string): WorkspaceGroupNode => {
    let node = groups.get(path);
    if (!node) {
      node = {
        kind: "group",
        path,
        name: groupName(path),
        nodes: [],
        workspaces: [],
      };
      groups.set(path, node);
      siblings(parentGroup(path)).push(node);
    }
    return node;
  };
  const siblings = (path: string) => (path ? ensureGroup(path).nodes : nodes);

  for (const workspace of [...topLevel].sort((a, b) => a.number - b.number)) {
    const path = workspaceGroupPath(workspace.group);
    siblings(path).push({ kind: "workspace", workspace });
    const shown = [
      workspace,
      ...(childrenByParent.get(workspace.workspace_id) ?? []),
    ];
    for (const each of shown) groupOf.set(each.workspace_id, path);
    for (let at = path; at; at = parentGroup(at))
      ensureGroup(at).workspaces.push(...shown);
  }
  const leads = (node: WorkspaceTreeNode) =>
    Number(
      node.kind === "workspace" && isWorkspacePinned(pinned, node.workspace),
    );
  for (const list of [nodes, ...[...groups.values()].map((g) => g.nodes)])
    list.sort((a, b) => leads(b) - leads(a));
  return { nodes, childrenByParent, groups, groupOf };
}

export type WorkspaceTreeModel = ReturnType<typeof buildWorkspaceTree>;
