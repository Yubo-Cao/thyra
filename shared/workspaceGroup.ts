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
