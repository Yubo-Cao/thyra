import { describe, expect, test } from "bun:test";
import {
  parseTerminalColor,
  resttyTheme,
  themePreedit,
} from "./terminalEngine";
import {
  TERMINAL_THEME_PRESETS,
  attachHostTheme,
  defaultTerminalThemeId,
  isTerminalThemeBackground,
  normalizeTerminalThemeSelection,
  parseTerminalThemeSelection,
  resolveTerminalTheme,
  resolveTerminalThemeDefinition,
  serializeTerminalThemeSelection,
  terminalThemeFor,
  terminalHostThemeReport,
} from "./terminalThemes";

describe("terminal themes", () => {
  test("converts to the engine's palette with xterm's default ANSI colors", () => {
    for (const mode of ["light", "dark"] as const) {
      const theme = terminalThemeFor(mode);
      const converted = resttyTheme(theme);
      expect(converted.colors.background).toEqual(
        parseTerminalColor(theme.background),
      );
      expect(converted.colors.palette).toHaveLength(256);
      expect(converted.colors.palette[0]).toBeDefined();
      expect(converted.colors.palette[16]).toBeUndefined();
    }
    expect(resttyTheme({}).colors.palette[1]).toEqual({ r: 204, g: 0, b: 0 });
    expect(parseTerminalColor("rgba(110,160,255,0.3)")).toEqual({
      r: 110,
      g: 160,
      b: 255,
      a: 77,
    });
  });
});

describe("terminal theme presets", () => {
  test("have unique ids and valid colors", () => {
    const ids = new Set<string>();
    for (const preset of TERMINAL_THEME_PRESETS) {
      expect(ids.has(preset.id)).toBe(false);
      ids.add(preset.id);
      expect(preset.name.length).toBeGreaterThan(0);
      expect(preset.theme.background).toMatch(/^#/);
      expect(preset.theme.foreground).toMatch(/^#/);
    }
  });

  test("keep Herdr Dark and Herdr Light as the per-mode defaults", () => {
    for (const mode of ["dark", "light"] as const) {
      expect(defaultTerminalThemeId(mode)).toBe(`herdr-${mode}`);
      const preset = TERMINAL_THEME_PRESETS.find(
        (preset) => preset.id === defaultTerminalThemeId(mode),
      );
      expect(preset?.theme).toEqual(terminalThemeFor(mode));
    }
    expect(terminalThemeFor("dark").background).toBe("#0e1014");
    expect(terminalThemeFor("dark").red).toBeUndefined();
    expect(terminalThemeFor("light").background).toBe("#ffffff");
    expect(terminalThemeFor("light").red).toBe("#cf222e");
  });

  test("include both dark and light variants beyond the defaults", () => {
    const dark = TERMINAL_THEME_PRESETS.filter(
      (preset) => preset.variant === "dark",
    );
    const light = TERMINAL_THEME_PRESETS.filter(
      (preset) => preset.variant === "light",
    );
    expect(dark.length).toBeGreaterThan(1);
    expect(light.length).toBeGreaterThan(1);
  });
});

describe("terminal theme selection", () => {
  test("falls back to per-mode defaults for missing or invalid values", () => {
    expect(parseTerminalThemeSelection(null)).toEqual({
      dark: "herdr-dark",
      light: "herdr-light",
    });
    expect(parseTerminalThemeSelection("{oops")).toEqual({
      dark: "herdr-dark",
      light: "herdr-light",
    });
    expect(
      normalizeTerminalThemeSelection({ dark: 42, light: "github-light" }),
    ).toEqual({
      dark: "herdr-dark",
      light: "github-light",
    });
  });

  test("round-trips through serialize and parse", () => {
    const selection = { dark: "nord", light: "solarized-light" };
    expect(
      parseTerminalThemeSelection(serializeTerminalThemeSelection(selection)),
    ).toEqual(selection);
  });

  test("resets custom, unknown, and wrong-mode ids to the mode default", () => {
    expect(
      parseTerminalThemeSelection(
        JSON.stringify({ dark: "custom-1", light: "dracula" }),
      ),
    ).toEqual({ dark: "herdr-dark", light: "herdr-light" });
    expect(
      resolveTerminalTheme("dark", { dark: "dracula", light: "github-light" })
        .background,
    ).toBe("#282a36");
    expect(
      resolveTerminalThemeDefinition("light", { dark: "nord", light: "gone" })
        .id,
    ).toBe("herdr-light");
  });
});

test("each capable attach reports the current palette; legacy and invalid reports are omitted", () => {
  for (const mode of ["dark", "light", "dark"] as const) {
    const theme = terminalThemeFor(mode);
    expect(attachHostTheme(theme, true)).toEqual({
      host_theme: terminalHostThemeReport(theme)!,
    });
    expect(attachHostTheme(theme, true).host_theme?.appearance).toBe(mode);
    expect(attachHostTheme(theme, false)).toEqual({});
  }
  expect(
    attachHostTheme({ background: "transparent", foreground: "#333" }, true),
  ).toEqual({});
});

test("host theme reports follow the terminal background, not the page", () => {
  expect(
    terminalHostThemeReport({ background: "#FFF", foreground: "#1f2328" }),
  ).toMatchObject({
    appearance: "light",
    background: "#ffffff",
    foreground: "#1f2328",
  });
  expect(
    terminalHostThemeReport({
      background: "#FFF",
      foreground: "#1f2328",
      cursor: "#0969da",
    }),
  ).toMatchObject({
    appearance: "light",
    background: "#ffffff",
    foreground: "#1f2328",
    cursor: "#0969da",
  });
  expect(
    terminalHostThemeReport({ background: "#0e1014", foreground: "#e6e6e6" })
      ?.appearance,
  ).toBe("dark");
  expect(
    terminalHostThemeReport({
      background: "rgba(0,0,0,0.5)",
      foreground: "#fff",
    }),
  ).toBeNull();
});

test("Thyra's own theme backgrounds are recognized in Herdr's appearance", () => {
  expect(isTerminalThemeBackground("#FFFFFF")).toBe(true);
  expect(isTerminalThemeBackground("#002b36")).toBe(true);
  expect(isTerminalThemeBackground("#123456")).toBe(false);
  expect(isTerminalThemeBackground("unknown")).toBe(false);
  expect(isTerminalThemeBackground(null)).toBe(false);
});

test("paints composition text in the theme's colours", () => {
  const blank = () => [0, 0, 0, 0] as [number, number, number, number];
  const preedit = {
    bg: blank(),
    activeBg: blank(),
    fg: blank(),
    underline: blank(),
    caret: blank(),
  };
  const fg = preedit.fg;
  themePreedit(
    { background: "#ffffff", foreground: "#000000", cursor: "#ff0000" },
    preedit,
  );
  // Updated in place: the renderer holds these arrays.
  expect(preedit.fg).toBe(fg);
  expect(preedit.fg).toEqual([0, 0, 0, 1]);
  expect(preedit.bg[0]).toBeCloseTo(0.88);
  expect(preedit.caret).toEqual([1, 0, 0, 1]);
  expect(preedit.underline).toEqual([0, 0, 0, 0.7]);
});
