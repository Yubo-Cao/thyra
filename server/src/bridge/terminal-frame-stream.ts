import type {
  FrameMetadata,
  TerminalFrame,
  StreamEncoding,
} from "../../../shared/protocol/generated";
import {
  type TerminalFrameParts,
  terminalFrameText,
  terminalFrameRowUpdate,
} from "../../../shared/terminalFrame";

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
}

interface SentFrame extends FrameBase {
  metaKey: string;
}

// Unique across streams so a delta from a replaced stream can never match the
// base of a new one in the browser.
// A reconnect may span a bridge restart. Keep sequence numbers exact in JS.
let nextFrameSeq = Date.now() * 1000;

export class TerminalFrameStream {
  private graphicsSent = new Set<string>();
  private latest: {
    parts: TerminalFrameParts;
    meta: TerminalFrameMeta;
  } | null = null;
  private dirty = false;
  private sent: SentFrame | null = null;
  private acknowledged: FrameBase | null = null;
  private inflight: { seq: number; bytes: number; base: FrameBase }[] = [];
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setTimeout> | null = null;
  private minIntervalMs = 0;
  private lastSentAt = 0;
  private encoding: StreamEncoding = "rows";
  private paused = false;
  private disposed = false;

  constructor(
    private readonly send: (terminal: ViewerFrame) => number | null,
  ) {}

  // Keep the last confirmed screen even if a suspended socket missed newer
  // sends. Never retain graphics or serialized metadata across connections.
  bases(): FrameBase[] {
    if (this.encoding !== "rows") return [];
    const bases = this.acknowledged ? [this.acknowledged] : [];
    if (this.sent && this.sent.seq !== this.acknowledged?.seq) {
      const { seq, parts, width } = this.sent;
      bases.push({ seq, parts, width });
    }
    return bases;
  }

  resume(base: FrameBase) {
    // Always send a first frame (possibly changed:[]) to complete attach.
    this.sent = { ...base, metaKey: "" };
    this.graphicsSent.clear();
    this.lastSentAt = 0;
  }

  /** Record the newest frame and send it if the window allows. */
  offer(parts: TerminalFrameParts, meta: TerminalFrameMeta): void {
    if (this.disposed) return;
    this.latest = { parts, meta };
    this.dirty = true;
    this.flush();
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
    this.inflight = [];
    this.restartAckTimer();
    this.sent = null;
    this.acknowledged = null;
    if (this.latest) this.dirty = true;
  }

  /**
   * Thin this viewer's frames: at most one per `minIntervalMs` (the newest
   * one), or none while `paused`. Resuming sends only the rows that changed
   * against the last frame sent: a viewer that kept its screen catches up
   * without a repaint, and one that discarded it asks to `resync` (or fails
   * the delta's `base_seq` check, which resyncs as well).
   */
  configure(options: {
    minIntervalMs?: number;
    paused?: boolean;
    resync?: boolean;
    encoding?: StreamEncoding;
  }): void {
    if (this.disposed) return;
    if (options.minIntervalMs !== undefined) {
      this.minIntervalMs = Math.max(
        0,
        Math.min(FRAME_STREAM_MAX_MIN_INTERVAL_MS, options.minIntervalMs),
      );
      if (this.intervalTimer) clearTimeout(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (options.paused !== undefined) this.paused = options.paused;
    if (
      options.resync ||
      (options.encoding && options.encoding !== this.encoding)
    )
      this.reset(options.encoding);
    this.flush();
  }

  get settings(): { minIntervalMs: number; paused: boolean } {
    return { minIntervalMs: this.minIntervalMs, paused: this.paused };
  }

  ack(seq: number): void {
    const index = this.inflight.findIndex((frame) => frame.seq === seq);
    if (index < 0) return;
    this.acknowledged = this.inflight[index]!.base;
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
    this.inflight = [];
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    if (this.intervalTimer) clearTimeout(this.intervalTimer);
    this.intervalTimer = null;
  }

  private windowOpen(): boolean {
    if (this.inflight.length === 0) return true;
    if (this.inflight.length >= FRAME_STREAM_MAX_INFLIGHT) return false;
    let bytes = 0;
    for (const frame of this.inflight) bytes += frame.bytes;
    return bytes < FRAME_STREAM_MAX_INFLIGHT_BYTES;
  }

  private flush(): void {
    if (
      this.disposed ||
      this.paused ||
      !this.dirty ||
      !this.latest ||
      !this.windowOpen()
    )
      return;
    // A full repaint (attach, resize, resync) is never held back.
    if (this.minIntervalMs > 0 && this.sent) {
      const wait = this.lastSentAt + this.minIntervalMs - Date.now();
      if (wait > 0) {
        this.intervalTimer ??= setTimeout(() => {
          this.intervalTimer = null;
          this.flush();
        }, wait);
        return;
      }
    }
    const { parts, meta } = this.latest;
    this.dirty = false;
    const metaKey = JSON.stringify(meta);
    const previous = this.sent;
    let terminal: ViewerFrame;
    const seq = nextFrameSeq++;
    const base =
      previous &&
      previous.width === meta.width &&
      previous.parts.rows.length === parts.rows.length
        ? previous
        : null;
    if (this.encoding === "ansi") {
      const repaint = base
        ? terminalFrameRowUpdate(base.parts, parts)!
        : terminalFrameText(parts);
      if (base && !repaint && metaKey === base.metaKey) return;
      terminal = {
        ...meta,
        frame_seq: seq,
        ...(base ? { base_seq: base.seq } : {}),
        bytes: Buffer.from(repaint, "utf8").toString("base64"),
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
    const graphics = meta.graphics;
    if (graphics && terminal.base_seq !== undefined) {
      terminal.graphics = {
        ...graphics,
        assets: graphics.assets.filter((a) => !this.graphicsSent.has(a.id)),
      };
    }
    const bytes = this.send(terminal);
    // The socket is gone; its cleanup disposes this stream.
    if (bytes === null) return;
    this.graphicsSent = new Set(graphics?.assets.map((a) => a.id));
    this.sent = { seq, parts, metaKey, width: meta.width };
    this.lastSentAt = Date.now();
    this.inflight.push({ seq, bytes, base: { seq, parts, width: meta.width } });
    if (!this.ackTimer) this.restartAckTimer();
  }

  private restartAckTimer(): void {
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    if (this.disposed || this.inflight.length === 0) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      this.inflight = [];
      this.flush();
    }, FRAME_STREAM_ACK_TIMEOUT_MS);
  }
}
