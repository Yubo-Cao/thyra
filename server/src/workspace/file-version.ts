import type { Stats } from "node:fs";
import { FILE_WRITE_CONFLICT_MESSAGE } from "./file-constants";

export function fileVersion(info: Stats) {
  return `${info.ino}-${info.size}-${info.mtimeMs}-${info.ctimeMs}`;
}

export class FileConflict extends Error {
  constructor(readonly current_etag?: string) {
    super(
      current_etag
        ? `${FILE_WRITE_CONFLICT_MESSAGE} since it was opened`
        : `${FILE_WRITE_CONFLICT_MESSAGE}: it no longer exists`,
    );
  }
}

// Same validator for SSH preview, raw, stat and the final write check.
export const remoteVersion = `version_of() {
  version="$(stat -c '%i:%y:%z' "$1" 2>/dev/null || stat -f '%i:%m:%c' "$1")"
  length="$(stat -c %s "$1" 2>/dev/null || stat -f %z "$1")"
  printf '%s' "$version:$length" | cksum | cut -d ' ' -f1
}`;
