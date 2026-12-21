// After bun run build:web, run with bun scripts/check-pane-stage.ts [out-dir].
// Requires `hc` (herdr-core) and Playwright Chromium. It boots a private core
// and bridge and never targets a running server.
//
// Records how the stage animates a split opening and closing: the sibling
// grows smoothly along an ease-out curve while the closed pane fades out,
// its terminal is held at its size during the motion, and `terminal.resize`
// goes out once, after the motion settles. Screenshots taken with animations
// slowed tenfold and a video of the run land in the output directory.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { HerdrCoreAdapter } from "../server/src/herdr-core/rpc-adapter";
import {
  findHcBinary,
  startIsolatedHc,
} from "../server/src/herdr-core/test-hc";

const out = process.argv[2] ?? "/tmp/thyra-pane-stage";
mkdirSync(out, { recursive: true });
const hcBin = findHcBinary();
assert(hcBin, "hc (herdr-core) is not installed");
const hc = startIsolatedHc(hcBin, "thyra-pane-stage");
const home = hc.root;
const env = {
  ...hc.env,
  HOME: home,
  SHELL: "/bin/bash",
  LANG: "C.UTF-8",
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_DATA_HOME: join(home, "data"),
};
const children: Bun.Subprocess[] = [];
async function until(what: string, condition: () => unknown, ms = 15000) {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() >= deadline)
      throw new Error("Timed out waiting for " + what);
    await Bun.sleep(30);
  }
}

type Sample = {
  t: number;
  cells: Array<{
    pane: string | null;
    exiting: boolean;
    hidden: boolean;
    x: number;
    width: number;
    opacity: number;
    held: string;
    view: number;
  }>;
};

/** Samples every cell each animation frame for `ms`. */
async function record(page: Page, ms: number, act: () => Promise<void>) {
  await page.evaluate((ms) => {
    const w = window as unknown as { __samples: Sample[]; __t0: number };
    w.__samples = [];
    w.__t0 = performance.now();
    const tick = () => {
      w.__samples.push({
        t: performance.now() - w.__t0,
        cells: [...document.querySelectorAll(".pane-layout-cell")].map(
          (cell) => {
            const box = cell.getBoundingClientRect();
            const view = cell.querySelector<HTMLElement>(".terminal-view");
            return {
              pane: cell.getAttribute("data-pane-id"),
              exiting: cell.classList.contains("is-exiting"),
              hidden: cell.classList.contains("is-hidden"),
              x: Math.round(box.x * 10) / 10,
              width: Math.round(box.width * 10) / 10,
              opacity: Number(getComputedStyle(cell).opacity),
              held: view?.style.width ?? "",
              view:
                Math.round((view?.getBoundingClientRect().width ?? 0) * 10) /
                10,
            };
          },
        ),
      });
      if (performance.now() - w.__t0 < ms) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, ms);
  await act();
  await page.waitForTimeout(ms + 100);
  return page.evaluate(() => {
    const w = window as unknown as {
      __samples: Sample[];
      __t0: number;
      __resizes: Array<{ t: number; terminal: string; size: string }>;
    };
    return {
      samples: w.__samples,
      resizes: w.__resizes
        .filter((r) => r.t >= w.__t0)
        .map((r) => ({ ...r, t: r.t - w.__t0 })),
    };
  });
}

/** The left pane's growth: smooth, monotonic, ease-out, held, one resize. */
function checkGrowth(
  label: string,
  { samples, resizes }: Awaited<ReturnType<typeof record>>,
  paneId: string,
  terminalId: string,
) {
  const track = samples
    .map((s) => ({ t: s.t, cell: s.cells.find((c) => c.pane === paneId) }))
    .filter((s) => s.cell && !s.cell.hidden);
  const widths = track.map((s) => s.cell!.width);
  const from = widths[0]!;
  const to = widths.at(-1)!;
  assert(to > from * 1.6, `${label}: the sibling grew (${from} -> ${to})`);
  const moving = track.filter(
    (s) => s.cell!.width > from + 0.5 && s.cell!.width < to - 0.5,
  );
  for (let i = 1; i < widths.length; i++)
    assert(widths[i]! >= widths[i - 1]! - 0.5, `${label}: never shrinks`);
  assert(moving.length >= 6, `${label}: ${moving.length} intermediate frames`);
  const start = moving[0]!.t;
  const end = moving.at(-1)!.t;
  // Ease-out: most of the way is covered in the first half.
  const mid = moving.find((s) => s.t - start >= (end - start) / 2)!;
  const progress = (mid.cell!.width - from) / (to - from);
  assert(progress > 0.6, `${label}: ease-out (${progress.toFixed(2)} at half)`);
  // The terminal is held at its old size while its pane moves.
  for (const s of moving) {
    assert(s.cell!.held, `${label}: terminal held at ${s.t.toFixed(0)}ms`);
    assert(
      Math.abs(s.cell!.view - from) < from * 0.05 + 2,
      `${label}: held view ${s.cell!.view} vs ${from}`,
    );
  }
  assert.equal(track.at(-1)!.cell!.held, "", `${label}: released`);
  // The closed pane fades out above it, then leaves.
  const ghosts = samples.flatMap((s) =>
    s.cells.filter((c) => c.exiting).map((c) => ({ t: s.t, ...c })),
  );
  assert(ghosts.length >= 4, `${label}: the closed pane faded out`);
  assert(
    ghosts.some((g) => g.opacity < 0.5 && g.opacity > 0.02),
    `${label}: partly faded`,
  );
  assert.equal(
    samples.at(-1)!.cells.filter((c) => c.exiting).length,
    0,
    `${label}: closed pane removed`,
  );
  // One refit for the grown terminal, after the motion.
  const mine = resizes.filter((r) => r.terminal === terminalId);
  assert.equal(
    mine.length,
    1,
    `${label}: one resize, got ${JSON.stringify(mine)}`,
  );
  assert(mine[0]!.t >= end, `${label}: resize at ${mine[0]!.t} after ${end}`);
  return {
    frames: moving.length,
    durationMs: Math.round(end - start),
    halfwayProgress: Number(progress.toFixed(2)),
    resize: mine[0],
    widths: moving.map((s) => s.cell!.width),
  };
}

let browser: Browser | undefined;
try {
  const herdr = new HerdrCoreAdapter({
    target: { kind: "socket", socketPath: hc.socketPath },
  });
  const created = await herdr.call("workspace.create", {
    cwd: home,
    focus: true,
    argv: ["/bin/bash"],
  });
  const root = created.root_pane as { pane_id: string; terminal_id: string };
  const bridge = Bun.spawn(
    [
      process.execPath,
      "server/src/index.ts",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--socket-path",
      hc.socketPath,
    ],
    { cwd: process.cwd(), env, stdout: "pipe", stderr: "inherit" },
  );
  children.push(bridge);
  let log = "";
  void (async () => {
    for await (const chunk of bridge.stdout)
      log += Buffer.from(chunk).toString();
  })();
  await until("isolated Thyra", () => log.includes("url=http://"));
  const url = log.match(/url=(http:\/\/[^/ ]+:\d+)/)![1]!;
  assert(!["0", "8787", "8788"].includes(new URL(url).port));
  browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });

  async function open(
    width: number,
    options: { video?: boolean; reducedMotion?: boolean } = {},
  ) {
    const context = await browser!.newContext({
      viewport: { width, height: 800 },
      locale: "en-US",
      reducedMotion: options.reducedMotion ? "reduce" : "no-preference",
      ...(options.video
        ? { recordVideo: { dir: out, size: { width, height: 800 } } }
        : {}),
    });
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem("thyra:shellEditorMode", "off");
      localStorage.setItem(
        "thyra:collaborationProfile",
        JSON.stringify({ displayName: "Stage tester", color: "#0969da" }),
      );
      // Resizes, timed on the page's own clock.
      const w = window as unknown as {
        __resizes: Array<{ t: number; terminal: string; size: string }>;
      };
      w.__resizes = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string" && data.includes('"terminal.resize"')) {
          const rpc = JSON.parse(data);
          w.__resizes.push({
            t: performance.now(),
            terminal: rpc.params.terminal_id,
            size: `${rpc.params.cols}x${rpc.params.rows}`,
          });
        }
        return send.call(this, data);
      };
    });
    page.setDefaultTimeout(12000);
    page.on("pageerror", console.error);
    await page.goto(url);
    await page.locator(".terminal-engine").first().waitFor();
    return { page, context };
  }
  const shown = (page: Page) =>
    page.locator(".pane-layout-cell:not(.is-hidden):not(.is-exiting)");
  const split = async () => {
    const result = await herdr.call("pane.split", {
      pane_id: root.pane_id,
      direction: "right",
    });
    return result.pane as { pane_id: string; terminal_id: string };
  };

  const desktop = await open(1400, { video: true });
  // Size the root pane from this page: it takes control by typing.
  await desktop.page.locator(".terminal-view").first().click();
  await desktop.page.keyboard.type("a");
  await desktop.page
    .locator(".pane-control-status", { hasText: "Controlled here" })
    .first()
    .waitFor();

  // Closing a split whose program exits (Ctrl+D, exit).
  let right = await split();
  await until(
    "split shown",
    async () => (await shown(desktop.page).count()) === 2,
  );
  await desktop.page.waitForTimeout(600);
  const exited = await record(desktop.page, 1200, async () => {
    await herdr.client.call("terminal.send", {
      terminal: right.terminal_id,
      text: "exit",
    });
  });
  const exitReport = checkGrowth(
    "program exit",
    exited,
    root.pane_id,
    root.terminal_id,
  );

  // Closing a split from the pane menu (pane.close).
  right = await split();
  await until(
    "split shown",
    async () => (await shown(desktop.page).count()) === 2,
  );
  await desktop.page.waitForTimeout(600);
  const closed = await record(desktop.page, 1200, async () => {
    await herdr.call("pane.close", { pane_id: right.pane_id });
  });
  const closeReport = checkGrowth(
    "pane close",
    closed,
    root.pane_id,
    root.terminal_id,
  );

  // A new split grows in while its sibling shrinks; one resize, after.
  // The split spawns a terminal first: sample long enough to see it land.
  const opened = await record(desktop.page, 3000, async () => {
    right = await split();
  });
  const rootTrack = opened.samples
    .map((s) => s.cells.find((c) => c.pane === root.pane_id && !c.hidden))
    .filter(Boolean) as Sample["cells"];
  const shrinking = rootTrack.filter(
    (c) =>
      c.width < rootTrack[0]!.width - 0.5 &&
      c.width > rootTrack.at(-1)!.width + 0.5,
  );
  assert(shrinking.length >= 6, `split: ${shrinking.length} frames`);
  const entering = opened.samples.flatMap((s) =>
    s.cells.filter(
      (c) => c.pane === right.pane_id && c.opacity > 0.02 && c.opacity < 0.98,
    ),
  );
  assert(entering.length >= 3, "split: the new pane fades in");
  assert.equal(
    opened.resizes.filter((r) => r.terminal === root.terminal_id).length,
    1,
    "split: one resize",
  );

  // Screenshots mid-animation, with every animation ten times slower.
  const cdp = await desktop.context.newCDPSession(desktop.page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.1 });
  await desktop.page.waitForTimeout(400);
  const shots: string[] = [];
  await herdr.call("pane.close", { pane_id: right.pane_id });
  let elapsed = 0;
  for (const at of [250, 700, 1200, 1800, 2600]) {
    await desktop.page.waitForTimeout(at - elapsed);
    elapsed = at;
    const path = join(out, `close-${at}ms-slowed.png`);
    await desktop.page.screenshot({ path });
    shots.push(path);
  }
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });

  // A phone shows one split at a time: closing it fades it over the next.
  right = await split();
  const phone = await open(410);
  await until(
    "phone split",
    async () =>
      (await phone.page.locator(".split-minimap-region").count()) === 2,
  );
  // Show the split that closes: tap its region in the split map.
  await phone.page.locator(".split-minimap-region").nth(1).click();
  await phone.page
    .locator(`.pane-layout-cell.is-active[data-pane-id="${right.pane_id}"]`)
    .waitFor();
  await phone.page.waitForTimeout(400);
  const phoneCdp = await phone.context.newCDPSession(phone.page);
  await phoneCdp.send("Animation.enable");
  await phoneCdp.send("Animation.setPlaybackRate", { playbackRate: 0.1 });
  const phoneClose = await record(phone.page, 2600, async () => {
    await herdr.call("pane.close", { pane_id: right.pane_id });
    await phone.page.waitForTimeout(900);
    await phone.page.screenshot({ path: join(out, "phone-close-slowed.png") });
  });
  const phoneGhost = phoneClose.samples.flatMap((s) =>
    s.cells.filter((c) => c.exiting),
  );
  assert(phoneGhost.length > 0, "phone: the closed pane fades out");
  await phoneCdp.send("Animation.setPlaybackRate", { playbackRate: 1 });

  // Reduced motion: the layout jumps, and the closed pane leaves at once.
  right = await split();
  const still = await open(1400, { reducedMotion: true });
  await until(
    "reduced split",
    async () => (await shown(still.page).count()) === 2,
  );
  await still.page.waitForTimeout(600);
  const jumped = await record(still.page, 800, async () => {
    await herdr.call("pane.close", { pane_id: right.pane_id });
  });
  const steps = new Set(
    jumped.samples
      .map((s) => s.cells.find((c) => c.pane === root.pane_id)?.width)
      .filter((w) => w !== undefined),
  );
  assert(steps.size <= 2, `reduced motion: ${[...steps].join(", ")}`);
  assert(
    !jumped.samples.some((s) => s.cells.some((c) => c.exiting)),
    "reduced motion: no fade",
  );

  await phone.context.close();
  await still.context.close();
  const video = await desktop.page.video()?.path();
  await desktop.context.close();
  herdr.close();
  console.log(
    JSON.stringify(
      {
        programExit: exitReport,
        paneClose: closeReport,
        split: { frames: shrinking.length, resizes: opened.resizes },
        screenshots: shots,
        video,
      },
      null,
      2,
    ),
  );
  console.log("Pane stage passed");
} finally {
  await browser?.close();
  for (const child of children.reverse()) {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
  hc.dispose();
}
