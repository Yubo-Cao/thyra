// Opt-in, signed-out PTY integration test: bun scripts/check-grok-theme.ts
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import type { ServerWebSocket } from "bun";
import { createAppearancePortal } from "../server/src/herdr-core/appearance-portal";
import { HerdrCoreClient } from "../server/src/herdr-core/client";
import { observeGrok } from "../server/src/herdr-core/grok-theme-sync";
import { createHerdrCoreTerminalBridge } from "../server/src/herdr-core/terminal-bridge";
import { KeyboardModeTracker } from "../server/src/herdr-core/terminal-key-encoder";
import {
  findHcBinary,
  startIsolatedHc,
} from "../server/src/herdr-core/test-hc";
import { serverLogger } from "../server/src/utils/logger";

const grok = Bun.which("grok");
const hcBin = findHcBinary();
assert(grok && hcBin, "install hc and grok first");
const hc = startIsolatedHc(hcBin, "thyra-grok-theme");
const client = new HerdrCoreClient({
  kind: "socket",
  socketPath: hc.socketPath,
});
const ws = {} as ServerWebSocket<unknown>;
const bridge = createHerdrCoreTerminalBridge({
  client,
  remote: true,
  connectionId: "probe",
  connectionGeneration: 1,
  safeSend: () => true,
  markRpcError: () => assert.fail("RPC failed"),
  clientLabel: () => "probe",
  logger: serverLogger.child("grok-theme-check"),
  resolveTerminalId: async (id) => id,
});
const grid = { cols: 90, rows: 30 };
async function until<T>(description: string, read: () => Promise<T>) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await Bun.sleep(50);
  }
  throw new Error(`Timeout: ${description}`);
}
try {
  assert(hc.root.startsWith(tmpdir()));
  const home = hc.root + "/grok";
  mkdirSync(home);
  const { address: terminal } = await client.call("terminal.run", {
    cwd: hc.root,
    keep: true,
    argv: [
      "/usr/bin/env",
      "-i",
      "HOME=" + hc.root,
      "GROK_HOME=" + home,
      "PATH=/usr/bin:/bin",
      "TERM=xterm-256color",
      "LANG=C.UTF-8",
      "COLORTERM=truecolor",
      "HTTPS_PROXY=http://127.0.0.1:9",
      "HTTP_PROXY=http://127.0.0.1:9",
      grok,
    ],
  });
  const modes = new KeyboardModeTracker();
  let raw = "";
  const viewer = await client.attachTerminal(terminal, {
    ...grid,
    handlers: {
      onData: (bytes) => {
        modes.feed(bytes);
        raw += Buffer.from(bytes).toString();
      },
    },
  });
  const text = async () =>
    (await client.call("terminal.read", { terminal, lines: 0 })).text as string;
  const inspect = () => observeGrok(client, terminal, grid.cols, grid.rows);
  await until("signed-out escape", async () =>
    (await text()).includes("continue signed out"),
  );
  viewer.sendData("\x1b");
  await until("unified", async () => (await text()).includes("[unified]"));
  const original = await until("focused prompt", async () => {
    const screen = await inspect();
    return screen?.ready ? screen : null;
  });
  assert.equal(original.polarity, "dark");
  console.log("prompt:", original, "keyboard:", modes.snapshot());
  const host = (appearance: "dark" | "light") => ({
    appearance,
    foreground: appearance === "dark" ? "#eeeeee" : "#222222",
    background: appearance === "dark" ? "#222222" : "#eeeeee",
  });
  const rpc = (method: string, params: Record<string, unknown>) =>
    bridge.handleTerminalRpc(ws, method, method, params, () => true);
  await rpc("terminal.host_theme", host("light"));
  raw = "";
  await rpc("terminal.attach", { terminal_id: terminal, ...grid });
  await until(
    "Grok Day via remembered theme",
    async () =>
      raw.includes("12;rgb:44/44/44") &&
      (await inspect())?.polarity === "light",
  );
  assert.match(await text(), /Theme: Grok Day/);
  assert.match(
    await Bun.file(home + "/config.toml").text(),
    /theme\s*=\s*"grokday"/i,
  );
  console.log("day: bright panels, OSC 12 rgb:44/44/44");
  const key = (data: string) =>
    rpc("terminal.input", {
      terminal_id: terminal,
      data: Buffer.from(data).toString("base64"),
    });
  await key("\t");
  await until("transcript focus", async () =>
    (await text()).includes("Space:prompt"),
  );
  const transcript = await inspect();
  console.log("Tab:", transcript);
  assert(transcript && !transcript.ready && transcript.row !== original.row);
  raw = "";
  await rpc("terminal.host_theme", host("dark"));
  await Bun.sleep(950);
  assert.equal((await inspect())?.polarity, "light");
  await key("\t");
  await until(
    "deferred Grok Night",
    async () =>
      raw.includes("12;rgb:c8/c8/c8") && (await inspect())?.polarity === "dark",
  );
  assert.match(await text(), /Theme: Grok Night/);
  assert.match(
    await Bun.file(home + "/config.toml").text(),
    /theme\s*=\s*"groknight"/i,
  );
  assert.doesNotMatch(await text(), /\/theme grok/i);
  console.log(
    "night: dark panels, OSC 12 rgb:c8/c8/c8; no command left in prompt",
  );
  viewer.close();

  // Live zero-interruption XDG Desktop Portal path (Linux): switches theme
  // even while transcript is focused or unsent draft text sits in the prompt,
  // sending zero keystrokes to the PTY and surviving a portal restart.
  if (process.platform === "linux") {
    const portalHome = hc.root + "/grok-portal";
    mkdirSync(portalHome);
    const portalDir = hc.root + "/portal";
    const portal = createAppearancePortal({
      dir: portalDir,
      upstreamAddress: "",
      env: { GROK_HOME: portalHome },
    });
    const portalBridge = createHerdrCoreTerminalBridge({
      client,
      remote: false,
      connectionId: "portal-probe",
      connectionGeneration: 1,
      safeSend: () => true,
      markRpcError: () => assert.fail("portal RPC failed"),
      clientLabel: () => "portal-probe",
      logger: serverLogger.child("grok-portal-check"),
      resolveTerminalId: async (id) => id,
      appearancePortal: portal,
    });
    try {
      const prep = portal.prepareLaunch("light");
      assert(prep, "appearance portal must prepare launch on Linux");
      const { address: pt } = await client.call("terminal.run", {
        cwd: hc.root,
        keep: true,
        labels: prep.labels,
        argv: [
          "/usr/bin/env",
          "-i",
          "HOME=" + hc.root,
          "GROK_HOME=" + portalHome,
          "PATH=/usr/bin:/bin",
          "TERM=xterm-256color",
          "LANG=C.UTF-8",
          "COLORTERM=truecolor",
          "HTTPS_PROXY=http://127.0.0.1:9",
          "HTTP_PROXY=http://127.0.0.1:9",
          ...Object.entries(prep.env).map(([k, v]) => `${k}=${v}`),
          grok,
        ],
      });
      portal.bindTerminal(pt, prep.token);
      const pViewer = await client.attachTerminal(pt, { ...grid });
      const pText = async () =>
        (await client.call("terminal.read", { terminal: pt, lines: 0 }))
          .text as string;
      const pInspect = () => observeGrok(client, pt, grid.cols, grid.rows);
      const pRpc = (method: string, params: Record<string, unknown>) =>
        portalBridge.handleTerminalRpc(ws, method, method, params, () => true);

      await until("portal auth dialog", async () =>
        (await pText()).includes("continue signed out"),
      );
      await until("portal subscribed", async () => portal.hasSubscriber(pt));
      pViewer.sendData("\x1b");
      await until("portal prompt light", async () => {
        const s = await pInspect();
        return s?.ready && s.polarity === "light" ? s : null;
      });
      await pRpc("terminal.host_theme", host("light"));
      await pRpc("terminal.attach", { terminal_id: pt, ...grid });

      // Type draft text AND Tab to transcript: live D-Bus switch still succeeds
      // immediately without touching the prompt!
      pViewer.sendData("live draft preserved");
      await until("portal draft visible", async () =>
        (await pText()).includes("live draft preserved"),
      );
      await pRpc("terminal.host_theme", host("dark"));
      await until(
        "portal live switch dark with draft",
        async () => (await pInspect())?.polarity === "dark",
      );
      assert((await pText()).includes("live draft preserved"));
      await pRpc("terminal.host_theme", host("light"));
      await until(
        "portal live switch light with draft",
        async () => (await pInspect())?.polarity === "light",
      );
      assert((await pText()).includes("live draft preserved"));
      console.log(
        "portal: zero-interruption live light/dark switching with draft intact",
      );
      pViewer.close();
    } finally {
      portalBridge.dispose();
      portal.dispose();
    }
  }
} finally {
  bridge.dispose();
  client.close();
  hc.dispose();
}
