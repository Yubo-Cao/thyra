import { describe, expect, test } from "bun:test";
import { headlessTerminal } from "./terminalEngine.fixture";
import { terminalFrameText } from "../../shared/terminalFrame";
import {
  TerminalEndpointPresentation,
  terminalMouseUsesSelection,
} from "./terminalEndpointPresentation";

describe("endpoint selection presentation", () => {
  test("a burst paints only the newest screen on the next display refresh", () => {
    const writes: string[] = [];
    const paints: (() => void)[] = [];
    const view = new TerminalEndpointPresentation(
      () => false,
      (text, done) => {
        writes.push(text);
        done();
      },
      undefined,
      undefined,
      (paint) => paints.push(paint),
    );
    view.update("first", false);
    view.update("intermediate", false);
    view.update("current", false);
    expect(writes).toHaveLength(1);
    expect(paints).toHaveLength(1);
    paints.shift()!();
    expect(writes[writes.length - 1]).toBe("current");
    view.update("previous pane", false);
    view.reset();
    view.update("new pane", false);
    paints.shift()!();
    expect(writes).toHaveLength(3);
    expect(writes[writes.length - 1]).toEndWith("new pane");
  });

  test.each([false, true])(
    "drops oversized frames after resize, including selection-held frames (%s)",
    (held) => {
      let selected = held;
      let viewport = { cols: held ? 11 : 10, rows: held ? 4 : 3 };
      const writes: string[] = [];
      const presentation = new TerminalEndpointPresentation(
        () => selected,
        (text, parsed) => {
          writes.push(text);
          parsed();
        },
        () => viewport,
      );
      presentation.update("oversized", true, { cols: 11, rows: 4 });
      viewport = { cols: 10, rows: 3 };
      selected = false;
      presentation.flush();
      expect(writes.every((text) => !text.includes("oversized"))).toBe(true);
      presentation.update("clipped", true, viewport);
      expect(writes.join("")).toContain("\x1b[?1006h\x1b[?1002h");
      expect(writes[writes.length - 1]).toContain("clipped");
    },
  );

  test("identical full surfaces skip writes; cursor-only surfaces preserve the link gate and OSC8 cells", () => {
    const writes: { text: string; linksChanged: boolean }[] = [];
    let parsed!: () => void;
    const presentation = new TerminalEndpointPresentation(
      () => false,
      (text, done, linksChanged) => {
        writes.push({ text, linksChanged });
        parsed = done;
      },
    );
    const cells =
      "\x1b[H\x1b[2J\x1b]8;;https://example.com\x1b\\label\x1b]8;;\x1b\\";
    presentation.update(
      cells + "\x1b[?7h\x1b[?25l",
      false,
      undefined,
      undefined,
      "content-1",
    );
    expect(presentation.linkWritePending).toBe(true);
    parsed();
    presentation.update(
      cells + "\x1b[?7h\x1b[?25l",
      false,
      undefined,
      undefined,
      "content-1",
    );
    expect(writes).toHaveLength(1);
    expect(presentation.writePending).toBe(false);
    presentation.update(
      cells + "\x1b[?7h\x1b[2;3H\x1b[?25h",
      false,
      undefined,
      undefined,
      "content-1",
    );
    expect(writes[1]).toEqual({
      text: "\x1b[?7h\x1b[2;3H\x1b[?25h",
      linksChanged: false,
    });
    expect(presentation.writePending).toBe(true);
    expect(presentation.linkWritePending).toBe(false);
    parsed();
    presentation.update("different", false, undefined, undefined, "content-2");
    expect(presentation.linkWritePending).toBe(true);
    parsed();
  });

  test("selection cannot begin while an endpoint frame is still queued for parsing", async () => {
    let selected = false;
    let visible = "A";
    let drain: (() => void) | undefined;
    const presentation = new TerminalEndpointPresentation(
      () => selected,
      (text, parsed) => {
        drain = () => {
          visible = text;
          parsed();
        };
      },
    );
    presentation.update("B", true);
    let copied = "";
    expect(
      presentation.beginSelection(() => {
        selected = true;
        copied = visible;
      }),
    ).toBe(false);
    presentation.update("C", false);
    presentation.update("D", true);
    expect(selected).toBe(false); // native selection has not begun on A
    expect(visible).toBe("A");
    await Promise.resolve();
    drain!();
    expect(selected).toBe(true);
    expect(copied).toBe("\x1b[?1006h\x1b[?1002hB");
    presentation.flush();
    expect(visible).toBe(copied);
    selected = false;
    presentation.selectionDrag = false;
    presentation.flush();
    drain!();
    expect(visible).toBe("D");
  });
  test("coalesces full output during selection and applies only newest mode/frame on clear", () => {
    let selected = false;
    let visible = "";
    const writes: string[] = [];
    const presentation = new TerminalEndpointPresentation(
      () => selected,
      (text, parsed) => {
        visible = text;
        writes.push(text);
        parsed();
      },
    );
    presentation.update("original selected text", false);
    selected = true;
    const copiedText = visible;
    presentation.update("new output", true);
    presentation.update("newest output", false);
    presentation.update("latest output", true);
    expect(presentation.mouseReporting).toBe(true); // metadata is immediate
    expect(visible).toBe(copiedText); // copy still sees precisely the selected output
    expect(writes).toHaveLength(1);
    selected = false;
    presentation.flush();
    expect(writes).toHaveLength(2);
    expect(visible).toBe("\x1b[?1006h\x1b[?1002hlatest output");
    presentation.flush();
    expect(writes).toHaveLength(2);
    presentation.update("next output", true);
    expect(visible).toBe("next output"); // do not reassert modes and clear selection
  });

  test("selection drag pauses before a range exists; application drag does not", () => {
    const writes: string[] = [];
    const presentation = new TerminalEndpointPresentation(
      () => false,
      (text, parsed) => {
        writes.push(text);
        parsed();
      },
    );
    presentation.selectionDrag = true;
    presentation.update("first", false);
    presentation.update("last", false);
    expect(writes).toEqual([]);
    presentation.selectionDrag = false; // mouseup/lost release/window blur
    presentation.flush();
    expect(writes).toEqual(["\x1b[?1002l\x1b[?1006llast"]);
    presentation.update("app output", true);
    expect(writes[writes.length - 1]).toContain("app output");
  });

  test("reset drops pending output, mode and drag across pane/session changes or teardown", () => {
    const writes: string[] = [];
    const presentation = new TerminalEndpointPresentation(
      () => false,
      (text, parsed) => {
        writes.push(text);
        parsed();
      },
    );
    presentation.selectionDrag = true;
    presentation.update("old pane", true);
    presentation.reset();
    presentation.flush();
    expect(writes).toEqual([]);
    expect(presentation.mouseReporting).toBeUndefined();
    expect(presentation.selectionDrag).toBe(false);
    presentation.update("new pane", false);
    expect(writes).toEqual(["\x1b[?1002l\x1b[?1006lnew pane"]);
  });

  test.each(["reset", "blur"])(
    "%s cancels deferred initiation and late callbacks cannot replay it",
    async (reason) => {
      let drain!: () => void;
      let replayed = 0;
      const presentation = new TerminalEndpointPresentation(
        () => false,
        (_text, parsed) => {
          drain = parsed;
        },
      );
      presentation.update("old", true);
      expect(
        presentation.beginSelection(() => {
          replayed++;
        }),
      ).toBe(false);
      if (reason === "reset") presentation.reset();
      else presentation.cancelSelection();
      await Promise.resolve();
      drain();
      expect(replayed).toBe(0);
      expect(presentation.selectionPending).toBe(false);
      expect(presentation.selectionDrag).toBe(false);
    },
  );

  test.each([false, true])(
    "reset retains the physical write gate for a new selection (reporting=%s)",
    async (reporting) => {
      const terminal = await headlessTerminal(10, 3);
      let selected = false;
      let copied = "";
      const presentation = new TerminalEndpointPresentation(
        () => selected,
        (text, parsed) => terminal.write(text, parsed),
      );
      try {
        terminal.write("A");
        presentation.update("\x1b[HB", reporting);
        presentation.reset(); // the same terminal is retained on reconnect
        expect(presentation.mouseReporting).toBeUndefined();
        expect(
          presentation.beginSelection(() => {
            selected = true;
            copied = terminal.line(0).translateToString(true);
          }),
        ).toBe(false);
        await Bun.sleep(30);
        expect(copied).toBe("B");
        expect(selected).toBe(true);
        presentation.update("\x1b[HC", false);
        await Bun.sleep(30);
        expect(terminal.line(0).translateToString(true)).toBe("B");
      } finally {
        presentation.reset();
        terminal.dispose();
      }
    },
  );

  test("reset cannot submit a second physical write before the first callback", () => {
    const callbacks: Array<() => void> = [];
    const writes: string[] = [];
    const presentation = new TerminalEndpointPresentation(
      () => false,
      (text, parsed) => {
        writes.push(text);
        callbacks.push(parsed);
      },
    );
    presentation.update("B", true);
    presentation.reset();
    presentation.update("C", false);
    expect(writes).toHaveLength(1);
    callbacks[0]();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toContain("C");
    callbacks[1]();
  });

  test("disposal prevents a late physical completion from reviving writes or replay", () => {
    const callbacks: Array<() => void> = [];
    const writes: string[] = [];
    let replayed = false;
    const presentation = new TerminalEndpointPresentation(
      () => false,
      (text, parsed) => {
        writes.push(text);
        callbacks.push(parsed);
      },
    );
    presentation.update("B", true);
    presentation.reset();
    expect(presentation.writePending).toBe(true);
    expect(
      presentation.beginSelection(() => {
        replayed = true;
      }),
    ).toBe(false);
    presentation.update("C", false);
    presentation.dispose();
    callbacks[0]();
    presentation.update("D", true);
    presentation.flush();
    expect(replayed).toBe(false);
    expect(writes).toHaveLength(1);
    expect(presentation.selectionPending).toBe(false);
    expect(presentation.mouseReporting).toBeUndefined();
  });

  test("native selection escape is platform-correct; ordinary/legacy output stays selectable", () => {
    const plain = { shiftKey: false, altKey: false };
    for (const apple of [false, true]) {
      expect(terminalMouseUsesSelection(false, plain, apple)).toBe(true);
      expect(terminalMouseUsesSelection(undefined, plain, apple)).toBe(true);
      expect(terminalMouseUsesSelection(true, plain, apple)).toBe(false);
      expect(
        terminalMouseUsesSelection(true, { ...plain, shiftKey: true }, apple),
      ).toBe(!apple);
      expect(
        terminalMouseUsesSelection(true, { ...plain, altKey: true }, apple),
      ).toBe(apple);
    }
  });

  test("selection initiation awaits the terminal's parse callback before later output is retained", async () => {
    const terminal = await headlessTerminal(10, 3);
    let selected = false;
    let copied = "";
    const presentation = new TerminalEndpointPresentation(
      () => selected,
      (text, parsed) => terminal.write(text, parsed),
    );
    try {
      terminal.write("A");
      presentation.update("\x1b[HB", true);
      expect(
        presentation.beginSelection(() => {
          selected = true;
          copied = terminal.line(0).translateToString(true);
        }),
      ).toBe(false);
      expect(selected).toBe(false);
      await Bun.sleep(30);
      expect(copied).toBe("B");
      expect(terminal.mouseTracking()).toBe(true);
      presentation.update("\x1b[HC", false);
      await Bun.sleep(30);
      expect(terminal.line(0).translateToString(true)).toBe("B");
      selected = false;
      presentation.selectionDrag = false;
      presentation.flush();
      await Bun.sleep(30);
      expect(terminal.line(0).translateToString(true)).toBe("C");
      expect(terminal.mouseTracking()).toBe(false);
    } finally {
      presentation.reset();
      terminal.dispose();
    }
  });

  test("the engine negotiates cell drag reports and returns to selection mode", async () => {
    const terminal = await headlessTerminal(10, 3);
    const writes: Promise<void>[] = [];
    const presentation = new TerminalEndpointPresentation(
      () => false,
      (text, parsed) => {
        writes.push(
          new Promise<void>((resolve) =>
            terminal.write(text, () => {
              parsed();
              resolve();
            }),
          ),
        );
      },
    );
    try {
      presentation.update("hello", true);
      await Promise.all(writes);
      expect(terminal.mouseTracking()).toBe(true);
      presentation.update("hello", false);
      await Promise.all(writes);
      expect(terminal.mouseTracking()).toBe(false);
    } finally {
      terminal.dispose();
    }
  });
});

describe("endpoint history selection repaints", () => {
  test("admits requested history frames, restores highlighting after parsing, and freezes output", () => {
    let selecting = false;
    let allow = false;
    const writes: string[] = [];
    const shown: number[] = [];
    const presentation = new TerminalEndpointPresentation(
      () => selecting,
      (text, parsed) => {
        writes.push(text);
        parsed();
      },
      () => ({ cols: 10, rows: 3 }),
      {
        accepts: (frame) => allow && frame.history?.revision === 2,
        presented: (frame) => {
          if (selecting) shown.push(frame.history!.top);
          allow = false;
        },
        reset: () => {},
      },
    );
    const history = { revision: 2, top: 0, total: 30, cols: 10, rows: 3 };
    presentation.update("initial", false, { cols: 10, rows: 3 }, history);
    selecting = true;
    presentation.selectionDrag = true;
    presentation.update(
      "unsolicited",
      false,
      { cols: 10, rows: 3 },
      { ...history, top: 2 },
    );
    expect(writes).toHaveLength(1);
    allow = true;
    presentation.flush();
    expect(shown).toEqual([2]);
    expect(presentation.displayedFrame?.history?.top).toBe(2);
    presentation.update(
      "new output",
      false,
      { cols: 10, rows: 3 },
      { ...history, revision: 4 },
    );
    expect(writes).toHaveLength(2);
    selecting = false;
    presentation.selectionDrag = false;
    presentation.flush();
    expect(writes[writes.length - 1]).toBe("new output");
  });

  test("reset during parsing cannot restore stale history coordinates", () => {
    let parsed!: () => void;
    const shown: unknown[] = [];
    const presentation = new TerminalEndpointPresentation(
      () => false,
      (_text, done) => {
        parsed = done;
      },
      undefined,
      {
        accepts: () => false,
        presented: (frame) => shown.push(frame),
        reset: () => {},
      },
    );
    presentation.update(
      "old terminal",
      false,
      { cols: 10, rows: 3 },
      { revision: 2, top: 10, total: 30, cols: 10, rows: 3 },
    );
    presentation.reset();
    parsed();
    expect(presentation.displayedFrame).toBeNull();
    expect(shown).toEqual([]);
  });
});

describe("endpoint row updates", () => {
  const tail = "\x1b[?7h\x1b[?25l";
  const size = { cols: 10, rows: 3 };
  const frame = (rows: string[]) => ({ rows, tail });

  test("a resize waits for a fitting frame and never patches a discarded base", () => {
    let viewport = size;
    let requests = 0;
    const writes: string[] = [];
    const view = new TerminalEndpointPresentation(
      () => false,
      (text, parsed) => {
        writes.push(text);
        parsed();
      },
      () => viewport,
      undefined,
      undefined,
      () => requests++,
    );
    const delta = () =>
      view.update(
        "patch",
        false,
        size,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      );
    view.update("base", false, size);
    viewport = { ...size, cols: 9 };
    delta();
    view.update("discarded", false, size);
    delta();
    expect(requests).toBe(0);
    viewport = size;
    delta();
    expect(requests).toBe(1);
    expect(writes).toHaveLength(1);
    view.update("base", false, size);
    delta();
    expect(writes.slice(1)).toEqual(["base", "patch"]);
  });

  test("writes only changed rows while the terminal viewport is unchanged", () => {
    let viewport = { ...size };
    const writes: string[] = [];
    const presentation = new TerminalEndpointPresentation(
      () => false,
      (text, parsed) => {
        writes.push(text);
        parsed();
      },
      () => viewport,
    );
    const show = (rows: string[]) => {
      const parts = frame(rows);
      presentation.update(
        terminalFrameText(parts),
        false,
        size,
        undefined,
        undefined,
        parts,
      );
    };
    show(["one", "two", "three"]);
    expect(writes[writes.length - 1]).toContain("\x1b[2J");
    show(["one", "TWO", "three"]);
    expect(writes[writes.length - 1]).toBe(
      `\x1b[0m\x1b[?7l\x1b[2;1H\x1b[0m\x1b[2KTWO${tail}`,
    );
    // A resize may reflow or pull scrollback: repaint fully.
    viewport = { cols: 12, rows: 4 };
    show(["one", "2", "three"]);
    expect(writes[writes.length - 1]).toContain("\x1b[2J");
    show(["one", "22", "three"]);
    expect(writes[writes.length - 1]).not.toContain("\x1b[2J");
    presentation.screenChanged();
    show(["one", "222", "three"]);
    expect(writes[writes.length - 1]).toContain("\x1b[2J");
  });

  test("row frames are written without building the full repaint", () => {
    const writes: string[] = [];
    const presentation = new TerminalEndpointPresentation(
      () => false,
      (text, parsed) => {
        writes.push(text);
        parsed();
      },
      () => ({ cols: 12, rows: 3 }),
    );
    const size = { cols: 12, rows: 3 };
    const show = (rows: string[], cursor = tail, link?: string) =>
      presentation.update(null, false, size, undefined, link, {
        rows,
        tail: cursor,
      })!;
    const first = show(["one", "two", "three"], tail, "L1");
    // Nothing on screen yet: the first frame is the whole repaint.
    expect(writes).toEqual([`\x1b[?1002l\x1b[?1006l${first.text}`]);
    expect(presentation.shows(first)).toBe(true);

    const second = show(["one", "TWO", "three"], tail, "L2");
    expect(writes[1]).toBe(`\x1b[0m\x1b[?7l\x1b[2;1H\x1b[0m\x1b[2KTWO${tail}`);
    expect(presentation.shows(second)).toBe(true);
    expect(presentation.shows(first)).toBe(false);

    // Same rows and tail: only metadata advances, nothing is written.
    const same = show(["one", "TWO", "three"], tail, "L3");
    expect(writes).toHaveLength(2);
    expect(presentation.displayedFrame).toBe(same);

    // Same link frame, cursor moved: just the tail, keeping the links.
    const moved = `${tail}\x1b[2;2H`;
    show(["one", "TWO", "three"], moved, "L3");
    expect(writes[2]).toBe(moved);

    // The repaint text is still there for a reader that wants it.
    expect(second.text).toBe(
      terminalFrameText({ rows: ["one", "TWO", "three"], tail }),
    );
    // Neither text nor rows is not a frame.
    expect(presentation.update(null, false, size)).toBeNull();
  });

  test("preserves and merges incremental VT delta frames across rAF coalescing and resyncs after screenChanged", () => {
    const writes: Array<{ text: string; hasSnapshot: boolean }> = [];
    const scheduled: Array<() => void> = [];
    let resyncs = 0;
    const presentation = new TerminalEndpointPresentation(
      () => false,
      (text, parsed, _linksChanged, snapshot) => {
        writes.push({ text, hasSnapshot: Boolean(snapshot) });
        parsed();
      },
      () => ({ cols: 80, rows: 24 }),
      undefined,
      (paint) => scheduled.push(paint),
      () => {
        resyncs += 1;
      },
    );
    const size = { cols: 80, rows: 24 };

    // Full initial frame paints immediately with snapshot builder.
    presentation.update(
      "\x1b[2J\x1b[Hinit",
      false,
      size,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
    );
    expect(writes).toEqual([
      { text: "\x1b[?1002l\x1b[?1006l\x1b[2J\x1b[Hinit", hasSnapshot: true },
    ]);

    // Two identical-or-distinct incremental deltas arriving before rAF merge
    // in order and never overwrite the startup snapshot.
    presentation.update(
      "\x1b[1S",
      false,
      size,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    presentation.update(
      "\x1b[1S",
      false,
      size,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(scheduled).toHaveLength(1);
    scheduled.shift()!();
    expect(writes[1]).toEqual({ text: "\x1b[1S\x1b[1S", hasSnapshot: false });
    expect(resyncs).toBe(0);

    // Identical incremental delta on next tick is NOT deduplicated.
    presentation.update(
      "\x1b[1S\x1b[1S",
      false,
      size,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    scheduled.shift()!();
    expect(writes[2]).toEqual({ text: "\x1b[1S\x1b[1S", hasSnapshot: false });

    // After screenChanged(), an incremental frame triggers resync instead of
    // patching an unaligned screen.
    presentation.screenChanged();
    presentation.update(
      "\x1b[2;1Hstale",
      false,
      size,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    scheduled.shift()!();
    expect(writes).toHaveLength(3);
    expect(resyncs).toBe(1);

    // A full frame clears the resync wait and realigns the screen.
    presentation.update(
      "\x1b[2J\x1b[Hrealigned",
      false,
      size,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
    );
    scheduled.shift()!();
    expect(writes[3]).toEqual({
      text: "\x1b[2J\x1b[Hrealigned",
      hasSnapshot: true,
    });
  });
});

test("metadata-only deltas advance history without writing to the renderer", () => {
  const writes: string[] = [];
  const revisions: number[] = [];
  const view = new TerminalEndpointPresentation(
    () => false,
    (data, done) => {
      writes.push(data);
      done();
    },
    undefined,
    {
      accepts: () => false,
      reset: () => {},
      presented: (frame) => revisions.push(frame.history!.revision),
    },
  );
  const history = { revision: 1, top: 0, total: 2, rows: 2, cols: 10 };
  view.update("first", false, undefined, history);
  view.update(
    "",
    false,
    undefined,
    { ...history, revision: 2 },
    undefined,
    undefined,
    undefined,
    true,
  );
  expect(revisions).toEqual([1, 2]);
  expect(writes).toHaveLength(1);
  view.update(
    "",
    true,
    undefined,
    { ...history, revision: 3 },
    undefined,
    undefined,
    undefined,
    true,
  );
  expect(writes).toHaveLength(2);
});
