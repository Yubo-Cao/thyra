// Opt-in, signed-out PTY integration test: bun scripts/check-grok-theme.ts
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import type { ServerWebSocket } from "bun";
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
} finally {
  bridge.dispose();
  client.close();
  hc.dispose();
}
