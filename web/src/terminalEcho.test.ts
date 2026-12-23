import { expect, test } from "bun:test";
import { headlessTerminal } from "./terminalEngine.fixture";
import type { TerminalEngine } from "./terminalEngine";
import { createEchoAcks, installTerminalEcho } from "./terminalEcho";
import {
  predictiveEchoModeNow,
  setPredictiveEchoMode,
} from "./predictiveEchoPreferences";

test("hidden Claude cursor follows committed wide text across redraws and partial echoes", async () => {
  const vt = await headlessTerminal(80, 24);
  const controller = new AbortController();
  const previous = predictiveEchoModeNow();
  const span = () => ({
    style: {} as Record<string, string>,
    textContent: "",
    hidden: false,
  });
  const text = span(),
    block = span();
  let visible = false;
  let render = () => {};
  const preview = {
    ...span(),
    firstElementChild: text,
    lastElementChild: block,
    append() {},
    setAttribute() {},
    remove() {
      visible = false;
    },
  };
  const event = () => ({ dispose() {} });
  const term = {
    element: {
      ownerDocument: { createElement: () => preview },
      append() {
        visible = true;
      },
    },
    textarea: new EventTarget(),
    screen: { offsetLeft: 0, offsetTop: 0 },
    options: { theme: {}, fontSize: 14 },
    cellSize: () => ({ width: 8, height: 18 }),
    currentRenderState: vt.state,
    modes: { mouseTrackingMode: "drag" },
    buffer: {
      active: { type: "alternate", viewportY: 0, baseY: 20, getLine: vt.line },
    },
    hasSelection: () => false,
    onSyncRender(fn: () => void) {
      render = fn;
      return event();
    },
    onResize: event,
    onScroll: event,
    onSelectionChange: event,
  } as unknown as TerminalEngine;
  try {
    setPredictiveEchoMode("on");
    const echo = installTerminalEcho(term, () => "shell", controller.signal);
    const rule = "─".repeat(80);
    vt.write(
      "\x1b[?1049h\x1b[?1002h\x1b[?25l\x1b[20;1H" +
        rule +
        "\r\n❯\u00a0你好\r\n  第二行\x1b[7m \x1b[0m\r\n" +
        rule +
        "\r\n  ? for shortcuts\x1b[24;1H",
    );
    expect(vt.mouseTracking()).toBe(true);
    echo.data("中文");
    expect(visible).toBe(true);
    expect(text.textContent).toBe("中文");
    expect(preview.style.transform).toBe("translate(64px,378px)");
    expect(block.style.left).toBe("32px");
    expect(block.hidden).toBe(false);
    vt.write("\x1b[1;1Hstreaming");
    render();
    expect(visible).toBe(true);
    vt.write("\x1b[22;9H中\x1b[7m \x1b[0m");
    render();
    expect(text.textContent).toBe("文");
    expect(block.style.left).toBe("16px");
    vt.write("\x1b[22;11H文\x1b[7m \x1b[0m");
    render();
    expect(visible).toBe(false);
    echo.key({ key: "Backspace", mods: 0 });
    expect(preview.style.width).toBe("24px");
    expect(block.style.left).toBe("0px");
    // Half a redraw is not the answer: only the old block is gone.
    vt.write("\x1b[22;13H ");
    render();
    expect(visible).toBe(true);
    vt.write("\x1b[22;11H\x1b[7m \x1b[0m ");
    render();
    expect(visible).toBe(false);
  } finally {
    controller.abort();
    setPredictiveEchoMode(previous);
    vt.dispose();
  }
});

test("an acknowledgement waits for the frames sent before it", () => {
  const acked: number[] = [];
  const acks = createEchoAcks((seq) => acked.push(seq));
  const [a, b, c] = [{}, {}, {}];
  acks.add(1);
  expect(acked).toEqual([1]);
  acks.receiving();
  acks.received(a);
  acks.add(2);
  acks.receiving();
  acks.received(b);
  acks.add(3);
  acks.add(4);
  expect(acked).toEqual([1]);
  acks.presented(a);
  expect(acked).toEqual([1, 2]);
  acks.presented(b);
  expect(acked).toEqual([1, 2, 4]);
  // Shown while it is received.
  acks.receiving();
  acks.presented(c);
  acks.received(c);
  acks.add(5);
  expect(acked.at(-1)).toBe(5);
});
