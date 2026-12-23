import type { ConnectionClient } from "./api";
import { connectionHttpPath } from "./connectionHttp";
import { relativePathWithinCheckout } from "./workspaceResource";

type FileUrlClient = Pick<
  ConnectionClient,
  "connectionId" | "serverRuntimeGeneration" | "supports"
>;

export function workspaceFileUrl(
  client: FileUrlClient,
  workspaceId: string,
  path: string,
  options: { inline?: boolean; revision?: number; promptPane?: string } = {},
) {
  const url = new URL(
    connectionHttpPath(
      client.connectionId,
      "/file/download",
      client.serverRuntimeGeneration,
    ),
    "http://herdr.local",
  );
  url.searchParams.set("workspace_id", workspaceId);
  url.searchParams.set("path", path);
  if (
    options.promptPane &&
    client.supports?.("prompt_drafts") &&
    path.startsWith("/tmp/herdr-img-")
  ) {
    url.searchParams.set("scope", "prompt-image");
    url.searchParams.set("pane_id", options.promptPane);
  } else if (/^(?:\/|[a-z]:[\\/])/i.test(path))
    url.searchParams.set("scope", "filesystem");
  if (options.inline) url.searchParams.set("inline", "1");
  if (options.revision !== undefined) {
    url.searchParams.set("resource_revision", String(options.revision));
  }
  return `${url.pathname}${url.search}`;
}

export function workspaceMarkdownDocumentPath(path: string, root: string) {
  // In-workspace absolute previews follow workspace-root link semantics. Keep
  // external preview bases absolute so their relative links still open siblings.
  return relativePathWithinCheckout(root, path) ?? path;
}

/**
 * Resolve a Markdown resource reference against its workspace-relative document.
 * Undefined means the source is not workspace-local; null means it attempted to
 * address a local path but could not be resolved inside the workspace root.
 */
export function resolveWorkspaceMarkdownPath(
  source: string,
  markdownPath: string,
): string | null | undefined {
  const trimmed = source.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#")) {
    return undefined;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return undefined;

  const encodedPath = trimmed.split(/[?#]/, 1)[0] ?? "";
  let resourcePath: string;
  try {
    resourcePath = decodeURIComponent(encodedPath).replace(/\\/g, "/");
  } catch {
    return null;
  }
  if (!resourcePath) return null;

  const document = markdownPath.replace(/\\/g, "/");
  const prefix = document.match(/^(?:[a-z]:)?\//i)?.[0] ?? "";
  const parts = resourcePath.startsWith("/")
    ? []
    : document.slice(prefix.length).split("/").slice(0, -1);
  for (const part of resourcePath.split("/")) {
    if (!part || part === ".") continue;
    if (part.includes("\0")) return null;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.length > 0 ? `${prefix}${parts.join("/")}` : null;
}

export function resolveWorkspaceMarkdownImageUrl(
  source: string,
  markdownPath: string,
  client: FileUrlClient,
  workspaceId: string,
  revision?: number,
) {
  const path = resolveWorkspaceMarkdownPath(source, markdownPath);
  if (path === undefined) return source;
  if (path === null) return null;
  return workspaceFileUrl(client, workspaceId, path, {
    inline: true,
    revision,
  });
}

/**
 * Where an image named in a prompt draft loads from: a Markdown image's
 * source or an image path, read against the directory the agent works in.
 */
export function promptDraftImageUrl(
  client: FileUrlClient,
  workspaceId: string,
  cwd: string,
  source: string,
  promptPane?: string,
): string | null {
  const path = resolveWorkspaceMarkdownPath(source, `${cwd}/prompt.md`);
  return path
    ? workspaceFileUrl(client, workspaceId, path, { inline: true, promptPane })
    : null;
}

// Kept for callers resolving image references.
export const resolveWorkspaceMarkdownImagePath = resolveWorkspaceMarkdownPath;

export function resolveWorkspaceMarkdownLink(
  source: string,
  markdownPath: string,
): { path: string; fragment: string } | null | undefined {
  const trimmed = source.trim();
  const path = trimmed.startsWith("#")
    ? markdownPath
    : resolveWorkspaceMarkdownPath(trimmed, markdownPath);
  if (path === null || path === undefined) return path;
  const hashIndex = trimmed.indexOf("#");
  let fragment = hashIndex < 0 ? "" : trimmed.slice(hashIndex + 1);
  try {
    fragment = decodeURIComponent(fragment);
  } catch {
    /* Keep malformed fragments literal. */
  }
  return { path, fragment };
}

/** Path segments keep workspace routing intact when the browser resolves siblings. */
export function workspaceRawFileUrl(
  client: FileUrlClient,
  workspaceId: string,
  path: string,
  version?: number,
  paneId?: string,
) {
  const scope = /^(?:\/|[a-z]:\/)/i.test(path) ? "filesystem" : "workspace";
  const parts = path.split("/").filter((part) => part && part !== ".");
  const prefix = connectionHttpPath(
    client.connectionId,
    [
      "/file/raw",
      client.serverRuntimeGeneration ?? "-",
      encodeURIComponent(workspaceId),
      paneId && scope === "filesystem"
        ? `pane-${encodeURIComponent(paneId)}`
        : scope,
      "-",
    ].join("/"),
  );
  return `${prefix}/${parts.map(encodeURIComponent).join("/")}${version === undefined ? "" : `?v=${version}`}`;
}

/** Routes from the active HTML frame carry a grant in place of the dash. */
export function rawPreviewPath(source: string, base: string) {
  try {
    const url = new URL(source, location.origin);
    const prefix = base.split("/").slice(0, 9).join("/") + "/";
    if (url.origin !== location.origin || !url.pathname.startsWith(prefix))
      return null;
    const encoded = url.pathname.slice(prefix.length).split("/").slice(1);
    const parts = encoded.map(decodeURIComponent);
    if (!parts.length || parts.some((part) => !part || /[/\\\0]/.test(part)))
      return null;
    return `${(prefix.endsWith("/filesystem/") || prefix.includes("/pane-")) && !/^[a-z]:$/i.test(parts[0]) ? "/" : ""}${parts.join("/")}`;
  } catch {
    return null;
  }
}
