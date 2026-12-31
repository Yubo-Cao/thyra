export interface TerminalCell {
  text: string;
  /** One grapheme per cell. Optional zero-width continuation slots are skipped. */
  width: number;
  muted: boolean;
  inverse: boolean;
}

// Cursor's first placeholder glyph may be inverse or resolved to RGB.
export function isHint(cells: readonly TerminalCell[], i: number) {
  const cell = cells[i];
  if (cell.muted) return true;
  if (!cells[i + 1]?.muted) return false;
  const arrow = cells[i - 2];
  return (
    cell.inverse || (arrow?.text === "→" && arrow.muted && cells[i - 1].muted)
  );
}

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
export function* graphemes(text: string) {
  // Avoid constructing an Intl segment record per key in ordinary commands.
  if (/^[ -~]+$/.test(text)) return yield* text;
  for (const { segment } of segmenter.segment(text)) yield segment;
}

/** Narrow ambiguous width, East Asian wide/fullwidth and emoji presentation. */
export function cellWidth(glyph: string) {
  if (glyph.length === 1 && glyph >= " " && glyph <= "~") return 1;
  if (!glyph || /^[\p{Mark}\p{Control}\p{Format}\p{Cs}]/u.test(glyph)) return 0;
  // A text-presentation watch/star is narrow in the VT. A ZWJ sequence
  // can instead acquire its emoji presentation from a later component.
  if (/^\p{Emoji}\ufe0e$/u.test(glyph) && glyph.length === 2) return 1;
  if (/(?:^|\u200d)\p{Emoji_Presentation}|[\ufe0f\u20e3]/u.test(glyph))
    return 2;
  const n = glyph.codePointAt(0)!;
  return (n >= 0x1100 && n <= 0x115f) ||
    n === 0x2329 ||
    n === 0x232a ||
    (n >= 0x2e80 &&
      n <= 0xa4cf &&
      n !== 0x303f &&
      !(n >= 0x3248 && n <= 0x324f)) ||
    (n >= 0xa960 && n <= 0xa97c) ||
    (n >= 0xac00 && n <= 0xd7a3) ||
    (n >= 0xf900 && n <= 0xfaff) ||
    (n >= 0xfe10 && n <= 0xfe19) ||
    (n >= 0xfe30 && n <= 0xfe6b) ||
    (n >= 0xff01 && n <= 0xff60) ||
    (n >= 0xffe0 && n <= 0xffe6) ||
    (n >= 0x16fe0 && n <= 0x18dff) ||
    (n >= 0x1aff0 && n <= 0x1b2ff) ||
    (n >= 0x1f200 && n <= 0x1f2ff) ||
    (n >= 0x20000 && n <= 0x3fffd)
    ? 2
    : 1;
}

export function columns(text: string) {
  let width = 0;
  for (const glyph of graphemes(text)) width += cellWidth(glyph);
  return width;
}

/** One drawn character and the columns it takes. */
export type Glyph = Pick<TerminalCell, "text" | "width">;

/** Text as glyphs, a line break as one of no width. Null if some have none. */
export function glyphsOf(text: string): Glyph[] | null {
  const glyphs: Glyph[] = [];
  for (const glyph of graphemes(text.normalize())) {
    const width = cellWidth(glyph);
    if (!width && glyph !== "\n") return null;
    glyphs.push({ text: glyph, width });
  }
  return glyphs;
}
