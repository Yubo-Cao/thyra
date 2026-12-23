import { expect, test } from "bun:test";
import { createInputHandler } from "restty/internal";
import { AgentSelection } from "./terminalAgentSelection";
import {
  TerminalEndpointPresentation,
  terminalMouseUsesSelection,
} from "./terminalEndpointPresentation";
import { TerminalEngine } from "./terminalEngine";
import { headlessTerminal } from "./terminalEngine.fixture";
import { replyGutters, samePassage } from "./terminalRichCopy";
import { terminalSelectedText } from "./terminalTouchSelection";

const pointer = (x: number, y: number, timeStamp = 0, shiftKey = false) =>
  ({
    clientX: x,
    clientY: y,
    pointerId: 1,
    button: 0,
    timeStamp,
    shiftKey,
  }) as PointerEvent;

test("mouse escape reverses only in a reporting agent", () => {
  for (const mac of [true, false]) {
    const plain = { shiftKey: false, altKey: false };
    const escape = { shiftKey: !mac, altKey: mac };
    expect(terminalMouseUsesSelection(true, plain, mac, true)).toBe(true);
    expect(terminalMouseUsesSelection(true, escape, mac, true)).toBe(false);
    expect(terminalMouseUsesSelection(true, escape, mac, false)).toBe(true);
    expect(terminalMouseUsesSelection(false, escape, mac, true)).toBe(true);
  }
});

test("sub-threshold release replays restty's press and release at the down cell", () => {
  const reports: string[] = [];
  const positionToCell = (e: MouseEvent) => ({
    row: Math.floor(e.clientY / 20),
    col: Math.floor(e.clientX / 8),
  });
  const handler = createInputHandler({
    positionToCell,
    sendReply: (data) => reports.push(data),
  });
  handler.filterOutput("\x1b[?1006h\x1b[?1002h");
  const term = Object.assign(Object.create(TerminalEngine.prototype), {
    host: {
      positionToCell,
      sendMouseEvent: handler.sendMouseEvent,
      clearSelection() {},
    },
    links: { hovered: null, activateAt() {} },
    cols: 80,
  });
  const gesture = new AgentSelection(term, false);
  const down = pointer(23, 39);
  gesture.start(down);
  gesture.move(pointer(25, 40));
  expect(reports).toEqual([]);
  expect(gesture.finish(pointer(25, 40))).toBe("click");
  expect(reports).toEqual(["\x1b[<0;3;2M", "\x1b[<0;3;2m"]);
});

test("drag stays local even after reversing, and selection holds streaming text through copy", async () => {
  const core = await headlessTerminal(20, 3);
  try {
    const reports: PointerEvent[] = [];
    let range: ReturnType<TerminalEngine["getSelectionPosition"]>;
    const term = {
      cols: 20,
      rows: 3,
      buffer: { active: { viewportY: 0, getLine: core.line } },
      pointerCell: (e: PointerEvent) => ({ row: e.clientY, col: e.clientX }),
      select(x: number, y: number, n: number) {
        const last = y * 20 + x + n - 1;
        range = {
          start: { x, y },
          end: { x: (last % 20) + 1, y: Math.floor(last / 20) },
        };
      },
      hasSelection: () => !!range,
      clearSelection: () => {
        range = undefined;
      },
      getSelectionPosition: () => range,
      clickAtPress: (event: PointerEvent) => reports.push(event),
    } as unknown as TerminalEngine;
    const gesture = new AgentSelection(term, false);
    const view = new TerminalEndpointPresentation(
      () => term.hasSelection(),
      (text, parsed) => {
        core.write(text);
        parsed();
      },
    );
    view.update("● alpha\r\n    beta\r\n  gamma", true);
    view.beginSelection(() => {});
    gesture.start(pointer(2, 0));
    gesture.move(pointer(6, 0));
    view.update("\x1b[Hchanged", true);
    expect(terminalSelectedText(term)).toBe("alpha");
    expect(gesture.finish(pointer(6, 2))).toBe("copy");
    view.cancelSelection();
    expect(reports).toHaveLength(0);
    expect(terminalSelectedText(term)).toBe("alpha\n    beta\n  gamma");
    expect([...replyGutters(term)]).toEqual([
      [1, 2],
      [2, 2],
    ]);
    gesture.start(pointer(6, 0, 10, true));
    gesture.finish(pointer(6, 0));
    expect(terminalSelectedText(term)).toBe("alpha");
    gesture.start(pointer(2, 0));
    gesture.move(pointer(8, 0));
    expect(gesture.finish(pointer(3, 0))).toBe("copy");
    expect(terminalSelectedText(term)).toBe("al");
    for (const time of [20, 100, 180]) {
      const e = pointer(5, 1, time);
      gesture.start(e);
      gesture.finish(e);
      if (time === 100) expect(terminalSelectedText(term)).toBe("beta");
    }
    expect(terminalSelectedText(term)).toBe("    beta");
    expect(reports).toHaveLength(1);
    gesture.clear();
    view.flush();
    expect(core.line(0).translateToString(true)).toBe("changed");
  } finally {
    core.dispose();
  }
});

test("a program's copy replaces ours only for the same passage", () => {
  const drawn = "See the docs.\n\n- bold item with code\n│ a │ b │";
  expect(samePassage(drawn, "See the docs.\n\nbold item with code\na b")).toBe(
    true,
  );
  expect(samePassage("ok", "ok.")).toBe(true);
  expect(samePassage("ok", "no")).toBe(false);
  expect(samePassage(drawn, "Another part of the transcript entirely")).toBe(
    false,
  );
});
