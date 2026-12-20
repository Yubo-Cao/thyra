/**
 * Viewer-paced CREDIT for `herdr-core` attach streams.
 *
 * A stream starts with 256 KiB of credit and the viewer returns credit for
 * the bytes it has written out; a viewer more than 4 MiB behind gets a fresh
 * repaint instead of the backlog. The bridge is the viewer, but its output
 * goes on to a page over a link that may be slow. Returning credit as soon as
 * bytes arrive would park the whole backlog in the page's WebSocket buffer,
 * where a keystroke echo waits behind it and `herdr-core` can never skip
 * stale output. Once a page acknowledges frames, credit follows those
 * acknowledgements instead, so at most one window is in flight.
 */

/** Credit sink for one opened stream. */
export interface CreditTarget {
  sendCredit(bytes: number): void;
}

/** Credit owed to one stream, held until its attach resolves. */
export class StreamCredit {
  private target: CreditTarget | null = null;
  private owed = 0;

  bind(target: CreditTarget) {
    this.target = target;
    this.flush();
  }

  grant(bytes: number) {
    if (!(bytes > 0)) return;
    this.owed += bytes;
    this.flush();
  }

  private flush() {
    if (!this.target || this.owed <= 0) return;
    const bytes = this.owed;
    this.owed = 0;
    this.target.sendCredit(bytes);
  }
}

/**
 * How many frames may wait for acknowledgement and how far apart frames go
 * at a smoothed round trip, as the legacy adaptive stream did. Output that
 * arrives meanwhile joins the next frame: raw VT cannot skip stale states,
 * but fewer, larger frames compress better and keep a slow link's queue
 * short, and hc's own window bounds what waits here.
 */
export function framePacing(rttMs: number | undefined): {
  frames: number;
  intervalMs: number;
} {
  if (rttMs === undefined || rttMs < 150) return { frames: 4, intervalMs: 0 };
  if (rttMs < 300) return { frames: 2, intervalMs: 50 };
  if (rttMs < 700) return { frames: 1, intervalMs: 100 };
  return { frames: 1, intervalMs: 160 };
}

/** Eager credit is batched like the legacy bridge did. */
export const EAGER_CREDIT_CHUNK = 16 * 1024;

type Pending = { seq: number; bytes: number; lane: StreamCredit; at: number };

export class ViewerCredit {
  /** Set by the first acknowledgement; legacy viewers never send one. */
  private paced = false;
  private readonly pending: Pending[] = [];
  private readonly eager = new Map<StreamCredit, number>();
  private smoothedRtt: number | undefined;

  constructor(private readonly now: () => number = () => performance.now()) {}

  get acknowledging() {
    return this.paced;
  }

  /** Smoothed time from sending a frame to its acknowledgement, in ms. */
  get rtt() {
    return this.smoothedRtt;
  }

  /** Frames sent and not yet acknowledged. */
  get framesInFlight() {
    return this.pending.length;
  }

  /** Bytes still waiting for an acknowledgement. */
  get outstanding() {
    let bytes = 0;
    for (const item of this.pending) bytes += item.bytes;
    return bytes;
  }

  /**
   * Account for `bytes` of stream output. `seq` is the frame that carried
   * them; without one (a paused or detached viewer) they were dropped and are
   * returned at once, so a hidden viewer never stalls its stream.
   */
  sent(lane: StreamCredit, bytes: number, seq?: number) {
    if (!(bytes > 0)) return;
    if (this.paced && seq !== undefined) {
      this.pending.push({ seq, bytes, lane, at: this.now() });
      return;
    }
    if (seq === undefined) {
      lane.grant(bytes);
      return;
    }
    const owed = (this.eager.get(lane) ?? 0) + bytes;
    if (owed >= EAGER_CREDIT_CHUNK) {
      this.eager.delete(lane);
      lane.grant(owed);
    } else this.eager.set(lane, owed);
  }

  /** The viewer applied every frame up to `seq` (all frames when omitted). */
  ack(seq?: number) {
    if (!this.paced) {
      this.paced = true;
      for (const [lane, owed] of this.eager) lane.grant(owed);
      this.eager.clear();
    }
    let kept = 0;
    let newest: Pending | undefined;
    for (const item of this.pending) {
      if (seq === undefined || item.seq <= seq) {
        item.lane.grant(item.bytes);
        newest = item;
      } else this.pending[kept++] = item;
    }
    this.pending.length = kept;
    // A cumulative acknowledgement times the newest frame it covers.
    if (newest && seq !== undefined) {
      const sample = Math.max(0, this.now() - newest.at);
      this.smoothedRtt =
        this.smoothedRtt === undefined
          ? sample
          : this.smoothedRtt * 0.8 + sample * 0.2;
    }
  }

  /** Forget a replaced stream: it is closed and needs no further credit. */
  forget(lane: StreamCredit) {
    this.eager.delete(lane);
    let kept = 0;
    for (const item of this.pending)
      if (item.lane !== lane) this.pending[kept++] = item;
    this.pending.length = kept;
  }
}
