import {
  mkdir,
  readdir,
  unlink,
  rmdir,
  writeFile,
  lstat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_PROMPT_IMAGE_MAX_BYTES } from "../../../shared/agentSession";
import { imageTypeOf } from "../agent-session/prompt-images";
import { sshCommandArgv } from "../bridge/ssh-command";
import { shQuote } from "../utils/process-utils";
import { runProcessWithInputTimeout } from "./process";
import { UPLOAD_TIMEOUT_MS } from "./file-constants";

export async function storePaneImage(
  value: unknown,
  host?: string,
  home = homedir(),
) {
  if (
    typeof value !== "string" ||
    value.length > 4 * Math.ceil(AGENT_PROMPT_IMAGE_MAX_BYTES / 3)
  )
    throw new Error("expected an image up to 3.5 MB");
  const data = Buffer.from(value, "base64");
  const type = imageTypeOf(data);
  if (
    data.length > AGENT_PROMPT_IMAGE_MAX_BYTES ||
    data.toString("base64") !== value ||
    (type !== "image/png" && type !== "image/jpeg")
  )
    throw new Error("expected a PNG or JPEG up to 3.5 MB");
  const name = crypto.randomUUID() + (type === "image/png" ? ".png" : ".jpg");
  const day = new Date().toISOString().slice(0, 10);
  if (host) {
    const script = `set -eu
umask 077
root="$HOME/.cache/thyra/uploads"
dir="$root/${day}"
mkdir -p "$dir"
[ ! -L "$root" ] && [ ! -L "$dir" ] || exit 1
find "$root" -mindepth 2 -maxdepth 2 -type f -mtime +6 \\( -name '*.png' -o -name '*.jpg' \\) -delete
target="$dir/${name}"
set -C
base64 -d > "$target"
printf '%s' "$target"`;
    const result = await runProcessWithInputTimeout(
      sshCommandArgv(host, `bash -c ${shQuote(script)}`),
      value,
      UPLOAD_TIMEOUT_MS,
    );
    if (
      result.code ||
      !result.stdout.startsWith("/") ||
      /[\r\n]/.test(result.stdout)
    )
      throw new Error("unable to store image on host");
    return { path: result.stdout };
  }
  const root = join(home, ".cache", "thyra", "uploads");
  const dir = join(root, day);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory() || !(await lstat(dir)).isDirectory())
    throw new Error("invalid upload directory");
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      !/^\d{4}-\d\d-\d\d$/.test(entry.name) ||
      entry.name === day
    )
      continue;
    const folder = join(root, entry.name);
    for (const file of await readdir(folder, { withFileTypes: true }).catch(
      () => [],
    )) {
      if (!file.isFile() || !/\.(?:png|jpg)$/.test(file.name)) continue;
      const path = join(folder, file.name);
      const info = await lstat(path).catch(() => null);
      if (info?.isFile() && Date.now() - info.mtimeMs >= 7 * 86400000)
        await unlink(path).catch(() => {});
    }
    await rmdir(folder).catch(() => {});
  }
  const path = join(dir, name);
  await writeFile(path, data, { mode: 0o600, flag: "wx" });
  return { path };
}
