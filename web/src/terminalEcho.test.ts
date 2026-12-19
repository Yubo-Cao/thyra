import { expect, test } from "bun:test";
import { agentEchoPrefix, TerminalEcho } from "./terminalEcho";
import type { TerminalBufferLine } from "./terminalEngine";

const line = (prefix: string) => ({
  prefix,
  row: 1,
  col: prefix.length,
  cols: 40,
});
const key = (text: string) => ({ key: "Char" as const, text, mods: 0 });
const bs = { key: "Backspace" as const, mods: 0 };

test("predicts immediately on recognized prompts and reconciles partial, batched, and mid-line replies", () => {
  const echo = new TerminalEcho();
  echo.type(line("$ "), key("e"));
  expect(echo.preview).toBe("e");
  expect(echo.diff).toEqual({ col: 2, text: "e", eraseCols: 0 });

  for (const c of "cho") echo.type(line("$ "), key(c));
  expect(echo.preview).toBe("echo");
  echo.observe(line("$ e"));
  expect(echo.preview).toBe("cho");
  echo.observe(line("$ ec"));
  expect(echo.preview).toBe("ho");
  echo.type(line("$ ec"), key(" "));
  expect(echo.preview).toBe("ho ");
  echo.observe(line("$ echo "));
  expect(echo.preview).toBe("");
  expect(echo.diff).toBeNull();
  echo.type(line("$ echo "), key("a"));
  expect(echo.preview).toBe("a");
  echo.observe(line("$ echo b"));
  expect(echo.active).toBe(false);

  // Resuming mid-line after an idle reset still predicts on a recognized prompt.
  echo.type(line("❯ git "), key("s"));
  expect(echo.diff).toEqual({ col: 6, text: "s", eraseCols: 0 });
});

test("predicts backspace on both pending and confirmed text and reconciles coalesced replies", () => {
  const echo = new TerminalEcho();
  // Pending chars + backspace before server echoes anything.
  for (const c of "ho") echo.type(line("$ ec"), key(c));
  echo.type(line("$ ec"), bs);
  expect(echo.diff).toEqual({ col: 4, text: "h", eraseCols: 0 });
  // Coalesced server reply lands on "$ ech", then user types "x".
  echo.observe(line("$ ech"));
  expect(echo.diff).toBeNull();
  echo.type(line("$ ech"), key("x"));
  expect(echo.diff).toEqual({ col: 5, text: "x", eraseCols: 0 });
  echo.observe(line("$ echx"));
  expect(echo.diff).toBeNull();

  // Backspace over already server-confirmed characters masks them immediately.
  echo.reset();
  echo.type(line("$ echo"), bs);
  echo.type(line("$ echo"), bs);
  expect(echo.diff).toEqual({ col: 4, text: "", eraseCols: 2 });
  // Typing replacement characters overlays the erased columns cleanly.
  echo.type(line("$ echo"), key("i"));
  echo.type(line("$ echo"), key("t"));
  expect(echo.diff).toEqual({ col: 4, text: "it", eraseCols: 2 });
  echo.observe(line("$ ec"));
  expect(echo.diff).toEqual({ col: 4, text: "it", eraseCols: 0 });
  echo.observe(line("$ ecit"));
  expect(echo.diff).toBeNull();

  // Never erases past the prompt floor.
  echo.reset();
  echo.type(line("$ "), bs);
  expect(echo.active).toBe(false);
  echo.type(line("$ a"), bs);
  expect(echo.diff).toEqual({ col: 2, text: "", eraseCols: 1 });
  echo.type(line("$ a"), bs);
  expect(echo.active).toBe(false);
});

test("never predicts secrets, unrecognized lines, wrapping, modified backspace, or non-ASCII", () => {
  const echo = new TerminalEcho();
  for (const prompt of [
    "Password: ",
    "Token> ",
    "editor text",
    "PIN> ",
    "foo > ",
    "❯ 1. Yes",
  ]) {
    echo.type(line(prompt), key("x"));
    expect(echo.active).toBe(false);
  }
  for (const c of "abcdef") echo.type(line("# "), key(c));
  expect(echo.preview).toBe("abcdef");
  echo.observe(line("# ab"));
  expect(echo.preview).toBe("cdef");
  // Ctrl+Backspace resets instead of predicting single-char deletion.
  echo.type(line("# ab"), { key: "Backspace", mods: 4 });
  expect(echo.active).toBe(false);
  echo.type({ ...line("$ "), cols: 3 }, key("a"));
  expect(echo.active).toBe(false);
  echo.type(line("$ "), key("中"));
  expect(echo.active).toBe(false);
  echo.type(line("$ "), key("x"));
  echo.observe(null);
  expect(echo.active).toBe(false);
});

test("agent echo accepts a dim hint, predicts immediately, and protects image chips on backspace", () => {
  function screen(text: string, dim = false) {
    return {
      length: text.length,
      getCell: (i: number) => ({
        getChars: () => text[i],
        isDim: () => dim,
        isInverse: () => false,
      }),
      translateToString: (_: boolean, start: number, end: number) =>
        text.slice(start, end),
    } as unknown as TerminalBufferLine;
  }
  expect(agentEchoPrefix(screen("› Suggestion", true), 2)).toBe("› ");
  expect(agentEchoPrefix(screen("› real text"), 2)).toBeNull();
  expect(agentEchoPrefix(screen("❯ 1. Yes"), 8)).toBeNull();
  expect(agentEchoPrefix(screen("other"), 5)).toBeNull();
  const echo = new TerminalEcho();
  const prompt = "› [Image #1] ";
  const agent = (suffix: string) => ({ ...line(prompt + suffix), agent: true });
  for (const c of "xyz") echo.type(agent(""), key(c));
  expect(echo.preview).toBe("xyz");
  echo.observe(agent("xy"));
  expect(echo.preview).toBe("z");
  echo.observe(agent("xyz"));
  expect(echo.preview).toBe("");

  // Backspace right against an image chip resets rather than splitting "[Image #1]".
  echo.reset();
  echo.type({ ...line("› [Image #1]"), agent: true }, bs);
  expect(echo.active).toBe(false);
});
