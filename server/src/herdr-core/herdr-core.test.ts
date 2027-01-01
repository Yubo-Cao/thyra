import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { serverLogger } from "../utils/logger";
import { encodeFactsPayload, probeHerdrCore } from "./client";
import { HerdrCoreAdapter, normalizeHcKey } from "./rpc-adapter";
import {
  createHerdrCoreTerminalBridge,
  parseHostTheme,
} from "./terminal-bridge";
import {
  collectTerminalBlocks,
  computePaneLayout,
  createTerminalBlock,
  findDirectionalNeighbor,
  normalizeHerdrAppDocument,
  projectTopology,
  removeNodeFromTree,
  resizePaneInTree,
  splitNodeInTree,
  swapPanesInTree,
} from "./topology";
import { findHcBinary, type IsolatedHc, startIsolatedHc } from "./test-hc";
import { HERDR_APP_DOC_NAME } from "./types";
import { browserSplitLayout } from "../../../web/src/paneLayoutSizing";
import {
  decodeSizeControlPayload,
  defaultHcSocketPath,
  encodeCreditPayload,
  encodeFocusPayload,
  encodeFrame,
  encodeResizePayload,
  FRAME_CREDIT,
  FRAME_DATA,
  FRAME_FOCUS,
  FRAME_RESIZE,
  FrameDecoder,
} from "./wire";

describe("herdr-core wire codec", () => {
  test("round-trips framed payloads across split chunks", () => {
    const f1 = encodeFrame(0, FRAME_DATA, Buffer.from('{"id":1}\n'));
    const f2 = encodeFrame(3, FRAME_CREDIT, encodeCreditPayload(16384));
    const f3 = encodeFrame(3, FRAME_RESIZE, encodeResizePayload(132, 43));
    const f4 = encodeFrame(3, FRAME_FOCUS, encodeFocusPayload(true));
    const combined = Buffer.concat([f1, f2, f3, f4]);

    const decoder = new FrameDecoder();
    const out = [];
    for (let i = 0; i < combined.byteLength; i += 3) {
      out.push(...decoder.push(combined.subarray(i, i + 3)));
    }
    expect(out).toHaveLength(4);
    expect(out[0]?.channel).toBe(0);
    expect(out[0]?.kind).toBe(FRAME_DATA);
    expect(Buffer.from(out[0]!.payload).toString("utf8")).toBe('{"id":1}\n');
    expect(out[1]?.channel).toBe(3);
    expect(out[1]?.kind).toBe(FRAME_CREDIT);
    expect(Buffer.from(out[1]!.payload).readUInt32LE(0)).toBe(16384);
    expect(out[2]?.kind).toBe(FRAME_RESIZE);
    expect(Buffer.from(out[2]!.payload).readUInt16LE(0)).toBe(132);
    expect(Buffer.from(out[2]!.payload).readUInt16LE(2)).toBe(43);
    expect(out[3]?.kind).toBe(FRAME_FOCUS);
    expect(out[3]?.payload[0]).toBe(1);
  });

  test("decodes SIZE_CONTROL payload flags", () => {
    const payload = Buffer.alloc(5);
    payload.writeUInt16LE(100, 0);
    payload.writeUInt16LE(35, 2);
    payload.writeUInt8(1, 4);
    expect(decodeSizeControlPayload(payload)).toEqual({
      cols: 100,
      rows: 35,
      leads: true,
    });
    payload.writeUInt8(0, 4);
    expect(decodeSizeControlPayload(payload)).toEqual({
      cols: 100,
      rows: 35,
      leads: false,
    });
  });

  test("resolves default socket paths across platforms", () => {
    expect(
      defaultHcSocketPath({
        platform: "linux",
        env: { XDG_RUNTIME_DIR: "/run/user/1000" },
        session: "dev",
      }),
    ).toBe("/run/user/1000/herdr-core/dev.sock");
    expect(
      defaultHcSocketPath({
        platform: "darwin",
        env: {},
        home: "/Users/alice",
        uid: 999999,
      }),
    ).toBe("/Users/alice/.local/state/herdr-core/default/default.sock");
    expect(
      defaultHcSocketPath({
        platform: "win32",
        env: { USERNAME: "alice.dev" },
        session: "work",
      }),
    ).toBe("\\\\.\\pipe\\herdr-core-alicedev-work.sock");
    expect(
      defaultHcSocketPath({
        platform: "linux",
        env: { HC_SOCKET: "/tmp/custom.sock" },
      }),
    ).toBe("/tmp/custom.sock");
  });
});

describe("herdr-app topology compatibility", () => {
  test("splits, resizes, swaps, computes layout, and removes cleanly", () => {
    const root0 = createTerminalBlock("p1", "t1");
    const split1 = splitNodeInTree({
      root: root0,
      targetPaneId: "p1",
      direction: "right",
      newPaneId: "p2",
      newTerminalId: "t2",
      containerId: "c1",
      ratio: 0.5,
    });
    expect(split1.inserted).toBe(true);
    expect(collectTerminalBlocks(split1.root).map((b) => b.paneId)).toEqual([
      "p1",
      "p2",
    ]);

    const split2 = splitNodeInTree({
      root: split1.root,
      targetPaneId: "p2",
      direction: "down",
      newPaneId: "p3",
      newTerminalId: "t3",
      containerId: "c2",
      ratio: 0.5,
    });
    expect(split2.inserted).toBe(true);

    const layout = computePaneLayout({
      workspaceId: "s1",
      tabId: "tab1",
      root: split2.root,
      focusedPaneId: "p1",
      zoomedPaneId: null,
      area: { x: 0, y: 0, width: 120, height: 40 },
    });
    expect(layout.panes).toHaveLength(3);
    expect(layout.splits).toHaveLength(2);
    expect(findDirectionalNeighbor(layout, "p1", "right")).toBeTruthy();
    expect(findDirectionalNeighbor(layout, "p2", "down")).toBe("p3");
    expect(findDirectionalNeighbor(layout, "p3", "up")).toBe("p2");

    const resized = resizePaneInTree(split2.root, "p1", "right", 10);
    expect(resized.resized).toBe(true);

    const swapped = swapPanesInTree(resized.root, "p1", "p3");
    expect(swapped.swapped).toBe(true);

    const removed = removeNodeFromTree(swapped.root, "p2");
    expect(removed.removed).toBe(true);
    expect(collectTerminalBlocks(removed.root!).map((b) => b.paneId)).toEqual([
      "p3",
      "p1",
    ]);
  });

  test("describes each split by the area it divides, as clients project it", () => {
    // p1 | (p2 / p3) | p4: a three-way row whose middle child is a column.
    const root = {
      type: "row",
      id: "r",
      children: [
        createTerminalBlock("p1", "t1"),
        {
          type: "column",
          id: "c",
          children: [
            createTerminalBlock("p2", "t2"),
            createTerminalBlock("p3", "t3"),
          ],
        },
        createTerminalBlock("p4", "t4"),
      ],
    } as unknown as Parameters<typeof computePaneLayout>[0]["root"];
    const area = { x: 0, y: 0, width: 120, height: 40 };
    const layout = computePaneLayout({
      workspaceId: "s1",
      tabId: "tab1",
      root,
      focusedPaneId: "p2",
      zoomedPaneId: null,
      area,
    });
    expect(layout.splits).toHaveLength(layout.panes.length - 1);
    for (const split of layout.splits) {
      expect(split.ratio).toBeGreaterThan(0);
      expect(split.ratio).toBeLessThan(1);
    }
    const projected = browserSplitLayout(layout);
    const rects = Object.fromEntries(
      projected.panes.map((pane) => [pane.pane_id, pane.rect]),
    );
    const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
    // Every pane keeps its own tile; together they cover the area once.
    for (const pane of layout.panes) {
      const got = rects[pane.pane_id]!;
      expect(near(got.x, pane.rect.x)).toBe(true);
      expect(near(got.y, pane.rect.y)).toBe(true);
      expect(near(got.width, pane.rect.width)).toBe(true);
      expect(near(got.height, pane.rect.height)).toBe(true);
    }
    const covered = Object.values(rects).reduce(
      (sum, r) => sum + r.width * r.height,
      0,
    );
    expect(near(covered, area.width * area.height)).toBe(true);
    expect(rects.p2!.y).toBe(0);
    expect(rects.p3!.y).toBeGreaterThan(0);
    expect(rects.p1!.x).toBe(0);
    expect(rects.p4!.x + rects.p4!.width).toBe(120);
  });

  test("preserves unknown herdr-app fields and exposes standalone hc terminals", () => {
    const doc = normalizeHerdrAppDocument({
      spaces: [
        {
          id: "s1",
          name: "alpha",
          folder: "/tmp/alpha",
          future_flag: true,
          tabs: [
            {
              id: "tab1",
              name: "main",
              custom_tab_meta: 42,
              root: { id: "p1", type: "block", content: { terminal: "t1" } },
            },
          ],
        },
      ],
    });
    expect(doc.spaces[0]?.future_flag).toBe(true);
    expect(doc.spaces[0]?.tabs[0]?.custom_tab_meta).toBe(42);

    const proj = projectTopology({
      doc,
      terminals: [
        {
          address: "t1",
          argv: ["bash"],
          cols: 80,
          rows: 24,
          created_ms: 1,
          cwd: "/tmp/alpha",
          labels: {},
          state: "live",
          status: { state: "working", app: "claude-code" },
          title: "⠋ working",
        },
        {
          address: "t2",
          argv: ["bash"],
          cols: 80,
          rows: 24,
          created_ms: 2,
          cwd: "/tmp/beta",
          labels: {},
          state: "live",
          status: { state: "blocked", app: "codex", kind: "permission" },
          title: "codex",
        },
      ],
      focus: {
        workspaceId: "s1",
        tabByWorkspace: new Map(),
        paneByTab: new Map(),
        zoomedByTab: new Map(),
      },
      revision: 1,
    });
    expect(proj.workspaces).toHaveLength(2);
    expect(proj.workspaces[0]?.agent_status).toBe("working");
    expect(proj.workspaces[1]?.label).toBe("Terminals");
    expect(proj.workspaces[1]?.agent_status).toBe("blocked");
    expect(proj.panes[0]?.terminal_title_stripped).toBe("working");
    expect(proj.panes[1]?.agent).toBe("codex");
  });

  test("normalizes host theme and key names", () => {
    expect(
      parseHostTheme({
        appearance: "dark",
        foreground: "#ffffff",
        background: "#000000",
      }),
    ).toEqual({
      appearance: "dark",
      foreground: { r: 255, g: 255, b: 255 },
      background: { r: 0, g: 0, b: 0 },
      palette: [],
    });
    expect(normalizeHcKey("ArrowUp")).toBe("up");
    expect(normalizeHcKey("Return")).toBe("enter");
    expect(normalizeHcKey("Escape")).toBe("esc");
  });
});

const hcBin = findHcBinary();

describe.skipIf(!hcBin)("live herdr-core (hc) integration", () => {
  let hc: IsolatedHc;
  beforeAll(() => {
    hc = startIsolatedHc(hcBin!, "thyra-test");
  });
  afterAll(() => hc?.dispose());

  test("boots isolated hc, syncs herdr-app doc, and streams raw VT bytes", async () => {
    const { socketPath, root: tempRoot } = hc;

    // 1. Probe connectivity & protocol.
    const probe = await probeHerdrCore({ kind: "socket", socketPath });
    expect(probe.ok).toBe(true);
    expect(probe.version.length).toBeGreaterThan(0);

    // 2. Adapter lifecycle: subscribe, create workspace/tab/split, verify herdr-app doc.
    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath },
    });
    const receivedEvents: Array<{ event?: string }> = [];
    adapter.on("event", (ev) => receivedEvents.push(ev));
    const sub = await adapter.subscribe();

    const createdWs = await adapter.call("workspace.create", {
      cwd: tempRoot,
      label: "LiveSpace",
      argv: ["/bin/sh"],
    });
    expect(createdWs.workspace.label).toBe("LiveSpace");
    expect(createdWs.root_pane.terminal_id).toMatch(/^t\d+$/);

    // Confirm `"herdr-app"` doc persisted in real `hc` matches herdr-app schema!
    const docRes = await adapter.client.call("doc.get", {
      name: HERDR_APP_DOC_NAME,
    });
    expect(docRes.version).toBeGreaterThanOrEqual(1);
    expect(docRes.value.spaces).toHaveLength(1);
    expect(docRes.value.spaces[0].name).toBe("LiveSpace");

    // Split the pane and check layout.
    const splitRes = await adapter.call("pane.split", {
      target_pane_id: createdWs.root_pane.pane_id,
      direction: "right",
      cwd: tempRoot,
      argv: ["/bin/sh"],
    });
    expect(splitRes.pane.terminal_id).toMatch(/^t\d+$/);
    const layoutRes = await adapter.call("pane.layout", {
      pane_id: createdWs.root_pane.pane_id,
    });
    expect(layoutRes.layout.panes).toHaveLength(2);
    expect(layoutRes.layout.splits).toHaveLength(1);

    // 3. Terminal bridge streaming: attach, receive SIZE_CONTROL + raw VT ByteFrames, type & read!
    const wsMessages: string[] = [];
    const fakeWs = {
      data: { binaryFrames: false },
    } as unknown as ServerWebSocket<unknown>;
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "local",
      connectionGeneration: 1,
      client: adapter.client,
      resolveTerminalId: (id) => adapter.resolveTerminalId(id),
      logger: serverLogger.child("test"),
      safeSend: (_ws, payload) => {
        if (typeof payload === "string") wsMessages.push(payload);
        return true;
      },
      clientLabel: () => "test-client",
      markRpcError: () => undefined,
    });

    await bridge.handleTerminalRpc(
      fakeWs,
      "req-attach",
      "terminal.attach",
      {
        terminal_id: createdWs.root_pane.terminal_id,
        pane_id: createdWs.root_pane.pane_id,
        cols: 90,
        rows: 30,
      },
      () => true,
    );

    const attachReply = wsMessages
      .map((m) => JSON.parse(m))
      .find((m) => m.id === "req-attach");
    expect(attachReply?.result?.ok).toBe(true);
    expect(attachReply?.result?.endpoint?.capabilities).toContain("herdr-core");

    // Send shell echo command over direct channel DATA frame.
    const marker = "THYRA_HC_LIVE_OK_9421";
    await bridge.handleTerminalRpc(
      fakeWs,
      "req-input",
      "terminal.input",
      {
        terminal_id: createdWs.root_pane.terminal_id,
        data: Buffer.from(`echo ${marker}\r`, "utf8").toString("base64"),
      },
      () => true,
    );

    // Wait up to 3s for raw VT ByteFrame containing our marker.
    const deadline = Date.now() + 3_000;
    let sawMarker = false;
    while (Date.now() < deadline) {
      const combined = wsMessages
        .map((m) => JSON.parse(m))
        .filter((m) => m.terminal?.bytes)
        .map((m) => Buffer.from(m.terminal.bytes, "base64").toString("utf8"))
        .join("");
      if (combined.includes(marker)) {
        sawMarker = true;
        break;
      }
      await Bun.sleep(40);
    }
    expect(sawMarker).toBe(true);

    // Send semantic desktop keystrokes over `terminal.key` (`keys: TerminalKey[]`)
    // and verify immediate delivery over the attached stream (no 3s quiet wait).
    const keyMarker = "THYRA_KEY_FAST_7319";
    const keyStart = Date.now();
    await bridge.handleTerminalRpc(
      fakeWs,
      "req-key-batch",
      "terminal.key",
      {
        terminal_id: createdWs.root_pane.terminal_id,
        keys: [
          ...Array.from(`echo ${keyMarker}`).map((ch) => ({
            key: "Char",
            char: ch.toLowerCase(),
            text: ch,
          })),
          { key: "Enter" },
        ],
      },
      () => true,
    );
    const keyReply = wsMessages
      .map((m) => JSON.parse(m))
      .find((m) => m.id === "req-key-batch");
    expect(keyReply?.result?.ok).toBe(true);

    const keyDeadline = Date.now() + 2_000;
    let sawKeyMarker = false;
    while (Date.now() < keyDeadline) {
      const combined = wsMessages
        .map((m) => JSON.parse(m))
        .filter((m) => m.terminal?.bytes)
        .map((m) => Buffer.from(m.terminal.bytes, "base64").toString("utf8"))
        .join("");
      if (combined.includes(keyMarker)) {
        sawKeyMarker = true;
        break;
      }
      await Bun.sleep(25);
    }
    expect(sawKeyMarker).toBe(true);
    expect(Date.now() - keyStart).toBeLessThan(2_000);

    // Verify terminal.resize & terminal.history & pane.process_info.
    await bridge.handleTerminalRpc(
      fakeWs,
      "req-resize",
      "terminal.resize",
      { terminal_id: createdWs.root_pane.terminal_id, cols: 110, rows: 36 },
      () => true,
    );
    await bridge.handleTerminalRpc(
      fakeWs,
      "req-hist",
      "terminal.history",
      { pane_id: createdWs.root_pane.pane_id, lines: 50 },
      () => true,
    );
    const histReply = wsMessages
      .map((m) => JSON.parse(m))
      .find((m) => m.id === "req-hist");
    expect(histReply?.result?.text).toContain(marker);

    const procInfo = await adapter.call("pane.process_info", {
      pane_id: createdWs.root_pane.pane_id,
    });
    expect(typeof procInfo.process_info.shell_pid).toBe("number");

    // Verify clean workspace close removes both terminals & cleans doc.
    await bridge.handleTerminalRpc(
      fakeWs,
      "req-detach",
      "terminal.detach",
      { terminal_id: createdWs.root_pane.terminal_id },
      () => true,
    );
    await adapter.call("workspace.close", {
      workspace_id: createdWs.workspace.workspace_id,
    });
    const listAfter = await adapter.call("workspace.list", {});
    expect(listAfter.workspaces).toHaveLength(0);

    bridge.dispose();
    sub.close();
    adapter.close();
    expect(receivedEvents.length).toBeGreaterThan(0);
  });

  test("flattens FRAME_FACTS display fields and delivers live DEC Mode 2031 updates through hc", async () => {
    const encoded = JSON.parse(
      Buffer.from(
        encodeFactsPayload({
          display: {
            appearance: "light",
            fg: "#1f2328",
            bg: "#ffffff",
            cursor: "#1f2328",
            cell: [9, 18],
            palette: { 0: "#000000" },
          },
          size: { cols: 80, rows: 24 },
        }),
      ).toString("utf8"),
    );
    expect(encoded).toEqual({
      fg: "#1f2328",
      bg: "#ffffff",
      cursor: "#1f2328",
      cell: [9, 18],
      size: { cols: 80, rows: 24 },
    });

    if (!hc) return;
    const { socketPath, root: tempRoot } = hc;

    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath },
    });
    const sub = await adapter.subscribe();
    const fakeWs = {
      data: { binaryFrames: false },
    } as unknown as ServerWebSocket<unknown>;
    let receivedText = "";
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "local",
      connectionGeneration: 1,
      client: adapter.client,
      resolveTerminalId: (id) => adapter.resolveTerminalId(id),
      logger: serverLogger.child("test"),
      safeSend: (_ws, payload) => {
        if (typeof payload !== "string") return true;
        const msg = JSON.parse(payload);
        if (msg.terminal?.bytes) {
          receivedText += Buffer.from(msg.terminal.bytes, "base64").toString(
            "utf8",
          );
        }
        return true;
      },
      clientLabel: () => "test-client",
      markRpcError: () => undefined,
    });

    const created = await adapter.call("workspace.create", {
      cwd: tempRoot,
      label: "Theme2031",
      argv: [
        "python3",
        "-c",
        [
          "import os, select, sys, termios, tty",
          "fd = sys.stdin.fileno()",
          "old = termios.tcgetattr(fd)",
          "tty.setraw(fd)",
          "os.write(1, b'\\x1b[?2031hREADY\\r\\n')",
          "buf = b''",
          "try:",
          "  while True:",
          "    r, _, _ = select.select([fd], [], [], 4.0)",
          "    if not r: break",
          "    chunk = os.read(fd, 256)",
          "    if not chunk: break",
          "    buf += chunk",
          "    if b'\\x1b[?997;2n' in buf:",
          "      os.write(1, b'GOT_LIGHT\\r\\n')",
          "      buf = buf.replace(b'\\x1b[?997;2n', b'')",
          "    if b'\\x1b[?997;1n' in buf:",
          "      os.write(1, b'GOT_DARK\\r\\n')",
          "      break",
          "finally:",
          "  termios.tcsetattr(fd, termios.TCSADRAIN, old)",
        ].join("\n"),
      ],
    });

    const waitFor = async (needle: string, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (receivedText.includes(needle)) return;
        await Bun.sleep(15);
      }
      throw new Error(
        `Timed out waiting for ${needle}; got: ${JSON.stringify(receivedText)}`,
      );
    };

    try {
      await bridge.handleTerminalRpc(
        fakeWs,
        "req-attach-2031",
        "terminal.attach",
        {
          terminal_id: created.root_pane.terminal_id,
          pane_id: created.root_pane.pane_id,
          cols: 80,
          rows: 24,
          host_theme: {
            appearance: "dark",
            foreground: "#e6e6e6",
            background: "#0e1014",
            cursor: "#e6e6e6",
          },
        },
        () => true,
      );
      await waitFor("READY");

      await bridge.handleTerminalRpc(
        fakeWs,
        "req-theme-light",
        "terminal.host_theme",
        {
          appearance: "light",
          foreground: "#1f2328",
          background: "#ffffff",
          cursor: "#1f2328",
        },
        () => true,
      );
      await waitFor("GOT_LIGHT");

      await bridge.handleTerminalRpc(
        fakeWs,
        "req-theme-dark",
        "terminal.host_theme",
        {
          appearance: "dark",
          foreground: "#e6e6e6",
          background: "#0e1014",
          cursor: "#e6e6e6",
        },
        () => true,
      );
      await waitFor("GOT_DARK");
    } finally {
      bridge.dispose();
      await adapter
        .call("workspace.close", {
          workspace_id: created.workspace.workspace_id,
        })
        .catch(() => {});
      sub.close();
      adapter.close();
    }
  });

  test("topology clears agent when terminal finishes or exits back to a root shell", () => {
    const base = {
      address: "t1",
      argv: ["/bin/bash"],
      cols: 80,
      rows: 24,
      created_ms: 1000,
      cwd: "/tmp",
      labels: {},
      state: "live" as const,
      reported: true,
      title: "",
    };

    const emptyDoc = normalizeHerdrAppDocument(null);
    const emptyFocus = {
      workspaceId: null,
      tabByWorkspace: new Map<string, string>(),
      paneByTab: new Map<string, string>(),
      zoomedByTab: new Map<string, string>(),
    };
    const activeGrok = projectTopology({
      doc: emptyDoc,
      terminals: [
        {
          ...base,
          status: null,
          foreground: { pid: 10, name: "grok", argv: ["grok"], cwd: "/tmp" },
        },
      ],
      focus: emptyFocus,
      revision: 1,
    });
    expect(activeGrok.panes[0]?.agent).toBe("grok");

    const backToBash = projectTopology({
      doc: emptyDoc,
      terminals: [
        {
          ...base,
          template: "codex",
          status: null,
          foreground: {
            pid: 1,
            name: "-bash",
            argv: ["-bash"],
            cwd: "/tmp",
          },
        },
      ],
      focus: emptyFocus,
      revision: 1,
    });
    expect(backToBash.panes[0]?.agent).toBeUndefined();

    const finished = projectTopology({
      doc: emptyDoc,
      terminals: [
        {
          ...base,
          state: "finished",
          template: "claude",
          status: { state: "idle", app: "claude" },
          foreground: {
            pid: 10,
            name: "claude",
            argv: ["claude"],
            cwd: "/tmp",
          },
        },
      ],
      focus: emptyFocus,
      revision: 1,
    });
    expect(finished.panes[0]?.agent).toBeUndefined();
  });

  test("adapter emits pane.agent_detected with released=true when foreground returns to bash", () => {
    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: "/tmp/unused.sock" },
    });
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    adapter.on("event", (ev) => events.push(ev));

    const internal = adapter as unknown as {
      terminals: Map<string, Record<string, unknown>>;
      revision: number;
      handleHcEvent: (ev: Record<string, unknown>) => void;
      cachedSnapshot: () => { panes: Array<{ agent?: string }> };
    };
    internal.terminals.set("t1", {
      address: "t1",
      argv: ["/bin/bash"],
      cols: 80,
      rows: 24,
      created_ms: 1000,
      cwd: "/tmp",
      labels: {},
      state: "live",
      status: { state: "idle", app: "grok" },
      foreground: { pid: 42, name: "grok", argv: ["grok"], cwd: "/tmp" },
      reported: true,
      title: "",
    });
    internal.revision++;

    // Agent clears OSC 7501 status while foreground is still stale ("grok").
    internal.handleHcEvent({
      seq: 1,
      type: "status",
      terminal: "t1",
      data: { status: null },
    });
    expect(
      events.some(
        (e) => e.event === "pane.agent_detected" && e.data.released === true,
      ),
    ).toBe(false);

    // Foreground poller then reports return to bash -> agent released immediately.
    internal.handleHcEvent({
      seq: 2,
      type: "foreground",
      terminal: "t1",
      data: { pid: 1, name: "bash", argv: ["-bash"], cwd: "/tmp" },
    });
    const release = events.find(
      (e) => e.event === "pane.agent_detected" && e.data.released === true,
    );
    expect(release).toBeDefined();
    expect(internal.cachedSnapshot().panes[0]?.agent).toBeUndefined();
    adapter.close();
  });
});
