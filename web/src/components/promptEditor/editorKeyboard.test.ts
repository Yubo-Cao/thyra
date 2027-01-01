import { expect, test } from "bun:test";
import { EditorKeyboard } from "./editorKeyboard";
import { editorBounds, liftOffset, type TerminalMetrics } from "./metrics";

test("a keyboard reveals only the obscured part, on physical pixels", () => {
  const keyboard = new EditorKeyboard();
  keyboard.layout(700, 300, 220, 2);
  expect(keyboard.shift).toBe(0);
  keyboard.layout(700, 300, 628.4, 2);
  expect(keyboard.shift).toBe(236.5);
  keyboard.layout(700, 300, 700, 2);
  expect(keyboard.shift).toBe(300);
  keyboard.layout(700, 0, 700, 2);
  expect(keyboard.shift).toBe(0);
});

test("multi-line lift is already in editor bounds; a pan chains only its remainder", () => {
  const keyboard = new EditorKeyboard();
  const metrics = {
    top: 0,
    left: 0,
    cellWidth: 10,
    cols: 40,
    width: 400,
    dpr: 3,
  } as TerminalMetrics;
  for (const rows of [1, 3, 5]) {
    const lift = liftOffset(rows - 1, 20, 3);
    const rect = editorBounds(metrics, 600 - lift, rows * 20);
    keyboard.layout(700, 300, rect.top + rect.height, 3);
    expect(keyboard.shift).toBe(228);
  }
  expect(keyboard.pan(100)).toBe(0);
  keyboard.layout(700, 300, 620, 3);
  expect(keyboard.shift).toBe(128);
  expect(keyboard.pan(150)).toBe(22);
  expect(keyboard.shift).toBe(0);
  expect(keyboard.pan(-250)).toBe(-22);
  expect(keyboard.shift).toBe(228);
  keyboard.layout(350, 150, 300, 2);
  expect(keyboard.shift).toBe(108);
  keyboard.layout(350, 0, 300, 2);
  expect(keyboard.shift).toBe(0);
});
