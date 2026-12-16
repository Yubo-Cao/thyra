import { expect, test } from "bun:test";
import {
  TERMINAL_FRAME_HEAD,
  terminalFrameText,
} from "../../../shared/terminalFrame";
import type { CellData, FrameData } from "./frame-codec";
import { frameToAnsiParts } from "./frame-to-ansi";
import { appliedGrid, planDelta, snapshotGrid } from "./terminal-delta-v2";
import { TerminalFrameStream } from "./terminal-frame-stream";
import { decodeBinaryFrame } from "./terminal-binary";
import { appendHistory, decompressPayload } from "./terminal-dict-lz";

function cell(symbol: string): CellData {
  return { symbol, fg: 0, bg: 0, modifier: 0, hyperlink: null, skip: false };
}

function screen(lines: string[], width = 80, cursorY?: number): FrameData {
  const cells: CellData[] = [];
  for (const line of lines) {
    const end = cells.length + width;
    for (const symbol of line) {
      if (cells.length >= end) break;
      cells.push(cell(symbol));
      if (Bun.stringWidth(symbol) === 2 && cells.length < end)
        cells.push(cell(" "));
    }
    while (cells.length < end) cells.push(cell(" "));
  }
  return {
    width,
    height: lines.length,
    cells,
    hyperlinks: [],
    cursor:
      cursorY === undefined
        ? null
        : { x: 5, y: cursorY, visible: true, shape: 1 },
  };
}

function delta(before: FrameData, after: FrameData) {
  const prev = snapshotGrid(before);
  return planDelta(prev, snapshotGrid(after, prev))
    .chunks.map((c) => c.text)
    .join("");
}

test("minimal SGR changes only new colors, preserves intensity, balances OSC 8 and resets once", () => {
  const frame = screen(["ABCDEF", "GHI"]);
  for (let i = 0; i < 4; i++) {
    frame.cells[i].fg = i === 0 ? 2 : 3;
    frame.cells[i].modifier = i < 2 ? 3 : 1;
    frame.cells[i].hyperlink = 0;
  }
  frame.cells[3].bg = 0x0100007a;
  frame.cells[5].modifier = frame.cells[80].modifier = 4;
  frame.cells[81].hyperlink = 1;
  frame.hyperlinks = ["https://example.org", "bad\x1b]8;;injection"];
  const text = planDelta(undefined, snapshotGrid(frame)).chunks[0].text;
  expect(text).toContain(
    "\x1b]8;;https://example.org\x1b\\\x1b[1;2;31mA\x1b[32mB\x1b[22;1mC\x1b[48;5;122mD",
  );
  expect(text).toContain("\x1b]8;;\x1b\\\x1b[mE\x1b[3mF\x1b[2;1HG\x1b[mHI");
  expect(text).not.toContain("injection");
  expect(text).not.toContain("39;49");
  const next = { ...frame, hyperlinks: ["https://new.org"] };
  expect(delta(frame, next)).toContain("https://new.org");
});

const lines = Array.from(
  { length: 16 },
  (_, i) => `${i}: ${String.fromCharCode(i + 65).repeat(48)} ${i * 31}ms`,
);
test("middle transcript scrolls up/down by two without moving header or prompt", () => {
  const pinned = (body: string[]) =>
    screen(
      [
        "agent",
        "workspace",
        ...body,
        "╭" + "─".repeat(74) + "╮",
        "❯ typing…",
        "╰" + "─".repeat(74) + "╯",
      ],
      80,
      15,
    );
  const a = pinned(lines.slice(0, 12)),
    b = pinned(lines.slice(2, 14));
  const up = delta(a, b);
  expect(up).toContain("\x1b[m\x1b[3;14r\x1b[2S\x1b[r\x1b[?7l");
  expect(up).toContain(lines[13]);
  expect(up).not.toContain("typing");
  const down = delta(b, a);
  expect(down).toContain("\x1b[m\x1b[3;14r\x1b[2T\x1b[r\x1b[?7l");
  expect(down).toContain(lines[0]);
  expect(down.endsWith("\x1b[?7h\x1b[16;6H\x1b[1 q\x1b[?25h")).toBe(true);
});

test("separate bands move independently; tiny shifts don't pay scroll overhead", () => {
  const a = screen([...lines.slice(0, 5), "divider", ...lines.slice(8, 13)]);
  const b = screen([...lines.slice(1, 6), "divider", ...lines.slice(7, 12)]);
  expect(delta(a, b)).toContain("\x1b[1;5r\x1b[1S\x1b[r");
  expect(delta(a, b)).toContain("\x1b[7;11r\x1b[1T\x1b[r");
  expect(delta(screen(["a", "b"]), screen(["b", "c"]))).not.toContain(
    "\x1b[1S",
  );
});

test("span coalescing, suffix erasure, styled rewrites and wide-glyph anchoring", () => {
  const a = screen(["0123456789ABCDEFGHIJK"]);
  const b = screen(["01a34567b9ABCDEzGHIJK"]);
  expect(delta(a, b)).toContain("\x1b[1;3Ha34567b\x1b[1;16Hz");
  expect(delta(a, screen(["0123456789A"]))).toContain("\x1b[1;12H\x1b[m\x1b[K");
  const wide = screen(["a界b🎵cdefghijklmnopqrstuvwxyz"]);
  wide.cells[5].skip = true;
  const narrow = screen(["aXYb45cdefghijklmnopqrstuvwxyz"]);
  expect(delta(wide, narrow)).toContain("\x1b[1;2HXYb45");
  expect(delta(narrow, wide)).toContain("\x1b[1;2H界\x1b[4Gb🎵");
  const emoji = screen(["a🙂b🎵cdefghijklmnopqrstuvwxyz"]);
  expect(delta(wide, emoji)).toContain("\x1b[1;2H🙂");
  expect(delta(emoji, screen(["a  b🎵cdefghijklmnopqrstuvwxyz"]))).toContain(
    "\x1b[1;2H  ",
  );
  const clipped = screen(["ok界"], 3);
  expect(
    planDelta(undefined, snapshotGrid(clipped)).chunks[0].text,
  ).not.toContain("界");
  const old = screen(["a" + "123456a".repeat(9)]);
  const shortened = screen(["b" + "123456b".repeat(9)]);
  expect(delta(old, shortened)).toContain("\x1b[1;1H\x1b[m\x1b[2K");
});

test("a row bigger than a chunk splits only at grapheme boundaries and resumes from its prefix", () => {
  const frame = screen(["界🙂".repeat(25)], 100, 0);
  for (const [x, c] of frame.cells.entries()) c.fg = 0x02000000 + x;
  const target = snapshotGrid(frame);
  const plan = planDelta(undefined, target, 128);
  expect(plan.chunks.length).toBeGreaterThan(4);
  const partial = appliedGrid(plan, 0);
  expect(partial.rows[0].end).toBeGreaterThan(0);
  expect(partial.rows[0].end).toBeLessThan(100);
  const replan = planDelta(partial, target, 128, true);
  expect(replan.chunks[0].text).toContain(`\x1b[1;${partial.rows[0].end + 1}H`);
  const text = [plan.chunks[0], ...replan.chunks]
    .map((c) => {
      expect(Buffer.byteLength(c.text)).toBeLessThanOrEqual(128);
      if (c.prefix) expect(c.prefix.end % 2).toBe(0);
      return c.text.replace(/\x1b\[[0-9?; ]*[A-Za-z]/g, "");
    })
    .join("");
  expect(text).toBe("界🙂".repeat(25));
});

test("multi-row bursts keep the old screen and preempt from the exact partial delta", () => {
  const rows = Array.from({ length: 40 }, (_, i) => String(i).padEnd(75, "a"));
  const before = snapshotGrid(screen(rows));
  for (let i = 0; i < 6; i++) rows[i] = String(i).padEnd(75, "b");
  const after = snapshotGrid(screen(rows), before);
  const plan = planDelta(before, after, 220);
  expect(plan.full).toBe(false);
  expect(plan.chunks.length).toBeGreaterThan(1);
  expect(plan.chunks.flatMap((c) => c.painted).sort()).toEqual([
    0, 1, 2, 3, 4, 5,
  ]);
  const partial = appliedGrid(plan, 0);
  expect(partial.rows[20]).toBe(before.rows[20]);
  expect(partial.rows[5]).toBe(after.rows[5]);
  rows[5] += "!";
  const live = snapshotGrid(screen(rows), partial);
  const resumed = planDelta(partial, live, 220, true);
  expect(resumed.full).toBe(false);
  expect(resumed.chunks[0].text).toContain("!");
  expect(resumed.chunks.map((c) => c.text).join("")).not.toContain("\x1b[2J");
});

test("priority rows first, descending context, exact partial grid and live-input preemption", () => {
  const rows = Array.from(
    { length: 50 },
    (_, y) => `Row ${String(y).padStart(2, "0")}: ` + "output".repeat(4),
  );
  const frame = screen(rows, 40, 25);
  const grid = snapshotGrid(frame);
  const plan = planDelta(undefined, grid, 740);
  expect(plan.chunks.length).toBeGreaterThan(2);
  expect(plan.chunks[0].text.startsWith(TERMINAL_FRAME_HEAD)).toBe(true);
  for (const y of [23, 24, 25, 26, 27, 38, 49])
    expect(plan.chunks[0].painted).toContain(y);
  const rest = plan.chunks.slice(1).flatMap((c) => c.painted);
  expect(rest).toEqual([...rest].sort((a, b) => b - a));
  let displayed = appliedGrid(plan, 0);
  expect(displayed.rows[0].end).toBe(0);
  expect(displayed.rows[25]).toBe(grid.rows[25]);
  for (const [i, c] of plan.chunks.entries()) {
    expect(Buffer.byteLength(c.text)).toBeLessThanOrEqual(740);
    expect(c.text.endsWith("\x1b[?7h\x1b[26;6H\x1b[1 q\x1b[?25h")).toBe(true);
    if (i) displayed = appliedGrid(plan, i, displayed);
  }
  expect(displayed).toBe(grid);
  const sent: {
    frame_seq?: number;
    base_seq?: number;
    bytes?: string;
    chunk_index?: number;
    chunk_total?: number;
    full: boolean;
  }[] = [];
  const stream = new TerminalFrameStream((f) => {
    sent.push(f);
    return f.bytes!.length;
  });
  const offer = (f: FrameData) =>
    stream.offer(
      frameToAnsiParts(f),
      { width: f.width, height: f.height, full: true },
      f,
    );
  try {
    stream.configure({
      encoding: "ansi",
      deltaV2: true,
      chunkBytes: 740,
      adaptive: true,
    });
    offer(frame);
    expect(sent[0]).toMatchObject({
      full: true,
      chunk_index: 0,
      chunk_total: plan.chunks.length,
    });
    expect(stream.bases()).toHaveLength(0);
    rows[25] += "!";
    rows[49] += ">";
    const live = screen(rows, 40, 25);
    stream.noteInput();
    offer(live);
    expect(sent[1]).toMatchObject({
      full: false,
      chunk_index: 1,
      base_seq: sent[0].frame_seq,
    });
    const second = Buffer.from(sent[1].bytes!, "base64").toString();
    expect(second.startsWith("\x1b[?7l\x1b[26;33H!\x1b[50;33H>")).toBe(true);
    expect(second).not.toContain("\x1b[2J");
    for (let i = 0; i < 20 && !stream.bases().length; i++)
      stream.ack(sent.at(-1)!.frame_seq!);
    expect(stream.bases().at(-1)?.parts).toEqual(frameToAnsiParts(live));
    expect(sent.at(-1)!.chunk_total).toBe(sent.length);
    expect(sent.at(-1)!.chunk_index).toBe(sent.length - 1);
  } finally {
    stream.dispose();
  }
});

// Measure actual application messages, including ids and sequence fields but
// excluding WS framing/TLS/permessage-deflate, which depend on the transport.
test("AI agent wire benchmark: 100×50 viewport, pinned agent UI and live transcript", () => {
  function agent(first: number, input: string, spinner: string) {
    const commands = [
      "Read(server/src/bridge/terminal-bridge.ts)",
      "Edit(clients/apple/TerminalView.swift)",
      "Bash(bun test server/src/bridge/)",
      'Grep(pattern: "terminal.stream", glob: "*.ts")',
      "Write(server/src/bridge/terminal-delta-v2.test.ts)",
      "Bash(git diff --stat)",
    ];
    const logs = Array.from({ length: 42 }, (_, i) => {
      const n = first + i;
      return `  ${n % 3 === 0 ? "●" : "✓"} ${commands[n % commands.length]}  · ${(n * 31) % 1117}ms  (${n + 3} lines, ${77 * n + 21} tokens)`;
    });
    const rows = [
      "  Claude Code    ~/src/thyra    main     ·     editing terminal transport",
      "─".repeat(100),
      ...logs,
      ` ${spinner} Thinking…  ·  18.2k tokens  ·  42% context remaining`,
      "",
      "╭" + "─".repeat(98) + "╮",
      "│ ❯ " + input.padEnd(95) + "│",
      "╰" + "─".repeat(98) + "╯",
      "  ? for shortcuts                               accept edits on",
    ];
    const f = screen(rows, 100, 47);
    f.cursor!.x = input.length + 4;
    for (let i = 0; i < 5000; i++) {
      const y = Math.floor(i / 100),
        x = i % 100;
      if (x >= rows[y].length) continue;
      const c = f.cells[i];
      if (y < 2 || y === 46 || y === 48) c.fg = 0x027e8994;
      else if (y === 47 && [0, 2, 99].includes(x)) c.fg = 0x0230b0ff;
      else if (y <= 44 && x < 4) {
        c.fg = 0x0247c27c;
        c.modifier = 1;
      } else if (x >= rows[y].indexOf("·") && y < 45) c.modifier = 2;
    }
    return f;
  }
  const connection_id = "local",
    terminal_id = "term-419";
  const message = (terminal: object) =>
    Buffer.byteLength(
      JSON.stringify({
        connection_id,
        connection_generation: 1,
        terminal: { terminal_id, ...terminal },
      }),
    );
  let fullBytes = 0,
    legacyBytes = 0,
    binaryBytes = 0,
    frameNo = 100;
  let legacySeq = 0,
    seq = 0,
    history = new Uint8Array(0);
  const legacyStream = () => {
    const stream = new TerminalFrameStream((t) => {
      legacySeq = t.frame_seq!;
      const n = message(t);
      legacyBytes += n;
      return n;
    });
    stream.configure({ encoding: "ansi" });
    return stream;
  };
  const fastStream = () => {
    const stream = new TerminalFrameStream(
      () => {
        throw Error("unexpected JSON");
      },
      {
        terminalId: terminal_id,
        connectionId: connection_id,
        sendBinary(bytes) {
          const f = decodeBinaryFrame(bytes);
          if (f.dict_reset) history = new Uint8Array(0);
          else expect(f.base_seq).toBe(seq);
          seq = f.frame_seq!;
          const raw = decompressPayload(f.payload, f.compression, history);
          history = appendHistory(history, raw);
          binaryBytes += bytes.length;
        },
      },
    );
    stream.configure({
      encoding: "ansi",
      binary: true,
      deltaV2: true,
      adaptive: true,
      chunkBytes: 2048,
    });
    return stream;
  };
  let legacy = legacyStream(),
    fast = fastStream();
  const offer = (f: FrameData) => {
    expect(f.height).toBe(50);
    const parts = frameToAnsiParts(f);
    const meta = {
      width: f.width,
      height: f.height,
      full: true,
      mouse_reporting: false,
      link_frame: `7e8c473f-657c-46bd-9321-de421491fcc6:${frameNo++}`,
    };
    fullBytes += message({
      ...meta,
      bytes: Buffer.from(terminalFrameText(parts)).toString("base64"),
    });
    legacy.offer(parts, meta, f);
    fast.offer(parts, meta, f);
    legacy.ack(legacySeq);
    // Include every backfill in the initial-frame total. Immediate cumulative
    // acks isolate encoding savings from the adaptive frame rate limiter.
    let acked: number;
    do {
      acked = seq;
      fast.ack(acked);
    } while (acked !== seq);
    expect(fast.bases().at(-1)?.seq).toBe(seq);
  };
  const report = (name: string) => {
    console.log(
      `[agent] ${name}: full JSON ${fullBytes} B, legacy ANSI JSON ${legacyBytes} B, v2 binary ${binaryBytes} B; ${(fullBytes / binaryBytes).toFixed(2)}x vs full, ${(legacyBytes / binaryBytes).toFixed(2)}x vs ANSI`,
    );
    expect(binaryBytes).toBeGreaterThan(0);
    expect(binaryBytes).toBeLessThan(legacyBytes);
    fullBytes = legacyBytes = binaryBytes = 0;
  };
  try {
    offer(agent(0, "", "⠋"));
    report("full 100x50");
    for (let i = 1; i <= 30; i++) offer(agent(i, "", "⠋"));
    report("30 transcript scrolls");
    const input = "optimize the mobile terminal and add tests".slice(0, 40);
    for (let i = 1; i <= 40; i++) offer(agent(30, input.slice(0, i), "⠋"));
    report("40 keystrokes");
    for (const s of "⠙⠹⠸⠼⠴⠦⠧⠇⠏⠋") offer(agent(30, input, s));
    report("10 spinner ticks");
    const base = fast.bases().at(-1)!;
    fast.dispose();
    legacy.dispose();
    fast = fastStream();
    legacy = legacyStream();
    fast.resume(base);
    offer(agent(31, input, "⠙"));
    report("resume after one new line");
  } finally {
    fast.dispose();
    legacy.dispose();
  }
});

test("plain ASCII edits at a visible cursor need only the edit itself", () => {
  const prompt = (text: string) => {
    const frame = screen(["status", text], 20, 1);
    frame.cursor!.x = text.length;
    return frame;
  };
  const a = prompt("$ abc");
  const b = prompt("$ abcd");
  expect(delta(a, b)).toBe("d");
  expect(delta(b, a)).toBe("\b \b");
  expect(delta(a, prompt("$ abc  "))).toBe("  ");
  expect(delta(a, prompt("$ abcxyz"))).toBe("xyz");
  for (const change of [
    (f: FrameData) => {
      f.cells[0].symbol = "!";
    },
    (f: FrameData) => {
      f.cells[20].symbol = "!";
    },
    (f: FrameData) => {
      f.cells[25].modifier = 1;
    },
    (f: FrameData) => {
      f.cells[26].symbol = ">";
    },
    (f: FrameData) => {
      f.cursor!.visible = false;
    },
    (f: FrameData) => {
      f.cursor!.shape = 3;
    },
  ]) {
    const other = prompt("$ abcd");
    change(other);
    expect(delta(a, other)).toContain("\x1b[?7h");
  }
  expect(delta(a, prompt("$ abc界"))).toContain("\x1b[?7h");
});
