/// <reference types="bun-types" />
import { expect, test } from "bun:test";
import { detectPromptBox } from "./agents.js";
import { columns, glyphsOf } from "./cells.js";
import {
  echoCommand,
  PredictiveEchoEngine,
  type EchoSnapshot,
} from "./echo.js";

function cells(text: string, muted = false) {
  return glyphsOf(text)!.flatMap((glyph) => {
    const cell = { ...glyph, muted, inverse: false };
    return cell.width === 2 ? [cell, { ...cell, text: "", width: 0 }] : [cell];
  });
}
function prompt(
  left: string,
  tail = "",
  extra: Partial<EchoSnapshot> = {},
): EchoSnapshot {
  return {
    kind: "shell",
    row: 3,
    col: columns(left),
    cols: 80,
    cells: cells(left + tail),
    cursorVisible: true,
    ...extra,
  };
}

test("insert and backspace shift the tail through partial and batched redraws", () => {
  const e = new PredictiveEchoEngine();
  const screen = prompt("$ ca", "t file");
  expect(e.insert("rs", screen, 0, 120, 1)).toMatchObject({
    col: 4,
    text: "rst file",
    cursorCol: 6,
    width: 8,
    eraseCols: 6,
  });
  expect(e.reconcile(prompt("$ car", "t file"), 90)).toMatchObject({
    col: 5,
    text: "st file",
    cursorCol: 6,
  });
  expect(e.reconcile(prompt("$ cars", "t file"), 120)).toBeNull();
  expect(e.deadline).toBeNull();
  expect(e.backspace(screen, 150)).toMatchObject({
    col: 3,
    text: "t file",
    width: 6,
    eraseCols: 7,
    cursorCol: 3,
  });
  expect(e.reconcile(prompt("$ c", "t file"), 210)).toBeNull();
});

test("movement, forward delete and backspace are by grapheme, not code unit", () => {
  const e = new PredictiveEchoEngine();
  const s = prompt("中文$ a中", "👩‍💻é");
  expect(e.move("right", s, 0)?.cursorCol).toBe(11);
  expect(e.move("end", s, 1)?.cursorCol).toBe(12);
  expect(e.move("home", s, 2)?.cursorCol).toBe(6);
  expect(e.move("left", s, 3)?.cursorCol).toBe(6);
  expect(e.move("right", s, 4)?.cursorCol).toBe(7);
  expect(e.deleteForward(s, 5)).toMatchObject({
    text: "👩‍💻é",
    cursorCol: 7,
    cursorGlyph: { text: "👩‍💻", width: 2 },
  });
  expect(e.move("right", s, 6)?.cursorCol).toBe(9);
  expect(e.backspace(s, 7)).toMatchObject({ text: "é", cursorCol: 7 });
  expect(e.insert("e\u0301你", s, 8)).toMatchObject({
    text: "é你é",
    cursorCol: 10,
  });
  expect(e.reconcile(prompt("中文$ aé你", "é"), 100)).toBeNull();
});

test("split accents, regional indicators and joined emoji stay atomic", () => {
  const e = new PredictiveEchoEngine();
  const s = prompt("$ ", "x");
  e.insert("e", s, 0);
  expect(e.insert("\u0301", s, 1)).toMatchObject({ text: "éx", cursorCol: 3 });
  for (const part of ["👩", "🏽", "\u200d", "💻", "🇨", "🇳"])
    e.insert(part, s, 2);
  expect(e.overlay).toMatchObject({ text: "é👩🏽‍💻🇨🇳x", cursorCol: 7 });
  expect(e.backspace(s, 3)?.text).toBe("é👩🏽‍💻x");
  expect(e.backspace(s, 4)?.text).toBe("éx");
});

test("variation selectors can change the width of a pending cell", () => {
  const e = new PredictiveEchoEngine();
  const s = prompt("$ ", "中");
  expect(e.insert("⌚", s, 0)?.cursorCol).toBe(4);
  expect(e.insert("\ufe0e", s, 1)).toMatchObject({
    cursorCol: 3,
    text: "⌚︎中",
    width: 3,
  });
  expect(e.insert("❤‍🔥", s, 2)?.cursorCol).toBe(5);
  expect(e.reconcile(prompt("$ ⌚︎❤‍🔥", "中"), 100)).toBeNull();
  expect(e.deadline).toBeNull();
});

test("a no-op at the shell floor does not stall the next edit", () => {
  for (const edit of [
    "backspace",
    "home",
    "left",
    "word",
    "killStart",
  ] as const) {
    const e = new PredictiveEchoEngine();
    const s = prompt("$ ", "世界");
    expect(e.command(edit, s, 10, 300, 1)).toBeNull();
    expect(e.insert("你好", s, 11, 300, 2)).toMatchObject({
      text: "你好世界",
      cursorCol: 6,
    });
  }
});

test("application cursor keys are exact whole-key matches", () => {
  expect(echoCommand("\x1bOD")).toBe("left");
  expect(echoCommand("\x1bOC")).toBe("right");
  expect(echoCommand("\x1bOH")).toBe("home");
  expect(echoCommand("\x1bOF")).toBe("end");
  expect(echoCommand("\x1b[3~x")).toBeUndefined();
  expect(echoCommand("\x1b[1;5D")).toBeUndefined();
  expect(echoCommand("\x1b[<0;2;3M")).toBeUndefined();
});

test("Backspace after a pending Home keeps the tail's invisible trailing space", () => {
  const e = new PredictiveEchoEngine();
  const s = prompt("$ 🧩 ");
  e.move("home", s, 0, 220, 1);
  expect(e.backspace(s, 10, 220, 2)?.cursorCol).toBe(2);
  expect(e.insert("x é", s, 20, 220, 3)?.text).toBe("x é🧩 ");
  // When the cursor moves left, the VT no longer distinguishes the last
  // space from padding. The confirmed model still knows that it is input.
  const home = prompt("$ ", "🧩");
  e.ack(2, 200);
  expect(e.reconcile(home, 200)?.text).toBe("x é🧩 ");
  expect(e.move("end", home, 210, 220, 4)?.cursorCol).toBe(8);
  expect(e.insert("中", home, 215, 220, 5)?.text).toBe("x é🧩 中");
});

test("kill commands keep the prompt and operate on previously predicted edits", () => {
  const e = new PredictiveEchoEngine();
  const s = prompt("y@host ~/src $ git 中文👩‍💻  ", "--file");
  const start = columns("y@host ~/src $ ");
  expect(e.deleteWord(s, 0)).toMatchObject({
    cursorCol: start + 4,
    text: "--file",
  });
  expect(e.killLine("start", s, 1)).toMatchObject({
    cursorCol: start,
    text: "--file",
  });
  expect(e.insert("cat ", s, 2)?.text).toBe("cat --file");
  expect(e.killLine("end", s, 3)).toMatchObject({
    cursorCol: start + 4,
    text: "cat ",
  });
  expect(e.insert("README", s, 4)?.text).toBe("cat README");
  expect(e.reconcile(prompt("y@host ~/src $ cat README"), 70)).toBeNull();
});

test("mid-line IME preedit moves the tail and reset never revives the draft", () => {
  const e = new PredictiveEchoEngine();
  const s = prompt("$ a", "b");
  expect(e.compose("你好", s, 0)).toMatchObject({
    text: "你好b",
    cursorCol: 7,
    composing: [{ col: 3, row: 3, width: 4, text: "你好" }],
  });
  expect(e.compose("", s, 10)).toBeNull();
  expect(e.insert("好", s, 10)?.text).toBe("好b");
  e.compose("draft", s, 20);
  e.reset();
  expect(e.reconcile(s, 50)).toBeNull();
});

test("tail never consumes a prompt, muted completion, partial wide cell or margin", () => {
  const e = new PredictiveEchoEngine();
  const s = prompt("$ a", "", {
    cells: [...cells("$ at"), ...cells("est", true), ...cells("   11:00")],
  });
  const o = e.insert("中", s, 1)!;
  expect(o).toMatchObject({ text: "中t", width: 3, cursorCol: 5 });
  expect(o.rows[0]).toMatchObject({
    eraseCols: 4,
    tail: { col: 5, sourceCol: 3 },
  });
  expect(e.insert("12345", s, 2)?.text).toBe("中123t");
  e.reset();
  expect(e.insert("中", prompt("$ a", "bc", { cols: 7 }), 3)).toBeNull();
  e.reset();
  expect(e.insert("z", prompt("$ 中", "bc", { col: 3 }), 4)).toBeNull();
  e.reset();
  expect(
    e.insert(
      "x",
      prompt("$ a", "", {
        cells: [...cells("$ a"), ...cells("rgb", true), ...cells("  text")],
      }),
      5,
    )?.text,
  ).toBe("xrgb  text");
});

test("a narrowing gap during partial handover does not turn the right prompt into a tail", () => {
  const e = new PredictiveEchoEngine();
  e.insert("123", prompt("$ ", "    time"), 0);
  expect(e.reconcile(prompt("$ 12", "  time"), 50)?.text).toBe("3");
  expect(e.reconcile(prompt("$ 123", " time"), 100)).toBeNull();
  expect(e.insert("x", prompt("$ 123", " time"), 101)).toBeNull();
});

test("Home across known indentation does not invent a right prompt", () => {
  const e = new PredictiveEchoEngine();
  e.move("home", prompt("$ a    世界"), 0);
  const s = prompt("$ ", "a    世界");
  expect(e.reconcile(s, 100)).toBeNull();
  expect(e.deadline).toBeNull();
  expect(e.insert("x", s, 110)?.text).toBe("xa    世界");
});

test("modern prompt marks, decorated prefixes and shell floors", () => {
  for (const mark of [
    "➜ ",
    "λ ",
    "» ",
    "❯ ",
    "› ",
    "$ ",
    "# ",
    "% ",
    "> ",
    "|> ",
    "a@host:/repo$ ",
    "C:\\Users\\dev> ",
    "PS C:\\Program Files> ",
    "[dev@host ~]$ ",
    "dev@host ~/repo (main)> ",
    "~/repo on main ❯ ",
    "╰─λ ",
    "➜  thyra ",
    "➜  repo git:(main) ✗ ",
  ]) {
    const e = new PredictiveEchoEngine();
    const s = prompt(mark + "x");
    expect(e.move("home", s, 0)?.cursorCol).toBe(columns(mark));
    expect(e.insert("yo", s, 10)?.text).toBe("yox");
  }
  for (const mark of ["dev@host:~/repo$ ", "~/repo on main ❯ ", "❯ "]) {
    const e = new PredictiveEchoEngine();
    const s = prompt(mark + "echo ❯ > ");
    expect(e.move("home", s, 0)?.cursorCol).toBe(columns(mark));
  }
  for (const text of ["cost is $ ", "foo > ", "just output", "x > y"]) {
    expect(new PredictiveEchoEngine().insert("x", prompt(text), 0)).toBeNull();
  }
});

test("sensitive prompts and TUIs forbid fresh, queued, and in-flight predictions", () => {
  for (const screen of [
    ...[
      "Password: ",
      "passphrase: ",
      "PIN: ",
      "OTP: ",
      "secret: ",
      "MFA: ",
      "API key: ",
      "verification code: ",
    ].flatMap((label) => [prompt("$ " + label), prompt("$ ", label)]),
    prompt("Token> "),
    prompt("Password$ "),
    prompt("$ Enter your password "),
    prompt("❯ OTP? "),
    prompt("$ Passphrase for key /tmp/key "),
    prompt("❯ 密码："),
    prompt("❯ 验证码："),
    prompt("$ ", "       Password: "),
    prompt("$ foo", "", { selectionActive: true }),
    prompt("$ foo", "", { alternateScreen: true }),
    prompt("❯ foo", "", { kind: "agent", alternateScreen: true }),
    prompt("$ foo", "", { mouseReporting: true }),
    prompt("› ", "1. Yes", { kind: "agent" }),
    prompt("❯ foo", "", {
      kind: "agent",
      box: {
        top: 2,
        bottom: 4,
        inputTop: 3,
        inputBottom: 3,
        selectionActive: true,
      },
    }),
  ]) {
    const e = new PredictiveEchoEngine();
    expect(e.insert("x", screen, 1)).toBeNull();
    expect(e.move("left", screen, 2)).toBeNull();
    expect(e.compose("x", screen, 3)).toBeNull();
    e.reset();
    e.insert("command", prompt("$ "), 4);
    expect(e.reconcile(screen, 5)).toBeNull();
    expect(e.insert("private", screen, 6)).toBeNull();
    expect(e.reconcile(prompt("$ "), 10)).toBeNull();
  }
});

test("inverse cursor over a real character moves without leaving its cell behind", () => {
  const e = new PredictiveEchoEngine();
  const s = prompt("❯ a", "bc", {
    kind: "agent",
    alternateScreen: true,
    cursorVisible: false,
    box: { top: 2, bottom: 4, inputTop: 3, inputBottom: 3, inputLeft: 2 },
  });
  const row = [...s.cells];
  row[3] = { ...row[3], inverse: true };
  const screen = { ...s, cells: row, lines: [row] };
  expect(e.move("right", screen, 0)).toMatchObject({
    text: "bc",
    col: 3,
    cursorCol: 4,
    cursorGlyph: { text: "c" },
    blockCursor: true,
  });
  expect(e.insert("中", screen, 10)?.text).toBe("b中c");
  e.reset();
  const ghost = [...row.slice(0, 4), ...cells("cdef", true)];
  expect(
    e.insert("x", { ...screen, cells: ghost, lines: [ghost] }, 20)?.text,
  ).toBe("xb");
});

test("acks disambiguate a coalesced round trip to the same cursor", () => {
  const e = new PredictiveEchoEngine();
  const s = prompt("$ a", "b");
  e.move("left", s, 1, 120, 1);
  expect(e.move("right", s, 2, 120, 2)).toBeNull();
  expect(e.pendingSince).toBe(1);
  e.ack(2, 110);
  expect(e.reconcile(s, 110)).toBeNull();
  expect(e.deadline).toBeNull();
  expect(e.insert("x", s, 111)?.text).toBe("xb");
});

test("a cancelled edit without acks expires without blocking a new burst", () => {
  const e = new PredictiveEchoEngine();
  const s = prompt("$ a", "b");
  e.move("left", s, 1, 120);
  expect(e.move("right", s, 2, 120)).toBeNull();
  const deadline = e.deadline!;
  expect(e.expire(deadline)).toBeNull();
  expect(e.deadline).toBeNull();
  expect(e.insert("x", s, deadline + 1)?.text).toBe("xb");
});

test("Enter and Tab release queued typing on a new prompt or confirmed no-op", () => {
  const e = new PredictiveEchoEngine();
  const s = prompt("$ ");
  e.reset(10, 1, s);
  expect(e.insert("a", s, 20, 300, 2)).toBeNull();
  expect(e.reconcile({ ...s, row: 4 }, 80)).toMatchObject({
    row: 4,
    text: "a",
  });
  e.reset(100, 3, s);
  expect(e.insert("b", s, 110, 300, 4)).toBeNull();
  e.ack(3, 120);
  expect(e.reconcile(s, 120)?.text).toBe("b");
  expect(e.reconcile(prompt("$ b"), 150)).toBeNull();
});

test("a presented ack after Enter never replays already consumed or hidden input", () => {
  for (const ack of [2, 3]) {
    const e = new PredictiveEchoEngine();
    const before = prompt("$ command");
    e.reset(0, 1, before);
    expect(e.insert("ignored", before, 10, 400, 2)).toBeNull();
    expect(e.insert("x", before, 20, 400, 3)).toBeNull();
    e.ack(ack, 150);
    const o = e.reconcile(prompt("$ ", "", { row: 4 }), 150);
    if (ack === 2) expect(o?.text).toBe("x");
    else {
      expect(o).toBeNull();
      expect(e.deadline).toBeNull();
    }
  }
});

test("a box at the viewport top cannot lift a wrapped row off screen", () => {
  const rule = "─".repeat(16);
  const line = "❯ 123456789012";
  const box = detectPromptBox([rule, line, rule], {
    cursorRow: 1,
    cursorCol: 14,
    cols: 16,
  });
  const s = prompt(line, "", {
    row: 1,
    kind: "agent",
    box,
    cols: 16,
    height: 30,
    alternateScreen: true,
    lines: [cells(line)],
  });
  expect(new PredictiveEchoEngine().insert("中", s, 0)).toBeNull();
  expect(new PredictiveEchoEngine().compose("中", s, 0)).toBeNull();
});

test("legacy framed input wraps within its own borders and keeps the real tail", () => {
  const e = new PredictiveEchoEngine();
  const rows = [
    "",
    "",
    "╭──────────────╮",
    "│ > abcdefghi  │",
    "╰──────────────╯",
  ];
  const box = detectPromptBox(rows, { cursorRow: 3, cursorCol: 12, cols: 16 });
  const s = prompt("│ > abcdefgh", "i  │", {
    cols: 16,
    height: 30,
    kind: "agent",
    alternateScreen: true,
    box,
    lines: [cells(rows[3])],
  });
  const o = e.insert("XY", s, 1)!;
  expect(o).toMatchObject({ cursorRow: 3, cursorCol: 4, frame: [0, 15] });
  expect(o.rows.map((row) => row.text)).toEqual(["", "XY", "i"]);
  for (const row of o.rows) expect(row.col + row.width).toBeLessThanOrEqual(14);
});
