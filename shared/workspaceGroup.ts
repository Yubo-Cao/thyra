/**
 * Workspace folders are paths ("Research/Turbulence") kept on each workspace,
 * so a folder exists exactly as long as it holds one. "" is the top level.
 */
export const MAX_WORKSPACE_GROUP_LENGTH = 512;

/** The canonical form of a typed or stored path. */
export function workspaceGroupPath(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .slice(0, MAX_WORKSPACE_GROUP_LENGTH)
    .split("/")
    .map((name) => name.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("/");
}

export function parentGroup(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

export function groupName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Holds live terminals no workspace has placed. Always last, never in a folder. */
export const STANDALONE_SPACE_ID = "hc-terminals";

/** A workspace as it is filed: in a folder, or inside another workspace. */
export type FiledWorkspace = { id: string; group?: unknown; parent?: unknown };

/**
 * Each nested workspace's parent. A parent that is gone does not count, nor
 * does one that would put a workspace inside itself.
 */
export function workspaceParents(
  list: readonly FiledWorkspace[],
): Map<string, string> {
  const listed = new Set(list.map(({ id }) => id));
  const named = new Map<string, string>();
  for (const { id, parent } of list)
    if (
      typeof parent === "string" &&
      listed.has(parent) &&
      parent !== STANDALONE_SPACE_ID &&
      id !== STANDALONE_SPACE_ID
    )
      named.set(id, parent);
  const loops = (id: string) => {
    const seen = new Set<string>();
    for (let at = named.get(id); at && !seen.has(at); at = named.get(at)) {
      if (at === id) return true;
      seen.add(at);
    }
    return false;
  };
  return new Map([...named].filter(([id]) => !loops(id)));
}

/** The workspace at the top of the one's nest: itself when it is not nested. */
export function outermostWorkspace(
  parents: ReadonlyMap<string, string>,
  id: string,
): string {
  for (let up = parents.get(id); up; up = parents.get(id)) id = up;
  return id;
}
