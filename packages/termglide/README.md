# termglide

Smooth scrolling, local typing previews and prompt detection for terminal
renderers. Install with `npm install termglide`. The package ships ES modules
and TypeScript declarations, uses `Intl.Segmenter` and has no dependencies.

The host supplies a monotonic clock in milliseconds, rendered cells and row
identities. It handles input, transport and painting. Coordinates start at zero.

## Scrolling

A gesture controls the picture. Redraws supply rows underneath it. Positive
travel reveals older history. Speeds are rows per second. Use a stable hash
of each row's text and attributes, and flag rows with text, background or
inverse video as nonblank. Here the cached row values are numeric IDs.

```ts
import {
  ScrollFollower, detectBandShift, lostOverlap, wheelBatches,
  type BandDigest,
} from "termglide/scroll";

const f = new ScrollFollower<number>({
  height: 28, rowHeight: 20, scale: 2, now: 0, roundTripMs: 80,
});
f.touch(0);
f.drag(0.75, 10); // incremental rows
f.release(45, 20);

function tick(now: number) {
  const requests = wheelBatches(f.frame(now));
  return { requests, offset: f.offset, above: f.above, below: f.below };
}

function redraw(a: BandDigest, b: BandDigest, ids: number[], now: number) {
  const shift = detectBandShift(a, b, {
    preferredSign: f.preferredSign, expectedShift: f.drawn - f.requested,
  });
  if (!shift) {
    if (lostOverlap(a, b, f.preferredSign)) f.lostOverlap(now);
    return;
  }
  const { regionTop: top, regionBottom: bottom, shiftLines: k } = shift;
  const band = ids.slice(top, bottom + 1); // old screen, top to bottom
  const exited = k < 0 ? band.slice(k) : band.slice(0, k);
  f.redraw(-k, exited, band.length, now);
}
```

Call `tick` on each display frame while `f.active`. Send the signed wheel
requests in order and translate only the scrolling band by `offset` rows.
The detector reports the opposite sign to follower travel. For a stepped
wheel, call `f.nudge(rows, now)` for each notch. Retargeting preserves speed.
`ScrollMomentum` and `FlickCarry(rowHeight)` are also available separately.

## Predictive echo

Always send the actual input through your normal input path. Draw the overlay
above the terminal, covering the larger of `width` and `eraseCols` columns.
Move an application-drawn inverse block to `cursorCol` when `blockCursor` is
true. A null overlay clears the preview.

```ts
import {
  PredictiveEchoEngine, echoEnabled, type EchoSnapshot,
} from "termglide/echo";
import { detectPromptBox } from "termglide/agents";

const echo = new PredictiveEchoEngine();
const rtt = 90;
const enabled = echoEnabled("auto", rtt, false);
const rows = ["response", "", "› ", "", "  model · cwd"];

function snapshot(text: string): EchoSnapshot {
  rows[2] = text;
  const cursor = { cursorRow: 2, cursorCol: text.length, cols: 80 };
  return {
    row: 2, col: cursor.cursorCol, cols: 80, kind: "agent",
    cursorVisible: true, box: detectPromptBox(rows, cursor),
    // This example's confirmed cells are all one column wide.
    cells: Array.from(text, text => ({
      text, width: 1, muted: false, inverse: false,
    })),
  };
}

if (enabled) {
  echo.insert("hi", snapshot("› "), 10, rtt);
  echo.reconcile(snapshot("› h"), 90); // preview now shows "i"
  echo.backspace(snapshot("› h"), 95, rtt);
  echo.reconcile(snapshot("› h"), 170);
  if (echo.deadline !== null) echo.expire(echo.deadline);
}
```

Use the terminal's cell widths for confirmed text. Wide continuation slots
may be omitted or have width zero. Mark dim hints and muted autosuggestions
with `muted`. Each edit and reconciliation returns the latest overlay.
Schedule `expire(now)` at `deadline` and call `reset()` for other keys, blur,
scroll or selection. Auto mode switches on above 60 ms and off below 40 ms.

A screen shows some earlier state, not the latest one: keys may be on their way,
and a program may draw one edit in several steps. Edits stay pending until a
screen shows them. Report input you do not predict (Enter, arrows, a paste) with
`echo.reset(now, seq)`, so that later text is not predicted from a screen that
input has yet to reach.

If your server can tell when a program has had its input, number the input and
pass the numbers on. Send the acknowledgement about 50 ms after the program got
the input, in order with the output, and apply it once that output is drawn:

```ts
echo.insert("a", snapshot, now, rtt, 7);
echo.ack(7, now); // the next screen reflects input 1 to 7
```

Without acknowledgements the engine estimates the delay from confirmed edits.

## Agent prompts

`detectPromptBox(rows, { cols, cursorRow, cursorCol, undimmed })` recognizes
Claude Code, Codex, legacy Cursor and unified Grok Build, returning geometry,
text and selection state. Both Cursor and Grok accept half-block and framed
composers. `claudeFramed` describes the frame geometry, not the agent brand.
Box row bounds are inclusive. Input columns are half-open. Optionally pass
viewport rows processed by `undimmedLine(cells)` to distinguish placeholders
from drafts. Use `extractRecentOutput(rows, box)` for the transcript above it.

For a known agent, `scanPromptBox(agent, rows, cols)` distinguishes a visible
box, an absent box and an unsupported agent. A visible box marked
`transcriptFocused` leaves the keyboard with the TUI. `promptEditorFrame` computes
placement. `screenShowsSelection(rows, belowRow)` checks recent choices below
an optional cutoff.

MIT
