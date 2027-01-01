// Run after build:web. Exercise the real layout, ResizeObserver and websocket
// with a private, deterministic prompt and an emulated visual viewport.
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright-core";
import { HerdrCoreAdapter } from "../server/src/herdr-core/rpc-adapter";
import {
  findHcBinary,
  startIsolatedHc,
} from "../server/src/herdr-core/test-hc";

function fixture() {
  const draw = () => {
    const { columns, rows } = process.stdout;
    const rule = "─".repeat(columns - 1);
    process.stdout.write(
      `\x1b[2J\x1b[H${columns}x${rows}\x1b]7501;state=idle:app=claude-code\x07\x1b[${rows - 4};1H${rule}\r\n❯ \r\n${rule}\x1b[${rows - 3};3H`,
    );
  };
  process.stdout.write("\x1b[?1049h");
  process.stdout.on("resize", draw);
  process.stdin.resume();
  draw();
}

const hcBin = findHcBinary();
assert(hcBin);
const hc = startIsolatedHc(hcBin, "thyra-editor-test");
const adapter = new HerdrCoreAdapter({
  target: { kind: "socket", socketPath: hc.socketPath },
});
let server: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
let browser: Browser | undefined;
try {
  const node = Bun.spawnSync(["node", "-p", "process.execPath"])
    .stdout.toString()
    .trim();
  await adapter.call("workspace.create", {
    cwd: hc.root,
    argv: [node, "-e", `(${fixture.toString()})()`],
  });
  server = Bun.spawn(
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
    {
      env: {
        ...hc.env,
        HOME: hc.root,
        XDG_CACHE_HOME: hc.root + "/cache",
        XDG_DATA_HOME: hc.root + "/data",
      },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  let log = "";
  const out = server.stdout;
  void (async () => {
    for await (const chunk of out) log += Buffer.from(chunk).toString();
  })();
  const start = Date.now();
  while (!log.includes("url=http://") && Date.now() - start < 20000)
    await Bun.sleep(40);
  const url = log.match(/url=(http:\/\/[^/ ]+:\d+)/)?.[1];
  assert(url, "no private bridge");
  browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.CHROMIUM_PATH,
  });
  const page = await browser.newPage({
    viewport: { width: 390, height: 820 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  page.setDefaultTimeout(15000);
  page.on("pageerror", console.error);
  const calls: string[] = [];
  let host = false;
  page.on("websocket", (socket) =>
    socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string" || !payload.includes("terminal.")) return;
      const { method, params } = JSON.parse(payload);
      calls.push(method);
      if (method === "terminal.attach") host = !!params.host_theme?.appearance;
    }),
  );
  await page.addInitScript(() => {
    localStorage.setItem("thyra:promptEditorMode", "on");
    localStorage.setItem(
      "thyra:collaborationProfile",
      JSON.stringify({ displayName: "Mobile tester", color: "#0969da" }),
    );
  });
  await page.goto(url + "/?layout=mobile");
  // Explicitly take control even if the initial grid fits the display.
  await page
    .locator(".terminal-fit-chip")
    .first()
    .evaluate((b: HTMLElement) => b.click());
  const editor = page
    .locator(
      ".terminal-main[data-inline-editor] .prompt-editor :is(textarea,.cm-content)",
    )
    .first();
  await editor.waitFor();
  await editor.tap();
  await page.waitForTimeout(800);
  assert(host, "attach was missing host_theme");
  const measure = () =>
    page.evaluate(() => {
      const stage = document.querySelector(
        ".terminal-main[data-inline-editor]",
      )!;
      const canvas = stage
        .querySelector(".terminal-view")!
        .getBoundingClientRect();
      const editor = stage
        .querySelector(".prompt-editor")!
        .getBoundingClientRect();
      return {
        height: canvas.height,
        width: canvas.width,
        shift: stage.getBoundingClientRect().top - canvas.top,
        bottom: editor.bottom,
        draftHeight: editor.height,
      };
    });
  const keyboard = async (inset: number) => {
    await page.evaluate((inset) => {
      if (inset)
        Object.defineProperty(window.visualViewport, "height", {
          configurable: true,
          value: window.innerHeight - inset,
        });
      else Reflect.deleteProperty(window.visualViewport!, "height");
      window.visualViewport!.dispatchEvent(new Event("resize"));
    }, inset);
    await page.waitForTimeout(700);
  };
  const before = await measure();
  calls.length = 0;
  await keyboard(310);
  const open = await measure();
  assert.equal(open.height, before.height);
  assert.equal(
    open.shift,
    Math.round(2 * Math.min(310, Math.max(0, before.bottom - 510 + 8))) / 2,
  );
  const cdp = await page.context().newCDPSession(page);
  for (const y of [150, 170, 190, 220, 250, 270, 0]) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: !y ? "touchEnd" : y === 150 ? "touchStart" : "touchMove",
      touchPoints: y ? [{ x: 185, y }] : [],
    });
  }
  const panned = await measure();
  assert(
    panned.shift < open.shift - 60 && panned.shift > 0,
    `unexpected pan ${panned.shift}`,
  );
  await editor.fill("line 1\nline 2\nline 3\nline 4");
  await page.waitForTimeout(250);
  const draft = await measure();
  assert.equal(draft.height, before.height);
  assert(
    draft.draftHeight > open.draftHeight,
    "multiline draft did not expand",
  );
  assert(draft.bottom <= 510, "draft moved behind keyboard");
  await keyboard(0);
  const closed = await measure();
  assert.equal(closed.shift, 0);
  assert.equal(closed.height, before.height);
  const forbidden = calls.filter((m) =>
    ["terminal.history", "terminal.resize", "terminal.attach"].includes(m),
  );
  assert.deepEqual(forbidden, []);
  console.log({ before, open, panned, draft, closed, resize: 0, history: 0 });
  await page.setViewportSize({ width: 680, height: 420 });
  await page.waitForTimeout(1200);
  assert(calls.includes("terminal.resize"), "rotation did not refit");
  console.log("rotation refit:", await measure());
  await page.locator(".prompt-editor-actions button").last().tap();
  await editor.waitFor({ state: "detached" });
  calls.length = 0;
  await keyboard(190);
  assert(
    calls.includes("terminal.resize"),
    "direct input no longer fits above the keyboard",
  );
  console.log("direct keyboard refit: ok");
} finally {
  await browser?.close();
  server?.kill();
  await server?.exited;
  adapter.close();
  hc.dispose();
}
