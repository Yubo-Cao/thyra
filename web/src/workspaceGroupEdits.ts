// What filing, dragging and renaming in the workspace tree ask of the server.
// Loaded with the first menu or drag, not with the tree.
import type { RpcParams } from "../../shared/protocol/generated";
import {
  groupName,
  outermostWorkspace,
  parentGroup,
  STANDALONE_SPACE_ID,
  workspaceGroupPath,
  workspaceParents,
} from "../../shared/workspaceGroup";
import type { Workspace } from "./types";
import { workspaceDisplayName } from "./workspaceTreeBadges";
import {
  isWithin,
  nestedIn,
  type TreeDropPosition,
  type TreeItemRef,
  treeItemKey,
  type WorkspaceTreeModel,
  type WorkspaceTreeNode,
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

/**
 * Put a workspace, with all that shows under it, or a folder's contents in the
 * folder `to`. The workspace itself is nested in `parent`, or in none.
 */
function refile(
  tree: WorkspaceTreeModel,
  item: TreeItemRef,
  to: string,
  parent = "",
): Arrangement["workspaces"] {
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
  return [
    {
      workspace_id: item.workspaceId,
      group: to,
      // A worktree is under its checkout without being nested there.
      parent: tree.checkoutOf.get(item.workspaceId) === parent ? "" : parent,
    },
    ...nestedIn(tree.childrenByParent, item.workspaceId).map(
      ({ workspace_id }) => ({ workspace_id, group: to }),
    ),
  ];
}

/**
 * File `item` in the folder `to`, out of any workspace it was nested in, or
 * rename, nest or dissolve a folder.
 */
export function moveToGroup(
  tree: WorkspaceTreeModel,
  item: TreeItemRef,
  to: string,
): Arrangement | null {
  return changedOnly(tree, refile(tree, item, workspaceGroupPath(to)));
}

/**
 * What dropping `item` on `target` does; null when nothing would change or it
 * cannot go there. A workspace lands beside the target, sharing its parent, or
 * last inside it. A null target is the end of the top level.
 */
export function dropInTree(
  tree: WorkspaceTreeModel,
  workspaces: readonly Workspace[],
  item: TreeItemRef,
  target: TreeItemRef | null,
  position: TreeDropPosition,
): Arrangement | null {
  if (target && treeItemKey(item) === treeItemKey(target)) return null;
  const beside = target && "workspaceId" in target ? target.workspaceId : "";
  const nesting = !!beside && position === "into";
  const parent = nesting ? beside : (tree.parentOf.get(beside) ?? "");
  if ("group" in item) {
    // Folders hold workspaces, never the other way around.
    if (parent) return null;
  } else {
    const from = tree.parentOf.get(item.workspaceId) ?? "";
    if (
      parent === STANDALONE_SPACE_ID ||
      isWithin(tree.parentOf, beside, item.workspaceId) ||
      // Already last in there.
      (nesting &&
        parent === from &&
        tree.childrenByParent.get(parent)?.at(-1)?.workspace_id ===
          item.workspaceId) ||
      // Not nested, a worktree only ever shows under its checkout.
      (!parent && from && from === tree.checkoutOf.get(item.workspaceId))
    )
      return null;
  }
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
    parent,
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
      ? [
          beside,
          ...(nesting
            ? nestedIn(tree.childrenByParent, beside).map((w) => w.workspace_id)
            : []),
        ]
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
    ({ workspace_id, group, parent }) =>
      tree.groupOf.get(workspace_id) !== group ||
      (parent !== undefined && parent !== nestParent(tree, workspace_id)),
  )
    ? { workspaces: moved }
    : null;
}

/** The workspace `id` was nested in, "" when it only sits under its checkout. */
function nestParent(tree: WorkspaceTreeModel, id: string): string {
  const parent = tree.parentOf.get(id);
  return !parent || parent === tree.checkoutOf.get(id) ? "" : parent;
}

/** What choosing `to` for `item` in the move dialog does. */
export function moveInto(
  tree: WorkspaceTreeModel,
  workspaces: readonly Workspace[],
  item: TreeItemRef,
  to: TreeItemRef,
): Arrangement | null {
  if ("workspaceId" in to)
    return dropInTree(tree, workspaces, item, to, "into");
  return moveToGroup(
    tree,
    item,
    "group" in item ? `${to.group}/${groupName(item.group)}` : to.group,
  );
}

export type MoveChoice = { to: TreeItemRef; name: string; depth: number };

/** Where the move dialog can put `item`; with `nesting`, workspaces too. */
export function moveChoices(
  tree: WorkspaceTreeModel,
  workspaces: readonly Workspace[],
  item: TreeItemRef,
  nesting: boolean,
): MoveChoice[] {
  if ("group" in item || !nesting)
    return workspaceGroupPaths(workspaces)
      .filter((path) => !("group" in item) || !groupContains(item.group, path))
      .map((path) => ({
        to: { group: path },
        name: groupName(path),
        depth: path.split("/").length,
      }));
  const inside = (nodes: WorkspaceTreeNode[], depth: number): MoveChoice[] =>
    nodes.flatMap((node) =>
      node.kind === "group"
        ? [
            { to: { group: node.path }, name: node.name, depth },
            ...inside(node.nodes, depth + 1),
          ]
        : nested(node.workspace, depth),
    );
  const nested = (workspace: Workspace, depth: number): MoveChoice[] => {
    const { workspace_id } = workspace;
    if (
      workspace_id === item.workspaceId ||
      workspace_id === STANDALONE_SPACE_ID
    )
      return [];
    const children = tree.childrenByParent.get(workspace_id) ?? [];
    return [
      {
        to: { workspaceId: workspace_id },
        name: workspaceDisplayName(workspace),
        depth,
      },
      ...children.flatMap((child) => nested(child, depth + 1)),
    ];
  };
  return inside(tree.nodes, 1);
}

/** The list as the server leaves it after `arrangement`, to show meanwhile. */
export function arrangedWorkspaces(
  workspaces: readonly Workspace[],
  { workspaces: moved, before_workspace_id: before }: Arrangement,
): Workspace[] {
  const changes = new Map(moved.map((each) => [each.workspace_id, each]));
  const parents = workspaceParents(
    workspaces.map(({ workspace_id: id, parent }) => ({
      id,
      parent: changes.get(id)?.parent ?? parent,
    })),
  );
  const groups = new Map(
    workspaces.map(({ workspace_id: id, group }) => [
      id,
      workspaceGroupPath(changes.get(id)?.group ?? group),
    ]),
  );
  // Filed by its folder alone, a workspace stays nested only in that folder.
  for (const { workspace_id: id, group, parent } of moved)
    if (
      parent === undefined &&
      parents.has(id) &&
      groups.get(parents.get(id)!) !== workspaceGroupPath(group)
    )
      parents.delete(id);

  const byId = new Map(workspaces.map((each) => [each.workspace_id, each]));
  let order = [...workspaces]
    .sort((a, b) => a.number - b.number)
    .map((each) => each.workspace_id);
  if (before !== undefined) {
    const listed = moved.map((each) => each.workspace_id);
    order = order.filter((id) => !changes.has(id));
    // Terminals without a workspace stay last.
    const at = order.indexOf(before ?? STANDALONE_SPACE_ID);
    order.splice(at < 0 ? order.length : at, 0, ...listed);
  }
  return order.flatMap((id, index) => {
    const workspace = byId.get(id);
    if (!workspace) return [];
    const filed: Workspace = { ...workspace, number: index + 1 };
    delete filed.group;
    delete filed.parent;
    const group = groups.get(outermostWorkspace(parents, id));
    const parent = parents.get(id);
    if (group) filed.group = group;
    if (parent) filed.parent = parent;
    return filed;
  });
}
