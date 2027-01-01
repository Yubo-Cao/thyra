import { describe, expect, jest, test } from "bun:test";
import {
  syncTerminalDisplay,
  type TerminalSessionBindings,
} from "./components/terminal/terminalSession";
import {
  TerminalAttachFrameWatchdog,
  TerminalResizeSync,
  terminalAttachWatchdogMs,
  terminalEndpointViewportSize,
} from "./terminalResize";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a live mirror stays fixed across input changes and refits once on display handoff", () => {
  const changes: boolean[] = [];
  const sent: number[] = [];
  const frozen: number[] = [];
  const sync = new TerminalResizeSync(({ cols }) => {
    sent.push(cols);
    return true;
  });
  const term = {
    cols: 100,
    rows: 30,
    resize(cols: number, rows: number) {
      frozen.push(cols);
      this.cols = cols;
      this.rows = rows;
    },
  };
  const bindings = {
    refs: {
      term: { current: term },
      mayResize: { current: true },
      ownsDisplay: { current: false },
      bridgeFollow: { current: false },
      sharedGrid: { current: null },
      followShared: { current: false },
      resizeSync: { current: sync },
    },
    ui: { setFollowing: (value: boolean) => changes.push(value) },
    fitVisibleTerminal: () => ({ cols: 100, rows: 30 }),
  } as unknown as TerminalSessionBindings;
  sync.markAttached({ cols: 100, rows: 30 });
  const frame = { follow: true, width: 100, height: 30 };
  syncTerminalDisplay(bindings, frame);
  syncTerminalDisplay(bindings, frame);
  expect(frozen).toEqual([100]);
  syncTerminalDisplay(bindings, { ...frame, width: 120 });
  // A writer gaining permission while mirroring cannot change the grid.
  bindings.refs.mayResize.current = false;
  syncTerminalDisplay(bindings);
  bindings.refs.mayResize.current = true;
  syncTerminalDisplay(bindings);
  expect(changes).toEqual([true]);
  expect(term.cols).toBe(120);
  expect(sent).toEqual([]);
  // Taking control beats an older queued frame, and a later matching frame is
  // quiet.
  bindings.refs.ownsDisplay.current = true;
  syncTerminalDisplay(bindings);
  syncTerminalDisplay(bindings, frame);
  syncTerminalDisplay(bindings, { ...frame, follow: false });
  expect(changes).toEqual([true, false]);
  expect(sent).toEqual([100]);
  // The next controller's only frame can come before the event that ends
  // control here: the mirror still takes that frame's grid.
  syncTerminalDisplay(bindings, { follow: true, width: 57, height: 43 });
  expect(changes).toEqual([true, false]);
  bindings.refs.ownsDisplay.current = false;
  bindings.refs.mayResize.current = false;
  syncTerminalDisplay(bindings);
  expect(changes).toEqual([true, false, true]);
  expect(term.cols).toBe(57);
  sync.dispose();
});

describe("TerminalResizeSync", () => {
  test("a display handoff cancels pending sizes and retries, then refits exactly once", () => {
    jest.useFakeTimers();
    try {
      const sent: number[] = [];
      const sync = new TerminalResizeSync(({ cols }) => {
        sent.push(cols);
        return true;
      });
      const size = { cols: 80, rows: 24 };
      sync.markAttached(size);
      sync.schedule({ cols: 85, rows: 24 });
      sync.reset();
      jest.advanceTimersByTime(500);
      expect(sent).toEqual([]);
      sync.sendNow(size);
      sync.markFailed(size);
      sync.reset();
      jest.advanceTimersByTime(5000);
      expect(sent).toEqual([80]);
      sync.sendNow(size);
      sync.sendNow(size);
      expect(sent).toEqual([80, 80]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("sends a changed size after the debounce window", async () => {
    const sent: Array<{ cols: number; rows: number }> = [];
    const sync = new TerminalResizeSync((size) => {
      sent.push(size);
      return true;
    }, 20);
    sync.markAttached({ cols: 100, rows: 30 });
    sync.schedule({ cols: 120, rows: 40 });
    expect(sent).toEqual([]);
    await tick(40);
    expect(sent).toEqual([{ cols: 120, rows: 40 }]);
    sync.dispose();
  });

  test("collapses a burst of sizes into the latest one", async () => {
    const sent: Array<{ cols: number; rows: number }> = [];
    const sync = new TerminalResizeSync((size) => {
      sent.push(size);
      return true;
    }, 25);
    sync.markAttached({ cols: 265, rows: 70 });
    // Simulates a CSS transition / window drag: many intermediate sizes.
    sync.schedule({ cols: 260, rows: 70 });
    await tick(10);
    sync.schedule({ cols: 238, rows: 66 });
    await tick(10);
    sync.schedule({ cols: 220, rows: 62 });
    await tick(50);
    expect(sent).toEqual([{ cols: 220, rows: 62 }]);
    sync.dispose();
  });

  test("skips sizes identical to the dispatched server size", async () => {
    const sent: Array<{ cols: number; rows: number }> = [];
    const sync = new TerminalResizeSync((size) => {
      sent.push(size);
      return true;
    }, 10);
    sync.markAttached({ cols: 142, rows: 44 });
    sync.schedule({ cols: 142, rows: 44 });
    sync.sendNow({ cols: 142, rows: 44 });
    await tick(30);
    expect(sent).toEqual([]);
    sync.dispose();
  });

  test("a burst returning to the synced size cancels the queued resize", async () => {
    const sent: Array<{ cols: number; rows: number }> = [];
    const sync = new TerminalResizeSync((size) => {
      sent.push(size);
      return true;
    }, 25);
    sync.markAttached({ cols: 142, rows: 44 });
    sync.schedule({ cols: 150, rows: 44 });
    await tick(10);
    sync.schedule({ cols: 142, rows: 44 });
    await tick(50);
    expect(sent).toEqual([]);
    sync.dispose();
  });

  test("sendNow delivers immediately and dedupes", () => {
    const sent: Array<{ cols: number; rows: number }> = [];
    const sync = new TerminalResizeSync((size) => {
      sent.push(size);
      return true;
    }, 10);
    sync.markAttached({ cols: 100, rows: 30 });
    expect(sync.sendNow({ cols: 101, rows: 30 })).toBe(true);
    expect(sync.sendNow({ cols: 101, rows: 30 })).toBe(false);
    expect(sent).toEqual([{ cols: 101, rows: 30 }]);
    sync.dispose();
  });

  test("a failed send keeps the size unsynced for the next attempt", async () => {
    const sent: Array<{ cols: number; rows: number }> = [];
    let deliverable = false;
    const sync = new TerminalResizeSync((size) => {
      if (!deliverable) return false;
      sent.push(size);
      return true;
    }, 10);
    sync.markAttached({ cols: 100, rows: 30 });
    // Resize arrives while the attach is still in flight: send is dropped.
    sync.sendNow({ cols: 120, rows: 40 });
    expect(sent).toEqual([]);
    // Once attached, the same size must still be delivered.
    deliverable = true;
    expect(sync.sendNow({ cols: 120, rows: 40 })).toBe(true);
    expect(sent).toEqual([{ cols: 120, rows: 40 }]);
    sync.dispose();
  });

  test("retries a dispatched size after its RPC is rejected", () => {
    const sent: Array<{ cols: number; rows: number }> = [];
    const sync = new TerminalResizeSync((size) => {
      sent.push(size);
      return true;
    });
    const size = { cols: 120, rows: 40 };
    sync.markAttached({ cols: 100, rows: 30 });
    expect(sync.sendNow(size)).toBe(true);
    sync.markFailed(size);
    expect(sync.sendNow(size)).toBe(true);
    expect(sent).toEqual([size, size]);
    sync.dispose();
  });

  test("a rejected size is sent again on its own, a bounded number of times", () => {
    jest.useFakeTimers();
    try {
      const sent: Array<{ cols: number; rows: number }> = [];
      const sync = new TerminalResizeSync(
        (size) => {
          sent.push(size);
          return true;
        },
        10,
        [100, 400],
      );
      const size = { cols: 120, rows: 40 };
      sync.markAttached({ cols: 100, rows: 30 });
      sync.sendNow(size);
      sync.markFailed(size);
      jest.advanceTimersByTime(99);
      expect(sent).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(sent).toHaveLength(2);
      sync.markFailed(size);
      jest.advanceTimersByTime(400);
      expect(sent).toHaveLength(3);
      // Out of retries: no loop against a server that keeps refusing.
      sync.markFailed(size);
      jest.advanceTimersByTime(60_000);
      expect(sent).toHaveLength(3);
      // The next observed size still goes out, with a fresh retry budget.
      const next = { cols: 90, rows: 20 };
      sync.schedule(next);
      jest.advanceTimersByTime(10);
      expect(sent[3]).toEqual(next);
      sync.markFailed(next);
      jest.advanceTimersByTime(100);
      expect(sent).toHaveLength(5);
      sync.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  test("a stale rejection or a newer size cancels the retry", () => {
    jest.useFakeTimers();
    try {
      const sent: Array<{ cols: number; rows: number }> = [];
      const sync = new TerminalResizeSync(
        (size) => {
          sent.push(size);
          return true;
        },
        10,
        [100],
      );
      const old = { cols: 120, rows: 40 };
      const newer = { cols: 130, rows: 42 };
      sync.markAttached({ cols: 100, rows: 30 });
      sync.sendNow(old);
      sync.sendNow(newer);
      // The older call fails after a newer size was dispatched.
      sync.markFailed(old);
      jest.advanceTimersByTime(1000);
      expect(sent).toEqual([old, newer]);
      // A size change during the retry wait replaces the retried size.
      sync.markFailed(newer);
      sync.schedule(old);
      jest.advanceTimersByTime(1000);
      expect(sent).toEqual([old, newer, old]);
      sync.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  test("rejects zero sizes", () => {
    const sent: Array<{ cols: number; rows: number }> = [];
    const sync = new TerminalResizeSync((size) => {
      sent.push(size);
      return true;
    }, 5);
    sync.schedule({ cols: 0, rows: 0 });
    expect(sync.sendNow({ cols: 0, rows: 1 })).toBe(false);
    expect(sent).toEqual([]);
    sync.dispose();
  });
});

describe("endpoint initial viewport", () => {
  const layout = {
    area: { x: 26, y: 1, width: 134, height: 69 },
    panes: [
      { pane_id: "left", rect: { width: 67, height: 69 } },
      { pane_id: "right", rect: { width: 67, height: 69 } },
    ],
  };

  test("both panes project a full-tab surface without app chrome", () => {
    for (const paneId of ["left", "right"]) {
      expect(
        terminalEndpointViewportSize({ cols: 134, rows: 69 }, layout, paneId),
      ).toEqual({ cols: 274, rows: 71 });
    }
  });

  test("single and zoomed panes include only pane chrome", () => {
    const fullPane = { pane_id: "left", rect: { width: 134, height: 69 } };
    for (const panes of [[fullPane], [fullPane, layout.panes[1]]]) {
      expect(
        terminalEndpointViewportSize(
          { cols: 271, rows: 70 },
          { ...layout, zoomed: true, panes },
          "left",
        ),
      ).toEqual({ cols: 272, rows: 70 });
    }
  });

  test("projects nested split dimensions", () => {
    expect(
      terminalEndpointViewportSize(
        { cols: 81, rows: 25 },
        {
          area: { x: 26, y: 1, width: 100, height: 40 },
          panes: [
            { pane_id: "small", rect: { width: 30, height: 10 } },
            { pane_id: "other", rect: { width: 70, height: 40 } },
          ],
        },
        "small",
      ),
    ).toEqual({ cols: 280, rows: 108 });
  });

  test("a pane already fitting the layout keeps the settled area verbatim", () => {
    // xterm fit floors fractional pixels, so a settled pane can measure one
    // cell under the layout-implied content size; that must not re-base the
    // shared geometry on every focus switch.
    for (const paneId of ["left", "right"]) {
      for (const size of [
        { cols: 64, rows: 67 },
        { cols: 63, rows: 66 },
        { cols: 65, rows: 68 },
      ]) {
        expect(terminalEndpointViewportSize(size, layout, paneId)).toEqual({
          cols: 134,
          rows: 69,
        });
      }
    }
  });

  test("a real resize still projects a corrected viewport", () => {
    expect(
      terminalEndpointViewportSize({ cols: 70, rows: 67 }, layout, "left"),
    ).toEqual({ cols: 146, rows: 69 });
  });

  test("synthetic 1x1 provisional layout projects instead of clamping to 1x1", () => {
    const provisional = {
      zoomed: false,
      area: { x: 0, y: 0, width: 1, height: 1 },
      panes: [{ pane_id: "only", rect: { width: 1, height: 1 } }],
    };
    expect(
      terminalEndpointViewportSize({ cols: 1, rows: 1 }, provisional, "only"),
    ).toEqual({ cols: 2, rows: 1 });
    expect(
      terminalEndpointViewportSize(
        { cols: 128, rows: 55 },
        provisional,
        "only",
      ),
    ).toEqual({ cols: 129, rows: 55 });
  });

  test("missing or unusable layout leaves sizing to endpoint feedback", () => {
    expect(
      terminalEndpointViewportSize({ cols: 134, rows: 69 }, null, "left"),
    ).toBeNull();
    expect(
      terminalEndpointViewportSize({ cols: 134, rows: 69 }, layout, "absent"),
    ).toBeNull();
    expect(
      terminalEndpointViewportSize(
        { cols: 134, rows: 69 },
        {
          ...layout,
          area: { ...layout.area, width: 0 },
        },
        "left",
      ),
    ).toBeNull();
  });
});

describe("TerminalAttachFrameWatchdog", () => {
  test("attempt identity survives a frame but not closure or replacement", () => {
    const watchdog = new TerminalAttachFrameWatchdog();
    const first = watchdog.begin();
    watchdog.markFrame();
    expect(watchdog.isCurrent(first)).toBe(true);
    watchdog.cancel();
    expect(watchdog.isCurrent(first)).toBe(false);
    const next = watchdog.begin();
    watchdog.cancel(first);
    expect(watchdog.isCurrent(next)).toBe(true);
    watchdog.dispose();
    expect(watchdog.isCurrent(next)).toBe(false);
  });
  test("only the first frame of an attempt reports the transition", () => {
    const watchdog = new TerminalAttachFrameWatchdog();
    watchdog.begin();
    expect(watchdog.markFrame()).toBe(true);
    expect(watchdog.markFrame()).toBe(false);
    // A new attach, a cancelled one and a timed-out one all start over.
    watchdog.begin();
    expect(watchdog.markFrame()).toBe(true);
    watchdog.cancel();
    expect(watchdog.markFrame()).toBe(true);
    expect(watchdog.markFrame()).toBe(false);
    watchdog.dispose();
  });

  test("does not arm when the frame arrived before the RPC response", async () => {
    const watchdog = new TerminalAttachFrameWatchdog();
    const attempt = watchdog.begin();
    let timedOut = false;
    watchdog.markFrame();
    expect(watchdog.arm(attempt, 5, () => (timedOut = true))).toBe(false);
    await tick(15);
    expect(timedOut).toBe(false);
    watchdog.dispose();
  });

  test("a frame arriving after the RPC response cancels the timer", async () => {
    const watchdog = new TerminalAttachFrameWatchdog();
    const attempt = watchdog.begin();
    let timedOut = false;
    expect(watchdog.arm(attempt, 15, () => (timedOut = true))).toBe(true);
    await tick(5);
    watchdog.markFrame();
    await tick(20);
    expect(timedOut).toBe(false);
    watchdog.dispose();
  });

  test("does not arm a superseded attach attempt", () => {
    const watchdog = new TerminalAttachFrameWatchdog();
    const staleAttempt = watchdog.begin();
    watchdog.begin();
    expect(watchdog.arm(staleAttempt, 5, () => {})).toBe(false);
    watchdog.dispose();
  });
});

describe("terminalAttachWatchdogMs", () => {
  test("keeps a snappy floor for local links", () => {
    expect(terminalAttachWatchdogMs(0)).toBe(4000);
    expect(terminalAttachWatchdogMs(200)).toBe(4000);
    expect(terminalAttachWatchdogMs(1000)).toBe(4000);
  });

  test("scales with the attach round trip on remote links", () => {
    expect(terminalAttachWatchdogMs(2500)).toBe(7500);
    expect(terminalAttachWatchdogMs(5000)).toBe(15000);
  });

  test("marks skipped resize as failed so the same size resends once control arrives", async () => {
    let calls = 0;
    let canResize = false;
    const sync = new TerminalResizeSync((size) => {
      calls += 1;
      const result: Promise<{ ok: boolean; skipped?: boolean }> = canResize
        ? Promise.resolve({ ok: true })
        : Promise.resolve({ ok: true, skipped: true });
      void result.then((res) => {
        if (res.skipped) sync.markFailed(size);
      });
      return true;
    });
    const size = { cols: 58, rows: 32 };
    sync.sendNow(size);
    expect(calls).toBe(1);
    await tick(0);
    // Once control arrives, sending the exact same size is NOT deduplicated.
    canResize = true;
    sync.sendNow(size);
    expect(calls).toBe(2);
    // A subsequent identical call IS deduplicated once accepted.
    await tick(0);
    sync.sendNow(size);
    expect(calls).toBe(2);
    sync.dispose();
  });

  test("caps pathological round trips", () => {
    expect(terminalAttachWatchdogMs(30000)).toBe(20000);
  });
});
