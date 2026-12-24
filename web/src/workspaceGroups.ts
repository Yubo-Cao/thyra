import {
  groupName,
  parentGroup,
  workspaceGroupPath,
  workspaceParents,
} from "../../shared/workspaceGroup";
import type { Workspace } from "./types";
import { isWorkspacePinned } from "./workspacePins";
import { buildWorkspaceHierarchy } from "./worktree";

export type WorkspaceGroupNode = {
  kind: "group";
  path: string;
  name: string;
  nodes: WorkspaceTreeNode[];
  /** Every workspace shown beneath it, to any depth. */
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
 * workspace does in the shared order; pins lead their own folder. A nested
 * workspace shows under its parent and, unless nested elsewhere, a linked
 * worktree under its checkout, wherever it was filed itself.
 */
export function buildWorkspaceTree(
  workspaces: Workspace[],
  pinned: ReadonlySet<string>,
) {
  const checkoutOf = new Map<string, string>();
  for (const [checkout, linked] of buildWorkspaceHierarchy(workspaces, pinned)
    .childrenByParent)
    for (const { workspace_id } of linked)
      checkoutOf.set(workspace_id, checkout);
  /** The workspace each one shows under, nested there or as its worktree. */
  const parentOf = workspaceParents(
    workspaces.map(({ workspace_id, parent }) => ({
      id: workspace_id,
      parent,
    })),
  );
  // A checkout nested in its own worktree stays there.
  for (const [id, checkout] of checkoutOf)
    if (!parentOf.has(id) && !isWithin(parentOf, checkout, id))
      parentOf.set(id, checkout);
  const pinFirst = (a: Workspace, b: Workspace) =>
    Number(isWorkspacePinned(pinned, b)) - Number(isWorkspacePinned(pinned, a));
  const inOrder = [...workspaces].sort((a, b) => a.number - b.number);
  const childrenByParent = new Map<string, Workspace[]>();
  for (const workspace of inOrder) {
    const parent = parentOf.get(workspace.workspace_id);
    if (!parent) continue;
    const children = childrenByParent.get(parent);
    if (children) children.push(workspace);
    else childrenByParent.set(parent, [workspace]);
  }
  for (const children of childrenByParent.values()) children.sort(pinFirst);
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

  for (const workspace of inOrder) {
    if (parentOf.has(workspace.workspace_id)) continue;
    const path = workspaceGroupPath(workspace.group);
    siblings(path).push({ kind: "workspace", workspace });
    const shown = [
      workspace,
      ...nestedIn(childrenByParent, workspace.workspace_id),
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
  return { nodes, childrenByParent, parentOf, checkoutOf, groups, groupOf };
}

/** Every workspace shown under `id`, to any depth, in the tree's order. */
export function nestedIn(
  childrenByParent: ReadonlyMap<string, Workspace[]>,
  id: string,
): Workspace[] {
  return (childrenByParent.get(id) ?? []).flatMap((child) => [
    child,
    ...nestedIn(childrenByParent, child.workspace_id),
  ]);
}

/** Whether `id` is `outer` or shows somewhere under it. */
export function isWithin(
  parentOf: ReadonlyMap<string, string>,
  id: string,
  outer: string,
): boolean {
  for (let at: string | undefined = id; at; at = parentOf.get(at))
    if (at === outer) return true;
  return false;
}

export type WorkspaceTreeModel = ReturnType<typeof buildWorkspaceTree>;
