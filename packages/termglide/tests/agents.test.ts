import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  undimmedLine,
  detectPromptBox,
  extractRecentOutput,
} from "termglide/agents";
import { columns } from "termglide/echo";
import styles from "./promptBoxFixtures/input-styles.json";
import {
  agentInputHasText,
  agentSuggestion,
  detectClaudePromptBox,
  detectCodexPromptBox,
  detectCursorPromptBox,
  detectGrokPromptBox,
  promptEditorFrame,
  scanPromptBox,
  screenShowsSelection,
} from "termglide/agents";

// Fixtures cover Claude Code 2.1, Codex 0.158, Cursor CLI 2026.12.10
// and synthetic unified Grok Build 2.0.31 screens. Names end in the width.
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
  test("2.1.358 named fullscreen prompt stays aligned under sticky history and a changing footer", () => {
    for (const typing of [false, true]) {
      const rows = [
        "❯ question 36",
        "❯ 1. Yes",
        "  Line 39-23 word word word wor Jump to bottom (ctrl+end) ↓ rd",
        typing ? "" : "  ◐ medium · /effort",
        "─".repeat(72) + " a-named-session ─",
        typing ? "❯ 你好" : "❯ ",
        "─".repeat(90),
        "  ⏵⏵ auto mode on (shift+tab to cycle)" +
          (typing ? "" : " · ← for agents"),
      ];
      const box = detectPromptBox(rows, {
        cols: 90,
        cursorRow: 5,
        cursorCol: typing ? 6 : 2,
      });
      expect(box).toMatchObject({
        top: 4,
        inputTop: 5,
        bottom: 6,
        footer: 7,
        inputLeft: 2,
        inputRight: 89,
        selectionActive: false,
        currentText: typing ? "你好" : "",
      });
      expect(
        promptEditorFrame({ mode: "overlay", region: box! }, rows.length, 1),
      ).toMatchObject({
        top: 4,
        rows: 3,
        markerCol: 0,
        textCol: 2,
      });
    }
  });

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

describe("Cursor and unified Grok Build", () => {
  test.each([
    ["grok-idle-80", 10, "  Done."],
    ["grok-working-80", 7, "  Running the example."],
    ["grok-scrolled-80", 7, "  Older output."],
  ] as const)(
    "%s: model label, footer and pinned chrome",
    (name, top, output) => {
      const { rows, cols } = screen(name);
      const region = {
        top,
        bottom: top + 2,
        inputTop: top + 1,
        inputBottom: top + 1,
        leftCol: 2,
        rightCol: 77,
        markerCol: 2,
        textCol: 4,
        rightPadCols: 2,
      };
      expect(detectGrokPromptBox(rows, cols)).toEqual(region);
      expect(detectCursorPromptBox(rows, cols)).toEqual(region);
      for (const agent of [
        "grok",
        "grok-build",
        "cursor",
        "cursor-agent",
        "grok-agent",
      ])
        expect(scanPromptBox(agent, rows, cols)).toEqual({
          state: "box",
          region,
          ...(name === "grok-scrolled-80" ? { transcriptFocused: true } : {}),
        });
      const box = detectPromptBox(rows, {
        cols,
        cursorRow: top + 1,
        cursorCol: 6,
      });
      expect(box).toMatchObject({
        ...region,
        kind: "claudeFramed",
        inputLeft: 6,
        inputRight: 76,
        promptChar: "❯",
        currentText: "",
        isEmpty: true,
        selectionActive: name === "grok-scrolled-80",
        footer: top + 4,
      });
      expect(screenShowsSelection(rows)).toBe(false);
      expect(extractRecentOutput(rows, box)).toBe(output);
      expect(
        promptEditorFrame({ mode: "overlay", region }, 40, 4),
      ).toMatchObject({
        top: top - 3,
        rows: 6,
        lift: 3,
        leftCol: 2,
        rightCol: 77,
        textCol: 4,
        markerCol: 2,
        rightPadCols: 2,
      });
    },
  );

  test("a fixed hint is never a suggestion; the same words typed are text", () => {
    const { rows, cols } = screen("grok-idle-80");
    const region = detectGrokPromptBox(rows, cols)!;
    const blank = [...rows];
    blank[region.inputTop] = blank[region.inputTop].replace(
      "Build anything",
      " ".repeat(14),
    );
    expect(agentInputHasText(blank, region)).toBe(false);
    expect(agentInputHasText(rows, region, 6)).toBe(false);
    expect(agentInputHasText(rows, region, 20)).toBe(true);
    expect(agentSuggestion(rows, blank, region)).toBe("");
    for (const undimmed of [undefined, rows]) {
      const options = { cols, cursorRow: region.inputTop, undimmed };
      expect(detectPromptBox(rows, { ...options, cursorCol: 6 })?.isEmpty).toBe(
        true,
      );
      expect(
        detectPromptBox(rows, { ...options, cursorCol: 20 })?.currentText,
      ).toBe("Build anything");
    }
  });

  test("wide labels, wraps, both corner styles and a titled top use cell widths", () => {
    const { rows, cols } = screen("grok-multiline-80");
    const options = { cols, cursorRow: 5, cursorCol: 17 };
    expect(detectPromptBox(rows, options)).toMatchObject({
      inputTop: 4,
      inputBottom: 5,
      currentText: "hello 世界\nsecond line",
      inputLeft: 6,
      inputRight: 76,
    });
    const copy = [...rows];
    copy[3] = "  ┌─ 标题 " + "─".repeat(67) + "┐";
    copy[6] = copy[6].replace("╰", "└").replace("╯", "┘");
    expect(detectGrokPromptBox(copy, cols)).toEqual(
      detectGrokPromptBox(rows, cols),
    );
    for (const edit of [
      [3, rows[3].replace("─", "")],
      [4, rows[4].replace("世界", "ab")],
      [5, rows[5].replace("│   ", "│ ❯ ")],
      [6, rows[6].replace("模型", "ab")],
      [6, rows[6].replace("╰", "└")],
      [6, rows[6].replace("👩‍💻", "a")],
    ] as const) {
      const broken = [...rows];
      broken[edit[0]] = edit[1];
      expect(detectPromptBox(broken, options)).toBeNull();
      expect(detectGrokPromptBox(broken, cols)).toBeNull();
    }
    expect(detectCursorPromptBox(rows, 77)).toBeNull();
  });

  test.each(["grok-trust-80", "grok-slash-menu-80"])(
    "%s yields the keyboard even with an intact frame",
    (name) => {
      const { rows, cols } = screen(name);
      expect(screenShowsSelection(rows)).toBe(true);
      for (const agent of ["grok", "cursor"])
        expect(scanPromptBox(agent, rows, cols)).toEqual({ state: "absent" });
      expect(
        detectPromptBox(rows, { cols, cursorRow: 9, cursorCol: 7 }),
      ).toBeNull();
    },
  );

  test("welcome, approval, table and numbered menus are not composers", () => {
    for (const text of [
      "Grok Build  2.0.31",
      "❯ Allow once",
      "❯ /help    Commands",
      "❯ Yes, proceed",
      "❯ 1. Select",
      "Name │ Value",
    ]) {
      const rows = [
        "╭" + "─".repeat(24) + "╮",
        "│ " + text.padEnd(23) + "│",
        "╰" + "─".repeat(24) + "╯",
      ];
      expect(detectGrokPromptBox(rows, 26)).toBeNull();
    }
    expect(
      screenShowsSelection(["Do you trust the contents of this directory?"]),
    ).toBe(true);
    expect(screenShowsSelection(["❯ Allow once"])).toBe(true);
    expect(screenShowsSelection(["Enter:select │ Esc:cancel"])).toBe(true);
    expect(
      extractRecentOutput([
        "Grok Build  2.0.31 [unified]",
        "response",
        "  Grok 4.6 · mode",
      ]),
    ).toBe("response");
  });

  test("the reported app does not determine half-block geometry", () => {
    const { rows, cols } = screen("cursor-idle-100");
    expect(detectGrokPromptBox(rows, cols)).toMatchObject(cursorColumns);
    expect(scanPromptBox("grok", rows, cols)).toEqual(
      scanPromptBox("cursor", rows, cols),
    );
    expect(
      detectPromptBox(rows, { cols, cursorRow: 45, cursorCol: 4 }),
    ).toMatchObject({
      kind: "cursor",
      promptChar: "→",
      inputLeft: 4,
      inputRight: 98,
    });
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

describe("Claude's suggested prompt", () => {
  const rule = "─".repeat(24);
  const suggested = (input: string[], typed: string[] = ["❯"]) => {
    const rows = ["answer", rule, ...input, rule];
    const scan = scanPromptBox("claude", rows, 24);
    if (scan.state !== "box") throw new Error("no box");
    const undimmed = [...rows];
    input.forEach((_, i) => {
      undimmed[2 + i] = typed[i] ?? "";
    });
    return agentSuggestion(rows, undimmed, scan.region);
  };

  test("is read whole, also where it wraps", () => {
    expect(suggested(["❯\u00a0run the tests"])).toBe("run the tests");
    expect(suggested(["❯ run the tests and", "  push the branch"])).toBe(
      "run the tests and push the branch",
    );
    expect(suggested(["❯ 运行全部测试", "  然后推送"])).toBe(
      "运行全部测试然后推送",
    );
  });

  test("is neither typed text, an empty box nor a fixed hint", () => {
    expect(suggested(["❯ run the tests"], ["❯ run"])).toBe("");
    expect(suggested(["❯"])).toBe("");
    expect(suggested(['❯ Try "fix lint"'])).toBe("");
    expect(suggested(["❯ Press up to edit", "  queued messages"])).toBe("");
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
      text: glyph,
      width: 1,
      muted: styled && !!run.dim,
      inverse: styled && !!run.inverse,
    })),
  );
  return undimmedLine(cells);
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
        const left = agent === "cursor" ? 4 : 2;
        expect(
          detectPromptBox(rows, {
            cursorRow: index,
            cursorCol: left,
            cols,
            undimmed: input,
          }),
        ).toMatchObject({
          inputTop: index,
          inputBottom: index,
          inputLeft: left,
          isEmpty: styled,
        });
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
    expect(
      detectPromptBox(rows, { cursorRow: 0, cursorCol: 0, cols }),
    ).toBeNull();
    if (name.includes("approval"))
      expect(screenShowsSelection(rows)).toBe(true);
  });
});

const rule = "─".repeat(40);
const detect = (rows: string[], cursorRow = 1, cursorCol = 2) =>
  detectPromptBox(rows, { cursorRow, cursorCol });
test("cursor-aware text distinguishes placeholders and recalled drafts", () => {
  for (const marker of ["❯", "❯ ", '❯\u00a0Try "hello"', "❯ Ask anything..."]) {
    expect(detect([rule, marker, rule])).toMatchObject({
      kind: "claudeRuled",
      inputLeft: 2,
      inputRight: 39,
      promptChar: "❯",
      isEmpty: true,
      selectionActive: false,
    });
  }
  expect(detect([rule, '❯ Try "hello"', rule], 1, 13)?.currentText).toBe(
    'Try "hello"',
  );
  expect(
    detect(
      [rule, "❯\u00a0first  ", "  second", "", "    indented", rule],
      4,
      12,
    )?.currentText,
  ).toBe("first\nsecond\n\n  indented");
  expect(detect([rule, "❯ first", "not indented", rule])).toBeNull();
  expect(
    detect(
      [
        "   ╭────────────╮",
        "   │ ❯ hello    │",
        "   │   world    │",
        "   ╰────────────╯",
        "  ? for shortcuts",
      ],
      2,
      12,
    ),
  ).toMatchObject({
    kind: "claudeFramed",
    inputLeft: 7,
    inputRight: 15,
    currentText: "hello\nworld",
  });
  expect(
    detect(["┌────────┐", "│ >      │", "└────────┘"], 1, 4),
  ).toMatchObject({ isEmpty: true, promptChar: ">" });
  expect(detect([rule, "› Ask Codex to do anything", rule])).toMatchObject({
    kind: "codex",
    top: 0,
    bottom: 2,
    isEmpty: true,
  });
  expect(
    detect(["", "› draft", "  more", "  GPT-6 medium · ~/src"], 2, 6)
      ?.currentText,
  ).toBe("draft\nmore");
  for (const hint of [
    "Plan, search, build anything",
    "Add a follow-up",
    "Add a follow-up      ctrl+c to stop",
  ]) {
    expect(
      detect(["", "  → " + hint, "", "  Gemini 4 Neon", "  ~/src"], 1, 4)
        ?.isEmpty,
    ).toBe(true);
  }
  expect(detect(["", "→ fix", "  issue"], 2, 7)).toMatchObject({
    inputLeft: 2,
    currentText: "fix\nissue",
    kind: "cursor",
  });
});
test("selection is limited to recent rows below the optional cutoff", () => {
  for (const hint of [
    "❯ 1. Yes",
    "› 1. Trust",
    "▸ 2. Retry",
    "  ● 3. Cancel",
    "→ 1) Retry",
    "Allow / Deny",
    "Yes / No",
    "Continue? [Y/n]",
    "(y/n)",
    "Esc to cancel",
    "Enter to select",
    "↑/↓ to navigate",
    "enter to submit answer",
    "Press enter to confirm",
  ]) {
    expect(screenShowsSelection([hint])).toBe(true);
    expect(detect([hint])).toBeNull();
  }
  for (const name of [
    "codex-answer-notes-120",
    "codex-question-120",
    "codex-startup-menu-120",
    "claude-question-119",
  ]) {
    const { rows } = screen(name);
    expect(screenShowsSelection(rows)).toBe(true);
    expect(detect(rows)).toBeNull();
  }
  expect(
    screenShowsSelection(["Steps:", "1. build", "2. test", "", "› "]),
  ).toBe(false);
  expect(screenShowsSelection(["[Y/n]", "›"], 0)).toBe(false);
  expect(screenShowsSelection(["[Y/n]", ...Array(14).fill("ok")])).toBe(false);
  expect(detect([rule, "❯", rule, "Allow / Deny"])?.selectionActive).toBe(true);
  expect(detect([rule, "❯ 1. Yes", rule])).toBeNull();
  expect(detect([rule, "❯", rule, "Esc to cancel"])).toBeNull();
});
test("extract output above prompt and keep code fences", () => {
  const rows = [
    "",
    "  >_ OpenAI Codex (v0.158.0)",
    "     /tmp",
    "",
    "## Answer  ",
    "",
    "",
    " - one",
    " - two",
    "```swift",
    "    let a = 2  ",
    "────",
    "```",
    "────",
    "",
    "› draft",
    "",
    "  model · cwd",
  ];
  expect(extractRecentOutput(rows, detect(rows, 15, 7))).toBe(
    "## Answer\n\n - one\n - two\n```swift\n    let a = 2\n────\n```",
  );
  expect(extractRecentOutput(["", "# Heading", "  ? for shortcuts"])).toBe(
    "# Heading",
  );
  expect(
    extractRecentOutput([
      "╭────╮",
      "Welcome to Claude Code",
      "╰────╯",
      "",
      "response",
    ]),
  ).toBe("response");
  expect(extractRecentOutput([])).toBe("");
});

test("a named session titles the rule above its prompt", () => {
  for (const [cols, name] of [
    [199, "ptno-solps-eirene-gpu"],
    [219, "邓老师回信与 OpenMC Integral Form PDF"],
    [48, "a-rather-long-session-name-for-a-phone"],
    [40, "x"],
  ] as const) {
    const title = ` ${name} ──`;
    const rule = "─".repeat(cols - columns(title)) + title;
    const rows = [
      "● Done.",
      "── a heading ── in the transcript",
      "",
      rule,
      "❯\u00a0first line",
      "  second",
      "─".repeat(cols),
      "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ↓ to manage",
      "",
      "  ● main",
      "  ◯ fork  Reading tests and first stored-state quarter",
    ];
    expect(
      detectPromptBox(rows, { cols, cursorRow: 5, cursorCol: 8 }),
    ).toMatchObject({ top: 3, inputTop: 4, inputBottom: 5, bottom: 6 });
  }
});

test("rejects residual prompt boxes after an agent exits back to a shell", () => {
  const codexExited = [
    "› /exit",
    "",
    "Token usage: total=420 input=300 output=120",
    "To continue this session, run codex resume 0195-abc",
    "yubo@kitu:~/proj$ ",
  ];
  expect(scanPromptBox("codex", codexExited, 80)).toEqual({ state: "absent" });
  expect(
    detectPromptBox(codexExited, {
      cols: 80,
      cursorRow: 4,
      cursorCol: 18,
      cursorVisible: true,
    }),
  ).toBeNull();

  const claudeExited = [
    "─".repeat(60),
    "❯ ",
    "─".repeat(60),
    "Resume this session with: claude --resume abc123",
    "yubo@kitu:~/proj$ ",
  ];
  expect(scanPromptBox("claude", claudeExited, 60)).toEqual({
    state: "absent",
  });
  expect(
    detectPromptBox(claudeExited, {
      cols: 60,
      cursorRow: 4,
      cursorCol: 18,
      cursorVisible: true,
    }),
  ).toBeNull();

  // A visible cursor below an otherwise valid box means the terminal returned
  // to a shell prompt, whereas a hidden parked cursor keeps detection working.
  const staleBox = ["", "› ", "", "  gpt-6 · ~/proj", "yubo@kitu:~$ "];
  expect(
    scanPromptBox("codex", staleBox, 80, {
      cursorRow: 4,
      cursorVisible: true,
    }),
  ).toEqual({ state: "absent" });
  expect(
    detectPromptBox(staleBox, {
      cols: 80,
      cursorRow: 4,
      cursorCol: 13,
      cursorVisible: true,
    }),
  ).toBeNull();
  expect(
    detectPromptBox(staleBox, {
      cols: 80,
      cursorRow: 4,
      cursorCol: 0,
      cursorVisible: false,
    }),
  ).not.toBeNull();
});
