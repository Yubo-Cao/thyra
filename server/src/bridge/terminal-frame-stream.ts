import type {
  FrameMetadata,
  TerminalFrame,
  StreamEncoding,
} from "../../../shared/protocol/generated";
import type { WireEncoding } from "../../../shared/wireCodec";
import {
  type TerminalFrameParts,
  terminalFrameText,
  terminalFrameRowUpdate,
} from "../../../shared/terminalFrame";
import type { FrameData } from "./frame-codec";
import { encodeBinaryFrame } from "./terminal-binary";
import {
  appliedGrid,
  cosmeticChange,
  inlineEdit,
  type DeltaPlan,
  planDelta,
  snapshotGrid,
  type VirtualGrid,
} from "./terminal-delta-v2";
import {
  appendHistory,
  compressAdaptivePayload,
  MAX_BINARY_OUTPUT,
} from "./terminal-dict-lz";

// A browser that attaches with `frame_delta` receives endpoint frames through
// one of these streams instead of as base64 full repaints.
//
// - Only rows that differ from the last frame sent to this viewer go on the
//   wire, so echoing one keystroke costs one row rather than the whole screen.
// - Frames identical to the last one sent are not sent at all.
// - The viewer acknowledges each frame. At most a small window of frames is
//   unacknowledged at once; newer frames replace the pending one instead of
//   queueing behind it. On a slow link the screen therefore skips straight to
//   the newest state rather than replaying a backlog, and keystroke replies
//   never wait behind seconds of stale repaints.
// - A viewer may ask for a minimum interval between frames (a phone showing a
//   small preview on a slow link) or pause frames entirely (a text preview).
//   Either only thins this viewer's stream; other viewers are unaffected.

export const FRAME_STREAM_MAX_INFLIGHT = 4;
export const FRAME_STREAM_MAX_INFLIGHT_BYTES = 16 * 1024;
// A lost acknowledgement must not freeze the viewer. Frames stay ordered on the
// socket, so releasing the window only risks sending ahead of a slow link.
export const FRAME_STREAM_ACK_TIMEOUT_MS = 10_000;
export const FRAME_STREAM_MAX_MIN_INTERVAL_MS = 10_000;

/** Validate a viewer's requested minimum frame interval, in milliseconds. */
export function frameIntervalFromParams(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= FRAME_STREAM_MAX_MIN_INTERVAL_MS
    ? value
    : null;
}

type TerminalFrameMeta = Omit<FrameMetadata, "terminal_id">;
type ViewerFrame = Omit<TerminalFrame, "terminal_id">;

export interface FrameBase {
  seq: number;
  parts: TerminalFrameParts;
  width: number;
  grid?: VirtualGrid;
  history?: Uint8Array;
}

interface SentFrame extends FrameBase {
  metaKey: string;
  nextChunk?: number;
  resumable?: FrameBase;
}

export interface StreamOptions {
  minIntervalMs?: number;
  paused?: boolean;
  resync?: boolean;
  encoding?: StreamEncoding;
  deltaV2?: boolean;
  chunkBytes?: number;
  binary?: boolean;
  adaptive?: boolean;
}

interface BinaryTransport {
  connectionId: string;
  terminalId: string;
  encodings?: ReadonlySet<WireEncoding>;
  sendBinary: (bytes: Uint8Array) => boolean | void;
}

export function adaptiveLimits(srttMs: number, userMin: number) {
  const tier = srttMs >= 700 ? 3 : srttMs >= 300 ? 2 : srttMs >= 150 ? 1 : 0;
  return {
    maxInflight: [4, 2, 1, 1][tier],
    maxInflightBytes: FRAME_STREAM_MAX_INFLIGHT_BYTES >> tier,
    minIntervalMs: Math.max(userMin, [0, 50, 100, 160][tier]),
    ackTimeoutMs: Math.max(
      FRAME_STREAM_ACK_TIMEOUT_MS,
      Math.min(30_000, srttMs * 6),
    ),
  };
}

// One sequence space across streams, JSON fallbacks and live binary upgrades:
// clients reject decreasing ids. Randomize the starting point across bridge
// restarts, leaving at least 2^31 messages of headroom in the u32 wire field.
let frameSeq =
  0x4000_0000 | (crypto.getRandomValues(new Uint32Array(1))[0] & 0x3fff_ffff);

export class TerminalFrameStream {
  private graphicsSent = new Set<string>();
  private hadGraphics = false;
  private latest: {
    parts: TerminalFrameParts;
    meta: TerminalFrameMeta;
    frameData?: FrameData;
    grid?: VirtualGrid;
  } | null = null;
  private dirty = false;
  private dirtySince = 0;
  private sent: SentFrame | null = null;
  private acknowledged: FrameBase | null = null;
  private inflight: {
    seq: number;
    bytes: number;
    sentAt: number;
    base?: FrameBase;
  }[] = [];
  private progress?: { plan: DeltaPlan; index: number };
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private retriedWithoutAck = false;
  private intervalTimer: ReturnType<typeof setTimeout> | null = null;
  private minIntervalMs = 0;
  private lastSentAt = 0;
  private encoding: StreamEncoding = "rows";
  private deltaV2 = false;
  private chunkBytes = 0;
  private binary = false;
  private adaptive = false;
  private srttMs?: number;
  private inputUntil = 0;
  private boostPending = false;
  private boostEcho = false;
  private paused = false;
  private disposed = false;

  constructor(
    private readonly send: (terminal: ViewerFrame) => number | null,
    private readonly transport?: BinaryTransport,
  ) {}

  // Keep the last confirmed screen even if a suspended socket missed newer
  // sends. Never retain graphics or serialized metadata across connections.
  bases(): FrameBase[] {
    const bases = this.acknowledged ? [this.acknowledged] : [];
    for (const { base } of this.inflight) if (base) bases.push(base);
    const latest = this.sent?.resumable;
    if (latest && bases.at(-1)?.seq !== latest.seq) bases.push(latest);
    return bases;
  }

  resume(base: FrameBase) {
    // Always send a first frame (possibly changed:[]) to complete attach.
    this.sent = { ...base, metaKey: "", resumable: base };
    this.graphicsSent.clear();
    this.hadGraphics = false;
    this.lastSentAt = 0;
  }

  /** Record the newest frame and send it if the window allows. */
  offer(
    parts: TerminalFrameParts,
    meta: TerminalFrameMeta,
    frameData?: FrameData,
  ): void {
    if (this.disposed) return;
    if (!this.dirty) this.dirtySince = Date.now();
    this.latest = { parts, meta, frameData };
    this.progress = undefined;
    if (this.boostPending) this.boostEcho = true;
    this.dirty = true;
    this.flush();
  }

  /** Reserve the boost for a new endpoint frame, not an old backfill timer. */
  noteInput(now = Date.now()) {
    if (!this.adaptive) return;
    this.inputUntil =
      now + Math.max(400, Math.min(2500, (this.srttMs ?? 0) * 1.5));
    this.boostPending = true;
  }

  /** An old viewport cannot be replayed, even by an outstanding ack or timer. */
  discardViewport(encoding = this.encoding): void {
    this.latest = null;
    this.dirty = false;
    this.reset(encoding);
  }

  /** The viewer's screen is unknown (attach, resize): repaint it fully. */
  reset(encoding = this.encoding): void {
    this.encoding = encoding;
    this.retriedWithoutAck = false;
    this.progress = undefined;
    this.cancelInterval();
    this.inflight = [];
    this.restartAckTimer();
    this.sent = null;
    this.acknowledged = null;
    this.boostPending = this.boostEcho = false;
    if (this.latest) this.dirty = true;
  }

  /**
   * Thin this viewer's frames: at most one per `minIntervalMs` (the newest
   * one), or none while `paused`. Resuming sends only the rows that changed
   * against the last frame sent: a viewer that kept its screen catches up
   * without a repaint, and one that discarded it asks to `resync` (or fails
   * the delta's `base_seq` check, which resyncs as well).
   */
  configure(options: StreamOptions): void {
    if (this.disposed) return;
    this.cancelInterval();
    if (options.minIntervalMs !== undefined) {
      this.minIntervalMs = Math.max(
        0,
        Math.min(FRAME_STREAM_MAX_MIN_INTERVAL_MS, options.minIntervalMs),
      );
    }
    if (options.paused !== undefined) this.paused = options.paused;
    const chunkBytes = options.chunkBytes ?? this.chunkBytes;
    const deltaV2 = options.deltaV2 ?? this.deltaV2;
    const reset =
      options.resync ||
      (options.encoding && options.encoding !== this.encoding) ||
      (options.binary !== undefined && options.binary !== this.binary) ||
      (this.deltaV2 || this.chunkBytes > 0) !== (deltaV2 || chunkBytes > 0);
    // A bandwidth change only invalidates unsent chunks, not the user's grid.
    if (chunkBytes !== this.chunkBytes) this.progress = undefined;
    this.binary = options.binary ?? this.binary;
    this.deltaV2 = deltaV2;
    this.chunkBytes = chunkBytes;
    this.adaptive = options.adaptive ?? this.adaptive;
    if (reset) this.reset(options.encoding);
    else if (options.adaptive !== undefined) this.restartAckTimer();
    this.flush();
  }

  get settings(): { minIntervalMs: number; paused: boolean } {
    return { minIntervalMs: this.minIntervalMs, paused: this.paused };
  }

  ack(seq: number): void {
    const index = this.inflight.findIndex((frame) => frame.seq === seq);
    if (index < 0) return;
    this.retriedWithoutAck = false;
    const sample = Math.max(0, Date.now() - this.inflight[index].sentAt);
    this.srttMs =
      this.srttMs === undefined ? sample : this.srttMs * 0.875 + sample * 0.125;
    for (let i = 0; i <= index; i++)
      this.acknowledged = this.inflight[i].base ?? this.acknowledged;
    this.inflight.splice(0, index + 1);
    this.restartAckTimer();
    this.flush();
  }

  /** The viewer could not apply a delta; resend the newest frame in full. */
  resync(): void {
    this.reset();
    this.flush();
  }

  dispose(): void {
    this.disposed = true;
    this.latest = null;
    this.progress = undefined;
    this.sent = this.acknowledged = null;
    this.inflight = [];
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    this.cancelInterval();
  }

  private cancelInterval() {
    if (this.intervalTimer) clearTimeout(this.intervalTimer);
    this.intervalTimer = null;
  }

  private schedule(wait: number) {
    this.cancelInterval();
    this.intervalTimer = setTimeout(() => {
      this.intervalTimer = null;
      this.flush();
    }, Math.ceil(wait));
  }

  private get limits() {
    return adaptiveLimits(
      this.adaptive ? (this.srttMs ?? 0) : 0,
      this.minIntervalMs,
    );
  }

  private windowOpen(interactive = false): boolean {
    if (this.inflight.length === 0) return true;
    const limits = this.limits;
    const count = interactive ? FRAME_STREAM_MAX_INFLIGHT : limits.maxInflight;
    if (this.inflight.length >= count) return false;
    let bytes = 0;
    for (const frame of this.inflight) bytes += frame.bytes;
    return bytes < limits.maxInflightBytes;
  }

  private flush(): void {
    if (this.disposed || this.paused || !this.dirty || !this.latest) return;
    const paced = !this.windowOpen();
    const now = Date.now();
    const boost = this.adaptive && this.boostEcho && now < this.inputUntil;
    // A long RTT alone need not serialize one-byte echoes. Keep the normal
    // byte ceiling and hard frame cap, and never fast-track a repaint.
    if (paced && (!boost || !this.windowOpen(true))) return;
    const { parts, meta, frameData } = this.latest;
    const previous = this.sent;
    let base =
      previous &&
      previous.width === meta.width &&
      previous.parts.rows.length === parts.rows.length
        ? previous
        : null;
    const useGrid = this.deltaV2 || this.chunkBytes > 0;
    const v2 = !!frameData && useGrid;
    if ((v2 && !base?.grid) || (!v2 && base?.nextChunk)) base = null;
    const graphics = meta.graphics;
    const hasNonEmptyGraphics = Boolean(
      graphics &&
        (graphics.placements.length > 0 || graphics.assets.length > 0),
    );
    const needsGraphicsEnvelope = hasNonEmptyGraphics || this.hadGraphics;
    if (
      paced &&
      (!v2 || !base?.grid || base.nextChunk || needsGraphicsEnvelope)
    )
      return;
    // Do not even snapshot a grid that a newer offer could still supersede.
    if (base && !boost) {
      const wait = this.lastSentAt + this.limits.minIntervalMs - now;
      if (wait > 0) return this.schedule(wait);
    }
    const ansi = useGrid || this.binary || this.encoding === "ansi";
    let grid =
      frameData && (ansi || this.adaptive)
        ? (this.latest.grid ??= snapshotGrid(frameData, base?.grid))
        : undefined;
    if (paced && (!base?.grid || !grid || !inlineEdit(base.grid, grid))) return;
    if (
      this.adaptive &&
      (this.srttMs ?? 0) >= 300 &&
      now >= this.inputUntil &&
      !base?.nextChunk &&
      base?.grid &&
      grid &&
      cosmeticChange(base.grid, grid)
    ) {
      const wait = this.dirtySince + Math.min(450, this.srttMs! * 0.6) - now;
      if (wait > 0) return this.schedule(wait);
    }
    this.cancelInterval();
    this.dirty = false;
    const metaKey = JSON.stringify(meta);
    let terminal: ViewerFrame;
    const seq = (frameSeq = (frameSeq + 1) >>> 0);
    let raw: Uint8Array | undefined;
    let nextChunk: number | undefined;
    if (ansi) {
      let repaint: string;
      let chunk: { chunk_index: number; chunk_total: number } | undefined;
      if (v2 && grid) {
        const { plan, index } = this.progress ?? {
          plan: planDelta(base?.grid, grid, this.chunkBytes, !!base?.nextChunk),
          index: 0,
        };
        if (plan.full && !index) base = null;
        repaint = plan.chunks[index]?.text ?? "";
        const k = base?.nextChunk ?? 0;
        if (plan.chunks.length > 1 || k) {
          chunk = {
            chunk_index: k,
            chunk_total: k + Math.max(1, plan.chunks.length - index),
          };
          if (index + 1 < plan.chunks.length) {
            nextChunk = k + 1;
            this.progress = { plan, index: index + 1 };
          } else this.progress = undefined;
        }
        if (plan.chunks.length) grid = appliedGrid(plan, index, base?.grid);
      } else {
        repaint = base
          ? terminalFrameRowUpdate(base.parts, parts)!
          : terminalFrameText(parts);
      }
      if (base && !repaint && !chunk && metaKey === base.metaKey) return;
      raw = Buffer.from(repaint, "utf8");
      terminal = {
        ...meta,
        ...(useGrid || this.binary ? { full: !base } : {}),
        frame_seq: seq,
        ...(base ? { base_seq: base.seq } : {}),
        ...chunk,
      };
    } else if (base) {
      const changed: [number, string][] = [];
      for (let y = 0; y < parts.rows.length; y++) {
        if (parts.rows[y] !== base.parts.rows[y])
          changed.push([y, parts.rows[y]]);
      }
      if (
        changed.length === 0 &&
        parts.tail === base.parts.tail &&
        metaKey === base.metaKey
      ) {
        return;
      }
      terminal = {
        ...meta,
        frame_seq: seq,
        base_seq: base.seq,
        changed,
        ...(parts.tail === base.parts.tail ? {} : { tail: parts.tail }),
      };
    } else {
      terminal = {
        ...meta,
        frame_seq: seq,
        rows: parts.rows,
        tail: parts.tail,
      };
    }
    if (graphics && terminal.base_seq !== undefined) {
      terminal.graphics = {
        ...graphics,
        assets: graphics.assets.filter((a) => !this.graphicsSent.has(a.id)),
      };
    }
    let bytes: number | null;
    let history: Uint8Array | undefined;
    let encoded: Uint8Array | null = null;
    if (
      raw &&
      this.binary &&
      this.transport &&
      // Bound both the raw output and the largest intermediate DictLZ
      // literal stream when a viewer requests no progressive chunking.
      raw.length + Math.ceil(raw.length / 128) <= MAX_BINARY_OUTPUT &&
      !needsGraphicsEnvelope
    ) {
      const { mode, outerCodec, payload } = compressAdaptivePayload(
        raw,
        base?.history,
        this.transport.encodings,
      );
      encoded = encodeBinaryFrame({
        ...terminal,
        graphics: undefined,
        connection_id: this.transport.connectionId,
        terminal_id: this.transport.terminalId,
        dict_reset: !base?.history,
        compression: mode,
        ...(outerCodec === "br" || outerCodec === "zstd"
          ? { outer_codec: outerCodec }
          : {}),
        payload,
      });
    }
    if (encoded && raw && this.transport) {
      bytes =
        this.transport.sendBinary(encoded) === false ? null : encoded.length;
      history =
        !raw.length && base?.history
          ? base.history
          : appendHistory(base?.history, raw);
    } else {
      // JSON carries no dictionary flags. Reset on the next binary message
      // even if the client did not append this fallback to its dictionary.
      if (raw)
        terminal.bytes = Buffer.from(
          raw.buffer,
          raw.byteOffset,
          raw.byteLength,
        ).toString("base64");
      bytes = this.send(terminal);
    }
    // The socket is gone; its cleanup disposes this stream.
    if (bytes === null) return;
    this.graphicsSent = new Set(graphics?.assets.map((a) => a.id));
    this.hadGraphics = hasNonEmptyGraphics;
    const snapshot: FrameBase = {
      seq,
      parts,
      width: meta.width,
      grid,
      history,
    };
    // A partial repaint is a live delta base but not a retained screen.
    const resumable =
      !nextChunk && parts.rows.length === meta.height ? snapshot : undefined;
    this.sent = { ...snapshot, metaKey, nextChunk, resumable };
    this.lastSentAt = Date.now();
    if (this.boostEcho) this.boostPending = this.boostEcho = false;
    this.inflight.push({
      seq,
      bytes,
      sentAt: this.lastSentAt,
      base: resumable,
    });
    if (!this.ackTimer) this.restartAckTimer();
    if (nextChunk) {
      this.dirty = true;
      // One chunk per turn: allow live endpoint frames to preempt backfill.
      if (this.windowOpen()) this.schedule(this.limits.minIntervalMs);
    }
  }

  private restartAckTimer(): void {
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    if (this.disposed || this.inflight.length === 0) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      this.inflight = [];
      this.flush();
      // The last frame itself may have been lost. A quiet pane has no
      // subsequent delta to expose the gap. Retry once from a clean grid
      // and dictionary, then let a suspended viewer drain at its own pace.
      if (
        !this.inflight.length &&
        !this.dirty &&
        this.latest &&
        !this.retriedWithoutAck
      ) {
        this.retriedWithoutAck = true;
        this.sent = null;
        this.dirty = true;
        this.flush();
      }
    }, this.limits.ackTimeoutMs);
  }
}
