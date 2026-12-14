import { test, expect } from "bun:test";
import { mkdtemp, stat, rm, mkdir, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storePaneImage } from "./pane-image";
test("image insertion checks bytes, prunes stale uploads and writes private files", async () => {
  const home = await mkdtemp(join(tmpdir(), "thyra-image-"));
  try {
    const expired = join(home, ".cache/thyra/uploads/2001-01-01");
    await mkdir(expired, { recursive: true });
    const stale = join(expired, "example.jpg");
    await writeFile(stale, "stale");
    await utimes(stale, 1, 1);
    const { path } = await storePaneImage("iVBORw0KGgo=", undefined, home);
    expect(path).toEndWith(".png");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await expect(stat(expired)).rejects.toThrow();
    for (const bad of ["QQ==", "x".repeat(5 * 1024 * 1024)])
      await expect(storePaneImage(bad, undefined, home)).rejects.toThrow();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
