// JavaScriptCore only. Keep the factory result as a JSValue and invoke its methods.
// Flags are 0/1. Rows and columns are zero-based. Times are ms and speeds rows/s.
// Row identities are host-owned safe integers. Pass [] for an absent box or region.
import * as core from "./src/index.js";

type Cell = [text: string, width: number, muted: number, inverse: number];
type Box = [
  kind: core.DetectedPromptBox["kind"],
  top: number,
  bottom: number,
  inputTop: number,
  inputBottom: number,
  inputLeft: number,
  inputRight: number,
  promptChar: string,
  currentText: string,
  selectionActive: number,
  footer: number,
  room: number,
  suggestion: string,
];
type Snapshot = [
  row: number,
  col: number,
  cols: number,
  cells: Cell[],
  cursorVisible: number,
  kind: "agent" | "shell",
  box: Box | [],
  alternateScreen?: number,
  mouseReporting?: number,
  lines?: Cell[][],
  height?: number,
];

function cells(values: Cell[]) {
  return values.map(([text, width, muted, inverse]) => ({
    text,
    width,
    muted: !!muted,
    inverse: !!inverse,
  }));
}
function snapshot([
  row,
  col,
  cols,
  values,
  visible,
  kind,
  box,
  alt,
  mouse,
  lines,
  height,
]: Snapshot): core.EchoSnapshot {
  let region: core.DetectedPromptBox | undefined;
  if (box.length) {
    const [
      name,
      top,
      bottom,
      inputTop,
      inputBottom,
      inputLeft,
      inputRight,
      promptChar,
      currentText,
      selection,
      footer,
      room,
      suggestion,
    ] = box;
    region = {
      kind: name,
      footer,
      room,
      promptChar,
      currentText,
      isEmpty: !currentText.trim(),
      suggestion,
      top,
      bottom,
      inputTop,
      inputBottom,
      inputLeft,
      inputRight,
      rightPadCols: name === "claudeFramed" ? 2 : 1,
      selectionActive: !!selection,
    };
  }
  return {
    row,
    col,
    cols,
    cells: cells(values),
    lines: lines?.map(cells),
    height,
    cursorVisible: !!visible,
    kind,
    box: region,
    alternateScreen: !!alt,
    mouseReporting: !!mouse,
  };
}

function optNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export const bridge = {
  follower(
    height: number,
    rowHeight: number,
    scale: number,
    now: number,
    rtt: number | null = 60,
    rowsPerWheel = 1,
    end = 0,
    keep = 0,
    above: number[] = [],
    below: number[] = [],
    endAt?: number | null,
  ) {
    const f = new core.ScrollFollower<number>({
      height,
      rowHeight,
      scale,
      now,
      roundTripMs: optNum(rtt) ?? 60,
      rowsPerWheel: optNum(rowsPerWheel) ?? 1,
      end: optNum(end) ?? 0,
      endAt:
        typeof endAt === "number" && Number.isFinite(endAt) && endAt >= 0
          ? endAt
          : undefined,
      keep: optNum(keep) ?? 0,
      above: Array.isArray(above) ? above : [],
      below: Array.isArray(below) ? below : [],
    });
    return {
      touch: (now: number) => f.touch(now),
      drag: (rows: number, now: number) => f.drag(rows, now),
      release: (velocity: number, now: number) => f.release(velocity, now),
      nudge: (rows: number, now: number) => f.nudge(rows, now),
      redraw: (rows: number, exited: number[], height: number, now: number) =>
        f.redraw(rows, exited, height, now),
      cover: (rows: number[]) => f.cover(rows),
      lostOverlap: (now: number) => f.lostOverlap(now),
      acceptsRedraw: (now: number) => +f.acceptsRedraw(now),
      redrawWaitMs: (now: number) => f.redrawWaitMs(now),
      endAt: () => f.endAt ?? -1,
      // The nearest `count` rows on each side of the app's screen, or all.
      rows: (count = Infinity) =>
        count <= 0
          ? [[], []]
          : [f.above.slice(-count), f.below.slice(0, count)],
      // frame -> [wheels, shown, offset, drawn, rowsPerWheel, active, wanted,
      // velocity, preferredSign, expectedShift, skipped, IDs, inFlight, end, acceptsRedraw, endAt]
      // IDs are of the rows that show, above the app's screen when the offset
      // is positive, else below; `skipped` more lie between them and it.
      frame(now: number, linkMs?: number, readAhead?: number) {
        if (readAhead === 1) f.enableReadAhead();
        else if (readAhead === 0) f.disableReadAhead();
        const wheels = f.frame(now, optNum(linkMs));
        const { above, below, offset } = f;
        const far = Math.ceil(Math.abs(offset));
        const skipped = Math.max(0, Math.floor(Math.abs(offset) - f.rows));
        return [
          wheels,
          f.shown,
          f.offset,
          f.drawn,
          f.rowsPerWheel,
          +f.active,
          f.wanted,
          f.velocity,
          f.preferredSign,
          f.drawn - f.requested,
          skipped,
          offset > 0
            ? above.slice(
                Math.max(0, above.length - far),
                Math.max(0, above.length - skipped),
              )
            : below.slice(skipped, far),
          +f.inFlight,
          f.end,
          +f.acceptsRedraw(now),
          f.endAt ?? -1,
        ];
      },
    };
  },
  momentum(
    from: number,
    velocity: number,
    now: number,
    rowHeight: number,
    scale: number,
    step = 1,
    anchor = 0,
  ) {
    const curve = new core.ScrollMomentum({
      from,
      velocity,
      now,
      rowHeight,
      scale,
      step,
      anchor,
    });
    return {
      frame: (now: number) => [
        curve.position(now),
        curve.velocity(now),
        curve.destination,
      ],
    };
  },
  flickCarry(rowHeight: number) {
    const f = new core.FlickCarry(rowHeight);
    return {
      catchFlick: (speed: number, now: number) => f.catchFlick(speed, now),
      move: (now: number) => f.move(now),
      release: (speed: number) => f.release(speed),
    };
  },
  wheelBatches: core.wheelBatches,
  localScroll(
    rows: number,
    total: number,
    top: number,
    rowHeight: number,
    scale: number,
    now: number,
    availableStart?: number | null,
    availableEnd?: number | null,
    dragging = 0,
  ) {
    const model = new core.LocalScrollModel({
      rows,
      total,
      top,
      rowHeight,
      scale,
      now,
      availableStart: optNum(availableStart),
      availableEnd: optNum(availableEnd),
      dragging: !!dragging,
    });
    return {
      sync: (
        rows: number,
        total: number,
        availableStart?: number | null,
        availableEnd?: number | null,
        anchorTop?: number | null,
      ) =>
        model.sync({
          rows,
          total,
          availableStart: optNum(availableStart),
          availableEnd: optNum(availableEnd),
          anchorTop: optNum(anchorTop),
        }),
      touch: (now: number) => model.touch(now),
      drag: (deltaRows: number, now: number) => model.drag(deltaRows, now),
      release: (velocity: number, now: number) => model.release(velocity, now),
      nudge: (deltaRows: number, now: number) => model.nudge(deltaRows, now),
      jumpTo: (top: number) => model.jumpTo(top),
      // frame -> [shownTop, wantedTop, commitTop, offsetRows, active, velocity, atTop, atBottom]
      frame(now: number) {
        const s = model.frame(now);
        return [
          s.shownTop,
          s.wantedTop,
          s.commitTop,
          s.offsetRows,
          +s.active,
          s.velocity,
          +s.atTop,
          +s.atBottom,
        ];
      },
      // prefetch -> [needed, start, end, lowWatermark, highWatermark]
      prefetch(latencyMs: number | null = 60, minScreens: number | null = 2) {
        const p = model.prefetchRange(
          optNum(latencyMs) ?? 60,
          optNum(minScreens) ?? 2,
        );
        return [+p.needed, p.start, p.end, p.lowWatermark, p.highWatermark];
      },
    };
  },
  historyBudget: (
    rows: number,
    lowBandwidth: number,
    rttMs: number | null = 60,
  ) =>
    core.BackgroundRefreshPlanner.historyBudget(
      rows,
      !!lowBandwidth,
      optNum(rttMs) ?? 60,
    ),
  maxRefreshConcurrency: (lowBandwidth: number, rttMs: number | null = 60) =>
    core.BackgroundRefreshPlanner.maxConcurrency(
      !!lowBandwidth,
      optNum(rttMs) ?? 60,
    ),
  paneCache(maxPanes = 24, maxTotalRows = 12000, maxRowsPerPane = 2000) {
    const store = new core.CrossPaneScrollStore<number>({
      maxPanes: optNum(maxPanes) ?? 24,
      maxTotalRows: optNum(maxTotalRows) ?? 12000,
      maxRowsPerPane: optNum(maxRowsPerPane) ?? 2000,
    });
    return {
      // Returns evicted row IDs so the host frees native row/picture storage.
      save(
        key: string,
        cols: number,
        rows: number,
        bandTop: number,
        bandBottom: number,
        rowsPerWheel: number,
        end: number,
        above: number[],
        aboveHashes: number[],
        aboveNonBlank: number[],
        screen: number[],
        screenHashes: number[],
        screenNonBlank: number[],
        below: number[],
        belowHashes: number[],
        belowNonBlank: number[],
        now: number,
        endAt?: number | null,
      ) {
        return store.save(key, {
          cols,
          rows,
          band:
            bandTop >= 0 && bandBottom >= bandTop
              ? { regionTop: bandTop, regionBottom: bandBottom }
              : null,
          rowsPerWheel,
          end,
          endAt:
            typeof endAt === "number" && Number.isFinite(endAt) && endAt >= 0
              ? endAt
              : null,
          above,
          aboveHashes,
          aboveNonBlank: aboveNonBlank.map(Boolean),
          screen,
          screenHashes,
          screenNonBlank: screenNonBlank.map(Boolean),
          below,
          belowHashes,
          belowNonBlank: belowNonBlank.map(Boolean),
          lastUsedAt: now,
          lastRefreshedAt: now,
        });
      },
      // Returns [] on miss or [bandTop, bandBottom, rowsPerWheel, end, aboveIds, belowIds, endAt].
      restore(
        key: string,
        [hashes, nonBlank]: [number[], number[]],
        cols: number,
        rows: number,
        now: number,
        floating = -1,
      ) {
        const restored = store.restore(
          key,
          { hashes, nonBlank },
          cols,
          rows,
          now,
          optNum(floating) ?? -1,
        );
        if (!restored) return [];
        return [
          restored.band.regionTop,
          restored.band.regionBottom,
          restored.rowsPerWheel,
          restored.end,
          restored.above,
          restored.below,
          restored.endAt ?? -1,
        ];
      },
      delete: (key: string) => store.delete(key),
      clear: () => store.clear(),
      stats: () => [store.paneCount, store.rowCount],
    };
  },
  // Each digest is [hashes, nonBlankFlags]. Returns [top, bottom, shiftLines]
  // or [] for no match, [1] for lost overlap. Region = [top, bottom] inclusive.
  band(
    [hashes, nonBlank]: [number[], number[]],
    [next, ink]: [number[], number[]],
    preferredSign = 0,
    expectedShift = 0,
    region: number[] = [],
  ) {
    const a = { hashes, nonBlank },
      b = { hashes: next, nonBlank: ink };
    const match = core.detectBandShift(a, b, { preferredSign, expectedShift });
    if (match) return [match.regionTop, match.regionBottom, match.shiftLines];
    const bounds = region.length
      ? { regionTop: region[0], regionBottom: region[1] }
      : undefined;
    return core.lostOverlap(a, b, preferredSign, bounds) ? [1] : [];
  },
  floating: (rows: string[]) => core.floatingRow(rows),
  // The row of `text` the screen's first row stands on now, or [].
  locate(
    [hashes, nonBlank]: [number[], number[]],
    [rows, ink]: [number[], number[]],
    near = 0,
  ) {
    const at = core.locateScreen(
      { hashes, nonBlank },
      { hashes: rows, nonBlank: ink },
      near,
    );
    return at === null ? [] : [at];
  },
  echoEnabled: (mode: core.EchoMode, rtt: number, previous: number) =>
    +core.echoEnabled(mode, rtt, !!previous),
  echo() {
    const engine = new core.PredictiveEchoEngine();
    // All edits and redraws return [deadline, overlay]. -1 means no deadline.
    // Overlay is [] or [row, col, text, width, eraseCols, cursorCol, blockCursor, cursorRow, rows, ground].
    // Rows use -1 for a new, blank source.
    const result = (o: core.EchoOverlay | null) => [
      engine.deadline ?? -1,
      o
        ? [
            o.row,
            o.col,
            o.text,
            o.width,
            o.eraseCols,
            o.cursorCol,
            +o.blockCursor,
            o.cursorRow,
            o.rows.map((r) => [
              r.row,
              r.source ?? -1,
              r.col,
              r.text,
              r.width,
              r.eraseCols,
            ]),
            o.ground ? [o.ground.row, o.ground.col] : [],
          ]
        : [],
    ];
    const screen = (s: Snapshot | []) => (s.length ? snapshot(s) : null);
    return {
      // Pass [] for a screen without a readable prompt line. `seq` numbers
      // the input for `ack`; omit it where the server does not acknowledge.
      insert: (
        text: string,
        s: Snapshot | [],
        now: number,
        rtt: number,
        seq?: number,
      ) => result(engine.insert(text, screen(s), now, rtt, seq)),
      backspace: (s: Snapshot | [], now: number, rtt: number, seq?: number) =>
        result(engine.backspace(screen(s), now, rtt, seq)),
      command: (
        bytes: string,
        s: Snapshot | [],
        now: number,
        rtt: number,
        seq?: number,
      ) => {
        const edit = core.echoCommand(bytes);
        return result(
          edit
            ? engine.command(edit, screen(s), now, rtt, seq)
            : engine.reset(now, seq),
        );
      },
      reconcile: (s: Snapshot | [], now: number) =>
        result(engine.reconcile(screen(s), now)),
      ack: (seq: number, now: number) => engine.ack(seq, now),
      expire: (now: number) => result(engine.expire(now)),
      // With a time: input that cannot be predicted is on its way.
      reset: (now?: number, seq?: number) => result(engine.reset(now, seq)),
    };
  },
  undimmedLine: (values: Cell[]) => core.undimmedLine(cells(values)),
  detect(
    rows: string[],
    cursorRow: number,
    cursorCol: number,
    cols?: number | null,
    undimmed?: string[] | null,
    cursorVisible?: boolean,
  ): Box | [] {
    const b = core.detectPromptBox(rows, {
      cursorRow,
      cursorCol,
      cols: cols ?? undefined,
      undimmed: Array.isArray(undimmed) ? undimmed : undefined,
      cursorVisible:
        typeof cursorVisible === "boolean" ? cursorVisible : undefined,
    });
    return b
      ? [
          b.kind,
          b.top,
          b.bottom,
          b.inputTop,
          b.inputBottom,
          b.inputLeft,
          b.inputRight,
          b.promptChar,
          b.currentText,
          +b.selectionActive,
          b.footer,
          b.room,
          b.suggestion,
        ]
      : [];
  },
  selection: (rows: string[], belowRow = -1) =>
    +core.screenShowsSelection(rows, belowRow),
  output: (rows: string[], box: Box | []) =>
    core.extractRecentOutput(rows, box.length ? { top: box[1] } : null),
};

Object.assign(globalThis, { termglide: { ...core, bridge } });
