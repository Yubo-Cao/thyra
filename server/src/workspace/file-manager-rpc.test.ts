import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  symlink,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HerdrCoreAdapter as HerdrClient } from "../herdr-core/rpc-adapter";
import { shQuote } from "../utils/process-utils";
import { createFileHandlers } from "./files";
import { createThumbnailService } from "./file-thumbnails";

let root = "";
let workspace = "";
let outside = "";
const previousData = process.env.XDG_DATA_HOME;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "thyra-file-rpc-")));
  workspace = join(root, "workspace");
  outside = join(root, "outside");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(workspace, "src/a.txt"), "a");
  await writeFile(join(outside, "secret.txt"), "secret");
  process.env.XDG_DATA_HOME = join(root, "data");
});

afterEach(async () => {
  if (previousData === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = previousData;
  await rm(root, { recursive: true, force: true });
});

function handlers() {
  return createFileHandlers({
    herdr: {
      call: async (_method: string, params: { workspace_id: string }) => ({
        workspace: {
          workspace_id: params.workspace_id,
          label: "Workspace",
          cwd: workspace,
        },
      }),
    } as unknown as HerdrClient,
    sshHost: () => undefined,
    runProcessWithCodeTimeout: async () => {
      throw new Error("Unexpected remote call");
    },
    shQuote,
    thumbnails: createThumbnailService({ cacheDir: join(root, "thumbs") }),
  });
}

const traversals = [
  "../outside/secret.txt",
  "src/../../outside",
  "..",
  "a/../..",
];

test("workspace-scope file-manager calls cannot leave the checkout", async () => {
  const { fileRpc } = handlers();
  const call = (method: string, params: Record<string, unknown>) =>
    fileRpc[method]!({ workspace_id: "w1", ...params });
  // With canonical target checks the archive must exist to test its destination.
  await writeFile(join(workspace, "a.zip"), "");
  for (const path of traversals) {
    for (const [method, params] of [
      ["file.rename", { path, name: "x" }],
      ["file.transfer", { paths: [path], destination: "src", mode: "copy" }],
      [
        "file.transfer",
        { paths: ["src/a.txt"], destination: path, mode: "move" },
      ],
      ["file.trash", { paths: [path] }],
      ["file.extract", { path: `${path}/a.zip` }],
      ["file.extract", { path: "a.zip", destination: path }],
      ["file.compress", { paths: [path] }],
    ] as const) {
      await expect(call(method, params)).rejects.toThrow(
        "invalid file explorer path",
      );
    }
  }
  // Leading slashes stay checkout-relative in workspace scope.
  const copied = (await call("file.transfer", {
    paths: ["/src/a.txt"],
    destination: "/",
    mode: "copy",
  })) as { items: Array<{ path: string }> };
  expect(copied.items[0]?.path).toBe("a.txt");
  expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("a");
  // The checkout root itself is never renamed, moved or trashed.
  await expect(call("file.rename", { path: "", name: "x" })).rejects.toThrow();
  await expect(
    call("file.transfer", { paths: [""], destination: "src", mode: "move" }),
  ).rejects.toThrow();
  await expect(call("file.trash", { paths: ["."] })).rejects.toThrow();
  await expect(
    call("file.rename", { path: "src/a.txt", name: "../../escape" }),
  ).rejects.toThrow("invalid file name");
  expect(await readdir(outside)).toEqual(["secret.txt"]);
});

test("file manager operates on links but confines parents, archives and destinations", async () => {
  const { fileRpc } = handlers();
  const call = (method: string, params: Record<string, unknown>) =>
    fileRpc[method]!({ workspace_id: "w1", ...params });
  await symlink(outside, join(workspace, "external"));
  for (const [name, target] of [
    ["broken", "missing"],
    ["external.zip", join(outside, "secret.txt")],
  ] as const) {
    await symlink(target, join(workspace, name));
    if (name.endsWith(".zip"))
      await expect(call("file.extract", { path: name })).rejects.toThrow(
        "outside",
      );
    await call("file.rename", { path: name, name: name + ".moved" });
    await call("file.transfer", {
      paths: [name + ".moved"],
      destination: "src",
      mode: "copy",
    });
    expect(await readlink(join(workspace, "src", name + ".moved"))).toBe(
      target,
    );
    await call("file.trash", { paths: [name + ".moved"] });
  }
  await expect(
    call("file.rename", { path: "external/secret.txt", name: "moved" }),
  ).rejects.toThrow("outside");
  await expect(
    call("file.transfer", {
      paths: ["src/a.txt"],
      destination: "external",
      mode: "copy",
    }),
  ).rejects.toThrow("outside");
  expect(await readdir(outside)).toEqual(["secret.txt"]);
  expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("secret");
});

test("trash returns tokens that undo only in the same workspace", async () => {
  const { fileRpc } = handlers();
  const trashed = (await fileRpc["file.trash"]!({
    workspace_id: "w1",
    paths: ["src/a.txt"],
  })) as { items: Array<{ path: string; token: string }>; method: string };
  expect(trashed.items[0]?.path).toBe("src/a.txt");
  expect(await readdir(join(workspace, "src"))).toEqual([]);
  const token = trashed.items[0]!.token;
  await expect(
    fileRpc["file.restore"]!({ workspace_id: "w2", tokens: [token] }),
  ).rejects.toThrow("can no longer be undone");
  await expect(
    fileRpc["file.restore"]!({
      workspace_id: "w1",
      scope: "filesystem",
      tokens: [token],
    }),
  ).rejects.toThrow("can no longer be undone");
  const restored = (await fileRpc["file.restore"]!({
    workspace_id: "w1",
    tokens: [token],
  })) as { paths: string[] };
  expect(restored.paths).toEqual(["src/a.txt"]);
  expect(await readFile(join(workspace, "src/a.txt"), "utf8")).toBe("a");
});

test("archive jobs are found only through their workspace", async () => {
  if (!Bun.which("tar") || !Bun.which("gzip")) return;
  const { fileRpc } = handlers();
  const tools = (await fileRpc["file.tools"]!({ workspace_id: "w1" })) as {
    compress: Record<string, true | string>;
  };
  expect(tools.compress["tar.gz"]).toBe(true);
  await symlink("missing", join(workspace, "dangling"));
  const { job_id } = (await fileRpc["file.compress"]!({
    workspace_id: "w1",
    paths: ["src", "dangling"],
    name: "src",
    format: "tar.gz",
  })) as { job_id: string };
  await expect(
    fileRpc["file.job"]!({ workspace_id: "w2", job_id }),
  ).rejects.toThrow("unknown archive job");
  await expect(
    fileRpc["file.job_cancel"]!({ workspace_id: "w2", job_id }),
  ).rejects.toThrow("unknown archive job");
  let job: { state: string; result?: string } = { state: "running" };
  while (job.state === "running") {
    await Bun.sleep(20);
    job = (await fileRpc["file.job"]!({ workspace_id: "w1", job_id })) as {
      state: string;
      result?: string;
    };
  }
  expect(job).toMatchObject({ state: "done", result: "src.tar.gz" });
  await expect(
    fileRpc["file.extract"]!({ workspace_id: "w1", path: "src/a.txt" }),
  ).rejects.toThrow("not a supported archive");
});

test("thumbnail paths cannot leave the checkout", async () => {
  const { thumbnailWorkspaceFile } = handlers();
  for (const path of traversals) {
    await expect(
      thumbnailWorkspaceFile({ workspace_id: "w1", path: `${path}/a.png` }),
    ).rejects.toThrow("invalid file explorer path");
  }
});

test("thumbnails come from the bridge codec and the disk cache", async () => {
  const { thumbnailWorkspaceFile } = handlers();
  // A 300x200 PNG made with the same codec.
  const source = await new Bun.Image(
    await new Bun.Image(
      join(import.meta.dir, "../../../web/public/thyra-icon-192.png"),
    )
      .resize(300, 200)
      .png()
      .bytes(),
  ).bytes();
  await writeFile(join(workspace, "src/photo.png"), source);
  const params = {
    workspace_id: "w1",
    path: "src/photo.png",
    size: "100",
    mtime: "1",
    bytes: String(source.length),
  };
  const response = await thumbnailWorkspaceFile(params);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/webp");
  const meta = await new Bun.Image(
    new Uint8Array(await response.arrayBuffer()),
  ).metadata();
  expect(meta).toEqual({ width: 128, height: 85, format: "webp" });
  // Even a cache hit must still have a source inside the current grant.
  await rm(join(workspace, "src/photo.png"));
  expect((await thumbnailWorkspaceFile(params)).status).toBe(204);
  expect((await thumbnailWorkspaceFile({ ...params, mtime: "2" })).status).toBe(
    204,
  );
  expect(
    (await thumbnailWorkspaceFile({ ...params, path: "src/a.txt" })).status,
  ).toBe(204);
});
