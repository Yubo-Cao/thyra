import type {
  FileExplorerEntry,
  FileExplorerList,
  FilePreview,
} from "../../../shared/protocol/generated";
export type {
  FileExplorerEntry,
  ResolvedWorkspaceFile as FileResolution,
} from "../../../shared/protocol/generated";

// Local and SSH readers return the file data before the workspace adds scope.
export type FileListResult = Pick<
  FileExplorerList,
  "root" | "path" | "entries" | "truncated"
>;
export type FilePreviewDecoded = Pick<
  FilePreview,
  "text" | "binary" | "image_data_url"
> & {
  mime_type?: FilePreview["mime_type"] | null;
};
export type FilePreviewResult = FilePreviewDecoded &
  Pick<
    FilePreview,
    "root" | "path" | "type" | "size" | "mtime_ms" | "truncated"
  >;

export type FileDownloadResult = {
  filename: string;
  path: string;
  size: number;
  body: BodyInit;
  contentType: string;
};

export type FileUploadResult = {
  path: string;
  size: number;
  overwritten: boolean;
};

export type FileWriteResult = {
  etag?: string;
  path: string;
  size: number;
  mtime_ms: number;
  created: boolean;
};

export type FileWriteOptions = {
  expectedEtag?: string;
  canonical?: boolean;
  /** Reject the write unless the file still has this modification time. */
  expectedMtimeMs?: number;
  /** Overwrite regardless of `expectedMtimeMs`. */
  force?: boolean;
  /** Treat `requestedPath` as an absolute host path (`scope=filesystem`). */
  absolute?: boolean;
};

export type FileDeleteResult = {
  path: string;
  type: FileExplorerEntry["type"];
};

export type FileCreateResult = {
  path: string;
  type: "directory" | "file";
};

export type GitDiffKind =
  | "staged"
  | "unstaged"
  | "untracked"
  | "conflicted"
  | "branch";

export type GitDiffMode = "working" | "branch-main";

export type GitDiffEntry = {
  path: string;
  old_path?: string;
  kind: GitDiffKind;
  status: string;
  additions?: number;
  deletions?: number;
};

export type RunProcessWithCodeTimeout = (
  argv: string[],
  timeoutMs: number,
) => Promise<{ code: number; stdout: string; stderr: string }>;
