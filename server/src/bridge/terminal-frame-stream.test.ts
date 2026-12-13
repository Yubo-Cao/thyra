import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  TerminalGraphicsStore,
  type TerminalGraphics,
} from "../../../shared/terminalGraphics";
import {
  FRAME_STREAM_ACK_TIMEOUT_MS,
  FRAME_STREAM_MAX_INFLIGHT,
  FRAME_STREAM_MAX_MIN_INTERVAL_MS,
  TerminalFrameStream,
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
