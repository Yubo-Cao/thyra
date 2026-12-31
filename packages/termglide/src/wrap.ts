import type { Glyph } from "./cells.js";

/**
 * How agents lay their prompt out, so that a line break or a wrap can be
 * predicted. Checked against recordings of the real programs.
 */

export type WrapStyle = "claude" | "codex" | "cursor";
/** Columns an agent leaves free at the right of its prompt text. */
export const WRAP_MARGIN: Record<WrapStyle, number> = {
  claude: 2,
  codex: 1,
  cursor: 3,
};

export type Layout = {
  rows: Glyph[][];
  /** Cursor row and columns from the text's start. */
  row: number;
  col: number;
};

const width = (glyphs: readonly Glyph[]) =>
  glyphs.reduce((sum, g) => sum + g.width, 0);
const space = (g: Glyph | undefined) => g?.text === " ";

/** Wrap the whole input, including words that straddle the caret. */
export function layout(
  text: readonly Glyph[],
  columns: number,
  style: WrapStyle,
  caret = text.length,
): Layout | null {
  if (columns < 1 || caret < 0 || caret > text.length) return null;
  const rows: Glyph[][] = [];
  let line: Glyph[] = [];
  let last: Layout | null = null;
  const flush = () => {
    last =
      style === "codex"
        ? codexLine(line, columns)
        : claudeLine(line, columns, style === "cursor");
    if (last) rows.push(...last.rows);
    line = [];
    return !!last;
  };
  for (const glyph of text)
    if (glyph.width > columns) return null;
    else if (glyph.text !== "\n") line.push(glyph);
    else if (!flush()) return null;
  const before = rows.length;
  if (!flush()) return null;
  const end = last! as Layout;
  const row = before + end.row;
  while (rows.length <= row) rows.push([]);
  if (caret < text.length) {
    // Wrapping preserves glyph identity. A swallowed separator or an explicit
    // newline has no cell: the caret then stands after the previous glyph.
    const next = text[caret];
    for (const [i, glyphs] of rows.entries()) {
      const index = glyphs.indexOf(next);
      if (index >= 0) {
        const col = width(glyphs.slice(0, index));
        // Cursor can give the text its reserved caret cell when a long
        // word breaks exactly on the edge. Codex's excess spaces, in
        // contrast, have no visible cell the caret can safely occupy.
        const limit = columns + Number(style === "cursor");
        return col < limit ? { rows, row: i, col } : null;
      }
    }
    const prefix = layout(text.slice(0, caret), columns, style);
    return prefix && prefix.row < rows.length
      ? { rows, row: prefix.row, col: prefix.col }
      : null;
  }
  return { rows, row, col: end.col };
}

/** Claude Code and Cursor: wrap-ansi, which hard-breaks overlong words. */
function claudeLine(
  line: readonly Glyph[],
  columns: number,
  spare = false,
): Layout {
  const rows: Glyph[][] = [[]];
  let free = columns;
  const next = () => {
    rows.push([]);
    free = columns;
  };
  const put = (glyphs: readonly Glyph[]) => {
    for (const g of glyphs) {
      if (g.width > free) next();
      rows.at(-1)!.push(g);
      free -= g.width;
    }
  };
  let swallowed = false;
  let broken = false;
  for (let i = 0; i < line.length; ) {
    if (space(line[i])) {
      // The space at a wrap takes no cell, nor do those that follow it.
      if (!swallowed && free > 0) put([line[i]]);
      else if (!swallowed) {
        next();
        swallowed = true;
      }
      i++;
      continue;
    }
    let end = i;
    while (end < line.length && !space(line[end])) end++;
    const word = line.slice(i, end);
    const w = width(word);
    broken ||= w > columns;
    if (w > columns) {
      const here = 1 + Math.floor((w - free - 1) / columns);
      const there = Math.floor((w - 1) / columns);
      if (there < here && free < columns) next();
    } else if (w > free) next();
    put(word);
    swallowed = false;
    i = end;
  }
  // Cursor's own cursor would not fit after the rest of a broken word: it
  // then lets the rows have the column it had kept for it.
  if (spare && broken && !free) return claudeLine(line, columns + 1);
  return { rows, row: rows.length - 1, col: columns - free };
}

const WIDE_CLOSE = /^[、。，．：；！？）］｝」』】〉》”’…]$/u;
const WIDE_OPEN = /^[（［｛「『【〈《“‘]$/u;

/** Whether Unicode line breaking allows a break between two glyphs. */
function breakable(a: Glyph, b: Glyph): boolean | null {
  if (space(b)) return false;
  if (space(a)) return true;
  if (WIDE_CLOSE.test(b.text) || WIDE_OPEN.test(a.text)) return false;
  if (/^[)\]},.:;!?/]$/.test(b.text)) return false;
  if (/^[([{]$/.test(a.text)) return false;
  if (a.width === 2 || b.width === 2) return true;
  if (/^[-/?!]$/.test(a.text))
    return (
      /^[a-z(]$/i.test(b.text) ||
      (a.text !== "/" && a.text !== "-"
        ? true
        : /^\d$/.test(b.text)
          ? false
          : null)
    );
  if (/^[—|]$/.test(a.text) || /^[—|]$/.test(b.text)) return null;
  return false;
}

/** Codex: first fit over Unicode break opportunities. */
function codexLine(line: readonly Glyph[], columns: number): Layout | null {
  const rows: Glyph[][] = [];
  let row: Glyph[] = [];
  let used = 0;
  for (let i = 0; i < line.length; ) {
    let end = i + 1;
    while (end < line.length) {
      const cut = breakable(line[end - 1], line[end]);
      if (cut === null) return null;
      if (cut) break;
      end++;
    }
    let word = line.slice(i, end);
    let solid = word.length;
    while (solid && space(word[solid - 1])) solid--;
    if (used && used + width(word.slice(0, solid)) > columns) {
      rows.push(row);
      row = [];
      used = 0;
    }
    while (width(word.slice(0, solid)) > columns) {
      let n = 0;
      let w = 0;
      while (w + word[n].width <= columns) w += word[n++].width;
      rows.push(word.slice(0, n));
      word = word.slice(n);
      solid -= n;
    }
    row.push(...word);
    used += width(word);
    i = end;
  }
  rows.push(row);
  // A full row has no cell left for the cursor, which waits on the next one.
  return used >= columns
    ? { rows, row: rows.length, col: used - columns }
    : { rows, row: rows.length - 1, col: used };
}
