import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type { bridge } from "../bridge";
import * as esm from "termglide";

function script() {
  const swift = readFileSync(
    new URL(
      "../../../clients/apple/Packages/TerminalKit/Sources/TerminalKit/Generated/TerminalCoreScript.swift",
      import.meta.url,
    ),
    "utf8",
  );
  const source = swift.match(/static let source = (#+)"(.*)"\1\n/);
  if (!source) throw new Error("Expected Swift raw string");
  const context = {} as { termglide: typeof esm & { bridge: typeof bridge } };
  runInNewContext(source[2], context);
  return context.termglide;
}
test("classic JavaScriptCore script exposes core and bridge only in the bundle", () => {
  const core = script();
  expect("bridge" in esm).toBe(false);
  expect(Object.keys(core).sort()).toEqual(
    [...Object.keys(esm), "bridge"].sort(),
  );
  const b = core.bridge;
  const f = b.follower(28, 20, 3, 0, 80);
  f.nudge(1, 0);
  expect(f.frame(0).slice(0, 6)).toEqual([1, 0, 0, 0, 1, 1]);
  f.redraw(1, [123], 28, 80);
  const state = f.frame(120);
  expect(state.slice(0, 6)).toEqual([0, 1, 0, 1, 1, 0]);
  expect(f.rows()).toEqual([[], [123]]);
  expect(state[13]).toBe(0);
  const bottom = b.follower(28, 20, 3, 0, 80, 1, -1);
  bottom.drag(-3, 0);
  expect(bottom.frame(16).slice(1, 3)).toEqual([0, 0]);
  expect(bottom.frame(32)[13]).toBe(-1);
  // Only the rows that show cross the bridge.
  const ids = Array.from({ length: 200 }, (_, i) => i);
  const seen = b.follower(28, 20, 3, 0, 80, 1, 0, 500, ids, []);
  seen.drag(60, 0);
  const far = seen.frame(16);
  expect(far.slice(1, 3)).toEqual([60, 60]);
  expect(far[10]).toBe(32);
  expect(far[11]).toEqual(ids.slice(140, 168));
  expect(seen.rows(3)).toEqual([[197, 198, 199], []]);
  const ones = (rows: number[]) =>
    [rows, rows.map(() => 1)] as [number[], number[]];
  expect(b.locate(ones(ids), ones(ids.slice(40, 60)))).toEqual([40]);
  expect(b.locate(ones(ids), ones([900, 901, 902]))).toEqual([]);
  expect(b.momentum(0, 100, 0, 20, 2).frame(5000)[0]).toBe(50);
  const carry = b.flickCarry(20);
  carry.catchFlick(80, 0);
  carry.move(50);
  expect(carry.release(90)).toBeGreaterThan(90);
  const ink = Array(10).fill(1);
  expect(
    b.band(
      [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], ink],
      [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], ink],
      -1,
    ),
  ).toEqual([0, 9, -1]);
});
test("bridge passes prompt geometry and inverse cell through arrays", () => {
  const b = script().bridge;
  const rule = "─".repeat(20);
  const rows = ["answer", rule, "❯\u00a0好", "  中", rule];
  const box = b.detect(rows, 3, 4, 20) as Exclude<
    ReturnType<typeof b.detect>,
    []
  >;
  expect(box).toEqual([
    "claudeRuled",
    1,
    4,
    2,
    3,
    2,
    19,
    "❯",
    "好\n中",
    0,
    4,
    0,
    "",
  ]);
  expect(b.output(rows, box)).toBe("answer");
  expect(b.selection(rows)).toBe(0);
  const e = b.echo();
  expect(
    e.insert(
      "文",
      [
        3,
        4,
        20,
        [
          [" ", 1, 0, 0],
          [" ", 1, 0, 0],
          ["中", 2, 0, 0],
          [" ", 1, 0, 1],
        ],
        0,
        "agent",
        box,
        1,
        1,
      ],
      5,
      80,
    ),
  ).toEqual([1605, [3, 4, "文", 2, 0, 6, 1, 3, [[3, 3, 4, "文", 2, 1]], []]]);
  // Hidden, but still on its way: the next screen is not taken as current.
  expect(e.expire(1605)).toEqual([10005, []]);
  expect(e.reset()).toEqual([-1, []]);
});

const cells = (text: string) =>
  Array.from(text, (ch): [string, number, number, number] => [ch, 1, 0, 0]);

test("line break lifts the rule and input, leaving a blank cursor row", () => {
  const b = script().bridge;
  const rule = "─".repeat(20);
  const box = b.detect(["answer", rule, "❯ a", "  b", rule], 3, 3, 20);
  const last = cells("  b");
  last.push([" ", 1, 0, 1]);
  expect(
    b
      .echo()
      .insert(
        "\n",
        [3, 3, 20, last, 0, "agent", box, 1, 1, [cells("❯ a"), last], 24],
        0,
        80,
      ),
  ).toEqual([
    1600,
    [
      3,
      2,
      "",
      0,
      0,
      2,
      1,
      3,
      [
        [0, 1, 0, "", 0, 0],
        [1, 2, 3, "", 0, 0],
        [2, 3, 3, "", 0, 1],
        [3, -1, 2, "", 0, 0],
      ],
      [2, 1],
    ],
  ]);
});

test("a missing prompt mark prevents shrinking a scrolled box", () => {
  const b = script().bridge;
  const erase = (mark: string) =>
    b
      .echo()
      .backspace(
        [
          3,
          2,
          20,
          cells("  "),
          1,
          "agent",
          ["claudeRuled", 1, 4, 2, 3, 2, 19, mark, "a\n", 0, 4, 19, ""],
          1,
          1,
          [cells(mark + " a"), cells("  ")],
          24,
        ],
        0,
        80,
      );
  expect(erase("❯")[0]).toBe(1600);
  expect(erase(" ")).toEqual([-1, []]);
});
