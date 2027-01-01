import { describe, expect, jest, test } from "bun:test";
import { terminalReplyWindow } from "./terminalResync";
import {
  TERMINAL_FRAME_HEAD,
  terminalFrameRowUpdate,
  terminalFrameText,
} from "../../shared/terminalFrame";
import {
  TERMINAL_RESYNC_RETRY_MS,
  TerminalFrameDecoder,
  TerminalResyncRetry,
} from "./terminalFrameDecoder";

const tail = "\x1b[?7h\x1b[0m\x1b[1;2H\x1b[2 q\x1b[?25h";

describe("terminal frame text", () => {
  test("joins rows into the bridge's full repaint", () => {
    expect(terminalFrameText({ rows: ["ab", "", "cd"], tail })).toBe(
      `${TERMINAL_FRAME_HEAD}ab\x1b[2;1H\x1b[3;1Hcd${tail}`,
    );
  });

  test("rewrites only changed rows on a default background", () => {
    const previous = { rows: ["ab", "x", "cd"], tail };
    expect(terminalFrameRowUpdate(previous, previous)).toBe("");
    expect(
      terminalFrameRowUpdate(previous, { rows: ["ab", "y", "cd"], tail }),
    ).toBe(`\x1b[0m\x1b[?7l\x1b[2;1H\x1b[0m\x1b[2Ky${tail}`);
    expect(terminalFrameRowUpdate(previous, { rows: ["ab"], tail })).toBeNull();
  });
});

describe("TerminalFrameDecoder", () => {
  test("applies row updates to the last full frame", () => {
    const decoder = new TerminalFrameDecoder();
    expect(decoder.decode({ frame_seq: 1, rows: ["a", "b"], tail })).toEqual({
      kind: "frame",
      seq: 1,
      parts: { rows: ["a", "b"], tail },
    });
    expect(
      decoder.decode({ frame_seq: 2, base_seq: 1, changed: [[1, "B"]] }),
    ).toEqual({ kind: "frame", seq: 2, parts: { rows: ["a", "B"], tail } });
  });

  test("asks once for a full frame after a gap", () => {
    const decoder = new TerminalFrameDecoder();
    decoder.decode({ frame_seq: 1, rows: ["a"], tail });
    expect(
      decoder.decode({ frame_seq: 3, base_seq: 2, changed: [[0, "x"]] }),
    ).toEqual({ kind: "resync" });
    expect(
      decoder.decode({ frame_seq: 4, base_seq: 3, changed: [[0, "y"]] }),
    ).toEqual({ kind: "none" });
    expect(decoder.decode({ frame_seq: 5, rows: ["z"], tail }).kind).toBe(
      "frame",
    );
  });

  test("asks again when the requested full frame never arrives", () => {
    const decoder = new TerminalFrameDecoder();
    const delta = (seq: number) => ({
      frame_seq: seq,
      base_seq: seq - 1,
      changed: [[0, "x"]] as [number, string][],
    });
    decoder.decode({ frame_seq: 1, rows: ["a"], tail }, 0);
    expect(decoder.decode(delta(3), 100)).toEqual({ kind: "resync" });
    expect(
      decoder.decode(delta(4), 100 + TERMINAL_RESYNC_RETRY_MS - 1),
    ).toEqual({ kind: "none" });
    const retryAt = 100 + TERMINAL_RESYNC_RETRY_MS;
    expect(decoder.decode(delta(5), retryAt)).toEqual({ kind: "resync" });
    // Each request gets its own wait.
    expect(decoder.decode(delta(6), retryAt + 1)).toEqual({ kind: "none" });
    expect(
      decoder.decode({ frame_seq: 7, rows: ["z"], tail }, retryAt + 2).kind,
    ).toBe("frame");
    expect(decoder.decode(delta(8), retryAt + 3).kind).toBe("frame");
  });

  test("rejects rows outside the frame", () => {
    const decoder = new TerminalFrameDecoder();
    decoder.decode({ frame_seq: 1, rows: ["a"], tail });
    expect(
      decoder.decode({ frame_seq: 2, base_seq: 1, changed: [[5, "x"]] }),
    ).toEqual({ kind: "resync" });
  });
});

describe("TerminalResyncRetry", () => {
  const lose = (decoder: TerminalFrameDecoder) => {
    decoder.decode({ frame_seq: 1, rows: ["a"], tail }, 0);
    expect(
      decoder.decode({ frame_seq: 3, base_seq: 2, changed: [[0, "x"]] }, 0),
    ).toEqual({ kind: "resync" });
  };

  test("neither the watchdog nor trailing deltas double-request a slow paint", () => {
    jest.useFakeTimers();
    try {
      const delay = () => terminalReplyWindow(1200);
      const decoder = new TerminalFrameDecoder(delay);
      lose(decoder);
      let count = 0;
      const retry = new TerminalResyncRetry(
        decoder,
        () => {
          count++;
          return true;
        },
        delay,
      );
      retry.arm();
      jest.advanceTimersByTime(3000);
      expect(count).toBe(0);
      expect(
        decoder.decode({ frame_seq: 4, base_seq: 3, changed: [] }, 3000).kind,
      ).toBe("none");
      decoder.decode({ frame_seq: 5, rows: ["late"], tail }, 3100);
      jest.advanceTimersByTime(3000);
      expect(count).toBe(0);
      expect(retry.armed).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a quiet pane asks again until the full frame arrives", () => {
    jest.useFakeTimers();
    try {
      const decoder = new TerminalFrameDecoder();
      let requests = 0;
      const retry = new TerminalResyncRetry(decoder, () => {
        requests++;
        return true;
      });
      lose(decoder);
      retry.arm();
      jest.advanceTimersByTime(TERMINAL_RESYNC_RETRY_MS - 1);
      expect(requests).toBe(0);
      jest.advanceTimersByTime(1);
      expect(requests).toBe(1);
      // That request was lost as well.
      jest.advanceTimersByTime(TERMINAL_RESYNC_RETRY_MS);
      expect(requests).toBe(2);
      expect(decoder.decode({ frame_seq: 9, rows: ["z"], tail }).kind).toBe(
        "frame",
      );
      jest.advanceTimersByTime(TERMINAL_RESYNC_RETRY_MS * 3);
      expect(requests).toBe(2);
      expect(retry.armed).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test("stops when asking is pointless or it is cancelled", () => {
    jest.useFakeTimers();
    try {
      const decoder = new TerminalFrameDecoder();
      let requests = 0;
      const retry = new TerminalResyncRetry(decoder, () => {
        requests++;
        return false;
      });
      lose(decoder);
      retry.arm();
      jest.advanceTimersByTime(TERMINAL_RESYNC_RETRY_MS * 4);
      expect(requests).toBe(1);
      retry.arm();
      retry.cancel();
      jest.advanceTimersByTime(TERMINAL_RESYNC_RETRY_MS * 4);
      expect(requests).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a timed request restarts the decoder's own wait", () => {
    const decoder = new TerminalFrameDecoder();
    lose(decoder);
    decoder.resyncRequested(TERMINAL_RESYNC_RETRY_MS);
    const delta = { frame_seq: 5, base_seq: 4, changed: [] };
    expect(decoder.decode(delta, TERMINAL_RESYNC_RETRY_MS + 1)).toEqual({
      kind: "none",
    });
    expect(decoder.awaitingResync).toBe(true);
  });

  test("terminalReplyWindow scales cleanly for extreme RTT without premature resync storms", () => {
    expect(terminalReplyWindow(100)).toBe(TERMINAL_RESYNC_RETRY_MS);
    expect(terminalReplyWindow(1200)).toBe(3850);
    expect(terminalReplyWindow(4000)).toBe(12250);
    expect(terminalReplyWindow(8000)).toBe(15000);
  });
});
