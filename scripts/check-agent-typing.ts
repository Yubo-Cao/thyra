// After bun run build:web, run with bun scripts/check-agent-typing.ts.
// Real Claude Code in a private core and bridge, with frames to the page
// delayed: predicted text must show before its echo, a scroll must follow one
// curve, and a draft must survive a reload. Claude gets a made-up key and a
// dead proxy, so nothing leaves the machine.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { HerdrCoreAdapter } from "../server/src/herdr-core/rpc-adapter";
import {
  findHcBinary,
  startIsolatedHc,
} from "../server/src/herdr-core/test-hc";

const DELAY = 250;
const claude = realpathSync(process.env.CLAUDE_BIN ?? Bun.which("claude")!);
const hcBin = findHcBinary();
assert(hcBin, "hc (herdr-core) is not installed");
const hc = startIsolatedHc(hcBin, "thyra-agent-typing");
const home = hc.root;
const project = join(home, "project");
const config = join(home, "claude");
mkdirSync(project, { recursive: true });
const id = crypto.randomUUID();
const transcripts = join(
  config,
  "projects",
  project.replace(/[^a-zA-Z0-9]/g, "-"),
);
mkdirSync(transcripts, { recursive: true });
let parentUuid: string | null = null;
writeFileSync(
  join(transcripts, id + ".jsonl"),
  Array.from({ length: 40 }, (_, i) => {
    const uuid = crypto.randomUUID();
    const user = i % 2 === 0;
    const text = Array.from(
      { length: 25 },
      (_, j) => `Line ${i}-${j} ${"word ".repeat(3 + ((i * j) % 9))}`,
    ).join("\n");
    const entry = {
      parentUuid,
      isSidechain: false,
      userType: "external",
      cwd: project,
      sessionId: id,
      version: "2.1.0",
      timestamp: new Date(Date.now() - (40 - i) * 60000).toISOString(),
      type: user ? "user" : "assistant",
      uuid,
      message: user
        ? { role: "user", content: "question " + i }
        : {
            id: "msg_" + i,
            type: "message",
            role: "assistant",
            model: "claude-opus-5-6",
            content: [{ type: "text", text: "```\n" + text + "\n```" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
    };
    parentUuid = uuid;
    return JSON.stringify(entry);
  })
    .concat(
      // Claude writes a session's name into the rule above its prompt.
      JSON.stringify({
        type: "agent-name",
        agentName: "a-named-session",
        sessionId: id,
      }),
    )
    .join("\n") + "\n",
);
const key = "sk-ant-api03-" + "x".repeat(95);
writeFileSync(
  join(config, ".claude.json"),
  JSON.stringify({
    hasCompletedOnboarding: true,
    theme: "dark",
    numStartups: 5,
    customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
    projects: {
      [project]: {
        hasTrustDialogAccepted: true,
        hasCompletedProjectOnboarding: true,
      },
    },
  }),
);
writeFileSync(
  join(config, "settings.json"),
  JSON.stringify({ tui: "fullscreen" }),
);
const dead = "http://127.0.0.1:9";
const env = {
  ...hc.env,
  HOME: home,
  SHELL: "/bin/bash",
  LANG: "C.UTF-8",
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_DATA_HOME: join(home, "data"),
};
let bridge: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
let browser: Browser | undefined;
async function until(what: string, ok: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 20000;
  while (!(await ok())) {
    if (Date.now() >= deadline) throw new Error("Timed out: " + what);
    await Bun.sleep(30);
  }
}

try {
  const herdr = new HerdrCoreAdapter({
    target: { kind: "socket", socketPath: hc.socketPath },
  });
  await herdr.call("workspace.create", {
    cwd: project,
    focus: true,
    argv: [
      "/usr/bin/env",
      "HOME=" + home,
      "CLAUDE_CODE_TMPDIR=" + home,
      "CLAUDE_CONFIG_DIR=" + config,
      "ANTHROPIC_API_KEY=" + key,
      "ANTHROPIC_BASE_URL=" + dead,
      "HTTPS_PROXY=" + dead,
      "HTTP_PROXY=" + dead,
      "DISABLE_AUTOUPDATER=1",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
      claude,
      "--resume",
      id,
    ],
  });
  bridge = Bun.spawn(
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
  let log = "";
  const out = bridge.stdout;
  void (async () => {
    for await (const chunk of out) log += Buffer.from(chunk).toString();
  })();
  await until("isolated Thyra", () => log.includes("url=http://"));
  const url = log.match(/url=(http:\/\/[^/ ]+:\d+)/)![1]!;
  assert(!["0", "8787", "8788"].includes(new URL(url).port));

  browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  const context = await browser.newContext({
    // Narrow enough for a prompt line to wrap.
    viewport: { width: 900, height: 800 },
    locale: "en-US",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", console.error);
  await page.addInitScript((delay) => {
    localStorage.setItem(
      "thyra:collaborationProfile",
      JSON.stringify({ displayName: "Typing tester", color: "#0969da" }),
    );
    // Delay what the page receives, in order.
    const add = WebSocket.prototype.addEventListener;
    // One queue: timers alone may fire out of order.
    const held: { due: number; run: () => void }[] = [];
    const drain = () => {
      while (held.length && held[0]!.due <= performance.now())
        held.shift()!.run();
      if (held.length)
        setTimeout(drain, Math.max(0, held[0]!.due - performance.now()));
    };
    let due = 0;
    const late = (socket: WebSocket, fn: (e: Event) => void) => (e: Event) => {
      const uneven = (window as never as { uneven?: boolean }).uneven;
      const wait = uneven ? 120 + Math.random() * 380 : delay;
      due = Math.max(due, performance.now() + wait);
      held.push({ due, run: () => fn.call(socket, e) });
      if (held.length === 1) setTimeout(drain, wait);
    };
    WebSocket.prototype.addEventListener = function (
      this: WebSocket,
      type: string,
      fn: never,
      options: never,
    ) {
      add.call(this, type, type === "message" ? late(this, fn) : fn, options);
    } as never;
    Object.defineProperty(WebSocket.prototype, "onmessage", {
      set(this: WebSocket, fn) {
        add.call(this, "message", late(this, fn));
      },
    });
    const w = window as unknown as TestWindow;
    w.wheels = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (typeof data === "string" && data.includes("terminal.scroll")) {
        const msg = JSON.parse(data);
        if (msg.method === "terminal.scroll") {
          w.firstScroll ??= performance.now();
          w.wheels.push(
            msg.params.lines * (msg.params.direction === "up" ? 1 : -1),
          );
        }
      }
      return send.call(this, data);
    };
    w.pinned = 0;
    w.exposed = 0;
    const observe = () => {
      const term = w.testTerm;
      if (!term) return requestAnimationFrame(observe);
      term.onScrollPresentation(({ y, end }) => {
        if (
          y > 0 &&
          end > term.rows / 2 &&
          y === Math.round(end * term.deviceGrid()!.cellH)
        )
          w.pinned++;
      });
      const check = term.onRender(() => {
        if (!w.pinned) return;
        const view = term.buffer.active;
        if (term.scrollPresentation().y) {
          if (!w.hinted)
            for (let i = term.rows - 1; i >= 0; i--)
              if (
                /^❯\s+Try /.test(
                  view.getLine(view.viewportY + i).translateToString(true),
                )
              )
                w.hinted = true;
          return;
        }
        for (let i = 0; i < term.rows; i++)
          if (
            view
              .getLine(view.viewportY + i)
              ?.translateToString(true)
              .includes("Jump to bottom")
          )
            w.exposed++;
      });
      window.addEventListener("keydown", () => check.dispose(), { once: true });
    };
    requestAnimationFrame(observe);
  }, DELAY);
  // Observe the real renderer without shipping a test hook in the client.
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.route("**/assets/terminal-shared-*.js", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      'this.screen.className="terminal-engine-screen"',
      '(this.screen.className="terminal-engine-screen",window.testTerm=this)',
    );
    await route.fulfill({ response, body });
  });
  type TestWindow = Window & {
    testTerm: {
      screen: HTMLCanvasElement;
      screenBounds(): DOMRect;
      cols: number;
      rows: number;
      undrawn: boolean;
      write(text: string): void;
      onSyncRender(fn: () => void): { dispose(): void };
      deviceGrid(): { cellH: number } | null;
      scrollPresentation(): { y: number };
      onScrollPresentation(
        fn: (state: { y: number; end: number }) => void,
      ): void;
      modes: { mouseTrackingMode: string };
      buffer: {
        active: {
          viewportY: number;
          getLine(y: number): { translateToString(trim: boolean): string };
        };
      };
      hasSelection(): boolean;
      onData(fn: (data: string) => void): void;
      onRender(fn: () => void): { dispose(): void };
    };
    reports: string[];
    wheels: number[];
    firstScroll?: number;
    pinned: number;
    hinted?: boolean;
    exposed: number;
    painted: Promise<{ frames: number; ms: number } | null>;
  };
  await page.goto(url);
  const shot = (name: string) =>
    process.env.SHOTS &&
    page.screenshot({ path: join(process.env.SHOTS, name + ".png") });
  await page.locator(".terminal-view canvas").first().waitFor();
  await page.waitForTimeout(9000);
  const telemetry = () =>
    page.evaluate(() => {
      const w = window as unknown as TestWindow;
      return {
        pinned: w.pinned,
        hinted: w.hinted,
        exposed: w.exposed,
        wheels: w.wheels,
        firstScroll: w.firstScroll,
        offset: w.testTerm.scrollPresentation().y,
      };
    });
  // Offline resumed sessions don't generate a next-prompt suggestion.
  // Seed only the empty prompt's styled cells in restty, never PTY input.
  const hint = (show: boolean) =>
    page.evaluate((show) => {
      const term = (window as unknown as TestWindow).testTerm;
      const view = term.buffer.active;
      for (let i = term.rows - 1; i >= 0; i--) {
        const line = view.getLine(view.viewportY + i).translateToString(true);
        if (!/^❯(?:\s+Try .*|\s*)$/.test(line)) continue;
        const cells = show
          ? '\x1b[7mT\x1b[0;2mry "fix typecheck errors"'
          : "\x1b[K\x1b[7m ";
        term.write(`\x1b7\x1b[${i + 1};3H${cells}\x1b[0m\x1b8`);
        return performance.now();
      }
      throw new Error("No idle Claude prompt");
    }, show);
  const hintedAt = await hint(true);
  await page.locator(".terminal-view").click({ position: { x: 300, y: 200 } });
  // Opening a new page only follows the shared grid. The click takes
  // control. Wait for a quiet, *owned* pane before checking read-ahead.
  await page.waitForTimeout(4500);
  const warm = await telemetry();
  console.log("idle prefetch", warm);
  assert(
    warm.firstScroll && warm.firstScroll - hintedAt < 1200,
    "taking control does not incur the typing grace period",
  );
  assert(warm.pinned > 0, "the idle probe pinned the native GPU band");
  assert(warm.hinted, "the probe ran with an inverse/faint placeholder");
  assert.equal(warm.exposed, 0, "no probe label was exposed while warming");
  const requested = warm.wheels.filter((n) => n > 0).reduce((a, b) => a + b, 0);
  assert(requested >= 32 && requested <= 65, "one multi-step read-ahead");
  assert(warm.wheels.at(-1)! < 0, "the probe sent the return trip");
  assert.equal(warm.offset, 0, "the live screen is unshifted before typing");
  await hint(false);
  await page.keyboard.type("a");
  await page.waitForTimeout(1500);

  const grid = () =>
    page.evaluate(() => {
      const term = (window as unknown as TestWindow).testTerm;
      const { left, top, width, height } = term.screenBounds();
      const buffer = term.buffer.active;
      return {
        left,
        top,
        w: width / term.cols,
        h: height / term.rows,
        mouse: term.modes.mouseTrackingMode,
        lines: Array.from({ length: term.rows }, (_, y) =>
          buffer.getLine(y + buffer.viewportY)!.translateToString(true),
        ),
      };
    });
  const screen = await grid();
  assert.equal(screen.mouse, "drag");
  assert(screen.lines.some((line) => line.includes("Line 39-24 ")));
  assert(!screen.lines.some((line) => line.includes("Jump to bottom")));
  const first = screen.lines.findIndex((line) => line.includes("Line 39-1 "));
  assert(first > 0);
  const point = (col: number, row: number) => ({
    x: screen.left + (col + 0.5) * screen.w,
    y: screen.top + (row + 0.5) * screen.h,
  });
  const start = point(2, first);
  const end = point(screen.lines[first + 2]!.length - 1, first + 2);
  await page.evaluate(() => {
    const w = window as unknown as TestWindow;
    w.reports = [];
    w.testTerm.onData((data) => {
      // DECSET 1003 may report a hover before the button goes down.
      const report = /^\x1b\[<(\d+);/.exec(data);
      if (report && (Number(report[1]) & 35) !== 35) w.reports.push(data);
    });
  });
  const reports = () =>
    page.evaluate(() => (window as unknown as TestWindow).reports);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  // Sample two empty cells in the same draw. Only the upper one should
  // have the selection background. Start the clock on actual pointermove.
  await page.evaluate(
    ({ first, w, h }) => {
      (window as unknown as TestWindow).painted = new Promise((resolve) => {
        setTimeout(() => resolve(null), 2000);
        const term = (window as unknown as TestWindow).testTerm;
        window.addEventListener(
          "pointermove",
          () => {
            const at = performance.now();
            let frames = 0;
            const tick = () => {
              if (performance.now() - at < 1000) {
                frames++;
                requestAnimationFrame(tick);
              } else resolve(null);
            };
            requestAnimationFrame(tick);
            const handler = term.onRender(() => {
              if (!term.hasSelection()) return;
              const canvas = document.createElement("canvas");
              canvas.width = 1;
              canvas.height = 2;
              const ctx = canvas.getContext("2d")!;
              for (const i of [0, 1])
                ctx.drawImage(
                  term.screen,
                  Math.floor(70 * w),
                  Math.floor((first + 1.5 + i) * h),
                  1,
                  1,
                  0,
                  i,
                  1,
                  1,
                );
              const data = ctx.getImageData(0, 0, 1, 2).data;
              if (data.slice(0, 3).some((v, i) => v !== data[i + 4])) {
                handler.dispose();
                resolve({ frames, ms: performance.now() - at });
              }
            });
          },
          { capture: true, once: true },
        );
      });
    },
    { first, w: screen.w, h: screen.h },
  );
  await page.mouse.move(end.x, end.y);
  const timing = await page.evaluate(
    () => (window as unknown as TestWindow).painted,
  );
  console.log("selection", timing);
  assert(
    timing && timing.frames <= 2 && timing.ms < DELAY,
    "local highlight in two frames",
  );
  await page.mouse.up();
  assert.equal((await reports()).length, 3, "Claude got the drag once, whole");
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await until("clipboard", async () => !!(await clipboard()));
  console.log("copied", JSON.stringify(await clipboard()));
  const transcript = screen.lines
    .slice(first, first + 3)
    .map((line) => line.slice(2))
    .join("\n");
  assert.equal(await clipboard(), transcript);
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await page.keyboard.press("Control+c");
  await until("repeat copy", async () => (await clipboard()) === transcript);
  await page.mouse.dblclick(start.x, start.y);
  await until("word", async () => (await clipboard()) === "Line");
  await page.waitForTimeout(DELAY * 2);
  assert.equal(await clipboard(), "Line");
  assert.deepEqual(
    (await reports()).slice(3),
    [`\x1b[<0;3;${first + 1}M`, `\x1b[<0;3;${first + 1}m`],
    "only the first click reached Claude",
  );
  await page.keyboard.down("Shift");
  await page.mouse.click(end.x, end.y);
  await page.keyboard.up("Shift");
  await until(
    "extended selection",
    async () => (await clipboard()) === transcript,
  );
  assert.equal((await reports()).length, 5);
  const prompt = screen.lines.findIndex((line) => /^❯\s+a$/.test(line));
  assert(prompt >= 0);
  const caret = point(2, prompt);
  await page.mouse.click(caret.x, caret.y);
  await page.waitForTimeout(DELAY * 2);
  await page.keyboard.type("z");
  await until("Claude inserted at clicked column", async () =>
    (await grid()).lines.some((line) => /^❯\s+za$/.test(line)),
  );
  await page.keyboard.press("End");
  await page.waitForTimeout(DELAY * 2);

  const [pane] = (await herdr.call("pane.list")).panes;
  const { read } = await herdr.call("pane.read", {
    pane_id: pane.pane_id,
    source: "visible",
    // A positive history count makes hc scroll a fullscreen app to stitch
    // earlier pages, changing the very screen the check is observing.
    lines: 0,
  });
  assert.match(read.text, /─ a-named-session ─/, "the session shows its name");

  const typed = async (text: string) => {
    await page.evaluate(() => {
      const w = window as never as { seen: number | null; at: number };
      w.seen = null;
      w.at = performance.now();
      const poll = () => {
        const el = document.querySelector(".terminal-echo-text");
        if (el?.textContent && w.seen === null)
          w.seen = performance.now() - w.at;
        if (performance.now() - w.at < 1000) requestAnimationFrame(poll);
      };
      poll();
    });
    if (/^[ -~]+$/.test(text)) await page.keyboard.type(text);
    else await page.keyboard.insertText(text);
    await page.waitForTimeout(60);
    const preview = await page.evaluate(() =>
      [...document.querySelectorAll(".terminal-echo-text")]
        .map((span) => span.textContent)
        .join(""),
    );
    await shot("echo-" + text.length);
    const seen = await page.evaluate(
      () => (window as never as { seen: number | null }).seen,
    );
    await page.waitForTimeout(1200);
    const left = await page.locator(".terminal-echo-text").count();
    return { text, preview, seen: seen && Math.round(seen), left };
  };
  for (const text of ["b", " token x", "中文"]) {
    const result = await typed(text);
    console.log("echo", result);
    assert(
      result.seen !== null && result.seen < DELAY,
      "predicted before echo",
    );
    assert.equal(result.preview, text);
    assert.equal(result.left, 0, "the prediction hands over to the real text");
  }

  // A long line at speed over an uneven link: what shows never falls behind
  // or away from what was typed, though each frame shows an older state.
  await page.keyboard.press("Control+u");
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    const w = window as never as {
      typed: string;
      last: number;
      uneven: boolean;
      bad: string[];
      gone: number;
      frames: number;
    };
    Object.assign(w, {
      typed: "",
      last: 0,
      uneven: true,
      bad: [],
      gone: 0,
      frames: 0,
    });
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Backspace") w.typed = w.typed.slice(0, -1);
        else if (e.key === "Enter" && e.shiftKey) w.typed += "\n";
        else if (e.key.length === 1) w.typed += e.key;
        w.last = performance.now();
      },
      { capture: true },
    );
    const term = (window as unknown as TestWindow).testTerm;
    const sample = () => {
      // Within the shortest delay the screen cannot have caught up.
      if (w.typed && performance.now() - w.last < 100) {
        w.frames++;
        // Rows in order, without the spaces that a wrap or an edge hides.
        const bare = (text: string) => text.replace(/\s/g, "");
        const text = [...document.querySelectorAll(".terminal-echo-text")]
          .map((span) => span.textContent)
          .join("");
        if (!document.querySelector(".terminal-echo")) w.gone++;
        else if (!bare(w.typed).endsWith(bare(text)))
          w.bad.push(text + " | " + w.typed);
      }
    };
    // A queued VT update defers echo handover to the GPU draw. A rAF
    // callback may run *before* that draw and see the previous DOM. Sample
    // that frame synchronously with restty, after its echo listener.
    const poll = () => {
      if (term.undrawn) {
        const listener = term.onSyncRender(() => {
          listener.dispose();
          sample();
        });
      } else sample();
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(() => requestAnimationFrame(poll));
  });
  const keys: Record<string, string> = {
    "#": "Backspace",
    " ": "Space",
    "\n": "Shift+Enter",
  };
  const long =
    "the quick brown fox jumps over the lazy dogg#s back, aaa bbb and away\n" +
    "- a second line that is long enough to wrap in a narrow pane, as most " +
    "prompts do, see web/src/components/terminal/terminalSession.ts for it\n" +
    "\n- and a third onee##e";
  let typedKeys = 0;
  for (const ch of long) {
    await page.keyboard.press(keys[ch] ?? ch);
    if (++typedKeys % 40 === 0) await shot("lines-" + typedKeys);
    await page.waitForTimeout(20 + Math.random() * 110);
  }
  const line = await page.evaluate(() => {
    const { bad, gone, frames, typed } = window as never as Record<
      string,
      never
    >;
    return { bad, gone, frames, typed };
  });
  console.log("fast typing", line);
  assert.equal((line.bad as string[]).length, 0, "no wrong text was painted");
  assert(Number(line.gone) < Number(line.frames) * 0.05, "the text stayed");
  await page.waitForTimeout(1500);
  assert.equal(await page.locator(".terminal-echo-text").count(), 0);

  // A pinyin input method on Windows: its first key comes before the composition,
  // digits pick a candidate, and Claude has Kitty keys on.
  await page.keyboard.press("Control+c");
  await page.waitForTimeout(1500);
  await page.evaluate(() => Object.assign(window, { uneven: false }));
  const cdp = await context.newCDPSession(page);
  const imeKey = (code: string, type: "rawKeyDown" | "keyUp", key: string) =>
    cdp.send("Input.dispatchKeyEvent", {
      type,
      code,
      key,
      windowsVirtualKeyCode: type === "keyUp" ? key.charCodeAt(0) : 229,
    });
  const drafted = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".terminal-echo-draft")]
        .map((span) => span.textContent)
        .join(""),
    );
  const compose = (text: string) =>
    cdp.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  for (const [letters, picked] of [
    ["nin", "您"],
    ["hao", "好"],
  ] as const) {
    for (const [i, ch] of [...letters].entries()) {
      const code = "Key" + ch.toUpperCase();
      await imeKey(code, "rawKeyDown", "Process");
      await compose(letters.slice(0, i + 1));
      await imeKey(code, "keyUp", ch);
      await page.waitForTimeout(40);
    }
    assert.equal(await drafted(), letters, "the letters show as they compose");
    await imeKey("Digit1", "rawKeyDown", "Process");
    await cdp.send("Input.insertText", { text: picked });
    await imeKey("Digit1", "keyUp", "1");
  }
  // Dictation: a sentence that grows, is revised, and wraps.
  const said =
    "，请把折行问题修好，然后 update the terminal session file，顺便看看语音输入" +
    "在很长的句子里面是不是也能正常折行显示，再确认一次它不会漏掉任何一个字。";
  for (const n of [5, 12, 40, 30, said.length]) {
    await compose(said.slice(0, n));
    await page.waitForTimeout(60);
  }
  const rowsOf = async (name: string) =>
    page.evaluate((selector) => {
      const rows = new Map<number, string>();
      for (const span of document.querySelectorAll(selector)) {
        const y = Math.round(span.getBoundingClientRect().top);
        rows.set(y, (rows.get(y) ?? "") + span.textContent);
      }
      return [...rows].sort(([a], [b]) => a - b).map(([, text]) => text.trim());
    }, name);
  const ghost = await rowsOf(".terminal-echo-draft");
  await shot("dictation");
  assert(ghost.length > 1, "a long dictation wraps");
  await cdp.send("Input.insertText", { text: said });
  await page.waitForTimeout(1500);
  const { read: composed } = await herdr.call("pane.read", {
    pane_id: pane.pane_id,
    source: "visible",
    lines: 0,
  });
  const lines: string[] = composed.text.split("\n");
  const rule = (from?: number) =>
    lines.findLastIndex((row, i) => row.startsWith("──") && i < (from ?? 1e9));
  const drawn = lines
    .slice(rule(rule()) + 1, rule())
    .map((row) => row.slice(2).trim());
  console.log("composed", drawn);
  assert.equal(
    drawn.join("").replace(/\s/g, ""),
    ("您好" + said).replace(/\s/g, ""),
    "Claude got the committed text and nothing else",
  );
  assert.deepEqual(
    [drawn[0].slice(2), ...drawn.slice(1)],
    ghost,
    "the ghost text wrapped as Claude does",
  );
  await page.keyboard.press("Control+c");
  await page.waitForTimeout(1000);

  const band = () =>
    page.evaluate(() => {
      const term = (window as unknown as TestWindow).testTerm;
      const samples: number[] = [];
      const start = performance.now();
      return new Promise<number[]>((resolve) => {
        const poll = () => {
          const { y } = term.scrollPresentation();
          if (y && y !== samples.at(-1)) samples.push(y);
          if (performance.now() - start < 4000) requestAnimationFrame(poll);
          else resolve(samples);
        };
        poll();
      });
    });
  const covered = () =>
    page.evaluate(
      () => !!(window as unknown as TestWindow).testTerm.scrollPresentation().y,
    );
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y);
  await page.mouse.up();
  await page.mouse.move(400, 300);
  await page.evaluate(() => {
    const w = window as unknown as TestWindow & { firstPixel?: number };
    window.addEventListener(
      "wheel",
      () => {
        const start = performance.now();
        w.testTerm.onScrollPresentation(({ y }) => {
          if (y > 0) w.firstPixel ??= performance.now() - start;
        });
      },
      { capture: true, once: true },
    );
  });
  await page.mouse.wheel(0, -100);
  await page.waitForTimeout(DELAY);
  const firstPixel = await page.evaluate(
    () => (window as unknown as { firstPixel?: number }).firstPixel,
  );
  console.log("first cached movement (ms)", firstPixel);
  assert(
    firstPixel !== undefined && firstPixel < DELAY,
    "the first notch moves before Claude replies",
  );
  await page.waitForTimeout(1200);
  // The real PTY can move in either direction as the cache fills/returns.
  // Track the numbered rows in the fixture plus the GPU displacement, not
  // just the offset (which resets whenever Ink moves the origin).
  const glide = await page.evaluate(async () => {
    const w = window as unknown as TestWindow;
    const term = w.testTerm;
    const row = () => {
      const view = term.buffer.active;
      for (let i = 1; i < term.rows; i++) {
        const match = /Line (\d+)-(\d+) /.exec(
          view.getLine(view.viewportY + i).translateToString(true),
        );
        // Each adjacent pair of turns has 25 numbered lines, the
        // question and two blank lines. Skip the sticky first row.
        if (match) return i + (39 - Number(match[1])) * 14 - Number(match[2]);
      }
      throw new Error("Lost the transcript");
    };
    const origin = row();
    let drawn = 0;
    const updates = term.onSyncRender(() => {
      drawn = row() - origin;
    });
    const height = term.deviceGrid()!.cellH;
    const rect = term.screenBounds();
    let previous = 0,
      peak = 0,
      wrong = 0,
      moving = 0,
      longest = 0;
    let direction = 1,
      running = true;
    let last: number;
    const sample = () => {
      const shown = drawn + term.scrollPresentation().y / height;
      const delta = shown - previous;
      if (Math.abs(delta) > 0.01) {
        if (delta * direction < -0.1) wrong++;
        peak = Math.max(peak, Math.abs(delta));
        moving++;
        last = performance.now();
      }
      previous = shown;
      if (running) requestAnimationFrame(sample);
    };
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const start = w.wheels.length;
    sample();
    for (const pause of [350, 400, 0]) {
      direction = pause ? 1 : -1;
      last = performance.now();
      for (let n = 0; n < 15; n++) {
        // Windows detent: 100 physical pixels at 125% display scale.
        const wheel = new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + 100,
          clientY: rect.top + 100,
          deltaY: -direction * 80,
        });
        Object.defineProperty(wheel, "wheelDeltaY", { value: direction * 120 });
        term.screen.dispatchEvent(wheel);
        await wait(70);
        longest = Math.max(longest, performance.now() - last);
      }
      await wait(pause);
      if (pause && w.wheels.slice(start).some((n) => n < 0))
        throw new Error("Returned readable rows during a short pause");
    }
    await wait(1600);
    running = false;
    updates.dispose();
    return {
      peak,
      wrong,
      moving,
      longest,
      drawn,
      offset: term.scrollPresentation().y,
    };
  });
  console.log("multi-screen scroll", glide);
  assert.equal(glide.drawn, 45);
  assert.equal(glide.offset, 0);
  assert.equal(glide.wrong, 0);
  assert(glide.moving > 45 && glide.longest < DELAY, "no full-RTT wall");
  assert(glide.peak < 6, "no multi-notch catch-up jump");
  const samples = band();
  for (let i = 0; i < 25; i++) {
    await page.mouse.wheel(0, -47);
    await page.waitForTimeout(16);
    if (i === 14) await shot("scroll");
  }
  console.log("scroll cover frames", (await samples).length);
  assert((await samples).length > 5, "the band moved between redraws");
  await until("at rest the live screen shows", async () => !(await covered()));
  console.log("scroll settled", await telemetry());
  await shot("scrolled");

  // A draft in the prompt editor outlives a reload. Esc there reaches Claude.
  await page.keyboard.press("Control+c");
  await page.waitForTimeout(1500);
  await page.evaluate(() =>
    localStorage.setItem("thyra:promptEditorMode", "on"),
  );
  await page.reload();
  const editor = page.locator(".prompt-editor .cm-content");
  await editor.waitFor({ timeout: 20000 });
  await editor.click();
  await page.keyboard.type("keep **this** draft");
  await shot("draft");
  await page.waitForTimeout(100);
  await page.reload();
  await editor.waitFor({ timeout: 20000 });
  await until("the restored draft", async () =>
    (await editor.innerText()).includes("draft"),
  );
  // Letters go to the editor though the terminal, or nothing, has the
  // keyboard: none may reach Claude's own box, which would hide the editor.
  await editor.press("End");
  await page
    .locator(".terminal-view canvas")
    .first()
    .click({
      position: { x: 300, y: 120 },
    });
  assert(!(await editor.evaluate((el) => el === document.activeElement)));
  await page.keyboard.type(" first");
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.keyboard.type(" second");
  await until("typing taken by the editor", async () =>
    (await editor.innerText()).includes("draft first second"),
  );
  await page
    .locator(".terminal-view canvas")
    .first()
    .click({
      position: { x: 300, y: 120 },
    });
  await imeKey("KeyN", "rawKeyDown", "Process");
  await compose("n");
  await imeKey("KeyN", "keyUp", "n");
  await cdp.send("Input.insertText", { text: "您" });
  await until("composed text taken by the editor", async () =>
    (await editor.innerText()).includes("second您"),
  );
  await page.waitForTimeout(DELAY * 3);
  const { read: untouched } = await herdr.call("pane.read", {
    pane_id: pane.pane_id,
    source: "visible",
    lines: 0,
  });
  assert.doesNotMatch(untouched.text, /first|second|您\s*$/m);
  // The same person's second page gets it from the server.
  await page.waitForTimeout(1500);
  const other = await context.newPage();
  await other.goto(url);
  const second = other.locator(".prompt-editor .cm-content");
  await second.waitFor({ timeout: 20000 });
  await until("the synced draft", async () =>
    (await second.innerText()).includes("draft"),
  );
  await second.click();
  await other.keyboard.press("End");
  await other.keyboard.type(" plus");
  await until("the other page's edit", async () =>
    (await editor.innerText()).includes("plus"),
  );
  console.log("draft", JSON.stringify(await editor.innerText()));
  console.log("ok");
} finally {
  await browser?.close();
  bridge?.kill();
  await bridge?.exited;
  hc.dispose();
}
