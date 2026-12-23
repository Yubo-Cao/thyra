import { detectPromptBox } from "termglide/agents";
import { terminalMouseUsesSelection } from "./terminalEndpointPresentation";
import type { TerminalEngine } from "./terminalEngine";
import { terminalWordRange } from "./terminalTouchSelection";

export function hasAgentPrompt(term: TerminalEngine) {
  const buffer = term.buffer.active;
  const top = buffer.viewportY;
  return !!detectPromptBox(
    Array.from(
      { length: term.rows },
      (_, y) => buffer.getLine(top + y)?.translateToString(true) ?? "",
    ),
    { cols: term.cols, cursorRow: buffer.cursorY, cursorCol: buffer.cursorX },
  );
}

type Press = {
  event: PointerEvent;
  cell: number;
  local: boolean;
  dragging: boolean;
};

/** Own the whole primary pointer stream. A release without a down would
 * itself be a mouse report, and restty treats Shift as a local escape. */
export class AgentSelection {
  private press: Press | null = null;
  private previous: { cell: number; at: number; count: number } | null = null;
  private anchor: number | null = null;
  private drag: { down: PointerEvent; up: PointerEvent } | null = null;
  /** The program shows the selection now; ours is gone from the screen. */
  handed = false;

  constructor(
    private term: TerminalEngine,
    private apple: boolean,
  ) {}

  get active() {
    return this.anchor !== null && (this.handed || this.term.hasSelection());
  }
  get reporting() {
    return this.press?.dragging && !this.press.local;
  }
  get pending() {
    return !!this.press;
  }
  owns(event: PointerEvent) {
    return this.press?.event.pointerId === event.pointerId;
  }

  private index(event: PointerEvent) {
    const cell = this.term.pointerCell(event);
    return cell ? cell.row * this.term.cols + cell.col : null;
  }

  start(event: PointerEvent) {
    const cell = this.index(event);
    if (cell === null) return false;
    if (!event.shiftKey || !this.active) this.clear();
    this.press = {
      event,
      cell,
      local: terminalMouseUsesSelection(true, event, this.apple, true),
      dragging: false,
    };
    return true;
  }

  clear() {
    this.anchor = this.drag = null;
    this.handed = false;
    this.term.clearSelection();
  }

  cancel() {
    if (this.press?.dragging && !this.press.local)
      this.report("up", this.press.event);
    this.press = null;
    this.previous = null;
  }

  /** Gives the program the finished drag, as three reports instead of all. */
  replay() {
    const { drag } = this;
    this.drag = null;
    if (!drag) return false;
    this.report("down", drag.down);
    this.report("move", drag.up);
    this.report("up", drag.up);
    return true;
  }

  /** The program has drawn the same selection: ours would only hold frames. */
  handOff() {
    this.handed = true;
    this.term.clearSelection();
  }

  private report(kind: "down" | "move" | "up", event: PointerEvent) {
    // Consume the routing modifier, so the program receives an ordinary drag.
    this.term.reportPointer(
      kind,
      new PointerEvent(event.type, {
        clientX: event.clientX,
        clientY: event.clientY,
        button: 0,
        ctrlKey: event.ctrlKey,
        altKey: !this.apple && event.altKey,
        shiftKey: this.apple && event.shiftKey,
      }),
    );
  }

  private highlight(a: number, b: number) {
    const { cols, buffer } = this.term;
    let start = Math.min(a, b),
      end = Math.max(a, b);
    const top = buffer.active.viewportY;
    const width = (i: number) =>
      buffer.active
        .getLine(top + Math.floor(i / cols))
        ?.getCell(i % cols)
        ?.getWidth();
    if (start % cols && width(start) === 0) start--;
    if (width(end) === 2 && end % cols < cols - 1) end++;
    this.term.select(
      start % cols,
      top + Math.floor(start / cols),
      end - start + 1,
    );
  }

  move(event: PointerEvent) {
    const p = this.press;
    if (!p) return;
    if (!p.dragging) {
      if (
        Math.hypot(
          event.clientX - p.event.clientX,
          event.clientY - p.event.clientY,
        ) < 4
      )
        return;
      p.dragging = true;
      this.previous = null;
      this.clear();
      if (!p.local) this.report("down", p.event);
      else this.anchor = p.cell;
    }
    if (!p.local) {
      if (event.type !== "pointerup") this.report("move", event);
      return;
    }
    // App scrolling has no absolute row IDs. Stay on the held grid, even
    // outside the canvas, instead of combining unrelated repaints.
    const cell = this.index(event);
    if (cell !== null) this.highlight(p.cell, cell);
  }

  finish(event: PointerEvent): "click" | "copy" | "app" {
    this.move(event);
    const p = this.press!;
    this.press = null;
    if (p.dragging) {
      if (p.local) {
        this.drag = { down: p.event, up: event };
        return "copy";
      }
      this.report("up", event);
      return "app";
    }
    const down = p.event;
    const prev = this.previous;
    this.previous = null;
    if (down.shiftKey && this.anchor !== null) {
      this.handed = false;
      this.highlight(this.anchor, p.cell);
      return "copy";
    }
    if (!down.shiftKey && !down.ctrlKey && !down.altKey && !down.metaKey) {
      const count =
        prev && prev.cell === p.cell && down.timeStamp - prev.at <= 500
          ? prev.count + 1
          : 1;
      if (count < 3)
        this.previous = { cell: p.cell, at: down.timeStamp, count };
      if (count >= 2) {
        const start = Math.floor(p.cell / this.term.cols) * this.term.cols;
        const range =
          count === 2
            ? terminalWordRange(this.term, p.cell)
            : [start, start + this.term.cols];
        if (range) {
          this.anchor = range[0];
          this.highlight(range[0], range[1] - 1);
        }
        return "copy";
      }
    }
    this.term.clickAtPress(down);
    return "click";
  }
}
