import { access, lstat, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { sshCommandArgv } from "../bridge/ssh-command";
import type { RunProcessWithCodeTimeout } from "./file-types";
import { fileVersion, remoteVersion } from "./file-version";
import { PREVIEW_TIMEOUT_MS } from "./file-constants";

type Target = {
  absolute_path: string;
  type: "file" | "directory";
  size: number;
  mtime_ms: number;
  etag: string;
  writable: boolean;
};
type Search = {
  checkout: string;
  directories: string[];
  widen: boolean;
  filesystem: boolean;
  create: boolean;
  paths: string[];
  host?: string;
  shQuote: (s: string) => string;
  runProcessWithCodeTimeout: RunProcessWithCodeTimeout;
};

async function localTarget(
  path: string,
  create: boolean,
): Promise<Target | undefined> {
  let absolute_path: string;
  try {
    absolute_path = await realpath(path);
  } catch (error) {
    if (
      !create ||
      (error as NodeJS.ErrnoException).code !== "ENOENT" ||
      (await lstat(path).catch(() => null))
    )
      return;
    absolute_path = join(await realpath(dirname(path)), basename(path));
    return {
      absolute_path,
      type: "file",
      size: 0,
      mtime_ms: 0,
      etag: "",
      writable: true,
    };
  }
  const info = await stat(absolute_path);
  if (!info.isDirectory() && !info.isFile()) return;
  return {
    absolute_path,
    type: info.isDirectory() ? "directory" : "file",
    size: info.size,
    mtime_ms: info.mtimeMs,
    etag: fileVersion(info),
    writable: await access(absolute_path, constants.W_OK).then(
      () => true,
      () => false,
    ),
  };
}

function inside(root: string, path: string) {
  if (process.platform === "win32") {
    root = root.replace(/\\/g, "/");
    path = path.replace(/\\/g, "/");
  }
  return (
    !!root &&
    (path === root || path.startsWith(root.endsWith("/") ? root : root + "/"))
  );
}

/** Only canonical paths cross this boundary. For SSH, batch all hover
 * candidates and roots into one metadata round trip before reading any bytes. */
export async function fileTargets(search: Search) {
  const { host, checkout, directories, paths, filesystem, create, shQuote } =
    search;
  const form = host ? posix.resolve : resolve;
  const bases = [...new Set([...directories, checkout].filter(Boolean))];
  const requests = paths.map((path) =>
    filesystem || !bases.length
      ? [path]
      : bases.map((base) => form(base, path)),
  );
  const names = [...new Set([...bases, ...requests.flat()])];
  const targets = new Map<string, Target>();
  let home = homedir();
  if (host) {
    const script = `set -eu
${remoteVersion}
encode() { printf '%s' "$1" | base64 | tr -d '\\n'; }
encode "$(cd "$HOME" && pwd -P)"; echo
index=-1
for file in ${names.map(shQuote).join(" ")}; do
 index=$((index+1))
 if [ -d "$file" ] || [ -f "$file" ]; then
   target="$(realpath "$file")" || continue
   kind=file; [ ! -d "$target" ] || kind=directory
   writable=0; [ ! -w "$target" ] || writable=1
   meta="$(stat -c '%s %Y' "$target" 2>/dev/null || stat -f '%z %m' "$target")"
   tag="$(version_of "$target")"
 elif [ ${create ? 1 : 0} = 1 ] && [ ! -L "$file" ] && [ ! -e "$file" ]; then
   dir="$(cd "$(dirname "$file")" 2>/dev/null && pwd -P)" || continue
   target="$dir/\${file##*/}"; kind=file; writable=1; meta="0 0"; tag=-
 else continue; fi
 echo "$index $(encode "$target") $kind $meta $tag $writable"
done`;
    const result = await search.runProcessWithCodeTimeout(
      sshCommandArgv(host, `bash -c ${shQuote(script)}`),
      PREVIEW_TIMEOUT_MS,
    );
    if (result.code) throw new Error("file metadata unavailable");
    const [encoded, ...rows] = result.stdout.trim().split("\n");
    const decode = (value: string) => Buffer.from(value, "base64").toString();
    home = decode(encoded);
    for (const row of rows) {
      const [index, name, type, size, time, tag, writable] = row.split(" ");
      if (type !== "directory" && type !== "file") continue;
      targets.set(names[Number(index)], {
        absolute_path: decode(name),
        type,
        size: Number(size),
        mtime_ms: Number(time) * 1000,
        etag: tag === "-" ? "" : tag,
        writable: writable === "1",
      });
    }
  } else {
    home = await realpath(home).catch(() => home);
    await Promise.all(
      names.map(async (name) => {
        const target = await localTarget(name, create).catch(() => undefined);
        if (target) targets.set(name, target);
      }),
    );
  }
  const roots = bases.flatMap((base) => {
    const dir = targets.get(base);
    if (dir?.type !== "directory") return [];
    if (base !== checkout && (!search.widen || inside(dir.absolute_path, home)))
      return [];
    return [dir.absolute_path];
  });
  return requests.map((group) => {
    // Prefer an existing file over a speculative create under an earlier base.
    for (const path of create
      ? group
          .slice()
          .sort(
            (a, b) =>
              Number(!!targets.get(b)?.etag) - Number(!!targets.get(a)?.etag),
          )
      : group) {
      const target = targets.get(path);
      if (!target) continue;
      const root = filesystem
        ? posix.dirname(target.absolute_path)
        : roots.find((r) => inside(r, target.absolute_path));
      if (root) return { ...target, root };
    }
    return undefined;
  });
}
