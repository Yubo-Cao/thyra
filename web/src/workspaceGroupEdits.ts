// What filing, dragging and renaming in the workspace tree ask of the server.
// Loaded with the first menu or drag, not with the tree.
import type { RpcParams } from "../../shared/protocol/generated";
import {
  groupName,
  parentGroup,
  STANDALONE_SPACE_ID,
  workspaceGroupPath,
} from "../../shared/workspaceGroup";
import type { Workspace } from "./types";
import {
  type TreeDropPosition,
  type TreeItemRef,
  treeItemKey,
  type WorkspaceTreeModel,
} from "./workspaceGroups";

export type Arrangement = RpcParams<"workspace.arrange">;

export function groupContains(folder: string, path: string): boolean {
  return !folder || path === folder || path.startsWith(`${folder}/`);
}

/** `path` after its folder `from` became `to`. */
function rebaseGroup(path: string, from: string, to: string): string {
  return workspaceGroupPath(`${to}/${path.slice(from.length)}`);
}

/** Every folder's path, parents first. */
export function workspaceGroupPaths(workspaces: readonly Workspace[]) {
  const paths = new Set<string>();
  for (const workspace of workspaces)
    for (let at = workspaceGroupPath(workspace.group); at; at = parentGroup(at))
      paths.add(at);
  return [...paths].sort((a, b) => a.localeCompare(b));
}

/** Put a workspace (with its worktrees) or a folder's contents under `to`. */
function refile(tree: WorkspaceTreeModel, item: TreeItemRef, to: string) {
  if ("group" in item) {
    return (tree.groups.get(item.group)?.workspaces ?? []).map((workspace) => ({
      workspace_id: workspace.workspace_id,
      group: rebaseGroup(
        tree.groupOf.get(workspace.workspace_id) ?? "",
        item.group,
        to,
      ),
    }));
  }
  if (item.workspaceId === STANDALONE_SPACE_ID) return [];
  const children = tree.childrenByParent.get(item.workspaceId) ?? [];
  return [item.workspaceId, ...children.map((w) => w.workspace_id)].map(
    (workspace_id) => ({ workspace_id, group: to }),
  );
}

/** File `item` in the folder `to`, or rename, nest or dissolve a folder. */
export function moveToGroup(
  tree: WorkspaceTreeModel,
  item: TreeItemRef,
  to: string,
): Arrangement | null {
  return changedOnly(tree, refile(tree, item, workspaceGroupPath(to)));
}

/**
 * What dropping `item` on `target` does; null when nothing would change or a
 * folder would land inside itself. A null target is the end of the top level.
 */
export function dropInTree(
  tree: WorkspaceTreeModel,
  workspaces: readonly Workspace[],
  item: TreeItemRef,
  target: TreeItemRef | null,
  position: TreeDropPosition,
): Arrangement | null {
  if (target && treeItemKey(item) === treeItemKey(target)) return null;
  const folder = !target
    ? ""
    : "workspaceId" in target
      ? (tree.groupOf.get(target.workspaceId) ?? "")
      : position === "into"
        ? target.group
        : parentGroup(target.group);
  if ("group" in item && groupContains(item.group, folder)) return null;
  const moved = refile(
    tree,
    item,
    "group" in item ? `${folder}/${groupName(item.group)}` : folder,
  );
  if (moved.length === 0) return null;

  const order = [...workspaces]
    .sort((a, b) => a.number - b.number)
    .map((workspace) => workspace.workspace_id);
  const moving = new Set(moved.map((each) => each.workspace_id));
  const rest = order.filter((id) => !moving.has(id));
  const members = !target
    ? []
    : "workspaceId" in target
      ? [target.workspaceId]
      : (tree.groups.get(target.group)?.workspaces ?? []).map(
          (workspace) => workspace.workspace_id,
        );
  const at = members.map((id) => rest.indexOf(id)).filter((each) => each >= 0);
  // Taking a folder's only workspace out leaves nothing to stand beside.
  if (target && at.length === 0) return changedOnly(tree, moved);
  const index = !target
    ? rest.length
    : position === "before"
      ? Math.min(...at)
      : Math.max(...at) + 1;
  const next = [...rest];
  next.splice(index, 0, ...moved.map((each) => each.workspace_id));
  if (next.every((id, i) => id === order[i])) return changedOnly(tree, moved);
  return { workspaces: moved, before_workspace_id: rest[index] ?? null };
}

function changedOnly(
  tree: WorkspaceTreeModel,
  moved: Arrangement["workspaces"],
): Arrangement | null {
  return moved.some(
    (each) => tree.groupOf.get(each.workspace_id) !== each.group,
  )
    ? { workspaces: moved }
    : null;
}
