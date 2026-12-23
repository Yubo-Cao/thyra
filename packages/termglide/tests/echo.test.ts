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
  expect(echo.insert("中文", screen, 0)).toMatchObject({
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
  echo.reset();
  const hint = agent("❯\u00a0", {
    cursorVisible: false,
    cells: [
      ...cells("❯\u00a0"),
      ...cells("T", false, true),
      ...cells("ry this", true),
    ],
  });
  expect(echo.insert("a", hint, 10)?.blockCursor).toBe(true);
  echo.reconcile({ ...hint, cells: cells("❯\u00a0 ") }, 20);
  expect(echo.expire(echo.deadline!)).toBeNull();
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
  // Not what was typed: wait for the redraw to finish, then give up.
  expect(echo.reconcile(agent("› bad"), 60)?.text).toBe("Ask me");
  expect(echo.reconcile(agent("› bad"), 900)).toBeNull();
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
    echo.reset();
    const prompt = line(text, { cells: cells(text + "       04:33") });
    expect(echo.insert("ls", prompt, 2)?.text).toBe("ls");
    expect(echo.backspace(prompt, 3)?.text).toBe("l");
    expect(echo.backspace(prompt, 4)).toBeNull();
    expect(echo.backspace(prompt, 5)).toBeNull();
    expect(echo.deadline).toBeNull();
  }
  echo.reset();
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
  echo.reset();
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
    echo.reset();
    echo.insert("abc", line("$ "), 10);
    expect(echo.insert(ch, line("$ "), 15)).toBeNull();
  }
  echo.reset();
  expect(echo.insert("a", line("$ ", { cols: 3 }), 20)).toBeNull();
  echo.reset();
  const box = detectPromptBox(["┌────────┐", "│ >      │", "└────────┘"], {
    cursorCol: 4,
    cursorRow: 1,
  });
  expect(
    echo.insert("12345", agent("│ > ", { box, cells: cells("│ >      │") }), 30)
      ?.text,
  ).toBe("1234");
});
test("a screen that fits nothing typed is given time, then dropped", () => {
  for (const next of [
    line("$ ax"),
    line("$ x", { col: 2 }),
    line("$ abcdef"),
    line("$"),
    line("$ ", { cursorVisible: false }),
    null,
  ]) {
    const echo = new PredictiveEchoEngine();
    echo.insert("abc", line("$ "), 0);
    expect(echo.reconcile(next, 10)).not.toBeNull();
    const deadline = echo.deadline!;
    expect(deadline).toBeLessThan(400);
    expect(echo.expire(deadline)).toBeNull();
  }
  const echo = new PredictiveEchoEngine();
  echo.insert("abc", line("$ "), 0);
  // The box moved: the prediction moves with it.
  expect(echo.reconcile(line("$ ", { row: 0 }), 10)?.row).toBe(0);
  expect(echo.reconcile(line("$ ", { cols: 60 }), 20)).toBeNull();
});
test("an ignored edit goes once nothing has moved for a while", () => {
  const echo = new PredictiveEchoEngine();
  echo.insert("a", line("$ "), 10);
  echo.insert("b", line("$ "), 300);
  expect(echo.deadline).toBe(1610);
  // The screen keeps up, slowly.
  echo.reconcile(line("$ a"), 1500);
  expect(echo.deadline).toBe(3100);
  expect(echo.expire(3099)?.text).toBe("b");
  expect(echo.expire(3100)).toBeNull();

  // Not even delivered yet: wait for the acknowledgement.
  const far = new PredictiveEchoEngine();
  far.ack(1, 0);
  far.insert("a", line("$ "), 10, 100, 2);
  expect(far.expire(5000)?.text).toBe("a");
  far.ack(2, 5000);
  expect(far.deadline).toBe(6600);
});
test("typing goes on from what is on its way, not from the screen", () => {
  const echo = new PredictiveEchoEngine();
  // An unpredicted key, then text, while the screen still shows the past.
  echo.reset(0);
  expect(echo.insert("x", line("$ old"), 10, 100)).toBeNull();
  expect(echo.insert("y", line("$ old"), 60, 100)).toBeNull();
  // Its effect lands with the first of the two letters.
  expect(echo.reconcile(line("$ newx"), 330)?.text).toBe("y");
  expect(echo.reconcile(line("$ newxy"), 360)).toBeNull();

  // A stalled program: the edits are hidden, never forgotten.
  const stalled = new PredictiveEchoEngine();
  stalled.insert("ab", line("$ "), 0, 100);
  expect(stalled.expire(1600)).toBeNull();
  expect(stalled.insert("c", line("$ "), 1700, 100)).toBeNull();
  expect(stalled.reconcile(line("$ a"), 1750)?.text).toBe("bc");
});

/** A program that shows each edit late and redraws its line in steps. */
function simulate(seed: number, stall: boolean, acks: boolean) {
  const random = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const prompt = "❯\u00a0";
  const echo = new PredictiveEchoEngine();
  const show = (text: string, col = columns(prompt + text)) =>
    agent(prompt + text, { col, cells: cells(prompt + text) });
  let typed = "";
  let screen = show("");
  const frames: { at: number; screen?: EchoSnapshot; seq?: number }[] = [];
  let last = 0;
  let hidden = 0;
  let wrong = 0;
  let checks = 0;
  const painted = () => {
    const o = echo.overlay;
    checks++;
    if (!o) {
      const text = screen.cells.map((c) => c.text).join("");
      if (text.trimEnd() !== (prompt + typed).trimEnd()) hidden++;
      return;
    }
    let left = "";
    let x = 0;
    for (const c of screen.cells) {
      if (x >= o.col) break;
      left += c.text;
      x += c.width;
    }
    if ((left + o.text).trimEnd() !== (prompt + typed).trimEnd()) wrong++;
  };
  let key = 100;
  let seq = 0;
  for (let now = 0; now < 20000; now += 5) {
    while (frames.length && frames[0].at <= now) {
      const next = frames.shift()!;
      if (next.seq) echo.ack(next.seq, now);
      screen = next.screen ?? screen;
      echo.reconcile(screen, now);
      painted();
    }
    if (echo.deadline !== null && now >= echo.deadline) echo.expire(now);
    if (now < key || now > 17000) continue;
    const before = typed;
    seq++;
    if (random() < 0.12 && typed) {
      typed = Array.from(typed).slice(0, -1).join("");
      echo.backspace(screen, now, 100, seq);
    } else if (columns(typed) < 60) {
      const ch = ["a", "b", " ", "中", "s"][Math.floor(random() * 5)];
      typed += ch;
      echo.insert(ch, screen, now, 100, seq);
    } else {
      typed = "";
      echo.reset(now, seq);
    }
    painted();
    // Pauses now and then, and bursts far quicker than a round trip.
    key = now + (random() < 0.1 ? 900 : 20 + random() * 120);
    const busy = stall && random() < 0.03 ? 900 : 0;
    // With acknowledgements the link may be as uneven as it likes.
    const link = acks ? 80 + random() * 400 : 80 + random() * 60;
    let at = Math.max(last, now + link + busy);
    if (random() < 0.3) {
      // Cleared or half drawn, or the cursor lags behind the text.
      const half = random() < 0.5 ? "" : before.slice(0, 1);
      frames.push({ at, screen: show(half) });
      at += 5 + random() * 15;
    }
    frames.push({ at, screen: show(typed) });
    if (acks) frames.push({ at: (at += 50), seq });
    last = at;
  }
  return { wrong, hidden: hidden / checks, left: echo.overlay };
}
test("what is painted is always what was typed, whatever the redraws show", () => {
  for (let seed = 1; seed <= 60; seed++)
    for (const acks of [false, true])
      for (const stall of [false, true]) {
        const { wrong, hidden, left } = simulate(seed, stall, acks);
        expect(wrong).toBe(0);
        if (!stall) expect(hidden).toBeLessThan(acks ? 0.2 : 0.12);
        expect(left).toBeNull();
      }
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
