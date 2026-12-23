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
  }).join("\n") + "\n",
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
  }, DELAY);
  await page.goto(url);
  const shot = (name: string) =>
    process.env.SHOTS &&
    page.screenshot({ path: join(process.env.SHOTS, name + ".png") });
  await page.locator(".terminal-view canvas").first().waitFor();
  await page.waitForTimeout(9000);
  await page.locator(".terminal-view").click({ position: { x: 300, y: 200 } });
  await page.keyboard.type("a");
  await page.waitForTimeout(1500);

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
    const preview = await page
      .locator(".terminal-echo-text")
      .textContent({ timeout: 300 })
      .catch(() => null);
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
    const poll = () => {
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

  const band = () =>
    page.evaluate(() => {
      const samples: number[] = [];
      const start = performance.now();
      return new Promise<number[]>((resolve) => {
        const poll = () => {
          for (const c of document.querySelectorAll<HTMLElement>(
            ".terminal-scroll-overscan",
          ))
            if (!c.hidden) {
              const y = /translate3d\([^,]+, ?([-\d.]+)px/.exec(
                c.style.transform,
              );
              if (y) samples.push(Number(y[1]));
            }
          if (performance.now() - start < 4000) requestAnimationFrame(poll);
          else resolve(samples);
        };
        poll();
      });
    });
  const covered = () =>
    page.evaluate(() =>
      [
        ...document.querySelectorAll<HTMLElement>(".terminal-scroll-overscan"),
      ].some((c) => !c.hidden),
    );
  await page.mouse.move(400, 300);
  const samples = band();
  for (let i = 0; i < 25; i++) {
    await page.mouse.wheel(0, -47);
    await page.waitForTimeout(16);
    if (i === 14) await shot("scroll");
  }
  console.log("scroll cover frames", (await samples).length);
  assert((await samples).length > 5, "the band moved between redraws");
  assert.equal(await covered(), false, "at rest the live screen shows");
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
