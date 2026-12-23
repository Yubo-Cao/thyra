import { expect, test } from "bun:test";
import { detectPromptBox } from "termglide/agents";
import {
  cellWidth,
  type EchoSnapshot,
  PredictiveEchoEngine,
} from "termglide/echo";
import { glyphsOf } from "../src/cells.js";
import { layout, WRAP_MARGIN, type WrapStyle } from "../src/wrap.js";
import recorded from "./multiline.json";

// Recorded from Claude Code 2.1.356 and Codex 0.179.0, one step per key: the
// key ("" deletes, "\n" breaks the line), the prompt's rows and the cursor.
type Step = [key: string, rows: string, row: number, col: number];
const runs = recorded as unknown as {
  style: WrapStyle;
  cols: number;
  steps: Step[];
}[];
const HEIGHT = 30;

function screen(
  { style, cols }: (typeof runs)[0],
  [, text, , col]: Step | [string, string, number, number],
) {
  const rule = "─".repeat(cols);
  const mark = style === "claude" ? "❯\u00a0" : "› ";
  const input = text.split("\n").map((r, i) => (i ? "  " : mark) + r);
  const below =
    style === "claude"
      ? [rule, "  ⏵⏵ auto mode on (shift+tab to cycle)"]
      : ["", "  ? for shortcuts"];
  const above = Array.from(
    { length: HEIGHT - input.length - 3 },
    (_, i) => `out ${i}`,
  );
  const rows = [...above, style === "claude" ? rule : "", ...input, ...below];
  const row = HEIGHT - 3;
  const cells = (y: number) => {
    const cells = Array.from(
      new Intl.Segmenter().segment(rows[y]),
      ({ segment }) => ({
        text: segment,
        width: cellWidth(segment),
        muted: false,
        inverse: false,
      }),
    );
    let x = cells.reduce((n, c) => n + c.width, 0);
    for (; x < cols; x++)
      cells.push({ text: " ", width: 1, muted: false, inverse: false });
    if (y === row && style === "claude") {
      x = 0;
      for (const cell of cells) {
        if (x === col + 2) cell.inverse = true;
        x += cell.width;
      }
    }
    return cells;
  };
  const box = detectPromptBox(rows, {
    cols,
    cursorRow: row,
    cursorCol: col + 2,
  })!;
  const snapshot: EchoSnapshot = {
    row,
    col: col + 2,
    cols,
    height: HEIGHT,
    kind: "agent",
    box,
    cursorVisible: style === "codex",
    alternateScreen: true,
    mouseReporting: style === "claude",
    cells: cells(row),
    lines: Array.from({ length: box.inputBottom - box.inputTop + 1 }, (_, i) =>
      cells(box.inputTop + i),
    ),
  };
  return { rows, snapshot };
}

test("lays prompts out as the agents do", () => {
  for (const { style, cols, steps } of runs) {
    let text = "";
    for (const [key, rows, row, col] of steps) {
      text = key ? text + key : Array.from(text).slice(0, -1).join("");
      const laid = layout(
        glyphsOf(text)!,
        cols - 2 - WRAP_MARGIN[style],
        style,
      )!;
      expect(
        laid.rows
          .map((r) =>
            r
              .map((g) => g.text)
              .join("")
              .trimEnd(),
          )
          .join("\n"),
      ).toBe(rows);
      expect([laid.row, laid.col]).toEqual([row, col]);
    }
  }
});

test("predicts line breaks and wraps while the screen is several keys behind", () => {
  let painted = 0;
  let steps = 0;
  for (const run of runs)
    for (const lag of [1, 3, 8]) {
      const echo = new PredictiveEchoEngine();
      const at = (i: number): Step => run.steps[i] ?? ["", "", 0, 0];
      run.steps.forEach(([key], i) => {
        const now = i * 100;
        const seen = screen(run, at(Math.max(-1, i - lag)));
        echo.ack(i - lag, now);
        echo.reconcile(seen.snapshot, now);
        const overlay = key
          ? echo.insert(key, seen.snapshot, now, 50, i)
          : echo.backspace(seen.snapshot, now, 50, i);
        steps++;
        if (!overlay) return;
        painted++;
        const rows = seen.rows.slice();
        for (const { row, source, col, text } of overlay.rows) {
          let left = "";
          let x = 0;
          if (source !== null)
            for (const c of new Intl.Segmenter().segment(seen.rows[source])) {
              if (x >= col && (col || text)) break;
              left += c.segment;
              x += cellWidth(c.segment);
            }
          rows[row] = left.padEnd(left.length + Math.max(0, col - x)) + text;
        }
        const want = screen(run, at(i));
        const size = want.snapshot.lines!.length;
        expect(
          rows.slice(HEIGHT - 2 - size, HEIGHT - 2).map((r) => r.trimEnd()),
        ).toEqual(
          want.rows
            .slice(HEIGHT - 2 - size, HEIGHT - 2)
            .map((r) => r.trimEnd()),
        );
        expect(overlay.cursorRow).toBe(HEIGHT - 3);
        expect(overlay.cursorCol).toBe(want.snapshot.col);
      });
    }
  expect(painted).toBeGreaterThan(steps * 0.95);
});
