/// <reference types="bun-types" />
import { expect, test } from "bun:test";
import { detectPromptBox, screenShowsSelection } from "./agents.js";

test("detect alternative CLI arrows only inside a coherent prompt frame", () => {
  const detect = (body: string, bottom = "╰──────────╯") =>
    detectPromptBox(["╭──────────╮", body, bottom], {
      cursorRow: 1,
      cursorCol: 4,
      cols: 12,
    });
  for (const marker of ["→", "›", "»", "➜"]) {
    expect(detect(`│ ${marker} 你好   │`)).toMatchObject({
      inputLeft: 4,
      inputRight: 10,
      currentText: "你好",
      promptChar: marker,
    });
    expect(detect(`│ ${marker} 1. Yes │`)).toBeNull();
    expect(screenShowsSelection([`│ ${marker} 1. Yes │`])).toBe(true);
  }
  expect(detect("│ ➜ draft │")).toBeNull();
  expect(detect("│ ➜ draft  │", "└──────────┘")).toBeNull();
  expect(detect("│ ➜ draft  │", "╰─────────╯")).toBeNull();
});

test("square frames must line up on every row, even around wide input", () => {
  const detect = (next: string, bottom = "  └──────────┘") =>
    detectPromptBox(["  ┌──────────┐", "  │ > 👩‍💻中   │", next, bottom], {
      cursorRow: 2,
      cursorCol: 8,
      cols: 14,
    });
  expect(detect("  │   你好   │")).toMatchObject({
    inputLeft: 6,
    inputRight: 12,
    currentText: "👩‍💻中\n你好",
  });
  expect(detect(" │    你好   │")).toBeNull();
  expect(detect("  │ > choice │")).toBeNull();
  expect(detect("  │   你好  │")).toBeNull();
  expect(detect("  │   你好   │", " └───────────┘")).toBeNull();
});
