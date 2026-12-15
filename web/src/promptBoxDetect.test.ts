import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { undimmedLine } from "./components/promptEditor/metrics";
import styles from "./promptBoxFixtures/input-styles.json";
import {
  agentInputHasText,
  detectClaudePromptBox,
  detectCodexPromptBox,
  detectCursorPromptBox,
  promptEditorFrame,
  scanPromptBox,
  screenShowsSelection,
} from "./promptBoxDetect";

// Fixtures cover Claude Code 2.1, Codex 0.158 and Cursor CLI 2026.12.10
// layouts. File names end in the width.
function screen(name: string) {
  const text = readFileSync(
    join(import.meta.dir, "promptBoxFixtures", `${name}.txt`),
    "utf8",
  );
  const rows = text.replace(/\n$/, "").split("\n");
  const cols = Number(name.match(/-(\d+)$/)?.[1]);
  return { rows, cols };
}

describe("Claude Code prompt box", () => {
  test.each([
    ["claude-idle-80", 26, 28],
    ["claude-idle-50", 19, 22],
    ["claude-idle-140", 36, 38],
    ["claude-multiline-80", 24, 28],
    ["claude-after-deny-80", 26, 28],
    ["claude-working-80", 26, 28],
    ["claude-scrolled-80", 26, 28],
    ["claude-slash-80", 26, 28],
    ["claude-plan-mode-80", 26, 28],
  ])("%s: rows %i-%i", (name, top, bottom) => {
    const { rows, cols } = screen(name);
    // The input sits between the rules (or box edges).
    expect(detectClaudePromptBox(rows, cols)).toEqual({
      top,
      bottom,
      inputTop: top + 1,
      inputBottom: bottom - 1,
    });
  });

  test("an indented legacy frame includes its horizontal geometry", () => {
    const { rows, cols } = screen("claude-framed-legacy-60");
    const indented = rows.map((row) => `   ${row}`);
    expect(detectClaudePromptBox(indented, cols + 3)).toEqual({
      top: 18,
      bottom: 21,
      inputTop: 19,
      inputBottom: 20,
      leftCol: 3,
      rightCol: 62,
      markerCol: 2,
      textCol: 4,
      rightPadCols: 2,
    });
  });

  test.each([
    "claude-permission-80",
    "claude-trust-80",
    "claude-model-picker-80",
  ])("%s shows no prompt box", (name) => {
    const { rows, cols } = screen(name);
    expect(detectClaudePromptBox(rows, cols)).toBeNull();
    expect(scanPromptBox("claude", rows, cols)).toEqual({ state: "absent" });
  });

  test("a titled rule (history browsing) still bounds the box", () => {
    const rule = "─".repeat(40);
    const rows = [
      "⏺ reply",
      `─── History 5/5 ${"─".repeat(24)}`,
      "❯ recalled prompt",
      rule,
      "  ⏸ manual mode on",
    ];
    expect(detectClaudePromptBox(rows, 40)).toEqual({
      top: 1,
      bottom: 3,
      inputTop: 2,
      inputBottom: 2,
    });
  });

  test("a clipped Claude rule alone is not an input", () => {
    const { rows, cols } = screen("claude-landscape-90");
    expect(detectClaudePromptBox(rows.slice(0, -1), cols)).toBeNull();
  });

  test("a transcript `❯` line without rules is not the box", () => {
    const rows = ["❯ an earlier message", "", "⏺ reply", "", "", ""];
    expect(detectClaudePromptBox(rows, 40)).toBeNull();
  });

  test("a ruled box followed by a long footer is not the box", () => {
    const rule = "─".repeat(40);
    const rows = [rule, "❯ ", rule, ...Array.from({ length: 11 }, () => "x")];
    expect(detectClaudePromptBox(rows, 40)).toBeNull();
  });
});

describe("Codex prompt box", () => {
  test.each([
    ["codex-idle-80", 25, 27, 26, 26],
    ["codex-idle-50", 19, 21, 20, 20],
    ["codex-idle-140", 35, 37, 36, 36],
    ["codex-multiline-80", 23, 27, 24, 26],
    ["codex-working-80", 25, 27, 26, 26],
    ["codex-done-80", 25, 27, 26, 26],
    ["codex-slash-80", 25, 27, 26, 26],
  ])(
    "%s: rows %i-%i, input %i-%i",
    (name, top, bottom, inputTop, inputBottom) => {
      const { rows } = screen(name);
      expect(detectCodexPromptBox(rows)).toEqual({
        top,
        bottom,
        inputTop,
        inputBottom,
      });
    },
  );

  test.each(["codex-approval-80", "codex-trust-80"])(
    "%s is a menu, not the composer",
    (name) => {
      const { rows, cols } = screen(name);
      expect(detectCodexPromptBox(rows)).toBeNull();
      expect(scanPromptBox("codex", rows, cols)).toEqual({ state: "absent" });
    },
  );

  test("a composer that ends the screen needs no footer", () => {
    const rows = ["• reply", "", "› draft", "  more"];
    expect(detectCodexPromptBox(rows)).toEqual({
      top: 1,
      bottom: 3,
      inputTop: 2,
      inputBottom: 3,
    });
  });

  test("a screen without the marker has no composer", () => {
    expect(detectCodexPromptBox(["", "  just output", "", "  footer"])).toBe(
      null,
    );
  });
});

const cursorColumns = {
  leftCol: 1,
  rightCol: 98,
  markerCol: 1,
  textCol: 3,
  rightPadCols: 1,
};

describe("Cursor prompt box", () => {
  test.each([
    ["cursor-fresh-100", 30, 8, 10],
    ["cursor-idle-100", 50, 44, 46],
    ["cursor-working-100", 50, 44, 46],
    ["cursor-multiline-100", 30, 8, 11],
  ])("%s in a %i-row pane at rows %i-%i", (name, height, top, bottom) => {
    const { rows, cols } = screen(name);
    const region = {
      top,
      bottom,
      inputTop: top + 1,
      inputBottom: bottom - 1,
      ...cursorColumns,
    };
    expect(rows).toHaveLength(height);
    expect(detectCursorPromptBox(rows, cols)).toEqual(region);
    expect(scanPromptBox("cursor", rows, cols)).toEqual({
      state: "box",
      region,
    });
  });

  test.each(["cursor-slash-menu-100", "cursor-trust-100"])(
    "%s has no composer",
    (name) => {
      const { rows, cols } = screen(name);
      expect(detectCursorPromptBox(rows, cols)).toBeNull();
      expect(scanPromptBox("cursor", rows, cols)).toEqual({ state: "absent" });
    },
  );

  test.each([undefined, 5])("a footerless composer at width %s", (cols) => {
    expect(detectCursorPromptBox(["", "  →", "    draft", ""], cols)).toEqual({
      top: 0,
      bottom: 3,
      inputTop: 1,
      inputBottom: 2,
      markerCol: 2,
      textCol: 4,
      rightPadCols: 1,
    });
    expect(detectCursorPromptBox(["  →"], cols)?.bottom).toBe(0);
  });

  test("a compact footer follows a single bottom padding row", () => {
    const rows = ["", "  →", "", "  Gemini 4 Neon", "  ~/src"];
    expect(detectCursorPromptBox(rows, 100)).toEqual({
      top: 0,
      bottom: 2,
      inputTop: 1,
      inputBottom: 1,
      ...cursorColumns,
    });
  });

  test.each(
    [
      [],
      ["", " "],
      ["  → old prompt", "", "", "", "", "  unrelated output"],
      ["  → 1. Confirm"],
      ["  → /", "   → /model"],
      ["  → /", "     /model"],
      ["  → /", "", "   → /model", "     /help"],
      ["  →", "", "  Enter to confirm"],
      ["  →", "", "  model", "  cwd", "  hint", "  warning", "  output"],
    ].map((rows) => [rows] as const),
  )("rejects screen %j", (rows) => {
    expect(detectCursorPromptBox(rows, 100)).toBeNull();
  });
});

describe("agent input text", () => {
  // Rows as the editor reads them: dim placeholder cells already blanked.
  const region = (name: string) => {
    const { rows, cols } = screen(name);
    const scan = scanPromptBox(
      name.startsWith("codex") ? "codex" : "claude",
      rows,
      cols,
    );
    if (scan.state !== "box") throw new Error(`${name}: no box`);
    return { rows, region: scan.region };
  };

  test("typed or recalled text counts", () => {
    for (const name of [
      "claude-multiline-80",
      "codex-multiline-80",
      "claude-framed-legacy-60",
    ]) {
      const { rows, region: box } = region(name);
      expect(agentInputHasText(rows, box)).toBe(true);
    }
  });

  test("an empty box, or one showing only the dim hint, does not", () => {
    const { rows, region: box } = region("claude-after-deny-80");
    expect(agentInputHasText(rows, box)).toBe(false);
    const codex = region("codex-idle-80");
    const blanked = [...codex.rows];
    blanked[codex.region.inputTop] = "›";
    expect(agentInputHasText(blanked, codex.region)).toBe(false);
    // The framed box keeps its edges and marker out of the text.
    expect(
      agentInputHasText(["│ >  │"], {
        top: 0,
        bottom: 0,
        inputTop: 0,
        inputBottom: 0,
      }),
    ).toBe(false);
  });

  test("Cursor's marker can remain after the placeholder is blanked", () => {
    const box = { top: 0, bottom: 2, inputTop: 1, inputBottom: 1 };
    expect(
      agentInputHasText(["", "  →                           ", ""], box),
    ).toBe(false);
    expect(agentInputHasText(["", "  → fix the bug", ""], box)).toBe(true);
  });
});

describe("editor frame", () => {
  const defaultColumns = {
    leftCol: undefined,
    rightCol: undefined,
    markerCol: 0,
    textCol: 2,
    rightPadCols: 1,
  };
  const claudeBox = {
    mode: "overlay" as const,
    region: { top: 26, bottom: 28, inputTop: 27, inputBottom: 27 },
  };

  test("a short draft covers exactly the agent's box", () => {
    expect(promptEditorFrame(claudeBox, 30, 1)).toEqual({
      top: 26,
      rows: 3,
      padTop: 1,
      padBottom: 1,
      lift: 0,
      ...defaultColumns,
    });
  });

  test("a longer draft grows upward from the box", () => {
    expect(promptEditorFrame(claudeBox, 30, 5)).toEqual({
      top: 22,
      rows: 7,
      padTop: 1,
      padBottom: 1,
      lift: 4,
      ...defaultColumns,
    });
  });

  test("growth stops at 30% of a short pane", () => {
    expect(promptEditorFrame(claudeBox, 30, 50)?.rows).toBe(9);
    expect(promptEditorFrame(claudeBox, 30, 50)?.top).toBe(20);
  });

  test("the terminal lifts by the rows grown above the box", () => {
    expect(promptEditorFrame(claudeBox, 30, 50)?.lift).toBe(6);
    expect(promptEditorFrame({ mode: "dock" }, 24, 4)?.lift).toBe(3);
  });

  test("growth stops at eight lines in a tall pane", () => {
    const tall = {
      mode: "overlay" as const,
      region: { top: 76, bottom: 78, inputTop: 77, inputBottom: 77 },
    };
    expect(promptEditorFrame(tall, 80, 50)).toEqual({
      top: 69,
      rows: 10,
      padTop: 1,
      padBottom: 1,
      lift: 7,
      ...defaultColumns,
    });
  });

  test("image thumbnails add rows without taking the text's line", () => {
    expect(promptEditorFrame(claudeBox, 30, 1, 4)?.rows).toBe(7);
    expect(promptEditorFrame(claudeBox, 30, 50, 4)?.rows).toBe(9);
    expect(promptEditorFrame(claudeBox, 12, 1, 4)?.rows).toBe(7);
  });

  test("a box without padding rows still gets a hint row", () => {
    expect(
      promptEditorFrame(
        {
          mode: "overlay",
          region: { top: 9, bottom: 9, inputTop: 9, inputBottom: 9 },
        },
        10,
        1,
      ),
    ).toEqual({
      top: 8,
      rows: 2,
      padTop: 0,
      padBottom: 1,
      lift: 1,
      ...defaultColumns,
    });
  });

  test("growth near the top continues below the original box", () => {
    const placement = {
      mode: "overlay" as const,
      region: {
        top: 1,
        bottom: 3,
        inputTop: 2,
        inputBottom: 2,
        ...cursorColumns,
      },
    };
    expect(promptEditorFrame(placement, 30, 5)).toEqual({
      top: 0,
      rows: 7,
      padTop: 1,
      padBottom: 1,
      lift: 1,
      ...cursorColumns,
    });
  });

  test("an early Cursor box still grows upward when there is room", () => {
    const region = detectCursorPromptBox(screen("cursor-fresh-100").rows, 100);
    if (!region) throw new Error("no Cursor composer");
    expect(promptEditorFrame({ mode: "overlay", region }, 30, 5)).toEqual({
      top: 4,
      rows: 7,
      padTop: 1,
      padBottom: 1,
      lift: 4,
      ...cursorColumns,
    });
  });

  test("the frame preserves padding and is capped at the pane height", () => {
    const region = { top: 0, bottom: 4, inputTop: 2, inputBottom: 2 };
    expect(promptEditorFrame({ mode: "overlay", region }, 6, 1, 4)).toEqual({
      top: 0,
      rows: 6,
      padTop: 2,
      padBottom: 2,
      lift: 0,
      ...defaultColumns,
    });
  });

  test("docking uses the bottom rows; hidden has no frame", () => {
    expect(promptEditorFrame({ mode: "dock" }, 24, 1)).toEqual({
      top: 21,
      rows: 3,
      padTop: 1,
      padBottom: 1,
      lift: 0,
      ...defaultColumns,
    });
    expect(promptEditorFrame({ mode: "hidden" }, 24, 1)).toBeNull();
  });
});

// Shared with TerminalKit. Runs omit trailing blanks. Cursor's raw PTY
// uses inverse video, while the bridge paints the same glyph in RGB.
type Run = {
  text: string;
  dim?: boolean;
  inverse?: boolean;
  bold?: boolean;
  fg?: string;
  bg?: string;
};
function renderedInput(runs: Run[], styled: boolean) {
  const cells = runs.flatMap((run) =>
    Array.from(run.text, (glyph) => ({
      getChars: () => glyph,
      getCode: () => glyph.codePointAt(0) ?? 0,
      getWidth: () => 1,
      isBold: () => !!run.bold,
      isDim: () => styled && !!run.dim,
      isInverse: () => styled && !!run.inverse,
      isItalic: () => false,
      isUnderline: () => false,
      foreground: () => run.fg ?? "",
      background: () => run.bg ?? "",
    })),
  );
  return undimmedLine({
    length: cells.length,
    isWrapped: false,
    getCell: (i) => cells[i],
    translateToString: () => cells.map((c) => c.getChars()).join(""),
  });
}

describe("phone-width prompt captures", () => {
  test.each([
    ["claude", "claude-landscape-90", 5],
    ["codex", "codex-compact-48", 16],
    ["cursor", "cursor-compact-48", 9],
    ["claude", "claude-retry-82", 2],
    ["codex", "codex-inline-82", 9],
    ["cursor", "cursor-auto-82", 9],
    ["cursor", "cursor-error-82", 2],
  ] as const)("%s shows an input row", (agent, name, index) => {
    const { rows, cols } = screen(name);
    const scan = scanPromptBox(agent, rows, cols);
    if (scan.state !== "box") throw new Error(name);
    expect([scan.region.inputTop, scan.region.inputBottom]).toEqual([
      index,
      index,
    ]);
    const variants =
      agent === "cursor"
        ? [styles.cursor, styles.cursorInverse]
        : [styles[agent]];
    for (const runs of variants) {
      expect(runs.map((r) => r.text).join("")).toBe(rows[index]);
      for (const styled of [true, false]) {
        const input = [...rows];
        input[index] = renderedInput(runs, styled);
        expect(agentInputHasText(input, scan.region)).toBe(!styled);
      }
    }
  });

  test.each([
    ["claude", "claude-approval-82"],
    ["codex", "codex-approval-82"],
    ["cursor", "cursor-approval-82"],
    ["codex", "codex-permissions-loading-82"],
    ["codex", "codex-presets-82"],
    ["cursor", "cursor-commands-82"],
  ] as const)("%s gives the picker the keyboard", (agent, name) => {
    const { rows, cols } = screen(name);
    expect(scanPromptBox(agent, rows, cols)).toEqual({ state: "absent" });
    if (name.includes("approval"))
      expect(screenShowsSelection(rows)).toBe(true);
  });
});
