import { expect, test } from "bun:test";
import {
  cellWidth,
  columns,
  echoEnabled,
  PredictiveEchoEngine,
  type EchoSnapshot,
} from "termglide/echo";
import { detectPromptBox } from "termglide/agents";
import capture from "./claude-fullscreen.json";

function cells(text: string, muted = false, inverse = false) {
  return Array.from(new Intl.Segmenter().segment(text), ({ segment }) => ({
    text: segment,
    width: cellWidth(segment),
    muted,
    inverse,
  }));
}
function line(text: string, props: Partial<EchoSnapshot> = {}): EchoSnapshot {
  return {
    row: 1,
    col: columns(text),
    cols: 80,
    cells: cells(text),
    kind: "shell",
    cursorVisible: true,
    ...props,
  };
}
const agent = (text: string, props: Partial<EchoSnapshot> = {}) =>
  line(text, { kind: "agent", ...props });

test("Claude Code full-screen capture, hidden inverse block after wide continuation", () => {
  const { input, row, col, cols, cursorVisible, inverseCol } = capture;
  const rule = "─".repeat(cols);
  const rows = [
    ...Array<string>(row - 2).fill(""),
    rule,
    ...input,
    rule,
    "  ⏵⏵ auto mode on",
  ];
  const box = detectPromptBox(rows, { cols, cursorRow: row, cursorCol: col });
  expect(box).toMatchObject({
    currentText: "你好\n第二行",
    inputTop: 20,
    inputBottom: 21,
  });
  const echo = new PredictiveEchoEngine();
  function snapshot(text: string, r = row) {
    const content = cells(text).flatMap((c) =>
      c.width === 2 ? [c, { ...c, text: "", width: 0 }] : [c],
    );
    return agent(text, {
      row: r,
      cols,
      cursorVisible,
      alternateScreen: true,
      mouseReporting: true,
      box,
      cells: [...content, ...cells(" ", false, true)],
    });
  }
  const screen = snapshot(input[1]);
  expect(screen.cells[inverseCol].inverse).toBe(true);
  expect(echo.insert("中文", screen, 0)).toEqual({
    row,
    col,
    text: "中文",
    width: 4,
    eraseCols: 0,
    cursorCol: 12,
    blockCursor: true,
  });
  expect(echo.reconcile(screen, 80)?.text).toBe("中文");
  expect(echo.reconcile(snapshot(input[1] + "中"), 100)).toMatchObject({
    text: "文",
    col: 10,
    width: 2,
  });
  expect(echo.reconcile(snapshot(input[1] + "中文"), 130)).toBeNull();
  expect(echo.backspace(screen, 150)).toMatchObject({
    col: 6,
    eraseCols: 2,
    cursorCol: 6,
    blockCursor: true,
  });
  echo.reset();
  expect(echo.insert("a", snapshot(input[0], 20), 160)).toMatchObject({
    col: 6,
    cursorCol: 7,
  });
  for (const bad of [
    { box: null },
    { row: 22 },
    { cursorVisible: false, cells: cells(input[1] + " ") },
    { kind: "shell" as const },
    { box: { ...box!, selectionActive: true } },
  ]) {
    echo.reset();
    expect(echo.insert("a", { ...screen, ...bad }, 200)).toBeNull();
  }
});
test("hidden cursor needs an inverse cell, and inverse real text stays protected", () => {
  const echo = new PredictiveEchoEngine();
  for (const tail of [cells(" "), cells("x", false, true), []]) {
    expect(
      echo.insert(
        "a",
        agent("❯\u00a0", {
          cursorVisible: false,
          cells: [...cells("❯\u00a0"), ...tail],
        }),
        1,
      ),
    ).toBeNull();
  }
  const hint = agent("❯\u00a0", {
    cursorVisible: false,
    cells: [
      ...cells("❯\u00a0"),
      ...cells("T", false, true),
      ...cells("ry this", true),
    ],
  });
  expect(echo.insert("a", hint, 10)?.blockCursor).toBe(true);
  expect(echo.reconcile({ ...hint, cells: cells("❯\u00a0 ") }, 20)).toBeNull();
});
test("Codex placeholder and status are not acknowledgments", () => {
  const echo = new PredictiveEchoEngine();
  const hint = agent("› ", {
    cells: [...cells("› "), ...cells("Ask Codex to do anything", true)],
  });
  expect(echo.insert("Ask me", hint, 1)?.blockCursor).toBe(false);
  expect(echo.reconcile(hint, 20)?.text).toBe("Ask me");
  expect(
    echo.reconcile(
      agent("› Ask", { cells: cells("› Ask          shift+tab") }),
      50,
    )?.text,
  ).toBe(" me");
  expect(echo.reconcile(agent("› bad"), 60)).toBeNull();
});
test("wide graphemes, narrow ambiguous characters, emoji and NFC", () => {
  const echo = new PredictiveEchoEngine();
  expect(columns("中é·Ω─🚀👩‍💻🇨🇳1️⃣")).toBe(14);
  expect(
    echo.insert("中e\u0301🚀", line("中文$ ", { cols: 10 }), 0),
  ).toMatchObject({ col: 6, width: 3, text: "中é", cursorCol: 9 });
  expect(echo.reconcile(line("中文$ 中", { cols: 10 }), 10)?.text).toBe("é");
  expect(echo.backspace(line("中文$ 中", { cols: 10 }), 20)).toBeNull();
  echo.reset();
  expect(echo.insert("👩‍💻", line("$ "), 1)?.width).toBe(2);
  expect(echo.backspace(line("$ "), 2)).toBeNull();
});
test("typed, partial and batched replies with trimmed spaces", () => {
  const echo = new PredictiveEchoEngine();
  for (const c of "echo ") echo.insert(c, line("$ "), 0);
  expect(echo.overlay?.text).toBe("echo ");
  expect(echo.reconcile(line("$ e"), 100)?.text).toBe("cho ");
  expect(echo.reconcile(line("$ ec"), 110)?.text).toBe("ho ");
  expect(echo.insert("s", line("$ ec"), 120)?.text).toBe("ho s");
  expect(echo.reconcile(line("$ echo", { col: 7 }), 200)?.text).toBe("s");
  expect(echo.reconcile(line("$ echo s"), 250)).toBeNull();
  expect(echo.deadline).toBeNull();
});
test("coalesced edits, erase and replacement", () => {
  const echo = new PredictiveEchoEngine();
  echo.insert("ho", line("$ ec"), 0);
  expect(echo.backspace(line("$ ec"), 1)?.text).toBe("h");
  expect(echo.reconcile(line("$ ech"), 20)).toBeNull();
  expect(echo.insert("x", line("$ ech"), 30)?.text).toBe("x");
  expect(echo.reconcile(line("$ echx"), 40)).toBeNull();
  echo.backspace(line("$ echo"), 50);
  expect(echo.backspace(line("$ echo"), 60)).toMatchObject({
    col: 4,
    text: "",
    eraseCols: 2,
    cursorCol: 4,
  });
  expect(echo.insert("it", line("$ echo"), 70)).toMatchObject({
    col: 4,
    text: "it",
    eraseCols: 2,
  });
  expect(echo.reconcile(line("$ ec"), 80)).toMatchObject({
    text: "it",
    eraseCols: 0,
  });
  expect(echo.reconcile(line("$ ecit"), 90)).toBeNull();
  expect(echo.backspace(line("$ "), 100)).toBeNull();
  expect(echo.backspace(agent("› [Image #1]"), 110)).toBeNull();
});
test("protect shell and agent input floors, mid-line text and secret prompts", () => {
  const echo = new PredictiveEchoEngine();
  for (const text of [
    "Password: ",
    "Token> ",
    "editor text",
    "PIN> ",
    "foo > ",
    "❯ 1. Yes",
    "cost is $ ",
    "[sudo] $ ",
    "verification code> ",
    "OTP> ",
    "Secret> ",
    "passphrase> ",
  ]) {
    expect(echo.insert("x", line(text), 0)).toBeNull();
  }
  for (const text of [
    "❯\u00a01. Yes",
    "› 2) Continue",
    "› [Y/n]",
    "› password: ",
    "  draft",
  ])
    expect(echo.insert("x", agent(text), 0)).toBeNull();
  for (const props of [
    { col: 6 },
    { col: 5 },
    { cursorVisible: false },
    { alternateScreen: true },
    { mouseReporting: true },
  ]) {
    expect(echo.insert("x", line("❯ echo  hello", props), 1)).toBeNull();
  }
  for (const text of [
    "~/d/p/config ❯ ",
    "yubo@kitu ~/config $ ",
    "# ",
    "% ",
    "$ ",
  ]) {
    const prompt = line(text, { cells: cells(text + "       04:33") });
    expect(echo.insert("ls", prompt, 2)?.text).toBe("ls");
    expect(echo.backspace(prompt, 3)?.text).toBe("l");
    expect(echo.backspace(prompt, 4)).toBeNull();
    expect(echo.backspace(prompt, 5)).toBeNull();
    expect(echo.deadline).toBeNull();
  }
  const suggestion = line("❯ git st", {
    cells: [
      ...cells("❯ git st"),
      ...cells("atus", true),
      ...cells("       04:33"),
    ],
  });
  expect(echo.insert("a", suggestion, 6)?.col).toBe(8);
});
test("first-character commands, unsupported edits and wrap", () => {
  const echo = new PredictiveEchoEngine();
  for (const ch of ["!", "?"])
    expect(echo.insert(ch, agent("› "), 0)).toBeNull();
  for (const ch of ["/", "@", "#", "0", "9", "a!?"]) {
    expect(echo.insert(ch, agent("› "), 1)?.text).toBe(ch);
    echo.reset();
  }
  for (const ch of [
    "\n",
    "\r",
    "\t",
    "\x03",
    "\x1b[A",
    "\x7f",
    "a\nb",
    "\u2028",
    "",
  ]) {
    echo.insert("abc", line("$ "), 10);
    expect(echo.insert(ch, line("$ "), 15)).toBeNull();
  }
  expect(echo.insert("a", line("$ ", { cols: 3 }), 20)).toBeNull();
  const box = detectPromptBox(["┌────────┐", "│ >      │", "└────────┘"], {
    cursorCol: 4,
    cursorRow: 1,
  });
  expect(
    echo.insert("12345", agent("│ > ", { box, cells: cells("│ >      │") }), 30)
      ?.text,
  ).toBe("1234");
});
test("unexpected cursor movement, divergent prefix and geometry changes reset", () => {
  const echo = new PredictiveEchoEngine();
  for (const next of [
    line("$ ax"),
    line("$ x", { col: 2 }),
    line("$ abcdef"),
    line("$"),
    line("$ ", { row: 0 }),
    line("$ ", { cols: 60 }),
    line("$ ", { cursorVisible: false }),
    null,
  ]) {
    echo.insert("abc", line("$ "), 0);
    expect(echo.reconcile(next, 10)).toBeNull();
    expect(echo.deadline).toBeNull();
  }
});
test("oldest unconfirmed edit sets the deadline", () => {
  const echo = new PredictiveEchoEngine();
  echo.insert("a", line("$ "), 10);
  echo.insert("b", line("$ "), 300, 600);
  expect(echo.deadline).toBe(1610);
  echo.reconcile(line("$ a"), 500);
  expect(echo.deadline).toBe(2700);
  expect(echo.expire(2699)?.text).toBe("b");
  expect(echo.expire(2700)).toBeNull();
  expect(echo.deadline).toBeNull();
});
test("web hysteresis uses strict on and inclusive hold thresholds", () => {
  expect(echoEnabled("auto", 60, false)).toBe(false);
  expect(echoEnabled("auto", 61, false)).toBe(true);
  expect(echoEnabled("automatic", 40, true)).toBe(true);
  expect(echoEnabled("auto", 39, true)).toBe(false);
  expect(echoEnabled("auto", null, true)).toBe(false);
  expect(echoEnabled("on", null)).toBe(true);
  expect(echoEnabled("always", 0)).toBe(true);
  expect(echoEnabled("off", 1000)).toBe(false);
});
test("a long committed IME string clips at the last available column", () => {
  const echo = new PredictiveEchoEngine();
  expect(
    echo.insert("中".repeat(90), agent("› ", { cols: 143 }), 0),
  ).toMatchObject({ text: "中".repeat(70), width: 140, cursorCol: 142 });
  expect(
    echo.reconcile(agent("› " + "中".repeat(65), { cols: 143 }), 30)?.width,
  ).toBe(10);
});
test("an empty-looking line with a right-aligned secret prompt is unsafe", () => {
  const echo = new PredictiveEchoEngine();
  expect(
    echo.insert("a", line("$ ", { cells: cells("$     Password: ") }), 5),
  ).toBeNull();
});

test("typing about secrets keeps predicting", () => {
  for (const text of ["❯\u00a0rotate the API token ", "❯\u00a0my password"]) {
    const echo = new PredictiveEchoEngine();
    expect(echo.insert("a", agent(text), 0)?.text).toBe("a");
  }
  const shell = new PredictiveEchoEngine();
  expect(shell.insert("a", line("$ pass show token "), 0)?.text).toBe("a");
});
