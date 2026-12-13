// Run only through check.sh. All clients and daemons share a disposable
// runtime and state directory. The policy-only profile never opens hardware.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { chromium, type Browser } from "playwright-core";

const home = process.env.HOME!;
const runtime = home + "/run";
assert(/^\/tmp\/thyra-audio\.\w+$/.test(home));
assert.equal(process.env.XDG_RUNTIME_DIR, runtime);
assert.equal(process.env.PIPEWIRE_RUNTIME_DIR, runtime);
assert.equal(process.env.PULSE_SERVER, "unix:" + runtime + "/pulse/native");
assert(!existsSync(runtime + "/pipewire-0"));
const children: Bun.Subprocess[] = [];
function start(cmd: string[], cwd = home) {
  const child = Bun.spawn(cmd, { cwd, stderr: "inherit", stdout: "pipe" });
  children.push(child);
  return child;
}
function run(...cmd: string[]) {
  const r = Bun.spawnSync(cmd, { cwd: home });
  assert.equal(r.exitCode, 0, cmd.join(" ") + ": " + r.stderr.toString());
  return r.stdout.toString().trim();
}
async function until(what: string, check: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw Error("Timed out waiting for " + what);
    await Bun.sleep(25);
  }
}
const nodes = new Set<number>();
let peak = 0;
let sourceObservedAt = 0;
async function monitor() {
  const dump = start(["stdbuf", "-o0", "pw-dump", "-m", "-N"]);
  let pending = "";
  for await (const chunk of dump.stdout) {
    pending += Buffer.from(chunk).toString();
    let end;
    while ((end = pending.indexOf("\n]")) !== -1) {
      for (const item of JSON.parse(pending.slice(0, end + 2))) {
        if (item.info === null) nodes.delete(item.id);
        if (
          item.type === "PipeWire:Interface:Node" &&
          item.info?.props?.["node.name"] === "thyra_remote_mic"
        ) {
          if (!nodes.has(item.id)) sourceObservedAt = Date.now();
          nodes.add(item.id);
        }
        peak = Math.max(peak, nodes.size);
      }
      pending = pending.slice(end + 2);
    }
  }
}
function defaults() {
  return [
    run("pactl", "get-default-source"),
    ...run("pw-metadata", "-n", "default", "0")
      .split("\n")
      .filter((l) => l.includes("audio.source'"))
      .sort(),
  ];
}
const records = () =>
  existsSync(home + "/records")
    ? readFileSync(home + "/records", "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
    : [];
let browser: Browser | undefined;
let sink: string | undefined;
try {
  start(["pipewire"]);
  await until("PipeWire", () => existsSync(runtime + "/pipewire-0"));
  start(["wireplumber", "-p", "policy"]);
  start(["pipewire-pulse"]);
  await until("Pulse", () => existsSync(runtime + "/pulse/native"));
  const name = "thyra_test_" + process.pid;
  sink = run("pactl", "load-module", "module-null-sink", "sink_name=" + name);
  await until("null sink", () =>
    run("pactl", "list", "short", "sources").includes(name + ".monitor"),
  );
  run("pactl", "set-default-source", name + ".monitor");
  await until(
    "configured monitor",
    () => defaults().length === 3 && defaults()[0] === name + ".monitor",
  );
  const before = defaults();
  console.log("initial", before);
  void monitor();
  start(["herdr", "server"]);
  await until("private Herdr", () =>
    existsSync(home + "/config/herdr/herdr-client.sock"),
  );
  const pane = JSON.parse(
    run("herdr", "workspace", "create", "--cwd", home, "--focus"),
  ).result.root_pane.pane_id;
  browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--use-file-for-fake-audio-capture=" + home + "/tone.wav",
    ],
  });
  for (const hidden of [true, false]) {
    if (!hidden) {
      run("herdr", "pane", "send-keys", pane, "ctrl+c");
      run("herdr", "pane", "send-text", pane, home + "/bin/claude");
      run("herdr", "pane", "send-keys", pane, "enter");
      await until(
        "agent",
        () =>
          JSON.parse(run("herdr", "pane", "get", pane)).result.pane.agent ===
          "claude",
      );
    }
    const server = start(
      [
        "bun",
        "server/src/index.ts",
        "--log-level",
        "debug",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--socket-path",
        home + "/config/herdr/herdr.sock",
        "--client-socket-path",
        home + "/config/herdr/herdr-client.sock",
      ],
      process.cwd(),
    );
    let log = "";
    void (async () => {
      for await (const chunk of server.stdout) {
        log += Buffer.from(chunk).toString();
      }
    })();
    await until("bridge", () => log.includes("url=http://"));
    const url = log.match(/url=(http:\/\/[^/ ]+:\d+)/)![1]!;
    const page = await browser.newPage({ permissions: ["microphone"] });
    page.setDefaultTimeout(8000);
    page.on("pageerror", console.error);
    await page.addInitScript(() => {
      localStorage.setItem(
        "thyra:collaborationProfile",
        JSON.stringify({ displayName: "Probe", color: "#0969da" }),
      );
      addEventListener(
        "pointerdown",
        () => {
          document.body.dataset.down = String(
            performance.timeOrigin + performance.now(),
          );
        },
        true,
      );
    });
    try {
      await page.goto(url);
      const button = page
        .getByRole("button", { name: /^Host microphone/ })
        .first();
      await button.waitFor();
      await page.waitForLoadState("networkidle");
      if (hidden)
        await until(
          "transcriber",
          () => log.includes("transcriber ready"),
          15000,
        );
      for (let i = 0; i < 3; i++) {
        await until("prewarm", () => nodes.size === 1);
        const [standby] = nodes;
        const expire = !hidden && i === 1;
        assert.deepEqual(defaults(), before);
        if (expire) {
          // Stay warm past the old deadline while attached. Then starve
          // pw-cat of stdin and verify recovery from a real clock stall.
          // Only suspend the bridge process this test just started.
          await Bun.sleep(31_000);
          assert(nodes.has(standby!), "attached player expired");
          assert.deepEqual(defaults(), before);
          process.kill(server.pid, "SIGSTOP");
          try {
            await Bun.sleep(1500);
          } finally {
            process.kill(server.pid, "SIGCONT");
          }
          await until("starved player exit", () => nodes.size === 0, 3000);
          assert.deepEqual(defaults(), before);
        }
        const count = records().length;
        await button.hover();
        const offset = log.length;
        await page.mouse.down();
        await page.locator(".terminal-remote-mic.is-recording").waitFor();
        const down = Number(
          await page.locator("body").getAttribute("data-down"),
        );
        assert.equal(run("pactl", "get-default-source"), "thyra_remote_mic");
        assert.equal(nodes.size, 1);
        if (!expire) assert(nodes.has(standby!));
        console.log(
          Math.round(sourceObservedAt - down),
          "ms PipeWire source observed",
        );
        await Bun.sleep(1100);
        await page.mouse.up();
        await button.click();
        await page
          .locator(".terminal-remote-mic")
          .waitFor({ state: "detached" });
        await until(
          "restored default",
          () => JSON.stringify(defaults()) === JSON.stringify(before),
        );
        await until("default recordings", () => records().length >= count + 2);
        if (hidden)
          assert.equal(
            log.match(/dictation transcribed chars=11/g)?.length,
            i + 1,
            "missing editor handoff",
          );
        for (const line of log.slice(offset).split("\n")) {
          if (
            /mic (request received|start received|player primed|default switched|first PCM)|host microphone (started|stopped)/.test(
              line,
            )
          )
            console.log(
              Math.round(Date.parse(line.split(" ")[0]!) - down),
              "ms",
              line,
            );
        }
        const take = records().slice(count);
        assert.deepEqual(take.map((r) => r.client).sort(), [
          "arecord",
          "pw-record",
        ]);
        for (const result of take) {
          const latency = Math.round(result.signal - down);
          console.log(
            hidden ? "transcriber" : "pane",
            i + 1,
            expire ? "expired" : "warm",
            result.client,
            "RMS",
            result.rms,
            "first audio",
            latency,
            "ms",
          );
          assert.equal(result.hidden, hidden);
          assert(result.ms >= 800 && result.rms > 100, "silent or short take");
          assert(
            latency >= 0 && latency < 300,
            "press to first audio exceeded 300 ms",
          );
        }
        assert.equal(peak, 1);
      }
      await until("standby before shutdown", () => nodes.size === 1);
    } catch (e) {
      console.log(
        log.slice(-2000),
        (await page.locator("body").innerText()).slice(-800),
      );
      throw e;
    } finally {
      await page.close();
      server.kill();
      await server.exited;
    }
    await until("bridge exit", () => nodes.size === 0);
    assert.deepEqual(defaults(), before);
  }
  assert.equal(peak, 1);
  console.log("Peak remote nodes", peak);
} finally {
  await browser?.close();
  try {
    if (sink) run("pactl", "unload-module", sink);
  } finally {
    for (const child of children.reverse())
      if (child.exitCode === null) child.kill();
    await Promise.all(children.map((child) => child.exited));
  }
}
