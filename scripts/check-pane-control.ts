// After bun run build:web, run with bun scripts/check-pane-control.ts.
// Requires `hc` (herdr-core) and Playwright Chromium. It boots a private core
// and bridge and never targets a running server.
//
// The phone layout shows no pane controls: its pages take a pane with the
// fit chip or by typing, and the desktop takes it back.
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { HerdrCoreAdapter } from "../server/src/herdr-core/rpc-adapter";
import {
  findHcBinary,
  startIsolatedHc,
} from "../server/src/herdr-core/test-hc";

const hcBin = findHcBinary();
assert(hcBin, "hc (herdr-core) is not installed");
const hc = startIsolatedHc(hcBin, "thyra-pane-control");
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
function start(args: string[], cwd = home) {
  const child = Bun.spawn(args, {
    cwd,
    env,
    stdout: "pipe",
    stderr: "inherit",
  });
  children.push(child);
  return child;
}
async function until(what: string, condition: () => boolean) {
  const deadline = Date.now() + 15000;
  while (!condition()) {
    if (Date.now() >= deadline)
      throw new Error("Timed out waiting for " + what);
    await Bun.sleep(30);
  }
}

let browser: Browser | undefined;
const status = (page: Page) => page.locator(".pane-control-status");
const controlled = (page: Page) =>
  status(page).filter({ hasText: "Controlled here" }).waitFor();
const following = (page: Page) =>
  status(page)
    .filter({ hasText: /^Viewing - sized by / })
    .waitFor();
const take = (page: Page) =>
  page.getByRole("button", { name: "Take control", exact: true }).click();
// A phone page: it mirrors another device's grid, or sizes the pane itself.
const mirroring = (page: Page) =>
  page.locator(".terminal-view.is-following").waitFor();
const sizesHere = (page: Page) =>
  page.locator(".terminal-view:not(.is-following)").waitFor();

// What each page sent and shows, printed when a step fails.
const pages: Array<{
  page: Page;
  sent: string[];
  grid: () => string;
  width: number;
}> = [];
async function report() {
  for (const { page, sent, grid, width } of pages) {
    if (page.isClosed()) continue;
    const status = await page
      .locator(".pane-control-status")
      .allInnerTexts()
      .catch(() => []);
    console.error({ width, grid: grid(), status, sent: sent.slice(-40) });
  }
}

async function open(
  browser: Browser,
  url: string,
  width: number,
  watch = false,
  samePerson?: Page,
) {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    locale: "en-US",
  });
  // Share the test identity across isolated contexts, like two tabs of one user.
  if (samePerson)
    await context.addCookies(await samePerson.context().cookies());
  const page = await context.newPage();
  await page.addInitScript(() => {
    localStorage.setItem("thyra:shellEditorMode", "off");
    localStorage.setItem(
      "thyra:collaborationProfile",
      JSON.stringify({ displayName: "Pane tester", color: "#0969da" }),
    );
  });
  page.setDefaultTimeout(12000);
  page.on("pageerror", console.error);
  if (watch)
    await page.addInitScript(() =>
      localStorage.setItem("thyra:terminalViewByDefault", "true"),
    );
  const sent: string[] = [];
  let grid = "";
  let first = "";
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string" || !payload.startsWith("{")) return;
      const rpc = JSON.parse(payload);
      if (rpc.method)
        sent.push(
          rpc.method === "terminal.display" ? rpc.params.action : rpc.method,
        );
    });
    socket.on("framereceived", ({ payload }) => {
      let width = 0;
      let height = 0;
      if (typeof payload !== "string") {
        // Binary terminal frame (0x01): flags, optional ext byte, then the
        // big-endian grid.
        if (payload[0] !== 1 || payload.length < 7) return;
        const offset = payload[1]! & 0x80 ? 3 : 2;
        width = payload.readUInt16BE(offset);
        height = payload.readUInt16BE(offset + 2);
      } else if (payload.startsWith("{")) {
        const frame = JSON.parse(payload).terminal;
        width = frame?.width ?? 0;
        height = frame?.height ?? 0;
      }
      if (width) {
        grid = width + "x" + height;
        first ||= grid;
      }
    });
  });
  await page.goto(url);
  try {
    await until("first terminal frame", () => !!grid);
  } catch (error) {
    console.error(await page.locator("body").innerText(), sent);
    throw error;
  }
  const opened = { page, sent, first, grid: () => grid, width };
  pages.push(opened);
  return { ...opened, close: () => context.close() };
}

try {
  const herdr = new HerdrCoreAdapter({
    target: { kind: "socket", socketPath: hc.socketPath },
  });
  await herdr.call("workspace.create", {
    cwd: home,
    focus: true,
    argv: ["/bin/bash"],
  });
  herdr.close();
  const bridge = start(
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
    process.cwd(),
  );
  let log = "";
  void (async () => {
    for await (const chunk of bridge.stdout)
      log += Buffer.from(chunk).toString();
  })();
  await until("isolated Thyra", () => log.includes("url=http://"));
  const url = log.match(/url=(http:\/\/[^/ ]+:\d+)/)![1];
  assert.match(url, /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/);
  assert(!["0", "8787", "8788"].includes(new URL(url).port));
  browser = await chromium.launch({
    channel: "chromium",
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
    ],
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  const settled = (page: Page) =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  const sizing = (sent: string[]) =>
    sent.filter((m) => ["terminal.resize", "take", "pin"].includes(m));
  const desktop = await open(browser, url, 1400);
  // Opening a pane never takes it. The new terminal had no size yet, so the
  // first viewer's viewport became its grid.
  await status(desktop.page)
    .filter({ hasText: "Viewing at the current size" })
    .waitFor();
  await until("desktop grid", () => parseInt(desktop.grid(), 10) > 105);
  // Clicking into it does not take it either; typing does.
  await desktop.page.locator(".terminal-view").click();
  await settled(desktop.page);
  assert.deepEqual(sizing(desktop.sent), []);
  await desktop.page.keyboard.type("a");
  await controlled(desktop.page);
  const wide = desktop.grid();
  const phone = await open(browser, url, 410, false, desktop.page);
  await mirroring(phone.page);
  await until("shared desktop grid", () => desktop.grid() === phone.grid());
  assert.equal(phone.grid(), wide);
  await phone.page.setViewportSize({ width: 410, height: 510 });
  await phone.page.locator(".terminal-view").click();
  await phone.page.keyboard.type("x");
  await sizesHere(phone.page);
  await following(desktop.page);
  await until(
    "phone grid",
    () => phone.grid() !== wide && phone.grid() === desktop.grid(),
  );
  const narrow = phone.grid();
  // A software keyboard shrinks the controlling page: it refits fewer rows
  // and the follower mirrors them instead of the phone scaling its grid.
  const rows = (grid: string) => Number(grid.split("x")[1]);
  await phone.page.setViewportSize({ width: 410, height: 360 });
  await until(
    "keyboard refit",
    () => rows(phone.grid()) < rows(narrow) && desktop.grid() === phone.grid(),
  );
  assert.equal(
    await phone.page.locator(".terminal-view.is-following").count(),
    0,
  );
  await phone.page.setViewportSize({ width: 410, height: 510 });
  await until(
    "keyboard closed",
    () => phone.grid() === narrow && desktop.grid() === narrow,
  );
  // The desktop takes it back.
  await take(desktop.page);
  await controlled(desktop.page);
  await until("desktop handoff", () => desktop.grid() === wide);
  await phone.close();
  // A Control page that opens the pane only watches it, scaled, until it
  // types there; the grid does not fit it, so it offers to fit it.
  const other = await open(browser, url, 410, false, desktop.page);
  await mirroring(other.page);
  await settled(other.page);
  assert.equal(other.grid(), wide);
  assert.equal(desktop.grid(), wide);
  assert.deepEqual(sizing(other.sent), []);
  await other.page.locator(".terminal-fit-chip").waitFor();
  await other.page.locator(".terminal-view").click();
  await settled(other.page);
  assert.deepEqual(sizing(other.sent), []);
  await other.page.keyboard.type("z");
  await sizesHere(other.page);
  await following(desktop.page);
  await until(
    "typing takeover",
    () => other.grid() !== wide && desktop.grid() === other.grid(),
  );
  // One take, one resize: the viewport goes out just before the take, and
  // the refit once it lands has nothing new to send.
  await other.page.waitForTimeout(300);
  assert.deepEqual(sizing(other.sent), ["terminal.resize", "take"]);
  assert.equal(await other.page.locator(".terminal-fit-chip").count(), 0);
  const owned = other.grid();
  desktop.sent.length = 0;
  // Opening voice UI and moving the keyboard must not reclaim a followed pane.
  await desktop.page
    .getByRole("button", { name: "Voice typing", exact: true })
    .first()
    .click();
  // The isolated bridge has no transcription provider. Wait for its
  // response so voice UI cannot cover a later display-menu action.
  const voiceNotice = desktop.page.locator(".ui-toast").filter({
    hasText: "Voice input is not configured",
  });
  await voiceNotice
    .getByRole("button", { name: "Dismiss notification" })
    .click();
  await voiceNotice.waitFor({ state: "hidden" });
  await desktop.page.setViewportSize({ width: 1400, height: 610 });
  await desktop.page.setViewportSize({ width: 1400, height: 800 });
  await settled(desktop.page);
  // Nor does a click into the followed screen; the fit chip does.
  await desktop.page.locator(".terminal-view").click();
  await settled(desktop.page);
  assert.equal(other.grid(), owned);
  assert.deepEqual(sizing(desktop.sent), []);
  await desktop.page.locator(".terminal-fit-chip").click();
  await controlled(desktop.page);
  await until("fit takeover", () => desktop.grid() === wide);
  await other.page.keyboard.type("z");
  await sizesHere(other.page);
  await until("typing takeover", () => desktop.grid() === owned);
  desktop.sent.length = 0;
  await other.close();
  await following(desktop.page);
  await settled(desktop.page);
  assert.equal(desktop.grid(), owned);
  assert.deepEqual(sizing(desktop.sent), []);
  await desktop.page.locator(".terminal-view").click();
  await desktop.page.keyboard.type("q");
  await controlled(desktop.page);
  await until("active desktop", () => desktop.grid() === wide);
  // herdr-app elsewhere types into the terminal: this page follows it and
  // its display claim ends, until it types again.
  const elsewhere = new HerdrCoreAdapter({
    target: { kind: "socket", socketPath: hc.socketPath },
  });
  try {
    const terminalId: string = (await elsewhere.call("pane.list")).panes[0]
      .terminal_id;
    const stream = await elsewhere.client.attachTerminal(terminalId, {
      cols: 90,
      rows: 20,
      sizeControl: true,
    });
    stream.sendData("echo ELSEWHERE\r");
    desktop.sent.length = 0;
    await until("elsewhere grid", () => desktop.grid() === "90x20");
    await status(desktop.page)
      .filter({ hasText: "Viewing at the current size" })
      .waitFor();
    await desktop.page.locator(".terminal-fit-chip").waitFor();
    await desktop.page.setViewportSize({ width: 1300, height: 800 });
    await desktop.page.setViewportSize({ width: 1400, height: 800 });
    await settled(desktop.page);
    assert.deepEqual(sizing(desktop.sent), []);
    stream.close();
  } finally {
    elsewhere.close();
  }
  await desktop.page.locator(".terminal-view").click();
  await desktop.page.keyboard.type("w");
  await controlled(desktop.page);
  await until("typed back", () => desktop.grid() === wide);
  // Exercise the shared display menu, including pinning and withdrawing
  // while following. With both clients in View, the last grid stays put.
  const displayOption = async (page: Page, name: string) => {
    await page.getByRole("button", { name: "Display options" }).click();
    const option = page.getByRole("menuitemcheckbox", { name });
    await option.press("Enter");
    await option.waitFor({ state: "hidden" });
  };
  await displayOption(desktop.page, "Resize here");
  await until("pin", () => desktop.sent.includes("pin"));
  // The fit chip is an explicit take: it overrides the desktop's pin.
  const mirror = await open(browser, url, 410, false, desktop.page);
  await mirroring(mirror.page);
  // The floating keyboard button covers the chip's corner on a phone.
  await mirror.page.locator(".terminal-fit-chip").dispatchEvent("click");
  await sizesHere(mirror.page);
  await following(desktop.page);
  await until(
    "explicit pin override",
    () => mirror.grid() !== wide && mirror.grid() === desktop.grid(),
  );
  const fixed = mirror.grid();
  desktop.sent.length = 0;
  await displayOption(desktop.page, "View mode");
  await until("withdraw follower", () => desktop.sent.includes("release"));
  // A closed phone still holds the size it left, until a device takes it.
  await mirror.close();
  await following(desktop.page);
  // Enable input independently and click inside the mirrored phone grid.
  const input = desktop.page.getByRole("button", {
    name: "Input",
    exact: true,
  });
  if ((await input.getAttribute("aria-pressed")) !== "true")
    await input.click();
  await desktop.page
    .locator('.pane-control button[aria-pressed="true"]')
    .first()
    .waitFor();
  await desktop.page
    .locator(".terminal-view")
    .click({ position: { x: 90, y: 60 } });
  await desktop.page
    .locator(".terminal-engine-input:focus")
    .waitFor({ state: "attached" });
  await desktop.page.keyboard.type("v");
  await until("View input while following", () =>
    desktop.sent.some((m) => m === "terminal.input" || m === "terminal.key"),
  );
  assert(
    !desktop.sent.includes("take") && !desktop.sent.includes("terminal.resize"),
  );
  assert.equal(desktop.grid(), fixed);
  await take(desktop.page);
  await controlled(desktop.page);
  await until("restore desktop", () => desktop.grid() === wide);
  console.log("Pane control passed", { wide, narrow });
} catch (error) {
  await report();
  throw error;
} finally {
  await browser?.close();
  for (const child of children.reverse()) {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
  hc.dispose();
}
