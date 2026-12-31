import {
  agentInputHasText,
  detectClaudePromptBox,
  screenShowsSelection,
} from "termglide/agents";
import {
  type BandShift,
  clearOfLabel,
  detectBandShift,
  floatingRow,
  lostOverlap,
} from "termglide/scroll";
import type { RenderState } from "./terminalEngine";
import type { TerminalScrollCache } from "./terminalScrollCache";
import {
  type CachedRow,
  scrollDigest,
  snapshotRenderState,
} from "./terminalScrollOverscan";

type Band = Pick<BandShift, "regionTop" | "regionBottom">;
export type TuiScreen = ReturnType<typeof captureTui>;

export function captureTui(
  state: RenderState,
  previous?: readonly CachedRow[],
) {
  const snapshot = snapshotRenderState(state, previous);
  const { rows } = snapshot;
  const text = rows.map((r) => r.key);
  const label = floatingRow(text);
  const box = detectClaudePromptBox(text, state.cols);
  // Fullscreen Claude leaves a status slot (sometimes just spaces) above
  // its top rule. While scrolled, the last line is covered by a jump label
  // and the first can be replaced by a sticky copy of an older question.
  const claude =
    box && box.top >= 2 && text[box.top]!.startsWith("──")
      ? {
          regionTop: label >= 0 && /^❯(?:\s|$)/.test(text[0]!) ? 1 : 0,
          regionBottom: label >= 0 ? label - 1 : box.top - 2,
        }
      : null;
  return {
    ...snapshot,
    text,
    label,
    box,
    claude,
    digest: scrollDigest(rows, label),
  };
}

export function coldClaudeBand(screen: TuiScreen) {
  const { box, text, claude, label } = screen;
  if (
    !box ||
    !claude ||
    label >= 0 ||
    claude.regionBottom < 12 ||
    agentInputHasText(text, box) ||
    screenShowsSelection(text) ||
    !/^❯\s*$/.test(text[box.inputTop]!)
  )
    return null;
  // Don't probe an empty welcome screen or a short, sparse conversation
  // where even one wheel could not be verified by overlap.
  const ink = new Set(
    text.slice(0, claude.regionBottom).filter((s) => s.trim()),
  );
  return ink.size >= 6 ? claude : null;
}

/** Compare only the rows visible in *both* screens. Neither a late label
 * nor a pinned question can then be mistaken for an exiting line. */
export function tuiShift(
  before: TuiScreen,
  after: TuiScreen,
  preferredSign = 0,
  expectedShift = 0,
) {
  let shift = detectBandShift(before.digest, after.digest, {
    preferredSign,
    expectedShift,
  });
  if (before.claude && after.claude) {
    const common = {
      regionTop: Math.max(before.claude.regionTop, after.claude.regionTop),
      regionBottom: Math.min(
        before.claude.regionBottom,
        after.claude.regionBottom,
      ),
    };
    // Ink may paint the sticky question and label one frame *after* the
    // transcript moves. Only the band edges changed: transfer the covered
    // rows to/from the sides without counting a second wheel response.
    if (!shift && chromeChanged(before, after)) {
      for (let i = common.regionTop; i <= common.regionBottom; i++)
        if (before.text[i] !== after.text[i]) return null;
      shift = { ...common, shiftLines: 0 };
    } else if (shift) shift = { ...shift, ...common };
  }
  if (!shift) return null;
  shift = clearOfLabel(clearOfLabel(shift, before.label), after.label);
  const { regionTop, regionBottom, shiftLines } = shift;
  const count = Math.abs(shiftLines);
  if (
    regionBottom - regionTop + 1 <= count ||
    [before.label, after.label].some((r) => r >= regionTop && r <= regionBottom)
  )
    return null;
  const first = shiftLines < 0 ? regionBottom + 1 - count : regionTop;
  return { ...shift, exiting: before.rows.slice(first, first + count) };
}

function chromeChanged(before: TuiScreen, after: TuiScreen) {
  return (
    before.claude &&
    after.claude &&
    before.box?.top === after.box?.top &&
    (before.label !== after.label ||
      before.claude.regionTop !== after.claude.regionTop)
  );
}

export function saveTui(
  cache: TerminalScrollCache,
  key: string,
  current: TuiScreen,
  band: Band,
  around: {
    above: readonly CachedRow[];
    below: readonly CachedRow[];
    rowsPerWheel: number;
    gainVerified?: boolean;
    end: number;
    endAt: number | null;
  },
) {
  const { regionTop, regionBottom } = band;
  if (current.label >= regionTop && current.label <= regionBottom) return;
  const screen = current.rows.slice(regionTop, regionBottom + 1);
  const above = [...around.above];
  const below = [...around.below];
  // The sides only contain uncovered rows. Do not scan thousands of lines
  // for the live floating label on each streamed newline.
  const a = scrollDigest(above, -1);
  const b = scrollDigest(below, -1);
  const now = Date.now();
  cache.saveTuiTranscript(key, {
    cols: current.rows[0]!.cols,
    rows: current.rows.length,
    band: { regionTop, regionBottom },
    rowsPerWheel: around.rowsPerWheel,
    gainVerified: around.gainVerified,
    end: around.end,
    endAt: around.endAt,
    above,
    aboveHashes: a.hashes,
    aboveNonBlank: a.nonBlank,
    screen,
    screenHashes: current.digest.hashes.slice(regionTop, regionBottom + 1),
    screenNonBlank: current.digest.nonBlank.slice(regionTop, regionBottom + 1),
    below,
    belowHashes: b.hashes,
    belowNonBlank: b.nonBlank,
    lastUsedAt: now,
    lastRefreshedAt: now,
  });
}

/** One live anchor per view. The connection LRU owns all off-screen rows.
 * No wheel, history RPC, or cache mutation on spinner-only redraws. */
export class TuiRecorder {
  private key = "";
  screen: TuiScreen | null = null;
  constructor(private readonly cache: TerminalScrollCache) {}

  record(key: string, state: RenderState) {
    const before = this.key === key ? this.screen : null;
    this.key = key;
    const current = captureTui(state, before?.rows);
    this.screen = current;
    if (
      !before ||
      before.rows.length !== state.rows ||
      before.rows[0]?.cols !== state.cols
    )
      return;
    // Spinner, prompt and status updates can be far apart. Avoid searching
    // the entire grid for a shift on these (and on cursor-only repaints).
    let changed = 0;
    for (let i = 0; i < current.rows.length && changed < 3; i++)
      if (before.text[i] !== current.text[i]) changed++;
    if (changed < 3 && !chromeChanged(before, current)) return;
    const shift = tuiShift(before, current);
    if (!shift) {
      // Never append through a modal or a replacement. Leave the old
      // transcript available if the previous screen subsequently returns.
      if (lostOverlap(before.digest, current.digest)) this.screen = null;
      return;
    }
    this.commit(key, before, current, shift);
  }

  commit(
    key: string,
    before: TuiScreen,
    current: TuiScreen,
    shift: NonNullable<ReturnType<typeof tuiShift>>,
  ) {
    this.key = key;
    this.screen = current;
    const { regionTop, regionBottom, shiftLines, exiting } = shift;
    const old = this.cache.tuiStore.restore(
      key,
      before.digest,
      before.rows[0]!.cols,
      before.rows.length,
      Date.now(),
      before.label,
    );
    const above =
      old && old.band.regionTop <= regionTop
        ? [...old.above, ...before.rows.slice(old.band.regionTop, regionTop)]
        : [];
    const below =
      old && old.band.regionBottom >= regionBottom
        ? [
            ...before.rows.slice(regionBottom + 1, old.band.regionBottom + 1),
            ...old.below,
          ]
        : [];
    if (shiftLines > 0) {
      above.push(...exiting);
      below.splice(0, shiftLines);
    } else {
      above.splice(Math.max(0, above.length + shiftLines));
      below.unshift(...exiting);
    }
    const band = current.claude ?? shift;
    above.splice(Math.max(0, above.length - (regionTop - band.regionTop)));
    below.splice(0, band.regionBottom - regionBottom);
    saveTui(this.cache, key, current, band, {
      above,
      below,
      rowsPerWheel: old?.rowsPerWheel ?? 1,
      gainVerified: old?.gainVerified,
      end: 0,
      endAt: null,
    });
  }
}
