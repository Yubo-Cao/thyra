import { expect, test } from "bun:test";
import { LocalScrollModel, OutputGlide, ScrollFollower } from "./scroll.js";

const options = {
  now: 0,
  rowHeight: 16.8,
  scale: 1.25,
  top: 500,
  total: 540,
  rows: 40,
  availableStart: 0,
  availableEnd: 540,
};

test("stepped input glides past three frames and carries speed across clicks at any display rate", () => {
  for (const hz of [60, 120, 240]) {
    const model = new LocalScrollModel(options);
    model.nudge(3, 0);
    for (let i = 1; i <= hz / 20; i++) model.frame((i * 1000) / hz);
    expect(500 - model.shown).toBeCloseTo(3 * (1 - 2.6 * Math.exp(-1.6)), 8);
    const speed = model.velocity;
    model.nudge(3, 50);
    expect(model.velocity).toBeCloseTo(speed, 8);
    let last = model.shown;
    for (let i = 1; i <= hz; i++) {
      const frame = model.frame(50 + (i * 1000) / hz);
      expect(frame.shownTop).toBeLessThanOrEqual(last);
      expect(frame.shownTop).toBeGreaterThanOrEqual(494);
      last = frame.shownTop;
    }
    expect(last).toBe(494);
    expect(model.active).toBe(false);
  }
});

test("a precision drag respects coverage and picks up every pixel immediately on refill", () => {
  const model = new LocalScrollModel({ ...options, availableStart: 500 });
  model.drag(0.5, 0);
  expect(model.frame(8).shownTop).toBe(500);
  model.sync(options);
  expect(model.frame(9).shownTop).toBe(499.5);
  for (let i = 1; i <= 21; i++) {
    model.drag(1 / 21, i + 9);
    expect(model.frame(i + 9).shownTop).toBeCloseTo(499.5 - i / 21, 9);
  }
});

test("a cached TUI follows the same notch curve, with no reversal overshoot", () => {
  const app = new ScrollFollower({
    ...options,
    height: 40,
    above: [1, 2, 3],
    below: [4, 5, 6],
  });
  app.nudge(3, 0);
  app.frame(120);
  expect(app.shown / 3).toBeCloseTo(0.896, 2);
  const before = app.shown;
  app.nudge(-3, 120);
  app.frame(130);
  expect(app.shown).toBeLessThan(before);
});

test("output glides retain fractional progress, accelerate under load and never queue a burst", () => {
  const output = new OutputGlide();
  expect(output.push(1, 0)).toBe(1);
  const remaining = output.offset(50);
  expect(remaining).toBeGreaterThan(0);
  expect(remaining).toBeLessThan(0.5);
  expect(output.push(1, 50)).toBe(1 + remaining);
  expect(output.offset(100) / (1 + remaining)).toBeLessThan(remaining);
  expect(output.push(100, 101)).toBe(0);
  expect(output.offset(102)).toBe(0);
  expect(output.push(8, 400)).toBe(8);
  expect(output.offset(450) / 8).toBeLessThan(remaining);
  output.reset();
  for (let i = 0; i < 20; i++) output.push(1, 500 + i * 8);
  expect(output.offset(655)).toBe(0);
  expect(output.push(1, 1000)).toBe(1);
  expect(output.offset(1300)).toBe(0);
});
