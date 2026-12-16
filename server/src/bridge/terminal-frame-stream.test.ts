import { afterEach, describe, expect, jest, test } from "bun:test";
import type { FrameData } from "./frame-codec";
import { decodeBinaryFrame } from "./terminal-binary";
import { frameToAnsiParts } from "./frame-to-ansi";
import {
  TerminalGraphicsStore,
  type TerminalGraphics,
} from "../../../shared/terminalGraphics";
import {
  FRAME_STREAM_ACK_TIMEOUT_MS,
  FRAME_STREAM_MAX_INFLIGHT,
  FRAME_STREAM_MAX_MIN_INTERVAL_MS,
  TerminalFrameStream,
  adaptiveLimits,
  frameIntervalFromParams,
} from "./terminal-frame-stream";

const meta = { width: 4, height: 3, full: true, mouse_reporting: false };
const parts = (rows: string[], tail = "\x1b[?7h\x1b[?25l") => ({ rows, tail });

function stream() {
  const sent: Record<string, unknown>[] = [];
  const frames = new TerminalFrameStream((terminal) => {
    sent.push(terminal);
    return JSON.stringify(terminal).length;
  });
  return { frames, sent };
}

afterEach(() => {
  jest.useRealTimers();
});

describe("TerminalFrameStream", () => {
  test("ANSI retains complete screens for reconnect, and confirms an unchanged one", () => {
    const { frames, sent } = stream();
    frames.configure({ encoding: "ansi" });
    const content = parts(["abc", "def", "ghi"]);
    frames.offer(content, meta);
    const seq = sent[0].frame_seq as number;
    frames.ack(seq);
    const base = frames.bases().find((b) => b.seq === seq)!;
    expect(base.parts).toEqual(content);
    frames.discardViewport();
    frames.resume(base);
    frames.offer(content, meta);
    expect(sent[1]).toMatchObject({ base_seq: seq, bytes: "" });
    frames.dispose();
  });

  test("adaptive pacing respects the user's floor, shrinks inflight and extends ack timeout", () => {
    expect(adaptiveLimits(0, 5)).toEqual({
      maxInflight: 4,
      maxInflightBytes: 16384,
      minIntervalMs: 5,
      ackTimeoutMs: 10000,
    });
    expect(adaptiveLimits(180, 5)).toMatchObject({
      maxInflight: 2,
      maxInflightBytes: 8192,
      minIntervalMs: 50,
    });
    expect(adaptiveLimits(320, 5)).toMatchObject({
      maxInflight: 1,
      maxInflightBytes: 4096,
      minIntervalMs: 100,
    });
    expect(adaptiveLimits(900, 5)).toMatchObject({
      maxInflight: 1,
      maxInflightBytes: 2048,
      minIntervalMs: 160,
    });
    expect(adaptiveLimits(7000, 300)).toMatchObject({
      minIntervalMs: 300,
      ackTimeoutMs: 30000,
    });
    jest.useFakeTimers();
    const { frames, sent } = stream();
    try {
      frames.configure({ adaptive: true });
      frames.offer(parts(["a", "b", "c"]), meta);
      jest.advanceTimersByTime(2500);
      frames.ack(sent[0].frame_seq as number);
      frames.offer(parts(["d", "b", "c"]), meta);
      frames.offer(parts(["e", "b", "c"]), meta);
      jest.advanceTimersByTime(14999);
      expect(sent).toHaveLength(2);
      jest.advanceTimersByTime(1);
      expect(sent[2]).toMatchObject({ changed: [[0, "e"]] });
    } finally {
      frames.dispose();
    }
  });

  test("input boost skips one coalescing wait, expires, and never bypasses the inflight limit", () => {
    jest.useFakeTimers();
    const { frames, sent } = stream();
    const update = (s: string) => frames.offer(parts([s, "b", "c"]), meta);
    const ack = () => frames.ack(sent.at(-1)!.frame_seq as number);
    try {
      frames.configure({ adaptive: true, minIntervalMs: 1000 });
      update("0");
      jest.advanceTimersByTime(600);
      ack();
      frames.noteInput();
      update("1");
      expect(sent.length).toBe(2);
      frames.noteInput();
      update("2");
      expect(sent.length).toBe(2);
      ack();
      expect(sent.length).toBe(3);
      ack();
      update("3");
      expect(sent.length).toBe(3);
      jest.advanceTimersByTime(1000);
      expect(sent.length).toBe(4);
      ack();
      frames.noteInput();
      jest.advanceTimersByTime(950);
      update("4");
      expect(sent.length).toBe(4);
      jest.advanceTimersByTime(50);
      expect(sent.length).toBe(5);
    } finally {
      frames.dispose();
    }
  });

  test("spinner coalescing is bounded, cursor movement and input preempt it", () => {
    jest.useFakeTimers();
    const { frames, sent } = stream();
    function offer(symbol: string, x = 1) {
      const frame: FrameData = {
        width: 4,
        height: 3,
        cursor: { x, y: 2, shape: 1, visible: true },
        hyperlinks: [],
        cells: Array.from({ length: 12 }, (_, i) => ({
          symbol: i ? " " : symbol,
          fg: 0,
          bg: 0,
          skip: false,
          modifier: 0,
          hyperlink: null,
        })),
      };
      frames.offer(frameToAnsiParts(frame), meta, frame);
    }
    const ack = () => frames.ack(sent.at(-1)!.frame_seq as number);
    try {
      frames.configure({ adaptive: true, deltaV2: true });
      offer("⠋");
      jest.advanceTimersByTime(600);
      ack();
      offer("⠙");
      jest.advanceTimersByTime(200);
      offer("⠹");
      jest.advanceTimersByTime(159);
      expect(sent).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(sent).toHaveLength(2);
      expect(
        Buffer.from(sent[1].bytes as string, "base64").toString(),
      ).toContain("⠹");
      jest.advanceTimersByTime(500);
      ack();
      offer("⠸");
      expect(sent).toHaveLength(2);
      offer("⠸", 2);
      expect(sent).toHaveLength(3);
      ack();
      frames.noteInput();
      offer("x", 2);
      expect(sent).toHaveLength(4);
    } finally {
      frames.dispose();
    }
  });

  test("resume confirms an unchanged screen and repaints after a resize", () => {
    const base = { seq: 123, width: 4, parts: parts(["a", "b", "c"]) };
    const { frames, sent } = stream();
    frames.resume(base);
    frames.offer(base.parts, meta);
    expect(sent[0]).toMatchObject({ base_seq: 123, changed: [] });
    frames.discardViewport();
    frames.resume(base);
    frames.offer(base.parts, { ...meta, width: 5 });
    expect(sent[1]).toMatchObject({ rows: base.parts.rows, width: 5 });
    frames.dispose();
  });

  test("sequenced ANSI sends exact full, changed, cursor-only and metadata-only VT bytes", () => {
    const { frames, sent } = stream();
    const bytes = () =>
      Buffer.from(sent.at(-1)!.bytes as string, "base64").toString("utf8");
    const tail = "\x1b[?7h";
    try {
      frames.configure({ encoding: "ansi" });
      frames.offer(parts(["one", "二"], tail), meta);
      expect(bytes()).toBe("\x1b[0m\x1b[H\x1b[2J\x1b[?7lone\x1b[2;1H二" + tail);
      frames.offer(parts(["one", ""], tail), meta);
      expect(bytes()).toBe("\x1b[0m\x1b[?7l\x1b[2;1H\x1b[0m\x1b[2K" + tail);
      expect(frames.bases()).toEqual([]);
      expect(sent[1].base_seq).toBe(sent[0].frame_seq);
      frames.offer(parts(["one", ""], tail + "!"), meta);
      expect(bytes()).toBe("\x1b[0m\x1b[?7l" + tail + "!");
      frames.offer(parts(["one", ""], tail + "!"), { ...meta, follow: true });
      expect(bytes()).toBe("");
      frames.offer(parts(["pending", ""], tail), meta);
      expect(sent).toHaveLength(4);
      frames.ack(sent[3].frame_seq as number);
      expect(sent[4].base_seq).toBe(sent[3].frame_seq);
      frames.configure({ paused: true });
      frames.offer(parts(["resized"], tail), { ...meta, width: 1 });
      expect(sent).toHaveLength(5);
      frames.configure({ paused: false });
      expect(sent[5].base_seq).toBeUndefined();
      expect(bytes()).toBe("\x1b[0m\x1b[H\x1b[2J\x1b[?7lresized" + tail);
    } finally {
      frames.dispose();
    }
  });

  test("sends image bytes once, rehydrates before coalescing, and includes them on resync", () => {
    const { frames, sent } = stream();
    const store = new TerminalGraphicsStore();
    const graphics: TerminalGraphics = {
      assets: [{ id: "red", width: 1, height: 1, format: 1, data: "/wAA/w==" }],
      placements: [
        {
          asset: "red",
          id: 1,
          x: 0,
          y: 0,
          cols: 1,
          rows: 1,
          sourceX: 0,
          sourceY: 0,
          sourceWidth: 1,
          sourceHeight: 1,
          offsetX: 0,
          offsetY: 0,
          z: 0,
        },
      ],
    };
    frames.offer(parts(["a", "b", "c"]), { ...meta, graphics });
    store.update(sent[0].graphics as TerminalGraphics);
    frames.ack(sent[0].frame_seq as number);
    frames.offer(parts(["A", "b", "c"]), { ...meta, graphics });
    expect((sent[1].graphics as TerminalGraphics).assets).toHaveLength(0);
    expect(store.update(sent[1].graphics as TerminalGraphics)?.assets).toEqual(
      graphics.assets,
    );
    frames.resync();
    expect((sent[2].graphics as TerminalGraphics).assets).toEqual(
      graphics.assets,
    );
    expect(store.update({ assets: [], placements: [] })?.assets).toHaveLength(
      0,
    );
    frames.dispose();
  });
  test("sends the first frame in full and later frames as changed rows", () => {
    const { frames, sent } = stream();
    frames.offer(parts(["a", "b", "c"]), meta);
    expect(sent[0]).toMatchObject({ rows: ["a", "b", "c"], width: 4 });
    frames.ack(sent[0].frame_seq as number);
    frames.offer(parts(["a", "B", "c"]), meta);
    expect(sent[1]).toMatchObject({
      base_seq: sent[0].frame_seq,
      changed: [[1, "B"]],
    });
    expect(sent[1]).not.toHaveProperty("rows");
    expect(sent[1]).not.toHaveProperty("tail");
  });

  test("skips frames identical to the last one sent", () => {
    const { frames, sent } = stream();
    frames.offer(parts(["a", "b", "c"]), meta);
    frames.ack(sent[0].frame_seq as number);
    frames.offer(parts(["a", "b", "c"]), meta);
    expect(sent).toHaveLength(1);
    frames.offer(parts(["a", "b", "c"]), { ...meta, link_frame: "next" });
    expect(sent[1]).toMatchObject({ changed: [], link_frame: "next" });
  });

  test("holds only the newest frame while the window is full", () => {
    const { frames, sent } = stream();
    for (let i = 0; i < FRAME_STREAM_MAX_INFLIGHT + 3; i++)
      frames.offer(parts([`${i}`, "b", "c"]), meta);
    expect(sent).toHaveLength(FRAME_STREAM_MAX_INFLIGHT);
    frames.ack(sent[FRAME_STREAM_MAX_INFLIGHT - 1].frame_seq as number);
    expect(sent).toHaveLength(FRAME_STREAM_MAX_INFLIGHT + 1);
    expect(sent.at(-1)).toMatchObject({
      base_seq: sent[FRAME_STREAM_MAX_INFLIGHT - 1].frame_seq,
      changed: [[0, `${FRAME_STREAM_MAX_INFLIGHT + 2}`]],
    });
  });

  test("resends in full after a reset, a resync, or a resize", () => {
    const { frames, sent } = stream();
    frames.offer(parts(["a", "b", "c"]), meta);
    frames.ack(sent[0].frame_seq as number);
    frames.resync();
    expect(sent[1]).toMatchObject({ rows: ["a", "b", "c"] });
    frames.ack(sent[1].frame_seq as number);
    frames.reset();
    frames.offer(parts(["a", "b", "c"]), meta);
    expect(sent[2]).toHaveProperty("rows");
    frames.ack(sent[2].frame_seq as number);
    frames.offer(parts(["a", "b"]), { ...meta, height: 2 });
    expect(sent[3]).toMatchObject({ rows: ["a", "b"] });
  });

  test("a reattached viewer receives its first frame with the old ack window full", () => {
    const { frames, sent } = stream();
    for (let i = 0; i < FRAME_STREAM_MAX_INFLIGHT; i++)
      frames.offer(parts([String(i), "b", "c"]), meta);
    frames.reset();
    frames.offer(parts(["current", "b", "c"]), meta);
    expect(sent.at(-1)).toMatchObject({ rows: ["current", "b", "c"] });
    frames.dispose();
  });

  test("a quiet lost delta gets one independent repaint until acknowledgements resume", () => {
    jest.useFakeTimers();
    const sent: ReturnType<typeof decodeBinaryFrame>[] = [];
    const frames = new TerminalFrameStream(() => null, {
      connectionId: "local",
      terminalId: "t1",
      sendBinary(bytes) {
        sent.push(decodeBinaryFrame(bytes));
      },
    });
    frames.configure({ binary: true });
    frames.offer(parts(["a", "b", "c"]), meta);
    frames.ack(sent[0].frame_seq!);
    frames.offer(parts(["x", "b", "c"]), meta);
    expect(sent[1].base_seq).toBe(sent[0].frame_seq);
    jest.advanceTimersByTime(3 * FRAME_STREAM_ACK_TIMEOUT_MS);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({ full: true, dict_reset: true });
    expect(sent[2].base_seq).toBeUndefined();
    frames.offer(parts(["y", "b", "c"]), meta);
    frames.ack(sent.at(-1)!.frame_seq!);
    frames.offer(parts(["z", "b", "c"]), meta);
    frames.configure({ paused: true });
    jest.advanceTimersByTime(FRAME_STREAM_ACK_TIMEOUT_MS);
    expect(sent).toHaveLength(5);
    frames.configure({ paused: false });
    expect(sent).toHaveLength(6);
    expect(sent[5].full).toBe(true);
    frames.dispose();
  });

  test("releases the window when acknowledgements stop", () => {
    jest.useFakeTimers();
    const { frames, sent } = stream();
    for (let i = 0; i <= FRAME_STREAM_MAX_INFLIGHT; i++)
      frames.offer(parts([`${i}`, "b", "c"]), meta);
    expect(sent).toHaveLength(FRAME_STREAM_MAX_INFLIGHT);
    jest.advanceTimersByTime(FRAME_STREAM_ACK_TIMEOUT_MS);
    expect(sent).toHaveLength(FRAME_STREAM_MAX_INFLIGHT + 1);
    frames.dispose();
  });

  test("sends at most one frame per minimum interval, the newest", () => {
    jest.useFakeTimers();
    try {
      const { frames, sent } = stream();
      frames.configure({ minIntervalMs: 1000 });
      frames.offer(parts(["0", "b", "c"]), meta);
      expect(sent).toHaveLength(1);
      for (let i = 1; i <= 5; i++) {
        frames.ack(sent.at(-1)!.frame_seq as number);
        jest.advanceTimersByTime(100);
        frames.offer(parts([`${i}`, "b", "c"]), meta);
      }
      expect(sent).toHaveLength(1);
      jest.advanceTimersByTime(500);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ changed: [[0, "5"]] });
      // Over ten seconds of output at 20 frames per second: ten frames.
      for (let i = 0; i < 200; i++) {
        frames.ack(sent.at(-1)!.frame_seq as number);
        jest.advanceTimersByTime(50);
        frames.offer(parts([`n${i}`, "b", "c"]), meta);
      }
      expect(sent.length).toBeGreaterThanOrEqual(11);
      expect(sent.length).toBeLessThanOrEqual(12);
      frames.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  test("discarding a resized viewport also drops a throttled frame", () => {
    jest.useFakeTimers();
    const { frames, sent } = stream();
    try {
      frames.configure({ minIntervalMs: 1000 });
      frames.offer(parts(["a", "b", "c"]), meta);
      frames.offer(parts(["x", "b", "c"]), meta);
      frames.discardViewport();
      jest.advanceTimersByTime(1000);
      frames.resync();
      expect(sent).toHaveLength(1);
      frames.offer(parts(["X", "Y"]), { ...meta, height: 2 });
      expect(sent[1]).toMatchObject({ rows: ["X", "Y"] });
    } finally {
      frames.dispose();
      jest.useRealTimers();
    }
  });

  test("never holds back a full repaint", () => {
    jest.useFakeTimers();
    try {
      const { frames, sent } = stream();
      frames.configure({ minIntervalMs: 5000 });
      frames.offer(parts(["a", "b", "c"]), meta);
      frames.ack(sent[0].frame_seq as number);
      frames.resync();
      expect(sent).toHaveLength(2);
      expect(sent[1]).toHaveProperty("rows");
      frames.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  test("pauses a viewer and resumes with only the rows that changed", () => {
    const { frames, sent } = stream();
    frames.offer(parts(["a", "b", "c"]), meta);
    frames.ack(sent[0].frame_seq as number);
    frames.configure({ paused: true });
    frames.offer(parts(["x", "b", "c"]), meta);
    frames.offer(parts(["y", "b", "c"]), meta);
    expect(sent).toHaveLength(1);
    frames.configure({ paused: false });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      base_seq: sent[0].frame_seq,
      changed: [[0, "y"]],
    });
    expect(sent[1]).not.toHaveProperty("rows");
    expect(frames.settings).toEqual({ minIntervalMs: 0, paused: false });
  });

  test("resumes without a frame when nothing changed while paused", () => {
    const { frames, sent } = stream();
    frames.offer(parts(["a", "b", "c"]), meta);
    frames.ack(sent[0].frame_seq as number);
    frames.configure({ paused: true });
    frames.offer(parts(["x", "b", "c"]), meta);
    frames.offer(parts(["a", "b", "c"]), meta);
    frames.configure({ paused: false });
    expect(sent).toHaveLength(1);
    frames.offer(parts(["a", "B", "c"]), meta);
    expect(sent[1]).toMatchObject({
      base_seq: sent[0].frame_seq,
      changed: [[1, "B"]],
    });
  });

  test("resumes in full when asked to resync or when the screen was reset", () => {
    const { frames, sent } = stream();
    frames.offer(parts(["a", "b", "c"]), meta);
    frames.ack(sent[0].frame_seq as number);
    frames.configure({ paused: true });
    frames.offer(parts(["x", "b", "c"]), meta);
    frames.configure({ paused: false, resync: true });
    expect(sent[1]).toMatchObject({ rows: ["x", "b", "c"] });
    frames.ack(sent[1].frame_seq as number);

    // A resize while paused resets the viewer's base.
    frames.configure({ paused: true });
    frames.reset();
    frames.offer(parts(["x", "b", "c"]), meta);
    frames.configure({ paused: false });
    expect(sent[2]).toMatchObject({ rows: ["x", "b", "c"] });
    frames.ack(sent[2].frame_seq as number);

    // So does a size change while paused, by itself.
    frames.configure({ paused: true });
    frames.offer(parts(["x", "b"]), { ...meta, height: 2 });
    frames.configure({ paused: false });
    expect(sent[3]).toMatchObject({ rows: ["x", "b"] });
    frames.dispose();
  });

  test("validates requested intervals", () => {
    expect(frameIntervalFromParams(0)).toBe(0);
    expect(frameIntervalFromParams(750)).toBe(750);
    expect(frameIntervalFromParams(FRAME_STREAM_MAX_MIN_INTERVAL_MS + 1)).toBe(
      null,
    );
    expect(frameIntervalFromParams(-1)).toBe(null);
    expect(frameIntervalFromParams(1.5)).toBe(null);
    expect(frameIntervalFromParams("100")).toBe(null);
  });
});

test("at 600ms RTT only verified inline edits may pipeline within the hard window", () => {
  jest.useFakeTimers();
  const { frames, sent } = stream();
  function update(text: string) {
    const frame: FrameData = {
      width: 40,
      height: 1,
      hyperlinks: [],
      cells: Array.from(text.padEnd(40), (symbol) => ({
        symbol,
        fg: 0,
        bg: 0,
        modifier: 0,
        skip: false,
        hyperlink: null,
      })),
      cursor: { x: text.length, y: 0, visible: true, shape: 1 },
    };
    frames.noteInput();
    frames.offer(
      frameToAnsiParts(frame),
      {
        width: 40,
        height: 1,
        full: true,
        graphics: { assets: [], placements: [] },
      },
      frame,
    );
  }
  try {
    frames.configure({ deltaV2: true, adaptive: true });
    update("$ ");
    jest.advanceTimersByTime(600);
    frames.ack(sent[0].frame_seq as number);
    update("$ a");
    update("$ ab");
    update("$ abc");
    update("$ abcd");
    update("$ abcde");
    expect(sent).toHaveLength(1 + FRAME_STREAM_MAX_INFLIGHT);
    expect(Buffer.from(sent[2].bytes as string, "base64").toString()).toBe("b");
    frames.ack(sent[1].frame_seq as number);
    expect(sent).toHaveLength(6);
    frames.ack(sent[2].frame_seq as number);
    update("different content");
    expect(sent).toHaveLength(6);
    frames.ack(sent[5].frame_seq as number);
    expect(sent).toHaveLength(7);
  } finally {
    frames.dispose();
  }
});
