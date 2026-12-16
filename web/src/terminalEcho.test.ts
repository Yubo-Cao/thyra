import { expect, test } from "bun:test";
import { TerminalEcho } from "./terminalEcho";
const line = (prefix: string) => ({
  prefix,
  row: 1,
  col: prefix.length,
  cols: 40,
});
const key = (text: string) => ({ key: "Char" as const, text, mods: 0 });

test("waits for exact remote echoes, reconciles partial and batched replies", () => {
  const echo = new TerminalEcho();
  for (const c of "echo") echo.type(line("$ "), key(c));
  expect(echo.preview).toBe("");
  echo.observe(line("$ e"));
  expect(echo.preview).toBe("");
  echo.observe(line("$ ec"));
  expect(echo.preview).toBe("ho");
  echo.type(line("$ ec"), key(" "));
  expect(echo.preview).toBe("ho ");
  echo.observe(line("$ echo "));
  expect(echo.preview).toBe("");
  echo.type(line("$ echo "), key("a"));
  expect(echo.preview).toBe("a");
  echo.observe(line("$ echo b"));
  expect(echo.active).toBe(false);
});

test("never predicts unconfirmed input, secrets, wrapping, or non-text keys", () => {
  const echo = new TerminalEcho();
  for (const prompt of ["Password: ", "Token> ", "editor text", "PIN> "]) {
    echo.type(line(prompt), key("x"));
    expect(echo.active).toBe(false);
  }
  for (const c of "abcdef") echo.type(line("# "), key(c));
  expect(echo.preview).toBe("");
  echo.observe(line("# ab"));
  expect(echo.preview).toBe("cdef");
  echo.type(line("# ab"), { key: "Backspace", mods: 0 });
  expect(echo.active).toBe(false);
  echo.type({ ...line("$ "), cols: 3 }, key("a"));
  expect(echo.active).toBe(false);
  echo.type(line("$ "), key("中"));
  expect(echo.active).toBe(false);
  echo.type(line("$ "), key("x"));
  echo.observe(null);
  expect(echo.active).toBe(false);
});
