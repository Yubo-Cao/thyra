import type { FileAccess } from "../authz/authorize";
import { fileTargets } from "./file-targets";
import { sourceLocation } from "../../../shared/sourceLocation";
import { FILE_WRITE_MAX_BYTES } from "./file-constants";
import type { FileStat, SavedFile } from "../../../shared/protocol/generated";
import { homedir } from "node:os";
import { posix } from "node:path";
import type { RawFileRoute } from "../connections/http-routing";
import { rawWorkspaceResponse } from "./raw-file";
import type { HerdrCoreAdapter } from "../herdr-core/rpc-adapter";
import { sshCommandArgv } from "../bridge/ssh-command";
import { checkoutPath as getCheckoutPath } from "./utils";
import {
  downloadContentDisposition,
  expandHomePath,
  inlineContentDisposition,
  isHomeRelativePath,
  sanitizeExplorerPath,
  sanitizeFilesystemPath,
  sanitizePreviewPath,
  sanitizeUploadFilename,
  splitFilesystemPath,
} from "./file-paths";
import type {
  FileCreateResult,
  FileResolution,
  RunProcessWithCodeTimeout,
} from "./file-types";
import {
  createLocalEntry,
  deleteLocalFile,
  downloadLocalFile,
  listLocalFiles,
  readLocalFile,
  uploadLocalFile,
  writeLocalFile,
} from "./local-files";
import {
  createRemoteEntry,
  deleteRemoteFile,
  downloadRemoteFile,
  listRemoteFiles,
  readRemoteFile,
  readRemoteHome,
  uploadRemoteFile,
  writeRemoteFile,
} from "./remote-files";
import { pullGit, readDiffFile, readDiffSummary } from "./git-diff";
import { collectIgnoredNames } from "./git-ignore";
import { GIT_DIFF_TIMEOUT_MS } from "./file-constants";
import { inlinePreviewMimeForPath } from "./preview";
import {
  HTML_PREVIEW_MAX_BYTES,
  isHtmlPath,
} from "../../../shared/filePreview";
import { HtmlPreviewError, readHtmlPreviewFile } from "./html-preview-files";
import { HTML_PREVIEW_CSP, renderHtmlPreview } from "./html-preview";
import { optionalString } from "../utils/rpc-params";
import { readBodyBytes, RequestError } from "../utils/request";
import {
  type ConflictPolicy,
  TRANSFER_MAX_PATHS,
  createFileOperations,
  exists,
  validateEntryName,
} from "./file-manager";
import {
  type CompressFormat,
  archiveCapabilities,
  archiveFormat,
  archiveStem,
  compressScript,
  compressTool,
  createArchiveJobs,
  extractScript,
  extractTool,
} from "./file-archive";
import { createHostToolProbe } from "./file-host";
import { createTrash, createTrashRegistry } from "./file-trash";
import {
  sharedThumbnailService,
  snapThumbnailSize,
  thumbnailKind,
  type ThumbnailService,
} from "./file-thumbnails";

/**
 * Largest file one upload request may carry: Bun's default request-body cap,
 * stated here so it holds whatever the listener is configured with.
 */
export const FILE_UPLOAD_MAX_BYTES = 128 * 1024 * 1024;
const MAX_FILE_RESOLUTION_CANDIDATES = 32;
const MAX_FILE_RESOLUTION_PATH_LENGTH = 4096;

// Serialize compare-and-replace across connections to the same host file.
const pendingWrites = new Map<string, Promise<void>>();
async function serializeWrite<T>(key: string, write: () => Promise<T>) {
  const previous = pendingWrites.get(key);
  let release!: () => void;
  const current = new Promise<void>((done) => {
    release = done;
  });
  pendingWrites.set(key, current);
  try {
    await previous;
    return await write();
  } finally {
    release();
    if (pendingWrites.get(key) === current) pendingWrites.delete(key);
  }
}

export function createFileHandlers({
  herdr,
  sshHost,
  runProcessWithCodeTimeout,
  shQuote,
  thumbnails = sharedThumbnailService(),
}: {
  herdr: Pick<HerdrCoreAdapter, "call">;
  sshHost: () => string | undefined;
  runProcessWithCodeTimeout: RunProcessWithCodeTimeout;
  shQuote: (value: string) => string;
  thumbnails?: ThumbnailService;
}) {
  const remoteHomes = new Map<string, Promise<string>>();
  const operations = createFileOperations();
  const trash = createTrash();
  const trashed = createTrashRegistry();
  const archiveJobs = createArchiveJobs();
  const probeTools = createHostToolProbe();

  /** Home of the runtime user on the host that owns the files. */
  async function hostHome(host: string | undefined) {
    if (!host) return homedir();
    let home = remoteHomes.get(host);
    if (!home) {
      home = readRemoteHome({ host, runProcessWithCodeTimeout, shQuote });
      remoteHomes.set(host, home);
      home.catch(() => {
        if (remoteHomes.get(host) === home) remoteHomes.delete(host);
      });
    }
    return home;
  }

  /** Sanitize an explicit host path and expand `~` on the runtime host. */
  async function filesystemPath(value: unknown, host: string | undefined) {
    const path = sanitizeFilesystemPath(value);
    return isHomeRelativePath(path)
      ? expandHomePath(path, await hostHome(host))
      : path;
  }

  async function getWorkspace(workspaceId: string) {
    const result = await herdr.call("workspace.get", {
      workspace_id: workspaceId,
    });
    return (result as any)?.workspace ?? result;
  }

  // Coalesce asset requests, but never reuse a completed lookup after a cd.
  let pendingPanes: Promise<unknown> | undefined;
  function filePanes() {
    return (pendingPanes ??= herdr.call("pane.list").finally(() => {
      pendingPanes = undefined;
    }));
  }

  async function fileSearch(
    params: Record<string, unknown>,
    method: string,
    input?: FileAccess,
  ) {
    const workspaceId = optionalString(params, "workspace_id") ?? "";
    if (!workspaceId) throw new Error(`${method} requires workspace_id`);
    const workspace = await getWorkspace(workspaceId);
    const paneId = optionalString(params, "pane_id");
    const checkout = getCheckoutPath(workspace);
    let filesystem = params.scope === "filesystem";
    const host = sshHost();
    const fallback = !checkout && !filesystem && !paneId;
    let directories: string[] = [];
    let widen = false;
    if (paneId || (fallback && input?.write)) {
      const result = (await filePanes()) as {
        panes?: {
          pane_id: string;
          workspace_id: string;
          focused?: boolean;
          foreground_cwd?: string;
          cwd?: string;
        }[];
      };
      const panes =
        result.panes?.filter((p) => p.workspace_id === workspaceId) ?? [];
      const pane = paneId
        ? panes.find((p) => p.pane_id === paneId)
        : (panes.find((p) => p.focused) ?? panes[0]);
      if (paneId && !pane) throw new Error("pane is not in workspace");
      if (pane?.pane_id) {
        widen = input?.canUsePane(pane.pane_id) ?? false;
        // A viewer can resolve a printed path relative to a named pane,
        // but only the checkout can authorize its canonical target.
        if (paneId || widen)
          directories = [pane.foreground_cwd, pane.cwd].filter(
            (v): v is string => !!v && posix.isAbsolute(v),
          );
      }
    }
    const find = (paths: string[], create = false) =>
      fileTargets({
        paths,
        create,
        checkout,
        directories,
        filesystem,
        host,
        widen,
        shQuote,
        runProcessWithCodeTimeout,
      });
    if (fallback && directories.length) {
      // Use one canonical root for browsing and mutations. Apply the same
      // home/ancestor exclusions as explicit pane roots before selecting it.
      const root = (await find(directories)).find(
        (dir) => dir?.type === "directory",
      );
      directories = root ? [root.absolute_path] : [];
    }
    let checkoutPath = checkout || (filesystem ? "/" : widen && directories[0]);
    // Only the admin's empty explorer may start in filesystem scope. A
    // workspace read or mutation must never silently expand its authority.
    if (
      !checkoutPath &&
      fallback &&
      input?.admin &&
      method === "file.list" &&
      !params.path
    ) {
      filesystem = true;
      checkoutPath = await hostHome(host);
    }
    if (!checkoutPath) throw new Error("workspace has no directory path");
    return {
      workspace,
      workspaceId,
      checkoutPath,
      filesystem,
      host,
      paneId,
      async path(value: unknown) {
        if (filesystem) return filesystemPath(value, host);
        const path = sanitizePreviewPath(value);
        return isHomeRelativePath(path)
          ? expandHomePath(path, await hostHome(host))
          : path;
      },
      find,
    };
  }

  async function fileTarget(
    params: Record<string, unknown>,
    method: string,
    input?: FileAccess,
  ) {
    const search = await fileSearch(params, method, input);
    const path = await search.path(
      method === "file.list" && !params.path
        ? search.checkoutPath
        : params.path,
    );
    if (!path) throw new Error(`${method} requires path`);
    const [target] = await search.find([path], method === "file.write");
    if (!target) throw new Error("file unavailable or outside the workspace");
    const { root, ...metadata } = target;
    const info: FileStat = {
      ...metadata,
      workspace_id: search.workspaceId,
      path: search.paneId || search.filesystem ? target.absolute_path : path,
      writable: !!input?.write && metadata.writable,
    };
    return { ...search, root, info };
  }

  async function statFile(params: Record<string, unknown>, input?: FileAccess) {
    return (await fileTarget(params, "file.stat", input)).info;
  }

  /**
   * Upload, delete, and create run against a root plus a root-relative path.
   * Workspace scope roots at the checkout and confines the path lexically.
   * Filesystem scope roots at the explicit host directory itself (upload) or
   * at the named entry's parent (delete/create), so the same helpers apply.
   */
  async function mutationTarget(
    params: Record<string, unknown>,
    method: string,
    pathKey: "path" | "directory",
    input?: FileAccess,
  ) {
    const { workspaceId, checkoutPath, find } = await fileSearch(
      { workspace_id: params.workspace_id, scope: params.scope },
      method,
      input,
    );
    if (params.scope !== "filesystem") {
      const path = sanitizeExplorerPath(params[pathKey]);
      if (!path && pathKey === "path")
        throw new Error(`${method} requires path`);
      const parent = pathKey === "directory" ? path : posix.dirname(path);
      const [directory] = await find([parent || "."]);
      if (directory?.type !== "directory")
        throw new Error("file unavailable or outside the workspace");
      return { workspaceId, rootPath: checkoutPath, path, filesystem: false };
    }
    const absolute = await filesystemPath(params[pathKey], sshHost());
    if (pathKey === "directory") {
      return { workspaceId, rootPath: absolute, path: "", filesystem: true };
    }
    const { parent, name } = splitFilesystemPath(absolute);
    return { workspaceId, rootPath: parent, path: name, filesystem: true };
  }

  /**
   * The workspace, host and path form of a file-manager request. Workspace
   * scope confines checkout-relative paths lexically (no `..`, no absolute
   * paths) and joins them to the checkout; filesystem scope takes absolute
   * host paths or `~`. `toHost` returns absolute host paths and `toScope`
   * maps them back to what the browser sent.
   */
  async function fileScope(
    params: Record<string, unknown>,
    method: string,
    input?: FileAccess,
  ) {
    const search = await fileSearch(
      { workspace_id: params.workspace_id, scope: params.scope },
      method,
      input,
    );
    const { workspaceId, host, filesystem } = search;
    const checkoutPath = search.checkoutPath.replace(/(.)\/+$/, "$1");
    const home = filesystem ? (await hostHome(host)).replace(/\/+$/, "") : "";
    return {
      workspaceId,
      host,
      filesystem,
      checkoutPath,
      /** Paths an operation may never move, rename or delete. */
      protectedPaths: filesystem
        ? new Set(["/", home])
        : new Set([checkoutPath]),
      async toHost(
        value: unknown,
        kind: "entry" | "directory" | "archive" = "entry",
      ) {
        if (filesystem) {
          return posix
            .normalize(await filesystemPath(value, host))
            .replace(/(.)\/+$/, "$1");
        }
        const relative = posix
          .normalize(sanitizeExplorerPath(value))
          .replace(/\/+$/, "");
        if (relative === ".") {
          if (kind !== "directory") throw new Error(`${method} requires path`);
          return checkoutPath;
        }
        // Rename, transfer, trash and compression operate on directory entries.
        // Follow parent links, but never dereference the selected link itself.
        const [target] = await search.find([
          kind === "entry" ? posix.dirname(relative) : relative,
        ]);
        if (!target || (kind !== "archive" && target.type !== "directory"))
          throw new Error("file unavailable or outside the workspace");
        const path = posix.join(checkoutPath, relative);
        if (kind === "entry") {
          const present = host
            ? !(
                await runProcessWithCodeTimeout(
                  sshCommandArgv(
                    host,
                    `test -L ${shQuote(path)} || test -e ${shQuote(path)}`,
                  ),
                  GIT_DIFF_TIMEOUT_MS,
                )
              ).code
            : await exists(path);
          if (!present)
            throw new Error("file unavailable or outside the workspace");
        }
        return path;
      },
      toScope(path: string) {
        if (filesystem || path === checkoutPath) return filesystem ? path : "";
        return path.startsWith(`${checkoutPath}/`)
          ? path.slice(checkoutPath.length + 1)
          : path;
      },
    };
  }

  async function thumbnailFile(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    if (params.scope !== "filesystem") sanitizeExplorerPath(params.path);
    const scope = await fileTarget(params, "file.thumbnail", input).catch(
      () => null,
    );
    if (!scope) return new Response(null, { status: 204 });
    const path = scope.info.absolute_path;
    const bytes = thumbnailKind(path)
      ? await thumbnails.thumbnail({
          host: scope.host,
          path,
          mtimeMs: Number(params.mtime) || 0,
          bytes: Number(params.bytes) || 0,
          size: snapThumbnailSize(params.size),
        })
      : null;
    // The URL names the listing's mtime, so a thumbnail never goes stale;
    // "none" is rechecked soon in case a tool was installed.
    return bytes
      ? new Response(Buffer.from(bytes), {
          headers: {
            "content-type": "image/webp",
            "cache-control": "private, max-age=604800, immutable",
            "x-content-type-options": "nosniff",
          },
        })
      : new Response(null, {
          status: 204,
          headers: { "cache-control": "private, max-age=600" },
        });
  }

  type FileScope = Awaited<ReturnType<typeof fileScope>>;

  function scopeReply(scope: FileScope, result: Record<string, unknown>) {
    return {
      workspace_id: scope.workspaceId,
      checkout_path: scope.checkoutPath,
      ...(scope.filesystem ? { scope: "filesystem" as const } : {}),
      ...result,
    };
  }

  async function scopePaths(scope: FileScope, value: unknown) {
    if (!Array.isArray(value) || !value.length) {
      throw new Error("paths must be a non-empty array");
    }
    if (value.length > TRANSFER_MAX_PATHS) {
      throw new Error(`at most ${TRANSFER_MAX_PATHS} files per operation`);
    }
    const paths = await Promise.all(value.map((path) => scope.toHost(path)));
    return Array.from(new Set(paths));
  }

  async function renameEntry(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const scope = await fileScope(params, "file.rename", input);
    const path = await scope.toHost(params.path);
    if (scope.protectedPaths.has(path)) {
      throw new Error("refusing to rename a root directory");
    }
    const renamed = await operations.rename(scope.host, path, params.name);
    return scopeReply(scope, { path: scope.toScope(renamed) });
  }

  async function transferEntries(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const scope = await fileScope(params, "file.transfer", input);
    const mode =
      params.mode === "copy" || params.mode === "move"
        ? params.mode
        : (() => {
            throw new Error('file.transfer mode must be "move" or "copy"');
          })();
    const conflict: ConflictPolicy =
      params.conflict === "rename" || params.conflict === "replace"
        ? params.conflict
        : "fail";
    const items = await operations.transfer(scope.host, {
      paths: await scopePaths(scope, params.paths),
      destination: await scope.toHost(params.destination, "directory"),
      mode,
      conflict,
      protectedPaths: scope.protectedPaths,
    });
    return scopeReply(scope, {
      items: items.map((item) => ({
        from: scope.toScope(item.from),
        path: scope.toScope(item.path),
      })),
    });
  }

  async function trashEntries(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const scope = await fileScope(params, "file.trash", input);
    const entries = await trash.trash(
      scope.host,
      await scopePaths(scope, params.paths),
      scope.protectedPaths,
    );
    const context = {
      host: scope.host,
      workspaceId: scope.workspaceId,
      filesystem: scope.filesystem,
    };
    return scopeReply(scope, {
      method: entries[0]?.method ?? "freedesktop",
      items: entries.map((entry) => ({
        path: scope.toScope(entry.original),
        token: trashed.add(entry, context),
      })),
    });
  }

  async function restoreEntries(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const scope = await fileScope(params, "file.restore", input);
    const entries = trashed.take(params.tokens, {
      host: scope.host,
      workspaceId: scope.workspaceId,
      filesystem: scope.filesystem,
    });
    const paths = await trash.restore(scope.host, entries);
    return scopeReply(scope, { paths: paths.map(scope.toScope) });
  }

  function hostLabel(host: string | undefined) {
    return host ? `the SSH host ${host}` : "this computer";
  }

  async function fileTools(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const scope = await fileScope(params, "file.tools", input);
    const info = await probeTools(scope.host);
    const tools = info.tools;
    return scopeReply(scope, {
      os: info.os,
      ...archiveCapabilities(info),
      thumbnails: {
        image: ["vipsthumbnail", "magick", "convert", "ffmpeg"].some((tool) =>
          tools.has(tool as never),
        ),
        video: tools.has("ffmpegthumbnailer") || tools.has("ffmpeg"),
        pdf: tools.has("pdftoppm") || tools.has("vipsthumbnail"),
      },
    });
  }

  async function extractArchive(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const scope = await fileScope(params, "file.extract", input);
    const archive = await scope.toHost(params.path, "archive");
    const format = archiveFormat(archive);
    if (!format) throw new Error("this file is not a supported archive");
    const choice = extractTool(format, await probeTools(scope.host));
    if (!choice.tool) {
      throw new Error(
        `extracting .${format} needs ${choice.missing} on ${hostLabel(scope.host)}`,
      );
    }
    const parent =
      params.destination === undefined
        ? posix.dirname(archive)
        : await scope.toHost(params.destination, "directory");
    const jobId = archiveJobs.start(
      scope.host,
      scope.workspaceId,
      "extract",
      extractScript({
        archive,
        parent,
        folder: archiveStem(posix.basename(archive)),
        tool: choice.tool,
      }),
    );
    return scopeReply(scope, { job_id: jobId });
  }

  async function compressEntries(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const scope = await fileScope(params, "file.compress", input);
    const format: CompressFormat =
      params.format === "tar.gz" ? "tar.gz" : "zip";
    const paths = await scopePaths(scope, params.paths);
    const choice = compressTool(format, await probeTools(scope.host));
    if (!choice.tool) {
      throw new Error(
        `creating .${format} needs ${choice.missing} on ${hostLabel(scope.host)}`,
      );
    }
    // Archive members are named relative to the selection's common folder.
    let base = posix.dirname(paths[0]!);
    for (const path of paths) {
      while (base !== "/" && !path.startsWith(`${base}/`)) {
        base = posix.dirname(base);
      }
    }
    const names = paths.map((path) =>
      base === "/" ? path.slice(1) : path.slice(base.length + 1),
    );
    const stem =
      params.name === undefined
        ? paths.length === 1
          ? posix.basename(paths[0]!)
          : "Archive"
        : validateEntryName(params.name).replace(/\.(zip|tar\.gz|tgz)$/i, "");
    const jobId = archiveJobs.start(
      scope.host,
      scope.workspaceId,
      "compress",
      compressScript({
        base,
        names,
        output: posix.join(base, `${stem}.${format}`),
        format,
        tool: choice.tool,
      }),
    );
    return scopeReply(scope, { job_id: jobId });
  }

  async function archiveJob(
    params: Record<string, unknown>,
    cancel = false,
    input?: FileAccess,
  ) {
    const scope = await fileScope(
      params,
      cancel ? "file.job_cancel" : "file.job",
      input,
    );
    if (cancel) {
      return scopeReply(
        scope,
        archiveJobs.cancel(params.job_id, scope.workspaceId),
      );
    }
    const job = archiveJobs.status(params.job_id, scope.workspaceId);
    return scopeReply(scope, {
      ...job,
      ...(job.result ? { result: scope.toScope(job.result) } : {}),
    });
  }

  function joinFilesystemPath(root: string, name: string) {
    return `${root.replace(/\/+$/, "")}/${name}`;
  }

  async function listFiles(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const {
      workspace,
      workspaceId,
      checkoutPath,
      filesystem,
      host,
      info,
      root,
      paneId,
    } = await fileTarget(params, "file.list", input);
    const absolute =
      filesystem || !!paneId || (info.path.startsWith("/") && !!params.path);
    const rootPath = absolute ? info.absolute_path : root;
    const relativePath = absolute
      ? ""
      : posix.relative(root, info.absolute_path);
    const showHidden = params.show_hidden === true;
    const list = host
      ? await listRemoteFiles({
          host,
          rootPath,
          relativePath,
          showHidden,
          preview: params.preview === true,
          runProcessWithCodeTimeout,
          shQuote,
        })
      : await listLocalFiles(rootPath, relativePath, showHidden, filesystem);
    if (list.entries.length && params.preview !== true) {
      const ignored = await collectIgnoredNames({
        host,
        directory: relativePath ? `${list.root}/${relativePath}` : list.root,
        names: list.entries.map((entry) => entry.name),
        shQuote,
      });
      if (ignored.size) {
        list.entries = list.entries.map((entry) =>
          ignored.has(entry.name) ? { ...entry, ignored: true } : entry,
        );
      }
    }
    if (absolute) {
      list.path = info.absolute_path;
      const directory = list.root.replace(/\\/g, "/").replace(/\/+$/, "");
      list.entries = list.entries.map((entry) => ({
        ...entry,
        path: `${directory}/${entry.name}`,
      }));
    }
    return {
      ...list,
      ...(filesystem ? { scope: "filesystem" as const } : {}),
      workspace_id: workspaceId,
      repo_name: workspace?.worktree?.repo_name ?? workspace?.label ?? "",
      checkout_path: checkoutPath,
    };
  }

  async function readFile(params: Record<string, unknown>, input?: FileAccess) {
    const { workspace, checkoutPath, info, root, host, paneId, filesystem } =
      await fileTarget(params, "file.read", input);
    const preview = host
      ? await readRemoteFile({
          host,
          rootPath: root,
          requestedPath: info.absolute_path,
          preview: params.inspector === true,
          runProcessWithCodeTimeout,
          shQuote,
        })
      : await readLocalFile(root, info.absolute_path, info.etag);
    return {
      ...preview,
      ...info,
      ...(params.inspector === true && preview.type === "directory"
        ? {
            listing: await listFiles(
              { ...params, preview: true, show_hidden: true },
              input,
            ),
          }
        : {}),
      scope: filesystem ? ("filesystem" as const) : ("workspace" as const),
      pane_id: paneId,
      editable:
        info.writable &&
        !preview.binary &&
        !preview.truncated &&
        preview.text != null &&
        info.size <= FILE_WRITE_MAX_BYTES,
      resource_revision: Bun.hash.crc32(info.etag),
      repo_name: workspace?.worktree?.repo_name ?? workspace?.label ?? "",
      checkout_path: checkoutPath,
    };
  }

  async function resolveFiles(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const search = await fileSearch(params, "file.resolve", input);
    const raw = Array.isArray(params.paths) ? params.paths : [];
    const candidates: FileResolution[] = [];
    const seen = new Set<string>();
    for (const value of raw.slice(0, MAX_FILE_RESOLUTION_CANDIDATES)) {
      if (typeof value !== "string") continue;
      const candidate = value.trim();
      if (
        !candidate ||
        candidate.length > MAX_FILE_RESOLUTION_PATH_LENGTH ||
        seen.has(candidate)
      )
        continue;
      seen.add(candidate);
      try {
        const { path, ...location } = sourceLocation(candidate);
        const normalized = await search.path(path);
        if (normalized)
          candidates.push({
            candidate,
            path: posix.normalize(normalized),
            ...location,
          });
      } catch {
        /* Malformed tokens in terminal output are not links. */
      }
    }
    const targets = await search.find(candidates.map((c) => c.path));
    return {
      workspace_id: search.workspaceId,
      checkout_path: search.checkoutPath,
      files: candidates.flatMap((entry, i) => {
        const target = targets[i];
        return target
          ? [
              {
                ...entry,
                absolute_path: target.absolute_path,
                type: target.type,
              },
            ]
          : [];
      }),
    };
  }

  async function rawFile(
    route: RawFileRoute,
    request: Request,
    directory?: string,
    input?: FileAccess,
  ) {
    const target = await fileTarget(
      {
        workspace_id: route.workspaceId,
        path: route.path,
        scope: route.scope,
        pane_id:
          route.paneId ?? new URL(request.url).searchParams.get("pane_id"),
      },
      "file.raw",
      input,
    ).catch(() => null);
    if (!target) return new Response("File unavailable", { status: 404 });
    const root =
      route.scope === "filesystem" && directory ? directory : target.root;
    return rawWorkspaceResponse({
      root,
      path: posix.relative(root, target.info.absolute_path),
      request,
      grant: !!directory || route.grant !== "-",
      host: sshHost(),
      runProcessWithCodeTimeout,
      shQuote,
    });
  }

  async function downloadFile(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const target = await fileTarget(params, "file.download", input).catch(
      (e) => {
        if (
          params.inline === true &&
          typeof params.path === "string" &&
          isHtmlPath(params.path)
        )
          return null;
        throw e;
      },
    );
    if (!target) return new Response("Unable to render HTML", { status: 400 });
    const { root: checkoutPath, info } = target;
    const path = posix.relative(checkoutPath, info.absolute_path) || ".";
    const host = sshHost();
    if (params.inline === true && isHtmlPath(path)) {
      const headers = {
        "content-type": "text/html; charset=utf-8",
        "content-disposition": inlineContentDisposition(path.split("/").pop()!),
        "content-security-policy": HTML_PREVIEW_CSP,
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      };
      try {
        const readResource = (resourcePath: string, limit: number) =>
          readHtmlPreviewFile({
            rootPath: checkoutPath,
            path: resourcePath,
            limit,
            host,
            runProcessWithCodeTimeout,
            shQuote,
          });
        const document = await readResource(path, HTML_PREVIEW_MAX_BYTES);
        return new Response(await renderHtmlPreview(document, readResource), {
          headers,
        });
      } catch (error) {
        const status = error instanceof HtmlPreviewError ? error.status : 400;
        const message =
          status === 413
            ? "HTML is too large to render, or its static resources exceed the preview limits. Use Source or Download."
            : "Unable to render HTML. Preview requires a readable UTF-8 HTML file and static resources inside the workspace. Use Source or Download.";
        return new Response(message, {
          status,
          headers: { ...headers, "content-type": "text/plain; charset=utf-8" },
        });
      }
    }
    const download = host
      ? await downloadRemoteFile({
          host,
          rootPath: checkoutPath,
          requestedPath: info.absolute_path,
          runProcessWithCodeTimeout,
          shQuote,
        })
      : await downloadLocalFile(checkoutPath, info.absolute_path, info.etag);
    const inlineMime =
      params.inline === true ? inlinePreviewMimeForPath(download.path) : null;
    const headers: Record<string, string> = {
      "content-type": inlineMime ?? download.contentType,
      "content-length": String(download.size),
      "content-disposition": inlineMime
        ? inlineContentDisposition(download.filename)
        : downloadContentDisposition(download.filename),
      "x-file-path": encodeURIComponent(info.path),
      etag: `"${info.etag}"`,
    };
    if (inlineMime) {
      headers["cache-control"] = "private, no-store";
      headers["x-content-type-options"] = "nosniff";
    }
    if (inlineMime === "image/svg+xml") {
      // SVGs are inert in <img>. Keep direct navigation to the same endpoint
      // isolated too, without granting workspace content the Thyra origin.
      headers["content-security-policy"] =
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
    }
    return new Response(download.body, { headers });
  }

  async function uploadFile(
    params: Record<string, unknown>,
    request: Request,
    input?: FileAccess,
  ) {
    const filename = sanitizeUploadFilename(params.filename);
    const {
      workspaceId,
      rootPath,
      path: directory,
      filesystem,
    } = await mutationTarget(params, "file.upload", "directory", input);
    const bytes = await readBodyBytes(request, FILE_UPLOAD_MAX_BYTES).catch(
      (error) => {
        throw error instanceof RequestError && error.status === 413
          ? new Error("file too large (limit 128 MiB)")
          : error;
      },
    );
    const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const host = sshHost();
    const upload = host
      ? await uploadRemoteFile({
          host,
          rootPath,
          directory,
          filename,
          body,
          shQuote,
        })
      : await uploadLocalFile(rootPath, directory, filename, body);
    return {
      workspace_id: workspaceId,
      directory: filesystem ? rootPath : directory,
      filename,
      ...upload,
      ...(filesystem
        ? {
            scope: "filesystem" as const,
            path: joinFilesystemPath(rootPath, filename),
          }
        : {}),
    };
  }

  async function deleteFile(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const { workspaceId, rootPath, path, filesystem } = await mutationTarget(
      params,
      "file.delete",
      "path",
      input,
    );
    const host = sshHost();
    if (
      filesystem &&
      joinFilesystemPath(rootPath, path) ===
        (await hostHome(host)).replace(/\/+$/, "")
    ) {
      throw new Error("refusing to delete the home directory");
    }
    const deleted = host
      ? await deleteRemoteFile({
          host,
          rootPath,
          requestedPath: path,
          runProcessWithCodeTimeout,
          shQuote,
        })
      : await deleteLocalFile(rootPath, path);
    return {
      workspace_id: workspaceId,
      ...deleted,
      ...(filesystem
        ? {
            scope: "filesystem" as const,
            path: joinFilesystemPath(rootPath, path),
          }
        : {}),
    };
  }

  async function createEntry(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    const kind: FileCreateResult["type"] =
      params.kind === "directory"
        ? "directory"
        : params.kind === "file"
          ? "file"
          : (() => {
              throw new Error('file.mkdir kind must be "directory" or "file"');
            })();
    const { workspaceId, rootPath, path, filesystem } = await mutationTarget(
      params,
      "file.mkdir",
      "path",
      input,
    );
    const host = sshHost();
    const created = host
      ? await createRemoteEntry({
          host,
          rootPath,
          requestedPath: path,
          kind,
          runProcessWithCodeTimeout,
          shQuote,
        })
      : await createLocalEntry(rootPath, path, kind);
    return {
      workspace_id: workspaceId,
      ...created,
      ...(filesystem
        ? {
            scope: "filesystem" as const,
            path: joinFilesystemPath(rootPath, path),
          }
        : {}),
    };
  }

  async function writeFile(
    params: Record<string, unknown>,
    input?: FileAccess,
  ) {
    if (!input?.write) throw new Error("file.write requires editor rights");
    const { info, root, host, checkoutPath, filesystem } = await fileTarget(
      params,
      "file.write",
      input,
    );
    if (
      typeof params.content !== "string" ||
      typeof params.expected_etag !== "string"
    )
      throw new Error("file.write requires content and expected_etag");
    const options = {
      absolute: true,
      expectedEtag: params.expected_etag,
      force: params.force === true,
      canonical: true,
    };
    const body = Buffer.from(params.content, "utf8");
    const written = await serializeWrite(
      JSON.stringify([host, info.absolute_path]),
      () =>
        host
          ? writeRemoteFile({
              host,
              rootPath: root,
              requestedPath: info.absolute_path,
              body,
              options,
              shQuote,
            })
          : writeLocalFile(root, info.absolute_path, body, options),
    );
    const saved: SavedFile = {
      ...info,
      ...written,
      path: info.path,
      etag: written.etag!,
    };
    return {
      ...saved,
      ...(filesystem ? { scope: "filesystem" as const } : {}),
      checkout_path: checkoutPath,
    };
  }

  async function gitRoot(workspaceId: string, workspace: any) {
    const host = sshHost();
    const tried = new Set<string>();
    let lastError = "workspace is not inside a git repository";

    const resolveCandidate = async (candidate: unknown) => {
      if (typeof candidate !== "string" || !candidate || tried.has(candidate)) {
        return null;
      }
      tried.add(candidate);
      const argv = host
        ? sshCommandArgv(
            host,
            `git -C ${shQuote(candidate)} rev-parse --show-toplevel`,
          )
        : ["git", "-C", candidate, "rev-parse", "--show-toplevel"];
      const result = await runProcessWithCodeTimeout(argv, GIT_DIFF_TIMEOUT_MS);
      if (result.code === 0 && result.stdout.trim())
        return result.stdout.trim();
      lastError = (
        result.stderr ||
        result.stdout ||
        "workspace is not inside a git repository"
      )
        .trim()
        .slice(0, 1000);
      return null;
    };

    // A pane's foreground process can belong to an agent plugin rather than
    // the checkout. Use stable workspace identity first, then probe pane cwd,
    // and only treat foreground_cwd as a final fallback for interactive shells.
    const workspaceRoot = await resolveCandidate(getCheckoutPath(workspace));
    if (workspaceRoot) return workspaceRoot;

    const paneResult = await herdr.call("pane.list");
    const panes = Array.isArray((paneResult as any)?.panes)
      ? (paneResult as any).panes
      : [];
    const pane =
      panes.find(
        (item: any) => item?.workspace_id === workspaceId && item?.focused,
      ) ?? panes.find((item: any) => item?.workspace_id === workspaceId);
    for (const candidate of [pane?.cwd, pane?.foreground_cwd]) {
      const root = await resolveCandidate(candidate);
      if (root) return root;
    }
    if (tried.size === 0) throw new Error("workspace has no directory path");
    throw new Error(lastError);
  }

  async function workspaceAndGitRoot(
    params: Record<string, unknown>,
    method = "git diff",
  ) {
    const workspaceId = optionalString(params, "workspace_id") ?? "";
    if (!workspaceId) throw new Error(`${method} requires workspace_id`);
    const workspace = await getWorkspace(workspaceId);
    const root = await gitRoot(workspaceId, workspace);
    return { workspaceId, workspace, root };
  }

  async function readGitDiffSummary(params: Record<string, unknown>) {
    const { workspaceId, workspace, root } = await workspaceAndGitRoot(params);
    return readDiffSummary({
      workspaceId,
      workspace,
      root,
      params,
      host: sshHost(),
      shQuote,
      runProcessWithCodeTimeout,
    });
  }

  async function readGitDiffFile(params: Record<string, unknown>) {
    const { workspaceId, root } = await workspaceAndGitRoot(params);
    return readDiffFile({
      workspaceId,
      root,
      params,
      host: sshHost(),
      shQuote,
      runProcessWithCodeTimeout,
    });
  }

  async function runGitPull(params: Record<string, unknown>) {
    const { workspaceId, root } = await workspaceAndGitRoot(params);
    return pullGit({
      workspaceId,
      root,
      host: sshHost(),
      shQuote,
      runProcessWithCodeTimeout,
    });
  }

  return {
    listWorkspaceFiles: listFiles,
    resolveWorkspaceFiles: resolveFiles,
    readWorkspaceFile: readFile,
    downloadWorkspaceFile: downloadFile,
    rawWorkspaceFile: rawFile,
    thumbnailWorkspaceFile: thumbnailFile,
    /** File-manager RPC methods, dispatched by name from rpc/workspace-handlers.ts. */
    fileRpc: {
      "file.rename": renameEntry,
      "file.transfer": transferEntries,
      "file.trash": trashEntries,
      "file.restore": restoreEntries,
      "file.tools": fileTools,
      "file.extract": extractArchive,
      "file.compress": compressEntries,
      "file.job": (params: Record<string, unknown>, input?: FileAccess) =>
        archiveJob(params, false, input),
      "file.job_cancel": (
        params: Record<string, unknown>,
        input?: FileAccess,
      ) => archiveJob(params, true, input),
    } as Record<
      string,
      (params: Record<string, unknown>, input?: FileAccess) => Promise<unknown>
    >,

    uploadWorkspaceFile: uploadFile,
    deleteWorkspaceFile: deleteFile,
    writeWorkspaceFile: writeFile,
    statWorkspaceFile: statFile,
    createWorkspaceEntry: createEntry,
    readGitDiffSummary,
    readGitDiffFile,
    runGitPull,
    resolveWorkspaceGitRoot: workspaceAndGitRoot,
  };
}
