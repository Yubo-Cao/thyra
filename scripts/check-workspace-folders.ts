// After bun run build:web, run with bun scripts/check-workspace-folders.ts.
// Requires `hc` (herdr-core) and Playwright Chromium. It boots a private core
// and bridge and never targets a running server. SCREENSHOTS=<dir> keeps images.
import assert from "node:assert/strict";
import { join } from "node:path";
import { type Browser, chromium } from "playwright-core";
import { HerdrCoreAdapter } from "../server/src/herdr-core/rpc-adapter";
import {
  findHcBinary,
  startIsolatedHc,
} from "../server/src/herdr-core/test-hc";
import type { Workspace } from "../shared/protocol/generated";

const hcBin = findHcBinary();
assert(hcBin, "hc (herdr-core) is not installed");
const hc = startIsolatedHc(hcBin, "thyra-folders-check");
let bridge: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
let browser: Browser | undefined;
let herdr: HerdrCoreAdapter | undefined;
try {
  herdr = new HerdrCoreAdapter({
    target: { kind: "socket", socketPath: hc.socketPath },
  });
  for (const label of ["solps", "msno", "caltech", "dotfiles", "thyra"])
    await herdr.call("workspace.create", {
      cwd: hc.root,
      label,
      argv: ["/bin/sh", "-c", "sleep 600"],
    });
  bridge = Bun.spawn(
    [
      process.execPath,
      "server/src/index.ts",
      ...["--host", "127.0.0.1", "--port", "0"],
      ...["--socket-path", hc.socketPath],
    ],
    {
      env: {
        ...hc.env,
        HOME: hc.root,
        SHELL: "/bin/bash",
        XDG_CACHE_HOME: join(hc.root, "cache"),
        XDG_DATA_HOME: join(hc.root, "data"),
      },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  let log = "";
  const { stdout } = bridge;
  void (async () => {
    for await (const chunk of stdout) log += Buffer.from(chunk).toString();
  })();
  for (let i = 0; i < 300 && !log.includes("url=http://"); i++)
    await Bun.sleep(50);
  const url = log.match(/url=(http:\/\/[^/ ]+:\d+)/)![1]!;
  assert(!["0", "8787", "8788"].includes(new URL(url).port));

  browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  const context = await browser.newContext({
    viewport: { width: 1200, height: 800 },
    locale: "en-US",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => {
    throw error;
  });
  await page.goto(url);
  const tree = page.getByRole("tree");
  const row = (name: string) =>
    tree.locator(".workspace-row", {
      has: page.locator(".ws-label", { hasText: new RegExp(`^${name}$`) }),
    });
  const shot = async (name: string) => {
    if (!process.env.SCREENSHOTS) return;
    // Menus and dialogs fade in.
    await Bun.sleep(300);
    await page.screenshot({
      path: join(process.env.SCREENSHOTS, `${name}.png`),
    });
  };
  /** The tree as "depth name" lines, once it reads as expected. */
  const reads = async (expected: string[]) => {
    const read = () =>
      tree
        .locator(".workspace-row")
        .evaluateAll((rows) =>
          rows.map(
            (each) =>
              `${Number(each.getAttribute("aria-level")) - 1} ${each.querySelector(".ws-label")!.textContent}`,
          ),
        );
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (Bun.deepEquals(await read(), expected)) return;
      await Bun.sleep(40);
    }
    assert.deepEqual(await read(), expected);
  };
  await reads(["0 solps", "0 msno", "0 caltech", "0 dotfiles", "0 thyra"]);

  // A typed path makes the folders.
  const file = async (name: string, folder: string) => {
    await row(name).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Move to folder…" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("New folder").fill(folder);
    await shot(`move-${name}`);
    await dialog.getByRole("button", { name: "Move", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
  };
  await file("solps", "Research");
  await file("caltech", "Personal/School");
  await reads([
    "0 Research",
    "1 solps",
    "0 msno",
    "0 Personal",
    "1 School",
    "2 caltech",
    "0 dotfiles",
    "0 thyra",
  ]);

  // Drag into a folder, beside a row in one, and a whole folder.
  await row("msno").dragTo(row("Research"));
  await row("dotfiles").dragTo(row("Personal"));
  await row("thyra").dragTo(row("dotfiles"), {
    targetPosition: { x: 60, y: 3 },
  });
  await reads([
    "0 Research",
    "1 solps",
    "1 msno",
    "0 Personal",
    "1 School",
    "2 caltech",
    "1 thyra",
    "1 dotfiles",
  ]);
  await shot("tree");
  await row("Personal").dragTo(row("Research"), {
    targetPosition: { x: 60, y: 2 },
  });
  await reads([
    "0 Personal",
    "1 School",
    "2 caltech",
    "1 thyra",
    "1 dotfiles",
    "0 Research",
    "1 solps",
    "1 msno",
  ]);

  // Fold by click and by keyboard; it survives a reload.
  await row("Personal").click();
  await reads(["0 Personal", "0 Research", "1 solps", "1 msno"]);
  await row("Research").focus();
  await page.keyboard.press("ArrowLeft");
  await reads(["0 Personal", "0 Research"]);
  await shot("folded");
  await page.reload();
  await reads(["0 Personal", "0 Research"]);
  await row("Research").focus();
  await page.keyboard.press("ArrowRight");
  await reads(["0 Personal", "0 Research", "1 solps", "1 msno"]);

  // Rename, create inside, and dissolve; every workspace stays open.
  await row("Research").click({ button: "right" });
  await shot("menu");
  await page.getByRole("menuitem", { name: "Rename folder…" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Lab");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await reads(["0 Personal", "0 Lab", "1 solps", "1 msno"]);
  await row("Lab").hover();
  await row("Lab")
    .getByRole("button", { name: "New workspace in Lab" })
    .click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("nhits");
  await shot("create");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await reads(["0 Personal", "0 Lab", "1 solps", "1 msno", "1 nhits"]);
  await row("Lab").click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Remove folder/ }).click();
  await reads(["0 Personal", "0 solps", "0 msno", "0 nhits"]);

  // Another client's change shows here.
  const { workspaces } = (await herdr.call("workspace.list", {})) as {
    workspaces: Workspace[];
  };
  await herdr.call("workspace.arrange", {
    workspaces: workspaces
      .filter((w) => !w.group)
      .map((w) => ({ workspace_id: w.workspace_id, group: "Research" })),
  });
  await reads(["0 Personal", "0 Research", "1 solps", "1 msno", "1 nhits"]);

  // The phone's sidebar is the same tree.
  await page.setViewportSize({ width: 390, height: 780 });
  await shot("phone");
  console.log("workspace folders: ok");
} finally {
  await browser?.close();
  bridge?.kill();
  await bridge?.exited;
  herdr?.close();
  hc.dispose();
}
