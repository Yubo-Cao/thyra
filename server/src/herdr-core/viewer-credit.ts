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

/** Eager credit is batched like the legacy bridge did. */
export const EAGER_CREDIT_CHUNK = 16 * 1024;

type Pending = { seq: number; bytes: number; lane: StreamCredit };

export class ViewerCredit {
  /** Set by the first acknowledgement; legacy viewers never send one. */
  private paced = false;
  private readonly pending: Pending[] = [];
  private readonly eager = new Map<StreamCredit, number>();

  get acknowledging() {
    return this.paced;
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
      this.pending.push({ seq, bytes, lane });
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
    for (const item of this.pending) {
      if (seq === undefined || item.seq <= seq) item.lane.grant(item.bytes);
      else this.pending[kept++] = item;
    }
    this.pending.length = kept;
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
