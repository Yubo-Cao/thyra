import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import * as net from "node:net";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { BinReader, BinWriter, encodeFrame } from "./bincode";
import { createDisplayOwnership } from "./display-ownership";
import {
  createTerminalBridge,
  TERMINAL_FACT_LIMIT,
  TERMINAL_MAX_COLS,
} from "./terminal-bridge";
import { EndpointTerminalSession } from "./endpoint-terminal-session";
import { frameToAnsi, frameToAnsiParts } from "./frame-to-ansi";
import type { CellData, FrameData } from "./frame-codec";
import { decodeBinaryFrame, encodeBinaryAck } from "./terminal-binary";

const servers: net.Server[] = [];

test("a view-only join preserves the existing stream size and still receives a frame", async () => {
  const socketPath = await startEndpointServer();
  const owner = {} as ServerWebSocket<unknown>;
  const viewer = {} as ServerWebSocket<unknown>;
  const ownerMessages: string[] = [];
  const viewerMessages: string[] = [];
  const display = createDisplayOwnership();
  const bridge = createTerminalBridge({
    clientSocketPath: socketPath,
    lookupPaneId: async () => "p1",
    socketIdentity: (ws) =>
      ws === owner
        ? { participantId: "web-owner", deviceKey: "device:owner" }
        : { participantId: "web-viewer", deviceKey: "device:viewer" },
    displayOwnership: display,
    safeSend: (ws, payload) => {
      (ws === owner ? ownerMessages : viewerMessages).push(payload);
      return true;
    },
    clientLabel: () => "test",
    markRpcError: () => {},
  });
  try {
    await bridge.handleTerminalRpc(owner, "owner", "terminal.attach", {
      terminal_id: "t1",
      cols: 100,
      rows: 30,
    });
    await waitForTerminalFrame(ownerMessages);
    ownerMessages.length = 0;
    await bridge.handleTerminalRpc(viewer, "viewer", "terminal.attach", {
      terminal_id: "t1",
      cols: 40,
      rows: 15,
      preserve_size: true,
    });
    expect(ownerMessages).toHaveLength(0);
    const joined = await waitForTerminalFrame(viewerMessages);
    expect(joined.width).toBe(100);
    expect(joined.follow).toBe(true);
    // Only an explicit display transfer moves the size.
    viewerMessages.length = 0;
    await bridge.handleTerminalRpc(viewer, "control", "terminal.resize", {
      terminal_id: "t1",
      cols: 80,
      rows: 24,
    });
    expect(
      viewerMessages
        .map((line) => JSON.parse(line))
        .find((m) => m.id === "control")?.result,
    ).toEqual({ ok: true, skipped: true, reason: "follow" });
    expect(ownerMessages).toHaveLength(0);
    await bridge.handleTerminalRpc(viewer, "display", "terminal.display", {
      pane_id: "p1",
      action: "take",
    });
    // The follow flag is replayed immediately, before the new owner fits.
    expect(await waitForTerminalFrame(ownerMessages)).toMatchObject({
      width: 100,
      follow: true,
    });
    ownerMessages.length = 0;
    await bridge.handleTerminalRpc(viewer, "control", "terminal.resize", {
      terminal_id: "t1",
      cols: 80,
      rows: 24,
    });
    const resized = await waitForTerminalFrame(ownerMessages);
    expect(resized.width).toBe(80);
    expect(resized.follow).toBe(true);
  } finally {
    bridge.dispose();
  }
});
test("joining an unclaimed pane follows its sizer until the sizer leaves", async () => {
  const socketPath = await startEndpointServer();
  const owner = {} as ServerWebSocket<unknown>;
  const joiner = {} as ServerWebSocket<unknown>;
  const inbox = new Map<ServerWebSocket<unknown>, string[]>([
    [owner, []],
    [joiner, []],
  ]);
  const bridge = createTerminalBridge({
    clientSocketPath: socketPath,
    lookupPaneId: async () => "p1",
    socketIdentity: (ws) =>
      ws === owner
        ? { participantId: "web-owner", deviceKey: "device:owner" }
        : { participantId: "web-joiner", deviceKey: "device:joiner" },
    safeSend: (ws, payload) => {
      inbox.get(ws)!.push(payload);
      return true;
    },
    clientLabel: () => "test",
    markRpcError: () => {},
  });
  try {
    await bridge.handleTerminalRpc(owner, "a1", "terminal.attach", {
      terminal_id: "t1",
      cols: 100,
      rows: 30,
    });
    await waitForTerminalFrame(inbox.get(owner)!);
    inbox.get(owner)!.length = 0;
    // A page that does not know the pane's claims yet asks for its size.
    await bridge.handleTerminalRpc(joiner, "a2", "terminal.attach", {
      terminal_id: "t1",
      cols: 40,
      rows: 15,
    });
    const joined = await waitForTerminalFrame(inbox.get(joiner)!);
    expect(joined).toMatchObject({ width: 100, follow: true });
    await Bun.sleep(20);
    expect(inbox.get(owner)!).toHaveLength(0);

    // The owner closes its window: the joiner takes the size.
    inbox.get(joiner)!.length = 0;
    await bridge.handleTerminalRpc(owner, "d1", "terminal.detach", {
      terminal_id: "t1",
    });
    const handed = await waitForTerminalFrame(inbox.get(joiner)!);
    expect(handed.follow).toBeUndefined();
    inbox.get(joiner)!.length = 0;
    await bridge.handleTerminalRpc(joiner, "r1", "terminal.resize", {
      terminal_id: "t1",
      cols: 40,
      rows: 15,
    });
    expect(
      inbox
        .get(joiner)!
        .map((line) => JSON.parse(line))
        .find((m) => m.id === "r1")?.result,
    ).toEqual({ ok: true });
    expect((await waitForTerminalFrame(inbox.get(joiner)!)).width).toBe(40);
  } finally {
    bridge.dispose();
  }
});
describe("display owner enforcement", () => {
  async function setup(
    options: Partial<Parameters<typeof createTerminalBridge>[0]> = {},
  ) {
    const tracker = {
      events: [] as string[],
    };
    const socketPath = await startEndpointServer({
      tracker,
      inputGeometry: true,
    });
    const ipad = {} as ServerWebSocket<unknown>;
    const phone = {} as ServerWebSocket<unknown>;
    const desktop = {} as ServerWebSocket<unknown>;
    const messages = new Map<ServerWebSocket<unknown>, string[]>([
      [desktop, []],
      [ipad, []],
      [phone, []],
    ]);
    const display = createDisplayOwnership();
    const bridge = createTerminalBridge({
      clientSocketPath: socketPath,
      lookupPaneId: async () => "p1",
      displayOwnership: display,
      socketIdentity: (ws) =>
        ws === desktop
          ? { participantId: "web-desktop", deviceKey: "device:desktop" }
          : ws === ipad
            ? { participantId: "web-ipad", deviceKey: "device:ipad" }
            : { participantId: "web-phone", deviceKey: "device:phone" },
      safeSend: (ws, payload) => {
        const inbox = messages.get(ws) ?? [];
        inbox.push(payload);
        messages.set(ws, inbox);
        return true;
      },
      clientLabel: () => "test",
      markRpcError: () => {},
      ...options,
    });
    const call = async (
      ws: ServerWebSocket<unknown>,
      method: string,
      params: Record<string, unknown>,
    ) => {
      const inbox = messages.get(ws)!;
      const start = inbox.length;
      await bridge.handleTerminalRpc(ws, method, method, params);
      const reply = inbox
        .slice(start)
        .map((line) => JSON.parse(line))
        .find((line) => line.id === method);
      if (reply?.error) throw new Error(reply.error.message);
      return reply?.result;
    };
    const frameWidth = async (ws: ServerWebSocket<unknown>) => {
      const inbox = messages.get(ws)!;
      inbox.length = 0;
      return (await waitForTerminalFrame(inbox)).width;
    };
    const frames = (ws: ServerWebSocket<unknown>) =>
      messages
        .get(ws)!
        .map((line) => JSON.parse(line).terminal)
        .filter(Boolean);
    return {
      bridge,
      display,
      tracker,
      ipad,
      phone,
      call,
      frameWidth,
      frames,
      desktop,
      messages,
    };
  }

  test("concurrent viewers get the right geometry and follow flag from frame one", async () => {
    const { bridge, ipad, phone, call, frames } = await setup();
    try {
      const terminal = { terminal_id: "t1", frame_delta: true };
      await Promise.all([
        call(ipad, "terminal.attach", { ...terminal, cols: 120, rows: 40 }),
        call(phone, "terminal.attach", { ...terminal, cols: 45, rows: 30 }),
      ]);
      expect(frames(ipad)[0]).toMatchObject({ width: 120, height: 40 });
      expect(frames(ipad)[0].follow).toBeUndefined();
      expect(frames(phone)[0]).toMatchObject({
        width: 120,
        height: 40,
        follow: true,
      });
    } finally {
      bridge.dispose();
    }
  });

  test("one live tab drives a device pin until an active transfer", async () => {
    const identities = new Map<ServerWebSocket<unknown>, string>();
    const { bridge, ipad, phone, display, call, frames } = await setup({
      socketIdentity: (ws) => ({
        participantId: identities.get(ws)!,
        deviceKey: "same-device",
      }),
    });
    identities.set(ipad, "web-first");
    identities.set(phone, "web-second");
    try {
      const viewport = { terminal_id: "t1", cols: 100, rows: 30 };
      const narrow = { ...viewport, cols: 45 };
      const pin = { pane_id: "p1", action: "pin" };
      await call(ipad, "terminal.attach", viewport);
      await call(ipad, "terminal.display", pin);
      await call(phone, "terminal.attach", narrow);
      expect(display.owner("p1")?.participant_id).toBe("web-first");
      expect(frames(phone).at(-1)).toMatchObject({ width: 100, follow: true });
      expect(await call(phone, "terminal.resize", narrow)).toMatchObject({
        skipped: true,
      });
      await call(phone, "terminal.display", pin);
      await call(phone, "terminal.resize", viewport);
      expect(frames(ipad).at(-1)?.follow).toBe(true);
      expect(await call(ipad, "terminal.resize", narrow)).toMatchObject({
        skipped: true,
      });
      await call(phone, "terminal.detach", viewport);
      expect(display.owner("p1")?.participant_id).toBe("web-second");
      expect(frames(ipad).at(-1)?.follow).toBe(true);
      expect(await call(ipad, "terminal.resize", viewport)).toMatchObject({
        skipped: true,
      });
    } finally {
      bridge.dispose();
    }
  });

  test("a queued focus cannot restore the old display after a transfer", async () => {
    const { bridge, display, ipad, phone, call, tracker } = await setup();
    try {
      const terminal = { terminal_id: "t1", cols: 80, rows: 24 };
      await call(ipad, "terminal.attach", terminal);
      await call(phone, "terminal.attach", terminal);
      tracker.events.length = 0;
      const pending = call(ipad, "terminal.focus", terminal);
      display.claim(
        "p1",
        { participantId: "web-phone", deviceKey: "device:phone" },
        true,
      );
      expect(await pending).toMatchObject({ skipped: true });
      await call(phone, "terminal.resize", terminal);
      await call(phone, "terminal.focus", terminal);
      expect(tracker.events).toEqual(["pane.focus"]);
    } finally {
      bridge.dispose();
    }
  });

  test("an unpinned follower types without claiming geometry or focusing the tab", async () => {
    const { bridge, tracker, ipad, phone, call } = await setup();
    try {
      const terminal = { terminal_id: "t1" };
      await call(ipad, "terminal.attach", { ...terminal, cols: 120, rows: 40 });
      await call(phone, "terminal.attach", { ...terminal, cols: 45, rows: 30 });
      tracker.events.length = 0;
      expect(await call(phone, "terminal.focus", terminal)).toMatchObject({
        skipped: true,
      });
      await call(phone, "terminal.input", { ...terminal, data: btoa("x") });
      await call(phone, "terminal.key", {
        ...terminal,
        keys: [{ key: "Enter" }],
      });
      await call(phone, "terminal.scroll", { ...terminal, source: "page-key" });
      expect(
        await call(phone, "terminal.resize", {
          ...terminal,
          cols: 45,
          rows: 30,
        }),
      ).toMatchObject({ skipped: true });
      await call(ipad, "terminal.key", {
        ...terminal,
        keys: [{ key: "Enter" }],
      });
      // An endpoint request is ordered after all the preceding input.
      await call(ipad, "terminal.focus", terminal);
      expect(tracker.events).toEqual([
        "geometry:false",
        "input",
        "input",
        "input",
        "geometry:true",
        "input",
        "pane.focus",
      ]);
    } finally {
      bridge.dispose();
    }
  });

  test.each([false, true])(
    "equal-sized transfers signal both quiet viewers without a resize (delta=%s)",
    async (frame_delta) => {
      const { bridge, tracker, display, ipad, phone, call, frames } =
        await setup();
      try {
        const viewport = {
          terminal_id: "t1",
          cols: 100,
          rows: 30,
          frame_delta,
        };
        await call(ipad, "terminal.attach", viewport);
        await call(phone, "terminal.attach", viewport);
        expect(frames(phone).at(-1)?.follow).toBe(true);
        // Legacy endpoints can repaint during the initial geometry negotiation.
        // Measure only frames caused by the transfer and subsequent detach.
        const initial = frames(ipad).length;
        expect(initial).toBeGreaterThan(0);
        tracker.events.length = 0;
        await call(phone, "terminal.display", {
          pane_id: "p1",
          action: "take",
        });
        await call(phone, "terminal.resize", viewport);
        expect(frames(phone)).toHaveLength(2);
        expect(frames(phone).at(-1)?.follow).toBeUndefined();
        expect(frames(ipad).at(-1)?.follow).toBe(true);
        await call(phone, "terminal.resize", viewport);
        await call(phone, "terminal.focus", viewport);
        expect(frames(phone)).toHaveLength(2);
        expect(frames(ipad)).toHaveLength(initial + 1);
        expect(tracker.events).toEqual(["pane.focus"]);
        await call(phone, "terminal.detach", viewport);
        bridge.cleanupWs(phone);
        expect(display.owner("p1")?.participant_id).toBe("web-phone");
        expect(frames(ipad)).toHaveLength(initial + 1);
        expect(frames(ipad).at(-1)?.follow).toBe(true);
      } finally {
        bridge.dispose();
      }
    },
  );

  test("handoff skips a blocked viewer even if it is the most recent attachment", async () => {
    const { bridge, ipad, phone, call, frames } = await setup();
    try {
      const viewport = { terminal_id: "t1", cols: 100, rows: 30 };
      const blocked = {} as ServerWebSocket<unknown>;
      await call(ipad, "terminal.attach", viewport);
      await call(phone, "terminal.attach", viewport);
      let writable = true;
      await bridge.handleTerminalRpc(
        blocked,
        "watch",
        "terminal.attach",
        viewport,
        undefined,
        undefined,
        () => writable,
      );
      writable = false;
      await call(ipad, "terminal.detach", viewport);
      expect(frames(phone).at(-1)?.follow).toBeUndefined();
      expect(await call(phone, "terminal.resize", viewport)).toEqual({
        ok: true,
      });
    } finally {
      bridge.dispose();
    }
  });

  test("a controller that lost edit access cannot inherit ahead of a writable viewer", async () => {
    const { bridge, display, ipad, desktop, phone, call } = await setup();
    const viewport = { terminal_id: "t1", preserve_size: true };
    const take = { pane_id: "p1", action: "take" };
    try {
      await call(desktop, "terminal.attach", viewport);
      await call(desktop, "terminal.display", take);
      let writable = true;
      await bridge.handleTerminalRpc(
        phone,
        "phone",
        "terminal.attach",
        viewport,
        undefined,
        undefined,
        () => writable,
      );
      await call(phone, "terminal.display", take);
      await call(ipad, "terminal.attach", viewport);
      await call(ipad, "terminal.display", take);
      writable = false;
      await call(ipad, "terminal.display", { ...take, action: "release" });
      expect(display.owner("p1")?.participant_id).toBe("web-desktop");
      expect(
        await call(desktop, "terminal.resize", {
          ...viewport,
          cols: 110,
          rows: 40,
        }),
      ).toEqual({ ok: true });
    } finally {
      bridge.dispose();
    }
  });

  test("only the display owner sizes a pane; other devices follow its size", async () => {
    const { bridge, tracker, ipad, phone, call, frameWidth, frames } =
      await setup();
    try {
      await call(ipad, "terminal.attach", {
        terminal_id: "t1",
        cols: 120,
        rows: 40,
      });
      expect(
        (await call(ipad, "terminal.display", { pane_id: "p1", action: "pin" }))
          .display_owners,
      ).toEqual([
        expect.objectContaining({
          pane_id: "p1",
          participant_id: "web-ipad",
          pinned: true,
        }),
      ]);

      // The phone joins without preserve_size and still gets the iPad size.
      const attach = call(phone, "terminal.attach", {
        terminal_id: "t1",
        cols: 45,
        rows: 30,
      });
      expect(await frameWidth(phone)).toBe(120);
      await attach;
      tracker.events.length = 0;
      expect(
        await call(phone, "terminal.resize", {
          terminal_id: "t1",
          cols: 45,
          rows: 30,
        }),
      ).toEqual({ ok: true, skipped: true, reason: "display_owner" });
      await Bun.sleep(20);
      expect(tracker.events).not.toContain("resize");

      // "Resize here" moves the display to the phone.
      await call(phone, "terminal.display", { pane_id: "p1", action: "take" });
      await call(phone, "terminal.resize", {
        terminal_id: "t1",
        cols: 45,
        rows: 30,
      });
      expect(tracker.events).toEqual(["resize", "pane.focus"]);
      expect(frames(ipad).at(-1)).toMatchObject({ width: 45, follow: true });
      expect(
        await call(ipad, "terminal.resize", {
          terminal_id: "t1",
          cols: 120,
          rows: 40,
        }),
      ).toMatchObject({ skipped: true });

      // Pinning again returns the size to the iPad; the phone follows.
      await call(ipad, "terminal.display", { pane_id: "p1", action: "pin" });
      await call(ipad, "terminal.resize", {
        terminal_id: "t1",
        cols: 120,
        rows: 40,
      });
      expect(frames(phone).at(-1)).toMatchObject({ width: 120, follow: true });
      await call(ipad, "terminal.display", {
        pane_id: "p1",
        action: "release",
      });
      // Releasing the pin restores the phone even while the iPad stays attached.
      expect(
        await call(phone, "terminal.resize", {
          terminal_id: "t1",
          cols: 45,
          rows: 30,
        }),
      ).toEqual({ ok: true });
    } finally {
      bridge.dispose();
    }
  });

  test("three viewers hand off on explicit release, then VIEW input leaves the grid alone", async () => {
    const { bridge, display, tracker, ipad, phone, desktop, call, messages } =
      await setup();
    const target = { terminal_id: "t1" };
    const take = { pane_id: "p1", action: "take" };
    const release = { ...take, action: "release" };
    try {
      for (const viewer of [desktop, phone, ipad]) {
        await call(viewer, "terminal.display", take);
        await call(viewer, "terminal.attach", {
          ...target,
          cols: 100,
          rows: 30,
        });
      }
      await call(desktop, "terminal.display", take);
      messages.get(ipad)!.length = 0;
      await call(desktop, "terminal.display", release);
      expect(display.owner("p1")?.participant_id).toBe("web-ipad");
      expect(
        (await waitForTerminalFrame(messages.get(ipad)!)).follow,
      ).toBeUndefined();
      await call(ipad, "terminal.display", release);
      expect(display.owner("p1")?.participant_id).toBe("web-phone");
      expect(
        await call(phone, "terminal.resize", { ...target, cols: 45, rows: 25 }),
      ).toEqual({ ok: true });
      await call(phone, "terminal.display", release);
      expect(display.list()).toEqual([]);
      tracker.events.length = 0;
      expect(await call(ipad, "terminal.focus", target)).toMatchObject({
        skipped: true,
      });
      expect(
        await call(phone, "terminal.resize", { ...target, cols: 120 }),
      ).toMatchObject({ skipped: true });
      await call(ipad, "terminal.input", { ...target, data: "eA==" });
      await call(phone, "terminal.key", {
        ...target,
        keys: [{ key: "Enter" }],
      });
      await call(ipad, "terminal.scroll", { ...target, source: "page-key" });
      await call(ipad, "terminal.display", take);
      await call(ipad, "terminal.input", { ...target, data: "eQ==" });
      await call(ipad, "terminal.focus", target);
      expect(tracker.events.filter((e) => e !== "resize")).toEqual([
        "geometry:false",
        "input",
        "input",
        "input",
        "geometry:true",
        "input",
        "pane.focus",
      ]);
    } finally {
      bridge.dispose();
    }
  });

  test("two phones and desktop only change the grid on activity, including frame one", async () => {
    const {
      bridge,
      display,
      ipad,
      phone,
      desktop,
      call,
      frames,
      tracker,
      messages,
    } = await setup();
    const target = { terminal_id: "t1", frame_delta: true };
    const wide = { ...target, cols: 219, rows: 51, display: "take" };
    const narrow = { ...target, cols: 82, rows: 67, display: "take" };
    try {
      await call(desktop, "terminal.attach", wide);
      tracker.events.length = 0;
      expect(
        (await call(phone, "terminal.attach", narrow)).controls_display,
      ).toBe(true);
      await call(phone, "terminal.focus", target);
      expect(frames(phone)[0]).toMatchObject({ width: 82, height: 67 });
      expect(tracker.events.filter((e) => e === "resize")).toHaveLength(1);
      tracker.events.length = 0;
      await call(phone, "terminal.detach", target);
      expect(display.owner("p1")?.participant_id).toBe("web-phone");
      await call(phone, "terminal.attach", { ...narrow, display: "join" });
      bridge.cleanupWs(phone);
      expect(await call(desktop, "terminal.resize", wide)).toMatchObject({
        skipped: true,
      });
      const reconnected = {} as ServerWebSocket<unknown>;
      messages.set(reconnected, []);
      expect(
        (
          await call(reconnected, "terminal.attach", {
            ...narrow,
            display: "join",
          })
        ).controls_display,
      ).toBe(true);
      expect(frames(reconnected)[0]).toMatchObject({ width: 82, height: 67 });
      await Promise.all([
        call(reconnected, "terminal.resize", { ...narrow, rows: 50 }),
        call(reconnected, "terminal.resize", narrow),
      ]);
      await call(reconnected, "terminal.focus", target);
      expect(tracker.events).not.toContain("resize");
      await call(ipad, "terminal.attach", { ...narrow, cols: 65 });
      await call(ipad, "terminal.focus", target);
      expect(frames(ipad)[0]).toMatchObject({ width: 65, height: 67 });
      expect(tracker.events.filter((e) => e === "resize")).toHaveLength(1);
      bridge.cleanupWs(ipad);
      await call(reconnected, "terminal.attach", {
        ...narrow,
        display: "join",
      });
      expect(frames(reconnected).at(-1)).toMatchObject({
        width: 65,
        follow: true,
      });
      expect(display.owner("p1")?.participant_id).toBe("web-ipad");
      expect(tracker.events.filter((e) => e === "resize")).toHaveLength(1);
    } finally {
      bridge.dispose();
    }
  });

  test("a cold View attachment ignores local grid and surface hints", async () => {
    const { bridge, phone, call, messages } = await setup({
      readPaneSize: async () => ({
        cols: 116,
        rows: 31,
        surface: { cols: 116, rows: 31 },
      }),
    });
    try {
      await call(phone, "terminal.attach", {
        terminal_id: "t1",
        preserve_size: true,
        cols: 40,
        rows: 20,
        surface_cols: 42,
        surface_rows: 21,
      });
      expect(await waitForTerminalFrame(messages.get(phone)!)).toMatchObject({
        width: 116,
        height: 31,
        follow: true,
      });
      expect(
        await call(phone, "terminal.resize", { terminal_id: "t1", cols: 40 }),
      ).toMatchObject({ skipped: true });
    } finally {
      bridge.dispose();
    }
  });

  test.each([
    ["opening a new stream", 0],
    ["joining the warm stream", undefined],
  ])(
    "a follower %s uses the display owner's last size",
    async (_name, warmBackgroundTtlMs) => {
      const { bridge, tracker, ipad, phone, call, frameWidth } = await setup({
        warmBackgroundTtlMs,
      });
      try {
        await call(ipad, "terminal.attach", {
          terminal_id: "t1",
          cols: 120,
          rows: 40,
        });
        await call(ipad, "terminal.display", { pane_id: "p1", action: "pin" });
        await call(ipad, "terminal.detach", { terminal_id: "t1" });
        expect(bridge.statusTerminals()).toEqual(
          warmBackgroundTtlMs === 0 ? [] : [{ terminal_id: "t1", viewers: 0 }],
        );
        tracker.events.length = 0;
        const attach = call(phone, "terminal.attach", {
          terminal_id: "t1",
          cols: 45,
          rows: 30,
        });
        expect(await frameWidth(phone)).toBe(120);
        await attach;
        expect(
          tracker.events.filter((event) => event === "hello"),
        ).toHaveLength(warmBackgroundTtlMs === 0 ? 1 : 0);
        expect(tracker.events).not.toContain("resize");
      } finally {
        bridge.dispose();
      }
    },
  );

  test("text previews read a bounded number of lines through the bridge", async () => {
    const reads: [string, number][] = [];
    const replies: string[] = [];
    const ws = {} as ServerWebSocket<unknown>;
    const bridge = createTerminalBridge({
      clientSocketPath: "/unused.sock",
      lookupPaneId: async () => null,
      readPaneText: async (paneId, lines) => {
        reads.push([paneId, lines]);
        return { text: "last lines", truncated: false };
      },
      safeSend: (_ws, payload) => {
        replies.push(payload);
        return true;
      },
      clientLabel: () => "test",
      markRpcError: () => {},
    });
    try {
      await bridge.handleTerminalRpc(ws, "a", "terminal.preview_text", {
        pane_id: "p1",
      });
      await bridge.handleTerminalRpc(ws, "b", "terminal.preview_text", {
        pane_id: "p1",
        lines: 500,
      });
      expect(reads).toEqual([["p1", 60]]);
      expect(replies.map((line) => JSON.parse(line))).toEqual([
        { id: "a", result: { text: "last lines", truncated: false } },
        {
          id: "b",
          error: { message: "lines must be an integer from 1 to 200" },
        },
      ]);
    } finally {
      bridge.dispose();
    }
  });

  test("history reads a pane's scrollback without scrolling Herdr", async () => {
    const reads: [string, number][] = [];
    const replies: string[] = [];
    const ws = {} as ServerWebSocket<unknown>;
    const bridge = createTerminalBridge({
      clientSocketPath: "/unused.sock",
      lookupPaneId: async () => null,
      readPaneHistory: async (paneId, lines) => {
        reads.push([paneId, lines]);
        return { text: "\x1b[1mold\x1b[0m\r\nnew\r\n", truncated: true };
      },
      safeSend: (_ws, payload) => {
        replies.push(payload);
        return true;
      },
      clientLabel: () => "test",
      markRpcError: () => {},
    });
    try {
      await bridge.handleTerminalRpc(ws, "a", "terminal.history", {
        pane_id: "p1",
      });
      await bridge.handleTerminalRpc(ws, "b", "terminal.history", {
        pane_id: "p1",
        lines: 5000,
      });
      expect(reads).toEqual([["p1", 1000]]);
      expect(replies.map((line) => JSON.parse(line))).toEqual([
        {
          id: "a",
          result: { text: "\x1b[1mold\x1b[0m\r\nnew\r\n", truncated: true },
        },
        {
          id: "b",
          error: { message: "lines must be an integer from 1 to 1000" },
        },
      ]);
    } finally {
      bridge.dispose();
    }
  });

  test("display requests are validated", async () => {
    const { bridge, phone, call } = await setup();
    try {
      await expect(
        call(phone, "terminal.display", { pane_id: "", action: "pin" }),
      ).rejects.toThrow("pane_id required");
      await expect(
        call(phone, "terminal.display", { pane_id: "p1", action: "steal" }),
      ).rejects.toThrow("action must be");
      await expect(
        call(phone, "terminal.stream", {
          terminal_id: "t1",
          min_frame_interval_ms: 60_000,
        }),
      ).rejects.toThrow("min_frame_interval_ms");
    } finally {
      bridge.dispose();
    }
  });
});

const serverConnections = new Set<net.Socket>();

afterEach(async () => {
  for (const connection of serverConnections) connection.destroy();
  serverConnections.clear();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
});

type ServerTracker = { events: string[] };

function cell(symbol: string): CellData {
  return { symbol, fg: 0, bg: 0, modifier: 0, skip: false, hyperlink: null };
}

function writeFrame(w: BinWriter, frame: FrameData) {
  w.varint(frame.cells.length);
  for (const c of frame.cells) {
    w.string(c.symbol);
    w.varint(c.fg);
    w.varint(c.bg);
    w.varint(c.modifier);
    w.bool(c.skip);
    w.option(c.hyperlink, (v) => w.varint(v));
  }
  w.varint(frame.width);
  w.varint(frame.height);
  w.option(frame.cursor, (cur) => {
    w.varint(cur.x);
    w.varint(cur.y);
    w.bool(cur.visible);
    w.u8(cur.shape);
  });
  w.varint(frame.hyperlinks.length);
  for (const link of frame.hyperlinks) w.string(link);
  w.bytes(Buffer.alloc(0));
}

/** One pane filling a cols x rows tab, so the pane crop is the whole surface. */
function surfaceFrame(revision: number, cols: number, rows: number) {
  const w = new BinWriter();
  w.variant(13);
  w.string("boot-1");
  w.varint(1);
  w.varint(revision);
  writeFrame(w, {
    cells: Array.from({ length: cols * rows }, () => cell("x")),
    width: cols,
    height: rows,
    cursor: { x: 0, y: 0, visible: true, shape: 1 },
    hyperlinks: [],
  });
  w.varint(1);
  w.string("p1");
  w.varint(revision); // content revision
  for (let i = 0; i < 2; i++) {
    w.varint(0);
    w.varint(0);
    w.varint(cols);
    w.varint(rows);
  }
  w.bool(false); // scrollbar rect
  w.bool(false); // scroll metrics
  w.bool(true); // focused
  w.bool(false); // mouse reporting
  w.bool(false); // sgr pixel mouse
  w.bool(false); // alternate screen
  w.varint(0);
  w.varint(0);
  w.varint(0); // splits
  w.bool(false); // popup
  w.varint(0); // graphics assets
  w.varint(0); // graphics placements
  w.varint(0); // retained assets
  return encodeFrame(w.toBuffer());
}

function controlFrame(kind: string, data: unknown) {
  const w = new BinWriter();
  w.variant(20);
  w.string(kind);
  w.string(JSON.stringify(data));
  return encodeFrame(w.toBuffer());
}

function clipboardFrame(data: string) {
  const w = new BinWriter();
  w.variant(5);
  w.string(data);
  return encodeFrame(w.toBuffer());
}

/**
 * Fake Herdr endpoint: answers the hello, focuses pane p1, and repaints a
 * surface at the requested size on every hello and resize.
 */
async function startEndpointServer(
  options: {
    tracker?: ServerTracker;
    inputGeometry?: boolean;
    /** Sent back as an OSC 52 clipboard after pane input. */
    clipboardData?: string;
    /** Sent back as an OSC 52 clipboard after a resize. */
    clipboardOnResize?: string;
    /** Withhold every surface (the attach never becomes ready). */
    skipSurface?: boolean;
    onConnection?: (socket: net.Socket) => void;
  } = {},
) {
  const socketPath = path.join(
    tmpdir(),
    `thyra-terminal-bridge-${process.pid}-${crypto.randomUUID()}.sock`,
  );
  const server = net.createServer((socket) => {
    serverConnections.add(socket);
    options.onConnection?.(socket);
    let input = Buffer.alloc(0);
    let greeted = false;
    let revision = 0;
    const paint = (cols: number, rows: number) => {
      if (!options.skipSurface && !socket.destroyed)
        socket.write(surfaceFrame(++revision, cols, rows));
    };
    // A client may close while a frame to it is still being written.
    socket.on("error", () => {});
    socket.on("close", () => serverConnections.delete(socket));
    socket.on("data", (chunk) => {
      input = Buffer.concat([
        input,
        Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
      ]);
      while (input.length >= 4) {
        const length = input.readUInt32LE(0);
        if (input.length < length + 4) return;
        const reader = new BinReader(input.subarray(4, length + 4));
        input = input.subarray(length + 4);
        const variant = reader.variant();
        if (!greeted) {
          greeted = true;
          reader.string(); // kind
          const hello = JSON.parse(reader.string());
          options.tracker?.events.push("hello");
          socket.write(
            controlFrame("endpoint.welcome.v1", {
              generation: 1,
              server_version: "0.9.0",
              snapshot_codec: "shell.snapshot.v1",
              surface_codec: "shell.surface.v1",
              input_codec: "shell.input.semantic.v1",
              blob_codec: "shell.blob.v1",
              methods: ["pane.focus", "pane.scroll"],
              capabilities: options.inputGeometry ? ["input_geometry"] : [],
            }),
          );
          socket.write(
            controlFrame("shell.snapshot.v1", {
              boot_id: "boot-1",
              revision: 1,
            }),
          );
          paint(hello.surface_size.cols, hello.surface_size.rows);
        } else if (variant === 15) {
          reader.string(); // boot_id
          const request = JSON.parse(reader.string());
          if (options.inputGeometry)
            options.tracker?.events.push(request.method);
          const w = new BinWriter();
          w.variant(18);
          w.string("boot-1");
          w.string(request.id);
          w.bool(true);
          w.bytes(Buffer.from(JSON.stringify({ id: request.id, result: {} })));
          socket.write(encodeFrame(w.toBuffer()));
        } else if (variant === 12) {
          reader.varint(); // cell width
          reader.varint(); // cell height
          const cols = reader.varint();
          const rows = reader.varint();
          options.tracker?.events.push("resize");
          paint(cols, rows);
          if (options.clipboardOnResize)
            socket.write(clipboardFrame(options.clipboardOnResize));
        } else if (variant === 13) {
          options.tracker?.events.push("input");
          if (options.clipboardData)
            socket.write(clipboardFrame(options.clipboardData));
        } else if (variant === 17 && reader.variant() === 2) {
          options.tracker?.events.push(
            reader.variant() === 1 ? "theme:light" : "theme:dark",
          );
        } else if (variant === 18) {
          options.tracker?.events.push(reader.bool() ? "focus" : "blur");
        } else if (
          variant === 20 &&
          reader.string() === "endpoint.input-geometry.v1"
        ) {
          options.tracker?.events.push(
            `geometry:${JSON.parse(reader.string()).claims_geometry}`,
          );
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return socketPath;
}

async function waitForTerminalFrame(messages: string[]) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const frame = messages
      .map((message) => JSON.parse(message))
      .find((message) => message.terminal);
    if (frame) return frame.terminal;
    await Bun.sleep(2);
  }
  throw new Error("timed out waiting for terminal frame");
}

async function waitForCondition(
  predicate: () => boolean,
  message: string,
): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(2);
  }
  throw new Error(message);
}

describe("terminal bridge sharing", () => {
  test("a stream reports the colors of the browser that last drove it", async () => {
    const tracker: ServerTracker = { events: [] };
    const socketPath = await startEndpointServer({ tracker });
    const desktop = {} as ServerWebSocket<unknown>;
    const phone = {} as ServerWebSocket<unknown>;
    const bridge = createTerminalBridge({
      clientSocketPath: socketPath,
      lookupPaneId: async () => "p1",
      safeSend: () => true,
      clientLabel: () => "test",
      markRpcError: () => undefined,
    });
    const theme = (appearance: "light" | "dark") => ({
      appearance,
      foreground: appearance === "light" ? "#1f2328" : "#d4d8df",
      background: appearance === "light" ? "#ffffff" : "#0e1014",
      palette: [],
    });
    const events = async (count: number) => {
      for (let i = 0; i < 100 && tracker.events.length < count; i++)
        await Bun.sleep(10);
      const seen = tracker.events.filter((event) => event !== "resize");
      tracker.events.length = 0;
      return seen;
    };
    try {
      await bridge.handleTerminalRpc(
        desktop,
        "theme",
        "terminal.host_theme",
        theme("light"),
      );
      await bridge.handleTerminalRpc(desktop, "attach", "terminal.attach", {
        terminal_id: "t1",
        cols: 100,
        rows: 30,
      });
      expect(await events(2)).toEqual(["hello", "theme:light"]);

      // Another device opening the pane in dark mode does not repaint it.
      await bridge.handleTerminalRpc(
        phone,
        "theme",
        "terminal.host_theme",
        theme("dark"),
      );
      await bridge.handleTerminalRpc(phone, "attach", "terminal.attach", {
        terminal_id: "t1",
        cols: 100,
        rows: 30,
      });
      await Bun.sleep(50);
      expect(await events(0)).toEqual([]);

      // Typing from a follower must not trigger a theme change and refocus.
      const input = { terminal_id: "t1", data: btoa("x") };
      await bridge.handleTerminalRpc(phone, "input", "terminal.input", input);
      await bridge.handleTerminalRpc(desktop, "input", "terminal.input", input);
      expect(await events(2)).toEqual(["input", "input"]);

      // The driving device's own switch applies; it leaving hands over.
      await bridge.handleTerminalRpc(
        desktop,
        "theme",
        "terminal.host_theme",
        theme("dark"),
      );
      expect(await events(3)).toEqual(["theme:dark", "blur", "focus"]);
      await bridge.handleTerminalRpc(
        phone,
        "theme",
        "terminal.host_theme",
        theme("light"),
      );
      await Bun.sleep(50);
      expect(await events(0)).toEqual([]);
      bridge.cleanupWs(desktop);
      expect(await events(3)).toEqual(["theme:light", "blur", "focus"]);
    } finally {
      bridge.dispose();
    }
  });

  test("refreshes a reused terminal for a newly attached browser", async () => {
    const socketPath = await startEndpointServer();
    const firstBrowser = {} as ServerWebSocket<unknown>;
    const secondBrowser = {} as ServerWebSocket<unknown>;
    const messages = new Map<ServerWebSocket<unknown>, string[]>([
      [firstBrowser, []],
      [secondBrowser, []],
    ]);
    const bridge = createTerminalBridge({
      clientSocketPath: socketPath,
      lookupPaneId: async () => "p1",
      safeSend: (ws, payload) => {
        messages.get(ws)?.push(payload);
        return true;
      },
      clientLabel: (ws) => (ws === firstBrowser ? "first" : "second"),
      markRpcError: () => undefined,
    });

    await bridge.handleTerminalRpc(
      firstBrowser,
      "first-attach",
      "terminal.attach",
      {
        terminal_id: "term_1",
        cols: 100,
        rows: 30,
      },
    );
    await waitForTerminalFrame(messages.get(firstBrowser)!);

    await bridge.handleTerminalRpc(
      secondBrowser,
      "second-attach",
      "terminal.attach",
      {
        terminal_id: "term_1",
        cols: 100,
        rows: 30,
      },
    );
    const reusedFrame = await waitForTerminalFrame(
      messages.get(secondBrowser)!,
    );

    expect(reusedFrame).toMatchObject({
      terminal_id: "term_1",
      full: true,
      width: 100,
      height: 30,
    });

    const frameCount = messages
      .get(secondBrowser)!
      .map((message) => JSON.parse(message))
      .filter((message) => message.terminal).length;
    await bridge.handleTerminalRpc(
      secondBrowser,
      "duplicate-attach",
      "terminal.attach",
      {
        terminal_id: "term_1",
        cols: 100,
        rows: 30,
      },
    );
    await Bun.sleep(5);
    expect(
      messages
        .get(secondBrowser)!
        .map((message) => JSON.parse(message))
        .filter((message) => message.terminal),
    ).toHaveLength(frameCount);

    bridge.cleanupWs(firstBrowser);
    bridge.cleanupWs(secondBrowser);
  });

  test("notifies viewers to re-attach when Herdr closes the terminal stream", async () => {
    const direct: { socket: net.Socket | null } = { socket: null };
    const socketPath = await startEndpointServer({
      onConnection: (socket) => {
        direct.socket = socket;
      },
    });
    const browser = {} as ServerWebSocket<unknown>;
    const messages: string[] = [];
    const bridge = createTerminalBridge({
      clientSocketPath: socketPath,
      lookupPaneId: async () => "p1",
      safeSend: (ws, payload) => {
        messages.push(payload);
        return true;
      },
      clientLabel: () => "browser",
      markRpcError: () => undefined,
    });

    await bridge.handleTerminalRpc(browser, "attach", "terminal.attach", {
      terminal_id: "term_1",
      cols: 100,
      rows: 30,
    });
    await waitForTerminalFrame(messages);

    // Herdr closes the stream when another client takes the terminal over;
    // the viewer must be told so its UI can re-attach.
    expect(direct.socket).not.toBeNull();
    (direct.socket as net.Socket).destroy();
    await waitForCondition(
      () =>
        messages
          .map((message) => JSON.parse(message))
          .some((message) => message.terminal_closed?.terminal_id === "term_1"),
      "timed out waiting for terminal_closed",
    );
    const closed = messages
      .map((message) => JSON.parse(message))
      .find((message) => message.terminal_closed);
    expect(closed.terminal_closed).toMatchObject({
      terminal_id: "term_1",
      reason: "stream_closed",
    });

    // A re-attach after the close must build a fresh stream.
    messages.length = 0;
    await bridge.handleTerminalRpc(browser, "reattach", "terminal.attach", {
      terminal_id: "term_1",
      cols: 100,
      rows: 30,
    });
    const frame = await waitForTerminalFrame(messages);
    expect(frame).toMatchObject({ terminal_id: "term_1", full: true });

    bridge.cleanupWs(browser);
  });

  test("isolates duplicate terminal ids, operations, frames, and clipboard by connection", async () => {
    const alphaTracker = {
      events: [] as string[],
    };
    const betaTracker = {
      events: [] as string[],
    };
    const [alphaSocket, betaSocket] = await Promise.all([
      startEndpointServer({
        tracker: alphaTracker,
        clipboardData: "YWxwaGE=",
      }),
      startEndpointServer({
        tracker: betaTracker,
        clipboardData: "YmV0YQ==",
      }),
    ]);
    const browser = {} as ServerWebSocket<unknown>;
    const alphaMessages: string[] = [];
    const betaMessages: string[] = [];
    const alphaBridge = createTerminalBridge({
      connectionId: "alpha",
      connectionGeneration: 11,
      clientSocketPath: alphaSocket,
      lookupPaneId: async () => "p1",
      safeSend: (_ws, payload) => {
        alphaMessages.push(payload);
        return true;
      },
      clientLabel: () => "browser",
      markRpcError: () => undefined,
    });
    const betaBridge = createTerminalBridge({
      connectionId: "beta",
      connectionGeneration: 12,
      clientSocketPath: betaSocket,
      lookupPaneId: async () => "p1",
      safeSend: (_ws, payload) => {
        betaMessages.push(payload);
        return true;
      },
      clientLabel: () => "browser",
      markRpcError: () => undefined,
    });

    await Promise.all([
      alphaBridge.handleTerminalRpc(
        browser,
        "alpha-attach",
        "terminal.attach",
        {
          terminal_id: "same-terminal",
          cols: 100,
          rows: 30,
        },
      ),
      betaBridge.handleTerminalRpc(browser, "beta-attach", "terminal.attach", {
        terminal_id: "same-terminal",
        cols: 100,
        rows: 30,
      }),
    ]);
    await Promise.all([
      waitForTerminalFrame(alphaMessages),
      waitForTerminalFrame(betaMessages),
    ]);

    expect(
      alphaMessages.every((message) => {
        const parsed = JSON.parse(message);
        return (
          parsed.connection_id === "alpha" &&
          parsed.connection_generation === 11
        );
      }),
    ).toBe(true);
    expect(
      betaMessages.every((message) => {
        const parsed = JSON.parse(message);
        return (
          parsed.connection_id === "beta" && parsed.connection_generation === 12
        );
      }),
    ).toBe(true);

    await alphaBridge.handleTerminalRpc(
      browser,
      "alpha-input",
      "terminal.input",
      {
        terminal_id: "same-terminal",
        data: Buffer.from("copy").toString("base64"),
      },
    );
    await alphaBridge.handleTerminalRpc(
      browser,
      "alpha-scroll",
      "terminal.scroll",
      {
        terminal_id: "same-terminal",
        direction: "up",
        lines: 10,
        source: "page-key",
      },
    );
    await betaBridge.handleTerminalRpc(
      browser,
      "beta-resize",
      "terminal.resize",
      {
        terminal_id: "same-terminal",
        cols: 120,
        rows: 40,
      },
    );

    await waitForCondition(
      () =>
        alphaTracker.events.filter((event) => event === "input").length === 2 &&
        betaTracker.events.includes("resize") &&
        alphaMessages.some((message) => JSON.parse(message).terminal_clipboard),
      "timed out waiting for isolated terminal operations",
    );
    // Typing and page keys both reach alpha's pane as input.
    expect(alphaTracker.events).not.toContain("resize");
    expect(betaTracker.events).toContain("resize");
    expect(betaTracker.events).not.toContain("input");
    expect(
      alphaMessages
        .map((message) => JSON.parse(message))
        .find((message) => message.terminal_clipboard),
    ).toMatchObject({
      connection_id: "alpha",
      connection_generation: 11,
      terminal_clipboard: {
        terminal_id: "same-terminal",
        data: "YWxwaGE=",
      },
    });
    expect(
      betaMessages.some((message) => JSON.parse(message).terminal_clipboard),
    ).toBe(false);

    alphaBridge.dispose();
    betaBridge.dispose();
  });

  test("does not broadcast clipboard events without a matching input owner", async () => {
    const socketPath = await startEndpointServer({
      clipboardOnResize: "bm8gb3duZXI=",
    });
    const firstBrowser = {} as ServerWebSocket<unknown>;
    const secondBrowser = {} as ServerWebSocket<unknown>;
    const messages = new Map<ServerWebSocket<unknown>, string[]>([
      [firstBrowser, []],
      [secondBrowser, []],
    ]);
    const bridge = createTerminalBridge({
      clientSocketPath: socketPath,
      lookupPaneId: async () => "p1",
      safeSend: (ws, payload) => {
        messages.get(ws)?.push(payload);
        return true;
      },
      clientLabel: () => "browser",
      markRpcError: () => undefined,
    });

    await bridge.handleTerminalRpc(
      firstBrowser,
      "attach-1",
      "terminal.attach",
      {
        terminal_id: "term_1",
        cols: 100,
        rows: 30,
      },
    );
    await bridge.handleTerminalRpc(
      secondBrowser,
      "attach-2",
      "terminal.attach",
      {
        terminal_id: "term_1",
        cols: 100,
        rows: 30,
      },
    );
    await Bun.sleep(5);

    for (const sent of messages.values()) {
      expect(
        sent.some((message) => JSON.parse(message).terminal_clipboard),
      ).toBe(false);
    }
    bridge.cleanupWs(firstBrowser);
    bridge.cleanupWs(secondBrowser);
  });

  test("rejects input for terminals the browser does not view", async () => {
    const socketPath = await startEndpointServer();
    const owner = {} as ServerWebSocket<unknown>;
    const stranger = {} as ServerWebSocket<unknown>;
    const messages = new Map<ServerWebSocket<unknown>, string[]>([
      [owner, []],
      [stranger, []],
    ]);
    const bridge = createTerminalBridge({
      clientSocketPath: socketPath,
      lookupPaneId: async () => "p1",
      safeSend: (ws, payload) => {
        messages.get(ws)?.push(payload);
        return true;
      },
      clientLabel: () => "browser",
      markRpcError: () => undefined,
    });
    await bridge.handleTerminalRpc(owner, "attach", "terminal.attach", {
      terminal_id: "term_1",
      cols: 100,
      rows: 30,
    });

    await bridge.handleTerminalRpc(stranger, "input", "terminal.input", {
      terminal_id: "term_1",
      data: Buffer.from("steal clipboard").toString("base64"),
    });

    expect(
      messages
        .get(stranger)!
        .map((message) => JSON.parse(message))
        .find((message) => message.id === "input")?.error.message,
    ).toBe("no terminal attached");
    bridge.cleanupWs(owner);
    bridge.cleanupWs(stranger);
  });

  test("dispose closes runtime-owned terminal resources", async () => {
    const tracker = {
      events: [] as string[],
    };
    const socketPath = await startEndpointServer({ tracker });
    const browser = {} as ServerWebSocket<unknown>;
    const messages: string[] = [];
    const bridge = createTerminalBridge({
      clientSocketPath: socketPath,
      lookupPaneId: async () => "p1",
      safeSend: (_ws, payload) => {
        messages.push(payload);
        return true;
      },
      clientLabel: () => "browser",
      markRpcError: () => undefined,
    });

    await bridge.handleTerminalRpc(browser, "attach", "terminal.attach", {
      terminal_id: "term_dispose",
      cols: 100,
      rows: 30,
    });
    expect(bridge.statusTerminals()).toEqual([
      { terminal_id: "term_dispose", viewers: 1 },
    ]);

    bridge.dispose();
    bridge.dispose();
    await bridge.handleTerminalRpc(
      browser,
      "after-dispose",
      "terminal.attach",
      {
        terminal_id: "term_after_dispose",
        cols: 100,
        rows: 30,
      },
    );

    expect(bridge.statusTerminals()).toEqual([]);
    expect(bridge.viewedTerminals(browser)).toEqual([]);
    expect(
      messages
        .map((message) => JSON.parse(message))
        .find((message) => message.id === "after-dispose")?.error.message,
    ).toBe("terminal bridge disposed");
    await waitForCondition(
      () => serverConnections.size === 0,
      "timed out waiting for the endpoint stream to close",
    );
  });

  test("dispose wins an in-flight attach without retaining resources", async () => {
    const tracker = {
      events: [] as string[],
    };
    const socketPath = await startEndpointServer({
      tracker,
      skipSurface: true,
    });
    const browser = {} as ServerWebSocket<unknown>;
    const messages: string[] = [];
    const bridge = createTerminalBridge({
      clientSocketPath: socketPath,
      lookupPaneId: async () => "p1",
      safeSend: (_ws, payload) => {
        messages.push(payload);
        return true;
      },
      clientLabel: () => "browser",
      markRpcError: () => undefined,
    });

    const attaching = bridge.handleTerminalRpc(
      browser,
      "concurrent-attach",
      "terminal.attach",
      {
        terminal_id: "term_concurrent_dispose",
        cols: 100,
        rows: 30,
      },
    );
    await waitForCondition(
      () => tracker.events.includes("hello"),
      "timed out waiting for the endpoint hello",
    );
    bridge.dispose();
    await attaching;

    expect(bridge.statusTerminals()).toEqual([]);
    expect(bridge.viewedTerminals(browser)).toEqual([]);
    // Which layer reports the close depends on whether the client had already
    // finished its handshake or sent its surface request when dispose closed it; both mean dispose won.
    expect(
      messages
        .map((message) => JSON.parse(message))
        .find((message) => message.id === "concurrent-attach")?.error.message,
    ).toMatch(/^endpoint (client|connection) closed/);
  });

  test("suppresses terminal replies after the request lease is invalidated", async () => {
    const messages: string[] = [];
    const bridge = createTerminalBridge({
      connectionId: "alpha",
      clientSocketPath: "/tmp/unused-terminal-lease.sock",
      lookupPaneId: async () => "p1",
      safeSend: (_ws, payload) => {
        messages.push(payload);
        return true;
      },
      clientLabel: () => "browser",
      markRpcError: () => undefined,
    });

    await bridge.handleTerminalRpc(
      {} as ServerWebSocket<unknown>,
      "stale-terminal",
      "terminal.input",
      { terminal_id: "same", data: "YQ==" },
      () => false,
    );

    expect(messages.map((message) => JSON.parse(message))).toEqual([
      {
        connection_id: "alpha",
        id: "stale-terminal",
        error: { message: "connection changed during request" },
      },
    ]);
    bridge.dispose();
  });
});

// A held frame is sized for the surface it was rendered against. If the surface
// resizes while that frame is held, flushing it paints the OLD size into the new
// pane, clipping the bottom and right. The bridge must drop the held frame
// whenever the size it was rendered for stops being current.
test("drops a held frame when the viewer resizes the terminal", async () => {
  const socketPath = await startEndpointServer();
  const browser = {} as ServerWebSocket<unknown>;
  const messages: string[] = [];
  const drops: { ws: ServerWebSocket<unknown>; coalesceKey: string }[] = [];
  const bridge = createTerminalBridge({
    clientSocketPath: socketPath,
    lookupPaneId: async () => "p1",
    safeSend: (_ws, payload) => {
      messages.push(payload);
      return true;
    },
    dropCoalesced: (ws, coalesceKey) => drops.push({ ws, coalesceKey }),
    clientLabel: () => "test",
    markRpcError: () => undefined,
  });
  try {
    await bridge.handleTerminalRpc(browser, "attach", "terminal.attach", {
      terminal_id: "term_1",
      cols: 100,
      rows: 30,
    });
    await waitForTerminalFrame(messages);
    drops.length = 0;
    await bridge.handleTerminalRpc(browser, "resize", "terminal.resize", {
      terminal_id: "term_1",
      cols: 120,
      rows: 40,
    });
    expect(drops).toEqual([
      { ws: browser, coalesceKey: 'terminal:[null,null,"term_1"]' },
    ]);
  } finally {
    bridge.dispose();
  }
});

test("drops held frames for every viewer when an attach resizes the shared terminal", async () => {
  const socketPath = await startEndpointServer();
  const first = {} as ServerWebSocket<unknown>;
  const second = {} as ServerWebSocket<unknown>;
  const messages: string[] = [];
  const drops: { ws: ServerWebSocket<unknown>; coalesceKey: string }[] = [];
  const bridge = createTerminalBridge({
    clientSocketPath: socketPath,
    lookupPaneId: async () => "p1",
    safeSend: (_ws, payload) => {
      messages.push(payload);
      return true;
    },
    dropCoalesced: (ws, coalesceKey) => drops.push({ ws, coalesceKey }),
    socketIdentity: (ws) =>
      ws === second
        ? { participantId: "web-second", deviceKey: "device:second" }
        : { participantId: "web-first", deviceKey: "device:first" },
    clientLabel: () => "test",
    markRpcError: () => undefined,
  });
  try {
    await bridge.handleTerminalRpc(first, "a1", "terminal.attach", {
      terminal_id: "term_1",
      cols: 100,
      rows: 30,
      preserve_size: true,
    });
    await waitForTerminalFrame(messages);
    drops.length = 0;
    // A different size resizes the shared terminal, so the frame the FIRST
    // viewer is holding is now the wrong size for it too.
    await bridge.handleTerminalRpc(second, "a2", "terminal.attach", {
      terminal_id: "term_1",
      cols: 140,
      rows: 50,
    });
    expect(drops.map((d) => d.ws)).toContain(first);
    expect(
      drops.every((d) => d.coalesceKey === 'terminal:[null,null,"term_1"]'),
    ).toBe(true);
  } finally {
    bridge.dispose();
  }
});

/**
 * A bridge whose endpoint sessions never open a socket: `connect` and `resize`
 * are recorded, and the test emits the session's frames itself.
 */
function offlineBridge(
  options: Partial<Parameters<typeof createTerminalBridge>[0]> = {},
) {
  const sessions: EndpointTerminalSession[] = [];
  const connects: unknown[][] = [];
  const resizes: unknown[][] = [];
  const connect = spyOn(
    EndpointTerminalSession.prototype,
    "connect",
  ).mockImplementation(function (
    this: EndpointTerminalSession,
    ...size: unknown[]
  ) {
    sessions.push(this);
    connects.push(size);
    return Promise.resolve();
  });
  const resize = spyOn(
    EndpointTerminalSession.prototype,
    "resize",
  ).mockImplementation((...size: unknown[]) => {
    resizes.push(size.slice(0, 2));
  });
  const messages = new Map<ServerWebSocket<unknown>, any[]>();
  const binary = new Map<ServerWebSocket<unknown>, Uint8Array[]>();
  const bridge = createTerminalBridge({
    clientSocketPath: "/nonexistent",
    lookupPaneId: async () => "p1",
    safeSend: Object.assign(
      (ws: ServerWebSocket<unknown>, payload: string) => {
        const inbox = messages.get(ws) ?? [];
        messages.set(ws, inbox);
        inbox.push(payload);
        return true;
      },
      {
        binary: (ws: ServerWebSocket<unknown>, payload: Uint8Array) => {
          const inbox = binary.get(ws) ?? [];
          binary.set(ws, inbox);
          inbox.push(payload);
          return true;
        },
      },
    ),
    clientLabel: () => "test",
    markRpcError: () => {},
    ...options,
  });
  const call = async (
    ws: ServerWebSocket<unknown>,
    method: string,
    params: Record<string, unknown>,
  ) => {
    const id = crypto.randomUUID();
    await bridge.handleTerminalRpc(ws, id, method, params);
    const reply = (messages.get(ws) ?? [])
      .map((line) => JSON.parse(line))
      .find((line) => line.id === id);
    if (reply?.error) throw new Error(reply.error.message);
    return reply?.result;
  };
  return {
    bridge,
    call,
    connects,
    resizes,
    sessions,
    binary: (ws: ServerWebSocket<unknown>) =>
      (binary.get(ws) ?? []).map(decodeBinaryFrame),
    messages: (ws: ServerWebSocket<unknown>) => messages.get(ws) ?? [],
    frames: (ws: ServerWebSocket<unknown>) =>
      (messages.get(ws) ?? []).filter((line) => line.includes('"terminal":')),
    clear: () => messages.clear(),
    restore: () => {
      bridge.dispose();
      connect.mockRestore();
      resize.mockRestore();
    },
  };
}

describe("terminal size validation", () => {
  test("attach and resize use whole cells within bounds", async () => {
    const harness = offlineBridge();
    const browser = {} as ServerWebSocket<unknown>;
    try {
      await harness.call(browser, "terminal.attach", {
        terminal_id: "t1",
        cols: 80.6,
        rows: 24.2,
      });
      expect(harness.connects).toEqual([[80, 24, undefined, undefined, false]]);
      await harness.call(browser, "terminal.resize", {
        terminal_id: "t1",
        cols: 1e9,
        rows: -5,
      });
      expect(harness.resizes.at(-1)).toEqual([TERMINAL_MAX_COLS, 1]);
      await harness.call(browser, "terminal.resize", {
        terminal_id: "t1",
        cols: 0.5,
        rows: 30.999,
      });
      expect(harness.resizes.at(-1)).toEqual([1, 30]);
      await expect(
        harness.call(browser, "terminal.resize", {
          terminal_id: "t1",
          cols: "80",
          rows: 24,
        }),
      ).rejects.toThrow("cols must be a finite number");
    } finally {
      harness.restore();
    }
  });
});

describe("terminal frame fanout", () => {
  const frame: FrameData = {
    cells: Array.from({ length: 18 }, (_, i) =>
      cell(i === 7 ? "界" : String.fromCharCode(97 + i)),
    ),
    width: 6,
    height: 3,
    cursor: { x: 1, y: 1, visible: true, shape: 1 },
    hyperlinks: [],
  };
  const event = (withParts: boolean) => ({
    linkFrame: "session:1",
    seq: 1,
    width: frame.width,
    height: frame.height,
    full: true,
    mouseReporting: false,
    history: undefined,
    bytes: Buffer.from(frameToAnsi(frame), "utf8"),
    ...(withParts ? { parts: frameToAnsiParts(frame) } : {}),
    frame,
  });

  async function fanout() {
    // A single pinned device, so each attach may size the stream and the
    // small viewports are clipped rather than followed.
    const display = createDisplayOwnership();
    const device = { participantId: "web-a", deviceKey: "d" };
    display.claim("p1", device, true);
    const harness = offlineBridge({
      displayOwnership: display,
      socketIdentity: () => device,
    });
    const full = {} as ServerWebSocket<unknown>;
    const fullDelta = {} as ServerWebSocket<unknown>;
    const clipped = {} as ServerWebSocket<unknown>;
    const clippedDelta = {} as ServerWebSocket<unknown>;
    // The small viewers attach first, so their viewports stay 4x2 when the
    // large ones resize the shared stream to 6x3.
    for (const [ws, cols, rows, delta] of [
      [clipped, 4, 2, false],
      [clippedDelta, 4, 2, true],
      [full, 6, 3, false],
      [fullDelta, 6, 3, true],
    ] as const) {
      await harness.call(ws, "terminal.attach", {
        terminal_id: "t1",
        cols,
        rows,
        ...(delta ? { frame_delta: true } : {}),
      });
      // The mocked connect never looks the pane up.
      Object.defineProperty(harness.sessions[0], "currentPaneId", {
        value: "p1",
      });
    }
    harness.clear();
    return { harness, full, fullDelta, clipped, clippedDelta };
  }

  const repaint = (bytes: string, width: number, height: number) => ({
    terminal: {
      terminal_id: "t1",
      width,
      height,
      full: true,
      link_frame: "session:1",
      mouse_reporting: false,
      bytes: Buffer.from(bytes).toString("base64"),
    },
  });
  const rowsFrame = (
    parts: ReturnType<typeof frameToAnsiParts>,
    width: number,
    height: number,
  ) => ({
    terminal: {
      terminal_id: "t1",
      width,
      height,
      full: true,
      link_frame: "session:1",
      mouse_reporting: false,
      frame_seq: expect.any(Number),
      rows: parts.rows,
      tail: parts.tail,
    },
  });

  test.each([
    ["the session's shared rows", true],
    ["no rows from the session", false],
  ])(
    "every viewer receives the bytes a per-viewer encode would produce, given %s",
    async (_name, withParts) => {
      const { harness, full, fullDelta, clipped, clippedDelta } =
        await fanout();
      const small = { cols: 4, rows: 2 };
      try {
        harness.sessions[0].emit("terminal", event(withParts));
        // Full repaints are compared as text: the wire bytes themselves.
        expect(harness.frames(full)).toEqual([
          JSON.stringify(repaint(frameToAnsi(frame), 6, 3)),
        ]);
        expect(harness.frames(clipped)).toEqual([
          JSON.stringify(repaint(frameToAnsi(frame, small), 4, 2)),
        ]);
        // Row streams number their frames, so compare everything else.
        expect(
          harness.frames(fullDelta).map((line) => JSON.parse(line)),
        ).toEqual([rowsFrame(frameToAnsiParts(frame), 6, 3)]);
        expect(
          harness.frames(clippedDelta).map((line) => JSON.parse(line)),
        ).toEqual([rowsFrame(frameToAnsiParts(frame, small), 4, 2)]);
      } finally {
        harness.restore();
      }
    },
  );

  test("a frame is encoded once per distinct size, not once per viewer or form", async () => {
    const { harness } = await fanout();
    const withRows = event(true);
    const withoutRows = event(false);
    // Each size contains one wide glyph that needs measuring.
    const measured = spyOn(Bun, "stringWidth");
    try {
      harness.sessions[0].emit("terminal", withRows);
      // Four viewers, two output forms: only the clipped size is encoded
      // here; the full size reuses the session's rows. Before, this fanout
      // encoded 17 + 7 + 7 cells on top of the session's own 17.
      expect(measured).toHaveBeenCalledTimes(1);
      measured.mockClear();
      // A session that supplies no rows costs one more encode, still shared.
      harness.sessions[0].emit("terminal", withoutRows);
      expect(measured).toHaveBeenCalledTimes(2);
    } finally {
      measured.mockRestore();
      harness.restore();
    }
  });

  test("a viewer whose frame cannot be sent does not stop the others", async () => {
    const sent: ServerWebSocket<unknown>[] = [];
    const broken = {} as ServerWebSocket<unknown>;
    const healthy = {} as ServerWebSocket<unknown>;
    let failing = false;
    const harness = offlineBridge({
      safeSend: (ws) => {
        if (failing && ws === broken) throw new TypeError("bad viewport");
        sent.push(ws);
        return true;
      },
    });
    try {
      for (const ws of [broken, healthy])
        await harness.bridge.handleTerminalRpc(ws, "a", "terminal.attach", {
          terminal_id: "t1",
          cols: 6,
          rows: 3,
        });
      sent.length = 0;
      failing = true;
      expect(() =>
        harness.sessions[0].emit("terminal", event(true)),
      ).not.toThrow();
      expect(sent).toEqual([healthy]);
      expect(harness.bridge.statusTerminals()).toEqual([
        { terminal_id: "t1", viewers: 2 },
      ]);
    } finally {
      harness.restore();
    }
  });
});

describe("remembered terminal facts", () => {
  function tracked() {
    const lookups = new Map<string, number>();
    const display = createDisplayOwnership();
    // Pane lookups are remembered only while some pane has a display owner.
    display.claim(
      "elsewhere",
      { participantId: "web-other", deviceKey: "device:other" },
      true,
    );
    let panes: { paneId: string; terminalId: string }[] = [];
    const harness = offlineBridge({
      displayOwnership: display,
      lookupPaneId: async (terminalId) => {
        lookups.set(terminalId, (lookups.get(terminalId) ?? 0) + 1);
        return `pane-of-${terminalId}`;
      },
      listPaneTerminals: async () => panes,
    });
    const browser = {} as ServerWebSocket<unknown>;
    const visit = async (terminalId: string, detach = true) => {
      await harness.call(browser, "terminal.attach", {
        terminal_id: terminalId,
        cols: 80,
        rows: 24,
      });
      if (detach)
        await harness.call(browser, "terminal.detach", {
          terminal_id: terminalId,
        });
    };
    return {
      harness,
      lookups,
      visit,
      setPanes: (next: typeof panes) => {
        panes = next;
      },
    };
  }

  test("forgets the oldest unviewed terminals past the limit", async () => {
    const { harness, lookups, visit } = tracked();
    try {
      for (let i = 0; i <= TERMINAL_FACT_LIMIT; i++) await visit(`t${i}`);
      await visit(`t${TERMINAL_FACT_LIMIT}`);
      expect(lookups.get(`t${TERMINAL_FACT_LIMIT}`)).toBe(1);
      await visit("t0");
      expect(lookups.get("t0")).toBe(2);
    } finally {
      harness.restore();
    }
  });

  test("forgets a closed pane's terminal unless it is being viewed", async () => {
    const { harness, lookups, visit } = tracked();
    try {
      await visit("closed");
      await visit("viewed", false);
      harness.bridge.forgetPane("pane-of-closed");
      harness.bridge.forgetPane("pane-of-viewed");
      await visit("closed");
      await visit("viewed");
      expect(lookups.get("closed")).toBe(2);
      expect(lookups.get("viewed")).toBe(1);
    } finally {
      harness.restore();
    }
  });

  test("reconciling drops terminals Herdr no longer lists", async () => {
    const { harness, lookups, visit, setPanes } = tracked();
    try {
      await visit("kept");
      await visit("dropped");
      setPanes([{ paneId: "pane-of-kept", terminalId: "kept" }]);
      await harness.bridge.reconcileTerminals("test");
      await visit("kept");
      await visit("dropped");
      expect(lookups.get("kept")).toBe(1);
      expect(lookups.get("dropped")).toBe(2);
    } finally {
      harness.restore();
    }
  });
});

describe("warm background terminals", () => {
  /** A 6x3 frame event whose first row reads `top`. */
  const screen = (top: string) => {
    const frame: FrameData = {
      cells: Array.from({ length: 18 }, (_, i) =>
        cell(i < top.length ? top[i] : "."),
      ),
      width: 6,
      height: 3,
      cursor: { x: 0, y: 0, visible: true, shape: 1 },
      hyperlinks: [],
    };
    return {
      linkFrame: "session:1",
      seq: 1,
      width: 6,
      height: 3,
      full: true,
      mouseReporting: false,
      history: undefined,
      bytes: Buffer.from(frameToAnsi(frame), "utf8"),
      parts: frameToAnsiParts(frame),
      frame,
    };
  };
  const browser = {} as ServerWebSocket<unknown>;
  const other = {} as ServerWebSocket<unknown>;
  const attach = (
    harness: ReturnType<typeof offlineBridge>,
    ws: ServerWebSocket<unknown>,
    terminalId: string,
    params: Record<string, unknown> = {},
  ) =>
    harness.call(ws, "terminal.attach", {
      terminal_id: terminalId,
      cols: 6,
      rows: 3,
      ...params,
    });
  const detach = (
    harness: ReturnType<typeof offlineBridge>,
    ws: ServerWebSocket<unknown>,
    terminalId: string,
  ) => harness.call(ws, "terminal.detach", { terminal_id: terminalId });
  const visit = async (
    harness: ReturnType<typeof offlineBridge>,
    terminalId: string,
  ) => {
    await attach(harness, browser, terminalId);
    await detach(harness, browser, terminalId);
  };
  const ids = (harness: ReturnType<typeof offlineBridge>) =>
    harness.bridge
      .statusTerminals()
      .map((terminal) => terminal.terminal_id)
      .sort();

  test("strict attach and stream options reject invalid types before changing a viewport", async () => {
    const h = offlineBridge();
    try {
      for (const method of ["terminal.attach", "terminal.stream"]) {
        for (const [name, value] of Object.entries({
          binary: 1,
          delta_v2: "yes",
          adaptive: null,
          chunk_bytes: 65537,
        })) {
          await expect(
            h.call(browser, method, { terminal_id: "t1", [name]: value }),
          ).rejects.toThrow(name);
        }
        for (const chunk_bytes of [false, -1, 1.5, "512"])
          await expect(
            h.call(browser, method, { terminal_id: "t1", chunk_bytes }),
          ).rejects.toThrow("chunk_bytes");
      }
      await expect(
        attach(h, browser, "t1", { host_theme: { appearance: "light" } }),
      ).rejects.toThrow("theme");
      expect(h.connects).toHaveLength(0);
    } finally {
      h.restore();
    }
  });

  test("inline host theme, binary stream upgrades and socket/generation-scoped binary ACKs", async () => {
    const h = offlineBridge({ connectionId: "dev", connectionGeneration: 42 });
    const theme = spyOn(EndpointTerminalSession.prototype, "setHostTheme");
    try {
      await attach(h, browser, "t1", {
        encoding: "ansi",
        host_theme: {
          appearance: "dark",
          foreground: "#aaaaaa",
          background: "#112233",
        },
      });
      expect(theme).toHaveBeenCalledWith({
        appearance: "dark",
        foreground: { r: 170, g: 170, b: 170 },
        background: { r: 17, g: 34, b: 51 },
        palette: [],
      });
      const session = h.sessions[0];
      session.emit("terminal", screen("0"));
      await h.call(browser, "terminal.stream", {
        binary: true,
        delta_v2: true,
        chunk_bytes: 65536,
        adaptive: false,
      });
      const first = h.binary(browser)[0];
      expect(first).toMatchObject({
        connection_id: "dev",
        terminal_id: "t1",
        dict_reset: true,
        full: true,
      });
      const before = JSON.parse(h.frames(browser)[0]).terminal.frame_seq;
      expect(first.frame_seq!).toBeGreaterThan(before);
      await h.call(browser, "terminal.stream", { chunk_bytes: 1536 });
      expect(h.binary(browser)).toHaveLength(1);
      for (const s of ["1", "2", "3", "4"]) session.emit("terminal", screen(s));
      expect(h.binary(browser)).toHaveLength(4);
      const fields = {
        connection_id: "dev",
        connection_generation: 42,
        terminal_id: "t1",
        seq: first.frame_seq,
      };
      const ack = encodeBinaryAck(fields)!;
      expect(h.bridge.handleBinaryAck(other, ack)).toBe(false);
      expect(
        h.bridge.handleBinaryAck(
          browser,
          encodeBinaryAck({ ...fields, connection_generation: 99 })!,
        ),
      ).toBe(false);
      expect(
        h.bridge.handleBinaryAck(
          browser,
          encodeBinaryAck({ ...fields, connection_id: "other" })!,
        ),
      ).toBe(false);
      expect(h.binary(browser)).toHaveLength(4);
      expect(h.bridge.handleBinaryAck(browser, ack)).toBe(true);
      expect(h.binary(browser)).toHaveLength(5);
      expect(
        h.bridge.handleBinaryAck(
          browser,
          encodeBinaryAck({ ...fields, resync: true })!,
        ),
      ).toBe(true);
      expect(h.binary(browser).at(-1)).toMatchObject({
        full: true,
        dict_reset: true,
      });
      expect(h.frames(browser)).toHaveLength(1);
    } finally {
      theme.mockRestore();
      h.restore();
    }
  });

  test("warm ANSI and binary reconnect use the retained grid and exact resume_seq", async () => {
    for (const binary of [false, true]) {
      const h = offlineBridge();
      const socket = () =>
        ({
          data: { clientSession: "same", principal: { key: "owner" } },
        }) as ServerWebSocket<unknown>;
      const original = socket(),
        next = socket();
      const options = { encoding: "ansi", binary, delta_v2: binary };
      const latest = (ws: ServerWebSocket<unknown>) =>
        binary
          ? h.binary(ws).at(-1)!
          : JSON.parse(h.frames(ws).at(-1)!).terminal;
      try {
        await attach(h, original, "t1", options);
        h.sessions[0].emit("terminal", screen("first"));
        const seq = latest(original).frame_seq;
        h.bridge.acknowledgeFrame(original, "t1", { seq });
        h.bridge.cleanupWs(original);
        h.sessions[0].emit("terminal", screen("later"));
        await attach(h, next, "t1", { ...options, resume_seq: seq });
        expect(latest(next).base_seq).toBe(seq);
        if (binary) expect(latest(next).dict_reset).toBe(false);
      } finally {
        h.restore();
      }
    }
  });

  test("terminal keys, raw input and pane input prioritize the next echo on this socket", async () => {
    const h = offlineBridge();
    try {
      await attach(h, browser, "t1", {
        encoding: "ansi",
        adaptive: true,
        min_frame_interval_ms: 10000,
        preserve_size: false,
        display: "take",
      });
      const session = h.sessions[0];
      session.emit("terminal", screen("0"));
      session.emit("terminal", screen("skip"));
      expect(h.frames(browser)).toHaveLength(1);
      await h.call(browser, "terminal.key", { keys: [{ key: "Enter" }] });
      session.emit("terminal", screen("1"));
      await h.call(browser, "terminal.input", { data: btoa("x") });
      session.emit("terminal", screen("2"));
      h.bridge.notePaneInput(browser, "p1");
      session.emit("terminal", screen("3"));
      expect(h.frames(browser)).toHaveLength(4);
    } finally {
      h.restore();
    }
  });

  test("only a matching retained screen can resume a warm terminal", async () => {
    const h = offlineBridge();
    const socket = (clientSession: string, key = "owner") =>
      ({
        data: { clientSession, principal: { key } },
      }) as ServerWebSocket<unknown>;
    const original = socket("phone");
    try {
      await attach(h, original, "t1", { frame_delta: true });
      const [session] = h.sessions;
      session.emit("terminal", screen("before"));
      const seq = JSON.parse(h.frames(original)[0]!).terminal.frame_seq;
      h.bridge.acknowledgeFrame(original, "t1", { seq });
      session.emit("terminal", screen("after"));
      h.bridge.cleanupWs(original);
      for (const [viewer, resume, hit] of [
        [socket("phone"), seq, true],
        [socket("phone", "guest"), seq, false],
        [socket("other"), seq, false],
        [socket("phone"), -1, false],
      ] as const) {
        await attach(h, viewer, "t1", {
          frame_delta: true,
          resume_seq: resume,
          preserve_size: true,
        });
        const frame = JSON.parse(h.frames(viewer)[0]!).terminal;
        if (hit) {
          expect(frame.base_seq).toBe(seq);
          expect(frame.changed).toEqual([
            [0, frameToAnsiParts(screen("after").frame).rows[0]],
          ]);
          expect(frame.rows).toBeUndefined();
          h.bridge.acknowledgeFrame(viewer, "t1", { resync: true });
          expect(JSON.parse(h.frames(viewer)[1]!).terminal.rows).toHaveLength(
            3,
          );
        } else expect(frame.rows).toHaveLength(3);
      }
    } finally {
      h.restore();
    }
  });

  test("ANSI attach, stream upgrades and resync are private to one viewer", async () => {
    const harness = offlineBridge();
    const other = {} as ServerWebSocket<unknown>;
    const last = (ws: ServerWebSocket<unknown>) =>
      JSON.parse(harness.frames(ws).at(-1)!).terminal;
    try {
      await attach(harness, browser, "t1", { encoding: "ansi" });
      await attach(harness, other, "t1", { frame_delta: true });
      const [session] = harness.sessions;
      session.emit("terminal", screen("first"));
      const first = last(browser);
      expect(first.bytes).toBe(screen("first").bytes.toString("base64"));
      expect(first.base_seq).toBeUndefined();
      expect(last(other).rows).toEqual(
        frameToAnsiParts(screen("first").frame).rows,
      );
      session.emit("terminal", screen("next"));
      expect(last(browser).base_seq).toBe(first.frame_seq);
      expect(last(other).changed).toHaveLength(1);
      await harness.call(browser, "terminal.frame_ack", {
        terminal_id: "t1",
        resync: true,
      });
      expect(last(browser).base_seq).toBeUndefined();
      expect(last(browser).bytes).toBe(screen("next").bytes.toString("base64"));
      await harness.call(browser, "terminal.stream", {
        terminal_id: "t1",
        encoding: "rows",
      });
      expect(last(browser).rows).toBeArray();
      expect(last(browser).bytes).toBeUndefined();
      await detach(harness, browser, "t1");
      await attach(harness, browser, "t1");
      expect(last(browser).frame_seq).toBeUndefined();
      await harness.call(browser, "terminal.stream", { encoding: "ansi" });
      expect(last(browser).frame_seq).toBeNumber();
      expect(last(browser).bytes).toBe(screen("next").bytes.toString("base64"));
      await expect(
        harness.call(browser, "terminal.stream", { encoding: "other" }),
      ).rejects.toThrow("encoding");
      await expect(
        attach(harness, browser, "t1", { encoding: null }),
      ).rejects.toThrow("encoding");
    } finally {
      harness.restore();
    }
  });

  test("switching back serves the live screen without reconnecting or resizing", async () => {
    const harness = offlineBridge();
    try {
      await attach(harness, browser, "t1", { frame_delta: true });
      const [session] = harness.sessions;
      session.emit("terminal", screen("before"));
      await detach(harness, browser, "t1");
      expect(session.isClosed).toBe(false);
      expect(harness.bridge.statusTerminals()).toEqual([
        { terminal_id: "t1", viewers: 0 },
      ]);

      // Output while nobody watches is kept, not sent.
      harness.clear();
      session.emit("terminal", screen("after"));
      expect(harness.frames(browser)).toEqual([]);

      await attach(harness, browser, "t1", { frame_delta: true });
      expect(harness.connects).toHaveLength(1);
      expect(harness.resizes).toEqual([]);
      const frames = harness.frames(browser).map((line) => JSON.parse(line));
      expect(frames).toHaveLength(1);
      expect(frames[0].terminal).toMatchObject({
        terminal_id: "t1",
        rows: frameToAnsiParts(screen("after").frame).rows,
      });

      // A page without row updates gets the same screen as a repaint.
      harness.clear();
      await detach(harness, browser, "t1");
      await attach(harness, browser, "t1");
      expect(harness.connects).toHaveLength(1);
      expect(
        harness.frames(browser).map((line) => JSON.parse(line).terminal.bytes),
      ).toEqual([screen("after").bytes.toString("base64")]);
    } finally {
      harness.restore();
    }
  });

  test("an unviewed terminal holds no size: the next viewer sizes it", async () => {
    const harness = offlineBridge();
    try {
      await attach(harness, browser, "t1", { cols: 100, rows: 30 });
      await detach(harness, browser, "t1");
      await attach(harness, other, "t1", { cols: 80, rows: 24 });
      expect(harness.connects).toHaveLength(1);
      expect(harness.resizes).toEqual([[80, 24]]);
    } finally {
      harness.restore();
    }
  });

  test("an unviewed terminal closes after the idle time", async () => {
    const harness = offlineBridge({ warmBackgroundTtlMs: 20 });
    try {
      await visit(harness, "t1");
      const [session] = harness.sessions;
      expect(session.isClosed).toBe(false);
      await waitForCondition(
        () => session.isClosed,
        "timed out waiting for the warm terminal to close",
      );
      expect(harness.bridge.statusTerminals()).toEqual([]);
      await attach(harness, browser, "t1");
      expect(harness.connects).toHaveLength(2);
    } finally {
      harness.restore();
    }
  });

  test("viewing a warm terminal again stops its idle timer", async () => {
    const harness = offlineBridge({ warmBackgroundTtlMs: 20 });
    try {
      await visit(harness, "t1");
      await attach(harness, browser, "t1");
      await Bun.sleep(40);
      expect(harness.sessions[0].isClosed).toBe(false);
      expect(harness.bridge.statusTerminals()).toEqual([
        { terminal_id: "t1", viewers: 1 },
      ]);
    } finally {
      harness.restore();
    }
  });

  test("the least recently viewed terminals close past the limit", async () => {
    const harness = offlineBridge({ maxWarmBackgroundTerminals: 2 });
    try {
      await visit(harness, "t1");
      await visit(harness, "t2");
      await visit(harness, "t1");
      await visit(harness, "t3");
      expect(harness.connects).toHaveLength(3);
      expect(ids(harness)).toEqual(["t1", "t3"]);
      expect(harness.sessions.map((session) => session.isClosed)).toEqual([
        false,
        true,
        false,
      ]);
    } finally {
      harness.restore();
    }
  });

  test("an idle time of 0 closes a terminal with its last viewer", async () => {
    const harness = offlineBridge({ warmBackgroundTtlMs: 0 });
    try {
      await visit(harness, "t1");
      expect(harness.sessions[0].isClosed).toBe(true);
      expect(harness.bridge.statusTerminals()).toEqual([]);
    } finally {
      harness.restore();
    }
  });

  test("a closed pane, a terminal Herdr dropped, and dispose close warm terminals", async () => {
    let panes = [
      { paneId: "p1", terminalId: "t1" },
      { paneId: "p2", terminalId: "t2" },
      { paneId: "p3", terminalId: "t3" },
    ];
    const harness = offlineBridge({ listPaneTerminals: async () => panes });
    try {
      for (const id of ["t1", "t2", "t3"]) await visit(harness, id);
      const [t1, t2, t3] = harness.sessions;
      Object.defineProperty(t1, "currentPaneId", { value: "p1" });

      harness.bridge.forgetPane("p1");
      expect(t1.isClosed).toBe(true);
      expect(ids(harness)).toEqual(["t2", "t3"]);

      panes = panes.filter((pane) => pane.terminalId !== "t2");
      await harness.bridge.reconcileTerminals("test");
      expect(t2.isClosed).toBe(true);
      expect(ids(harness)).toEqual(["t3"]);

      harness.bridge.dispose();
      expect(t3.isClosed).toBe(true);
      expect(harness.bridge.statusTerminals()).toEqual([]);
    } finally {
      harness.restore();
    }
  });

  test("a warm terminal whose stream closes is forgotten without notifying anyone", async () => {
    const harness = offlineBridge();
    try {
      await attach(harness, browser, "t1");
      await detach(harness, browser, "t1");
      harness.clear();
      harness.sessions[0].emit("close");
      expect(harness.bridge.statusTerminals()).toEqual([]);
      await Bun.sleep(5);
      expect(harness.messages(browser)).toEqual([]);
      await attach(harness, browser, "t1");
      expect(harness.connects).toHaveLength(2);
    } finally {
      harness.restore();
    }
  });
});

describe("terminal input and frame acknowledgement", () => {
  async function attached(frameDelta = false) {
    const socketPath = await startEndpointServer();
    const browser = {} as ServerWebSocket<unknown>;
    const messages: string[] = [];
    const bridge = createTerminalBridge({
      clientSocketPath: socketPath,
      lookupPaneId: async () => "p1",
      safeSend: (_ws, payload) => {
        messages.push(payload);
        return true;
      },
      clientLabel: () => "test",
      markRpcError: () => undefined,
    });
    await bridge.handleTerminalRpc(browser, "attach", "terminal.attach", {
      terminal_id: "term_1",
      cols: 100,
      rows: 30,
      ...(frameDelta ? { frame_delta: true } : {}),
    });
    const frame = await waitForTerminalFrame(messages);
    const replies = () =>
      messages
        .map((message) => JSON.parse(message))
        .filter((message) => message.id !== undefined);
    return { bridge, browser, messages, frame, replies };
  }

  test("input to a ready terminal is written before the handler yields", async () => {
    const { bridge, browser, messages, replies } = await attached();
    try {
      messages.length = 0;
      const first = bridge.handleTerminalRpc(browser, "a", "terminal.input", {
        terminal_id: "term_1",
        data: btoa("a"),
      });
      // No await yet: the reply follows the write, so both already happened.
      expect(replies()).toEqual([{ id: "a", result: { ok: true } }]);
      const second = bridge.handleTerminalRpc(browser, "b", "terminal.key", {
        terminal_id: "term_1",
        keys: [{ key: "Enter", mods: 0 }],
      });
      expect(replies().map((reply) => reply.id)).toEqual(["a", "b"]);
      await Promise.all([first, second]);
    } finally {
      bridge.dispose();
    }
  });

  test("a frame is acknowledged one-way, and by request for older pages", async () => {
    const { bridge, browser, messages, frame, replies } = await attached(true);
    try {
      expect(frame.frame_seq).toEqual(expect.any(Number));
      messages.length = 0;
      expect(
        bridge.acknowledgeFrame(browser, "term_1", { seq: frame.frame_seq }),
      ).toBe(true);
      // Nothing is sent back for the one-way form.
      expect(replies()).toEqual([]);
      // A socket without that stream is ignored, also silently.
      expect(
        bridge.acknowledgeFrame({} as ServerWebSocket<unknown>, "term_1", {
          seq: frame.frame_seq,
        }),
      ).toBe(false);
      expect(bridge.acknowledgeFrame(browser, null, { seq: 1 })).toBe(false);
      expect(replies()).toEqual([]);

      await bridge.handleTerminalRpc(browser, "ack", "terminal.frame_ack", {
        terminal_id: "term_1",
        seq: frame.frame_seq,
      });
      expect(replies()).toEqual([{ id: "ack", result: { ok: true } }]);

      // A resync request restarts the stream from a full frame.
      messages.length = 0;
      expect(bridge.acknowledgeFrame(browser, "term_1", { resync: true })).toBe(
        true,
      );
      expect((await waitForTerminalFrame(messages)).full).toBe(true);
    } finally {
      bridge.dispose();
    }
  });
});

describe("pane removal", () => {
  const live = [{ paneId: "p1", terminalId: "t1" }];
  async function fixture() {
    const display = createDisplayOwnership();
    const forget = spyOn(display, "forgetPane");
    const list = mock(async () => live);
    const h = offlineBridge({
      listPaneTerminals: list,
      displayOwnership: display,
      socketIdentity: () => ({
        participantId: "web-test",
        deviceKey: "device:test",
      }),
    });
    const ws = {} as ServerWebSocket<unknown>;
    const attach = () =>
      h.call(ws, "terminal.attach", { terminal_id: "t1", display: "take" });
    await attach();
    const session = h.sessions[0];
    Object.defineProperty(session, "currentPaneId", { value: "p1" });
    const focus = spyOn(session, "focus");
    const closed = () =>
      h
        .messages(ws)
        .map((line) => JSON.parse(line).terminal_closed)
        .filter(Boolean);
    jest.useFakeTimers();
    return {
      ...h,
      attach,
      session,
      closed,
      list,
      forget,
      focus,
      dispose() {
        jest.useRealTimers();
        h.restore();
      },
    };
  }

  async function advance(ms: number) {
    jest.advanceTimersByTime(ms);
    await new Promise<void>((resolve) => process.nextTick(resolve));
  }

  test("a re-homed shell is disconnected and stale attaches learn the retired fate", async () => {
    const f = await fixture();
    try {
      f.list.mockResolvedValue([]);
      f.bridge.paneRemoved("p1", "pane.exited");
      f.session.emit("pane_missing", "p1");
      expect(f.forget).toHaveBeenCalledWith("p1");
      await advance(0);
      expect(f.list).toHaveBeenCalledTimes(1);
      expect(f.session.isClosed).toBe(true);
      await advance(50);
      expect(f.list).toHaveBeenCalledTimes(1);
      const gone = {
        terminal_id: "t1",
        reason: "terminal_gone",
        pane_id: "p1",
      };
      expect(f.closed()).toEqual([gone]);
      await expect(f.attach()).rejects.toThrow("no longer in Herdr");
      expect(f.closed()).toEqual([gone, gone]);
      expect(f.sessions).toHaveLength(1);
    } finally {
      f.dispose();
    }
  });

  test("unreachable Herdr leaves viewers and the stream alone", async () => {
    const f = await fixture();
    try {
      f.list.mockRejectedValue(new Error("offline"));
      f.bridge.paneRemoved("p1", "pane.closed");
      await advance(50);
      expect(f.closed()).toEqual([]);
      expect(f.session.isClosed).toBe(false);
    } finally {
      f.dispose();
    }
  });

  test("only one delayed check follows an exit still listed live", async () => {
    const f = await fixture();
    try {
      f.bridge.paneRemoved("p1", "pane.exited");
      await advance(0);
      await advance(249);
      expect(f.list).toHaveBeenCalledTimes(1);
      await advance(1);
      await advance(1000);
      expect(f.list).toHaveBeenCalledTimes(2);
      expect(f.closed()).toEqual([]);
      expect(f.session.isClosed).toBe(false);
    } finally {
      f.dispose();
    }
  });

  test("later hints share one trailing read after a fast leading read", async () => {
    const f = await fixture();
    try {
      f.bridge.paneRemoved(undefined, "tab.closed");
      await advance(0);
      expect(f.list).toHaveBeenCalledTimes(1);
      f.bridge.paneRemoved("p2", "pane.closed");
      await advance(49);
      f.bridge.paneRemoved("p3", "pane.closed");
      expect(f.list).toHaveBeenCalledTimes(1);
      await advance(1);
      await advance(1000);
      expect(f.list).toHaveBeenCalledTimes(2);
    } finally {
      f.dispose();
    }
  });

  test("an exit during a read waits for a fresh trailing snapshot", async () => {
    const f = await fixture();
    try {
      const first = Promise.withResolvers<typeof live>();
      f.list
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue([{ paneId: "p1", terminalId: "t2" }]);
      f.bridge.paneRemoved(undefined, "tab.closed");
      await advance(0);
      f.bridge.paneRemoved("p1", "pane.exited");
      f.bridge.paneRemoved("p2", "pane.closed");
      await advance(50);
      expect(f.list).toHaveBeenCalledTimes(1);
      first.resolve(live);
      await new Promise<void>((resolve) => process.nextTick(resolve));
      expect(f.list).toHaveBeenCalledTimes(2);
      expect(f.closed()).toEqual([
        {
          terminal_id: "t1",
          reason: "terminal_replaced",
          pane_id: "p1",
          replacement_terminal_id: "t2",
        },
      ]);
      expect(f.session.isClosed).toBe(true);
    } finally {
      f.dispose();
    }
  });

  test("a zoom-hidden sibling stays open without focus, a later disappearance is checked", async () => {
    const f = await fixture();
    try {
      f.session.emit("pane_missing", "p1");
      await advance(50);
      expect(f.list).toHaveBeenCalledTimes(1);
      expect(f.focus).not.toHaveBeenCalled();
      expect(f.closed()).toEqual([]);
      expect(f.session.isClosed).toBe(false);
      f.list.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
      f.session.emit("pane_missing", "p1");
      await advance(50);
      await advance(250);
      expect(f.closed()[0]).toEqual({
        terminal_id: "t1",
        reason: "terminal_gone",
        pane_id: "p1",
      });
      expect(f.session.isClosed).toBe(true);
    } finally {
      f.dispose();
    }
  });
});

test.each(["exit", "take"])(
  "a pinned sibling outranks a newer automatic take until %s",
  async (change) => {
    const phone = {} as ServerWebSocket<unknown>;
    const desktop = {} as ServerWebSocket<unknown>;
    const order: string[] = [];
    const display = createDisplayOwnership();
    display.subscribe((id) => {
      if (id === "b" && !display.owner(id)) order.push("unpin");
    });
    const h = offlineBridge({
      displayOwnership: display,
      socketIdentity: (ws) => ({
        participantId: ws === phone ? "phone" : "desktop",
        deviceKey: ws === phone ? "mobile" : "desktop",
      }),
      lookupPaneId: async (id) => id,
      listPaneTerminals: async () => {
        order.push("list");
        return [{ terminalId: "a", paneId: "a" }];
      },
    });
    const focus: string[] = [];
    const attach = async (ws: typeof phone, id: string) => {
      await h.call(ws, "terminal.attach", {
        terminal_id: id,
        display: "take",
        cols: 39,
        rows: 62,
      });
      const thin = h.sessions.at(-1)!;
      Object.defineProperties(thin, {
        currentPaneId: { value: id },
        hasSiblings: { value: true },
        clientSurface: { value: { cols: 84, rows: 64 } },
      });
      spyOn(thin, "showsPane").mockReturnValue(true);
      spyOn(thin, "mirrorSurface").mockImplementation(() => {});
      spyOn(thin, "focus").mockImplementation(async (valid) => {
        if (valid()) focus.push(id);
      });
      return thin;
    };
    try {
      const b = await attach(phone, "b");
      await h.call(phone, "terminal.display", { pane_id: "b", action: "pin" });
      const a = await attach(desktop, "a");
      await h.call(desktop, "terminal.display", {
        pane_id: "a",
        action: "take",
        automatic: true,
      });
      await h.call(desktop, "terminal.resize", {
        terminal_id: "a",
        cols: 60,
        rows: 40,
      });
      await h.call(desktop, "terminal.focus", { terminal_id: "a" });
      expect(display.priority("a")).toBeGreaterThan(display.priority("b"));
      expect(display.pinned("b")).toBe(true);
      expect(focus.at(-1)).toBe("b");
      expect(h.resizes).toHaveLength(0);
      if (change === "take") {
        await h.call(desktop, "terminal.attach", {
          terminal_id: "b",
          preserve_size: true,
        });
        await h.call(desktop, "terminal.display", {
          pane_id: "b",
          action: "take",
        });
        expect(display.owner("b")?.participant_id).toBe("desktop");
        expect(display.pinned("b")).toBe(false);
        await h.call(desktop, "terminal.focus", { terminal_id: "b" });
        expect(focus.at(-1)).toBe("b");
        expect(h.resizes).toHaveLength(0);
      } else {
        jest.useFakeTimers();
        h.bridge.paneRemoved("b", "pane.exited");
        expect(order).toEqual(["unpin"]);
        expect(h.resizes).toHaveLength(0);
        jest.advanceTimersByTime(50);
        await new Promise<void>((resolve) => process.nextTick(resolve));
        expect(order).toEqual(["unpin", "list"]);
        expect(b.isClosed).toBe(true);
        expect(a.isClosed).toBe(false);
        expect(h.resizes).toEqual([[60, 40]]);
        await h.call(desktop, "terminal.focus", { terminal_id: "a" });
        expect(focus.at(-1)).toBe("a");
        expect(h.resizes).toHaveLength(1);
      }
    } finally {
      jest.useRealTimers();
      h.restore();
    }
  },
);
