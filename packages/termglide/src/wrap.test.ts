/// <reference types="bun-types" />
import { expect, test } from "bun:test";
import { glyphsOf } from "./cells.js";
import { layout } from "./wrap.js";

test("wrap the complete word before locating a mid-word caret", () => {
  for (const style of ["claude", "codex", "cursor"] as const) {
    const text = glyphsOf("abc defgh")!;
    expect(layout(text, 6, style, 5)).toMatchObject({ row: 1, col: 1 });
    expect(layout(glyphsOf("你好👨‍💻ab")!, 5, style, 3)).toMatchObject({
      row: 1,
      col: 2,
    });
    expect(layout(glyphsOf("ab\ncd")!, 5, style, 2)).toMatchObject({
      row: 0,
      col: 2,
    });
    expect(layout(glyphsOf("中")!, 1, style)).toBeNull();
    expect(layout(text, 0, style)).toBeNull();
    expect(layout(text, 6, style, text.length + 1)).toBeNull();
  }
});

test("only a visible wrap cell may hold the caret", () => {
  const word = glyphsOf("abcdef")!;
  expect(layout(word, 3, "cursor", 3)).toMatchObject({ row: 0, col: 3 });
  expect(layout(word, 3, "claude", 3)).toMatchObject({ row: 1, col: 0 });
  expect(layout(glyphsOf("abc   d")!, 4, "codex", 5)).toBeNull();
});
