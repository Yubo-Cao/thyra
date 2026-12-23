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

// Recorded from Claude Code 2.1.356, Codex 0.179.0 and Cursor 2026.12.15, one
// step per key: the key ("" deletes, "\n" breaks the line), the prompt's rows and the cursor.
type Step = [key: string, rows: string, row: number, col: number];
const runs = recorded as unknown as {
  style: WrapStyle;
  cols: number;
  steps: Step[];
}[];
const HEIGHT = 30;

function screen(
  { style, cols }: (typeof runs)[0],
  step: Step | [string, string, number, number],
) {
  if (style === "cursor") return cursorScreen(cols, step);
  const [, text, , col] = step;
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

/** Cursor draws in the main screen's flow and parks the hidden cursor below. */
function cursorScreen(cols: number, [, text, row, col]: Step) {
  const input = text.split("\n").map((r, i) => (i ? "    " : "  → ") + r);
  const rows = [
    ...Array.from({ length: 5 }, (_, i) => `out ${i}`),
    " " + "▄".repeat(cols - 2),
    ...input,
    " " + "▀".repeat(cols - 2),
    "  Gemini Neon 300K High",
    "  /var/tmp/work",
  ];
  const parked = rows.length;
  while (rows.length < HEIGHT) rows.push("");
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
    x = 0;
    for (const cell of cells) {
      if (y === 6 + row && x === 4 + col) cell.inverse = true;
      x += cell.width;
    }
    return cells;
  };
  const box = detectPromptBox(rows, { cols, cursorRow: parked, cursorCol: 0 })!;
  const snapshot: EchoSnapshot = {
    row: parked,
    col: 0,
    cols,
    height: HEIGHT,
    kind: "agent",
    box,
    cursorVisible: false,
    cells: cells(parked),
    lines: input.map((_, i) => cells(6 + i)),
  };
  return { rows, snapshot, cursor: [6 + row, 4 + col] };
}

/** Cursor gives back a row it no longer needs one frame late. */
const settled = ({ style }: { style: string }, [, text, row]: Step) =>
  style !== "cursor" || text.split("\n").length === row + 1;

test("lays prompts out as the agents do", () => {
  for (const run of runs) {
    const { style, cols, steps } = run;
    let text = "";
    for (const step of steps) {
      const [key, rows, row, col] = step;
      text = key ? text + key : Array.from(text).slice(0, -1).join("");
      if (!settled(run, step)) continue;
      const laid = layout(
        glyphsOf(text)!,
        cols - (style === "cursor" ? 4 : 2) - WRAP_MARGIN[style],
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
        if (!settled(run, at(i)) || !settled(run, at(Math.max(-1, i - lag))))
          return;
        const want = screen(run, at(i));
        if ("cursor" in want) {
          // The whole screen: what is below the box moves with it.
          expect(rows.map((r) => r.trimEnd())).toEqual(
            want.rows.map((r) => r.trimEnd()),
          );
          expect([overlay.cursorRow, overlay.cursorCol]).toEqual(want.cursor);
          return;
        }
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

test("composing text is laid out where it will be committed", () => {
  const run = { style: "claude" as const, cols: 40, steps: [] };
  const seen = screen(run, ["", "说：", 0, 4]).snapshot;
  const echo = new PredictiveEchoEngine();
  const draft = () =>
    echo.overlay?.composing.map(({ row, col, text }) => [row, col, text]);
  echo.compose("nin", seen, 0);
  expect(draft()).toEqual([[27, 6, "nin"]]);
  expect(echo.deadline).toBeNull();
  echo.compose("", seen, 10);
  expect(echo.overlay).toBeNull();
  echo.insert("您", seen, 10, 200);
  // The screen has yet to show it.
  echo.compose("hao", seen, 20);
  expect(draft()).toEqual([[27, 8, "hao"]]);
  expect(echo.overlay?.text).toBe("您hao");
  echo.compose("", seen, 30);
  echo.insert("好", seen, 30, 200);
  expect(echo.overlay?.text).toBe("您好");

  // Dictation revises a sentence that wraps, and the box grows with it.
  const said = "这一句话说得很长所以一行放不下它需要折行";
  echo.compose(said, seen, 40);
  expect(draft()).toEqual([
    [26, 10, said.slice(0, 14)],
    [27, 2, said.slice(14)],
  ]);
  echo.compose("短", seen, 50);
  expect(draft()).toEqual([[27, 10, "短"]]);
  echo.compose("", seen, 60);
  expect(echo.overlay?.text).toBe("您好");

  // Input that cannot be followed is on its way: the place is not known.
  echo.reset(100);
  expect(echo.compose("a", seen, 110)).toBeNull();
});
