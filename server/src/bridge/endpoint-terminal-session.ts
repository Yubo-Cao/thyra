import type {
  Rect,
  TerminalLinkResolveResult,
} from "../../../shared/protocol/generated";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { PaneGraphicsCache } from "./endpoint-graphics";
import {
  type EndpointHostTheme,
  EndpointClient,
  type EndpointSurface,
} from "./endpoint-client";
import { EndpointCreationDeadline } from "./endpoint-creation";
import { frameToAnsiParts } from "./frame-to-ansi";
import { terminalFrameText } from "../../../shared/terminalFrame";
import type { CellData, FrameData } from "./frame-codec";
import type { OwnShellClients } from "./own-shell-clients";
import type { Logger } from "../utils/logger";
import { silentLogger } from "../utils/logger";
import {
  MOUSE_KIND,
  type PaneInputEvent,
  paneKeyEvent,
  VtInputClassifier,
} from "./vt-input-classifier";
import type { TerminalKey } from "../../../shared/terminalKey";

const ESC_FLUSH_MS = 25;
/**
 * Most cursor keys one wheel or touch step sends to a full-screen app in
 * alternate scroll mode, so a page-sized wheel delta or a fling's burst stays
 * a few arrows rather than a screenful.
 */
export const ALTERNATE_SCROLL_MAX_LINES = 8;
const FIRST_SURFACE_WAIT_MS = 10_000;
// Boot correction plus rounding follow-ups; nested splits can need three.
const SURFACE_FIT_MAX_ATTEMPTS = 3;
// How long a misfitting frame waits for the settled replacement.
const FIT_DEFER_MS = 500;
/**
 * Recent link frames a viewer may still display: frames reach browsers
 * through a flow-controlled stream and a hover lookup takes a round trip, so
 * a pane repainting every few tens of milliseconds has always moved past the
 * frame a click names.
 */
export const LINK_FRAME_HISTORY = 32;
export const LINK_FRAME_HISTORY_MS = 3000;
// Herdr rejects a lookup whose content revision it has moved past; the frame
// showing its new content arrives within a few milliseconds.
const LINK_RESOLVE_ATTEMPTS = 3;
const LINK_RESOLVE_RETRY_WAIT_MS = 250;
// Herdr processes one endpoint command at a time; brief busy collisions with
// concurrent scroll/focus RPCs resolve within a few tens of milliseconds.
const LINK_RESOLVE_BUSY_ATTEMPTS = 4;
const LINK_RESOLVE_BUSY_RETRY_MS = 35;

type LinkFrame = {
  token: string;
  frame: FrameData;
  /** Herdr's content identity for this frame, sent with read-only lookups. */
  contentRevision: number;
  offsetFromBottom?: number;
  /** When a newer frame replaced it (the newest frame never expires). */
  at: number;
};

type ScrollDispatch = {
  offset: number;
  startOffset: number;
  observed: boolean;
};

/** Frame-scoped operations which must never make a shell the tab's geometry controller. */
export type CallPaneView = (
  method: "pane.link.resolve" | "pane.scroll",
  params: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

/** Last observed server-side geometry for a pane, for exact reattach hints. */
export type ObservedPaneGeometry = {
  surfaceCols: number;
  surfaceRows: number;
  outerCols: number;
  outerRows: number;
  innerCols: number;
  innerRows: number;
  alternateScreen: boolean;
};

/**
 * Terminal stream over the stable endpoint protocol (Herdr >= 0.9.0).
 *
 * The endpoint shell renders the focused tab, so this session focuses the
 * pane (which focuses its tab for this shell connection only) and crops the
 * tab surface down to the pane's content rect before re-encoding to ANSI.
 */
export class EndpointTerminalSession extends EventEmitter {
  private graphics = new PaneGraphicsCache();
  private client: EndpointClient;
  private readonly callPaneView: CallPaneView;
  private classifier = new VtInputClassifier();
  private pressedMouseButtons = new Set<number>();
  private escFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private paneId: string | null = null;
  private paneSeen = false;
  get currentPaneId(): string | null {
    return this.paneId;
  }

  /** Tab membership comes only from Herdr's current, scoped surface. */
  showsPane(paneId: string): boolean {
    const surface = this.latestSurface();
    return (
      !this.closed &&
      !!this.paneId &&
      this.hasPane(surface, this.paneId) &&
      this.hasPane(surface, paneId)
    );
  }

  get hasSiblings(): boolean {
    return (this.latestSurface()?.panes.length ?? 0) > 1;
  }

  setHostTheme(theme: EndpointHostTheme | null) {
    this.client.setHostTheme(theme);
  }

  /** Blur and refocus the pane so apps that probe colors on focus re-read them. */
  nudgeFocus() {
    this.syncAdoptedSurface();
    this.client.sendFocus(false);
    this.client.sendFocus(true);
  }
  private lastScroll: {
    offsetFromBottom: number;
    maxOffsetFromBottom: number;
  } | null = null;
  // Keep wheel intent separate from viewport feedback: a delayed surface must
  // not replace movement already queued by newer wheel events.
  private scrollTarget: number | null = null;
  private scrollInFlight = false;
  // One dispatch waits for both its RPC and viewport feedback. Further wheel
  // events coalesce into scrollTarget without blocking the shared command lane.
  private scrollDispatched: ScrollDispatch | null = null;
  private closed = false;
  private seq = 0;
  private previousEncoding?: {
    frame: FrameData;
    parts: ReturnType<typeof frameToAnsiParts>;
  };
  // Every content change carries this opaque identifier, even a one-byte
  // echo. Keep 128 random bits in 22 URL-safe characters.
  private readonly linkSessionId = randomBytes(16).toString("base64url");
  // The newest displayed link frame, reused while its content is unchanged.
  private linkFrame: (LinkFrame & { content: string }) | null = null;
  // Newest last; lookups resolve against the frame the viewer names.
  private linkFrames: LinkFrame[] = [];
  private linkFrameWaiters = new Set<() => void>();
  private linkResolveChain: Promise<unknown> = Promise.resolve();
  private deferredFrame: {
    timer: ReturnType<typeof setTimeout>;
    emit: () => void;
  } | null = null;
  private paneSize = { cols: 0, rows: 0 };
  private fitAttempts = 0;
  private fitResizeInFlight = false;
  private lastRequest = { cols: 0, rows: 0 };
  // Surface size currently held for this socket on Herdr, tracked separately
  // from `lastRequest` so adopted sibling split sizes can be synced before
  // `pane.focus` claims tab geometry.
  private clientSurfaceSize = { cols: 0, rows: 0 };
  private awaitingInitialSurface = false;
  private mirrored = false;
  private visiblePanes: string[] = [];
  private observedGeometry: ObservedPaneGeometry | null = null;
  private commandChain: Promise<unknown> = Promise.resolve();
  connecting: Promise<void> | null = null;

  constructor(
    socketPath: string,
    private terminalId: string,
    private lookupPaneId: (terminalId: string) => Promise<string | null>,
    private logger: Logger = silentLogger,
    private firstSurfaceWaitMs = FIRST_SURFACE_WAIT_MS,
    surfaceCodecsEnabled = true,
    ownShellClients?: OwnShellClients,
    private routing?: {
      callPaneView?: CallPaneView;
      shouldFocusOnConnect?: (paneId: string) => boolean;
    },
  ) {
    super();
    this.client = new EndpointClient(
      socketPath,
      surfaceCodecsEnabled,
      ownShellClients,
      // A stable virtual raster; the browser scales it to its actual cell size.
      // Zero dimensions tell Herdr to suppress the graphics scene entirely.
      { width: 8, height: 16 },
    );
    // Herdr treats even a link hover or history scroll over a shell endpoint
    // as a request to resize every PTY in the tab to that shell's dimensions.
    // Use the control socket when available, retaining this session's pane,
    // negotiated methods and frame checks.
    this.callPaneView =
      routing?.callPaneView ?? ((...args) => this.client.callEndpoint(...args));
    this.client.on("surface", (s) => this.onSurface(s));
    this.client.on("clipboard", (clipboard) => {
      if (!this.closed && this.paneId) this.emit("clipboard", clipboard);
    });
    this.client.on("error", (e) => this.emit("error", e));
    this.client.on("close", () => {
      this.close();
      this.emit("close");
    });
    this.client.on("welcome", (w) => {
      this.emit("welcome", {
        version: w.serverVersion,
        encoding: 1,
        error: null,
      });
    });
  }

  get isClosed() {
    return this.closed;
  }

  get negotiation() {
    return this.client.negotiation;
  }

  /** Whether input can be kept from claiming Herdr's size owner. */
  get supportsInputGeometry() {
    return this.client.supportsInputGeometry;
  }

  /** Last pane surface geometry observed from Herdr, if any. */
  get lastObservedGeometry(): ObservedPaneGeometry | null {
    return this.observedGeometry ? { ...this.observedGeometry } : null;
  }

  connect(
    cols: number,
    rows: number,
    surfaceSize = { cols, rows },
    initialPaneIdHint?: string,
    preserveSize = false,
  ): Promise<void> {
    this.paneSize = { cols, rows };
    // Browser layout supplies the initial full-tab viewport. Surface
    // feedback still corrects stale hints and clients without layout data.
    this.fitAttempts = preserveSize ? 0 : SURFACE_FIT_MAX_ATTEMPTS;
    this.lastRequest = { ...surfaceSize };
    this.clientSurfaceSize = { ...surfaceSize };
    this.awaitingInitialSurface = Boolean(initialPaneIdHint);
    const ready = (async () => {
      await this.client.connect(surfaceSize.cols, surfaceSize.rows, {
        tabScopedGeometry: true,
        ...(initialPaneIdHint
          ? {
              initialPaneId: initialPaneIdHint,
              ...(!preserveSize ? { initialPaneSize: { cols, rows } } : {}),
            }
          : {}),
      });
      this.client.assertMethod("pane.focus");
      const paneId = await this.lookupPaneId(this.terminalId);
      if (!paneId) {
        throw new Error(
          `no pane found for terminal ${this.terminalId} (endpoint path)`,
        );
      }
      if (initialPaneIdHint && initialPaneIdHint !== paneId) {
        this.awaitingInitialSurface = false;
      }
      this.paneId = paneId;
      // Focus scopes this shell's surface to the pane's tab; per-client
      // tab navigation leaves other clients on their own tabs. Same-tab
      // pane focus remains shared and determines which pane has a cursor.
      // A scoped hello already selected the tab. A new observer of a
      // pinned split must not steal the tab's physical PTY size on join.
      if (
        initialPaneIdHint !== paneId ||
        !this.client.supportsScopedTabGeometry ||
        (!preserveSize &&
          this.routing?.shouldFocusOnConnect?.(paneId) !== false)
      )
        await this.enqueueCommand(() =>
          this.client.callEndpoint("pane.focus", { pane_id: paneId }),
        );
      // A surface may have arrived before the lookup resolved; process it
      // now if it already contains the pane.
      const current = this.client.currentSurface;
      if (current && this.hasPane(current, paneId)) {
        this.onSurface(current);
      }
      await this.waitForSurface(paneId);
    })();
    this.connecting = ready
      .catch((e) => {
        this.logger.warn("endpoint connect failed", {
          terminal: this.terminalId,
          error: e instanceof Error ? e.message : String(e),
        });
        this.close();
        throw e;
      })
      .finally(() => {
        this.connecting = null;
      });
    return this.connecting;
  }

  private enqueueCommand<T>(run: () => Promise<T>): Promise<T> {
    const bounded = async () => {
      if (this.closed) throw new Error("Endpoint terminal is closed");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          run(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(
                new Error(
                  "Endpoint command timed out; check Herdr before retrying. Creation may have succeeded.",
                ),
              );
              this.close();
            }, 10_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const task = this.commandChain.then(bounded, bounded);
    this.commandChain = task.catch(() => undefined);
    return task;
  }

  get clientSurface() {
    return { ...this.clientSurfaceSize };
  }

  /** Match the sizing shell without input, focus or a pane-size request. */
  mirrorSurface(cols: number, rows: number) {
    if (this.closed) return;
    this.mirrored = true;
    this.awaitingInitialSurface = false;
    this.fitAttempts = 0;
    this.fitResizeInFlight = false;
    this.lastRequest = { cols, rows };
    if (
      cols === this.clientSurfaceSize.cols &&
      rows === this.clientSurfaceSize.rows
    )
      return;
    this.clearDeferredFrame();
    this.forgetLinkFrames();
    this.clientSurfaceSize = this.lastRequest;
    this.sendResize(this.lastRequest, "mirror split");
  }

  /**
   * A sibling may have settled this tab at a slightly different size.
   * Mouse down, keys and wheel reports can promote this socket before the
   * queued pane.focus, so sync the adopted size before any such promotion.
   */
  private syncAdoptedSurface() {
    if (
      this.lastRequest.cols > 0 &&
      this.lastRequest.rows > 0 &&
      (this.clientSurfaceSize.cols !== this.lastRequest.cols ||
        this.clientSurfaceSize.rows !== this.lastRequest.rows)
    ) {
      this.clientSurfaceSize = { ...this.lastRequest };
      this.sendResize(this.lastRequest, "adopt split");
      this.emit("surface_geometry");
    }
  }

  /** Select the cursor owner using this shell's scoped endpoint lane. */
  focus(isCurrent: () => boolean, targetPaneId?: string): Promise<void> {
    return this.enqueueCommand(async () => {
      if (!isCurrent()) return;
      if (!this.paneId) throw new Error("Endpoint terminal is not ready");
      if (
        targetPaneId &&
        targetPaneId !== this.paneId &&
        !this.showsPane(targetPaneId)
      )
        throw new Error("The focused pane left this tab");
      this.syncAdoptedSurface();
      await this.client.callEndpoint("pane.focus", {
        pane_id: targetPaneId ?? this.paneId,
      });
    });
  }

  /** Reuse the attached shell/clipboard lane; never refocus it for creation. */
  create(
    method: "tab.create" | "workspace.create",
    params: Record<string, unknown>,
    sourcePaneId: string,
    validateSource: () => Promise<void>,
    deadline = new EndpointCreationDeadline(),
  ): Promise<unknown> {
    return deadline.wait(
      this.enqueueCommand(async () => {
        deadline.assertBeforeDispatch();
        const ready = () =>
          !this.closed &&
          !this.connecting &&
          this.paneId === sourcePaneId &&
          this.hasPane(this.latestSurface(), sourcePaneId);
        if (!ready())
          throw new Error(
            "Source terminal is not ready. Open its tab and retry creation.",
          );
        for (const requiredMethod of ["pane.focus", method]) {
          this.client.assertMethod(requiredMethod);
        }
        await validateSource();
        if (!ready())
          throw new Error(
            "Source terminal changed before creation. Open its tab and retry.",
          );
        return deadline.dispatch(() =>
          this.client.callEndpoint(method, { ...params, focus: false }),
        );
      }),
      () => this.close(),
    );
  }

  private waitForSurface(paneId: string): Promise<void> {
    if (this.hasPane(this.latestSurface(), paneId)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(`timed out waiting for endpoint surface of ${paneId}`),
        );
      }, this.firstSurfaceWaitMs);
      const onSurface = (s: EndpointSurface) => {
        if (this.hasPane(s, paneId)) {
          cleanup();
          resolve();
        }
      };
      const onClose = () => {
        cleanup();
        reject(new Error("endpoint connection closed before first surface"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.client.off("surface", onSurface);
        this.client.off("close", onClose);
      };
      this.client.on("surface", onSurface);
      this.client.on("close", onClose);
    });
  }

  get alternateScreenActive(): boolean {
    return (
      this.latestSurface()?.panes.find((pane) => pane.paneId === this.paneId)
        ?.alternateScreen ?? false
    );
  }

  private latestSurface(): EndpointSurface | null {
    return this.client.currentSurface;
  }

  private hasPane(surface: EndpointSurface | null, paneId: string): boolean {
    return surface?.panes.some((p) => p.paneId === paneId) ?? false;
  }

  private onSurface(surface: EndpointSurface) {
    if (this.closed) return;
    this.graphics.update(surface.graphics);
    if (!this.paneId) return; // connect() replays after lookup
    const pane = surface.panes.find((p) => p.paneId === this.paneId);
    if (!pane?.mouseReporting) this.pressedMouseButtons.clear();
    if (!pane) {
      if (this.paneSeen) {
        this.paneSeen = false;
        this.visiblePanes = [];
        this.emit("pane_missing", this.paneId);
      }
      this.forgetLinkFrames();
      this.lastScroll = null;
      this.scrollTarget = null;
      this.scrollDispatched = null;
      return;
    }
    this.paneSeen = true;
    const previousSize = this.clientSurfaceSize;
    this.fitSurface(surface, pane);
    // Re-evaluate shell membership before publishing a crop, including a
    // surface returning after zoom. Ordinary repaints need no bridge scan.
    if (
      this.visiblePanes.length !== surface.panes.length ||
      surface.panes.some((item, i) => item.paneId !== this.visiblePanes[i])
    ) {
      this.visiblePanes = surface.panes.map((item) => item.paneId);
      this.emit("surface_geometry");
    } else if (this.clientSurfaceSize !== previousSize)
      this.emit("surface_geometry");
    const previousMaxOffset = this.lastScroll?.maxOffsetFromBottom;
    this.lastScroll = pane.scroll
      ? {
          offsetFromBottom: pane.scroll.offsetFromBottom,
          maxOffsetFromBottom: pane.scroll.maxOffsetFromBottom,
        }
      : null;
    if (!this.lastScroll) {
      this.scrollTarget = null;
      this.scrollDispatched = null;
    } else if (this.scrollTarget !== null) {
      const sent = this.scrollDispatched;
      // Rebase only outstanding movement, not a completed dispatch awaiting
      // its frame. Otherwise growth creates a hidden target never sent by RPC.
      if (
        !sent ||
        (this.scrollInFlight && !sent.observed) ||
        this.scrollTarget !== sent.offset
      ) {
        const growth =
          previousMaxOffset === undefined
            ? 0
            : this.lastScroll.maxOffsetFromBottom - previousMaxOffset;
        if (this.scrollTarget > 0) this.scrollTarget += growth;
      }
      this.scrollTarget = Math.max(
        0,
        Math.min(this.lastScroll.maxOffsetFromBottom, this.scrollTarget),
      );
      if (sent)
        sent.offset = Math.min(
          sent.offset,
          this.lastScroll.maxOffsetFromBottom,
        );
      if (
        sent &&
        (this.lastScroll.offsetFromBottom === sent.offset ||
          this.lastScroll.offsetFromBottom !== sent.startOffset)
      ) {
        sent.observed = true;
      }
      this.settleScroll();
    }

    const cropped = cropFrame(surface.frame, pane.innerRect);
    const graphics = this.graphics.pane(
      surface.graphics,
      pane.paneId,
      pane.innerRect,
    );
    // Herdr emits full surfaces even for focus and read-only link RPCs. Surface
    // sequence/object identity is not link content identity; cursor is not content.
    // The cells are compared in place: serializing every cell of every frame
    // only to compare two strings costs more than encoding the frame.
    const content = JSON.stringify({
      paneId: pane.paneId,
      revision: pane.contentRevision,
      rect: pane.innerRect,
      scroll: pane.scroll,
      width: cropped.width,
      height: cropped.height,
    });
    if (
      this.linkFrame &&
      (this.linkFrame.content !== content ||
        !sameFrameContent(this.linkFrame.frame, cropped))
    )
      this.linkFrame = null;
    // Encoded once here; the bridge shares these rows with every viewer.
    const parts = frameToAnsiParts(cropped, undefined, this.previousEncoding);
    this.previousEncoding = { frame: cropped, parts };
    const bytes = Buffer.from(terminalFrameText(parts), "utf8");
    const mouseReporting = pane.mouseReporting;
    const emitFrame = () => {
      if (this.closed) return;
      this.seq += 1;
      const now = Date.now();
      if (!this.linkFrame) {
        // The frame it replaces was displayed until now.
        const previous = this.linkFrames.at(-1);
        if (previous) previous.at = now;
        this.linkFrame = {
          token: `${this.linkSessionId}:${this.seq}`,
          content,
          frame: cropped,
          contentRevision: pane.contentRevision,
          offsetFromBottom: pane.scroll?.offsetFromBottom,
          at: now,
        };
        this.linkFrames.push(this.linkFrame);
        for (const wake of [...this.linkFrameWaiters]) wake();
      }
      this.pruneLinkFrames();
      const token = this.linkFrame.token;
      this.emit("terminal", {
        linkFrame: token,
        graphics,
        seq: this.seq,
        width: cropped.width,
        height: cropped.height,
        full: true,
        mouseReporting,
        history: pane.scroll
          ? {
              revision: pane.contentRevision,
              top:
                pane.scroll.maxOffsetFromBottom - pane.scroll.offsetFromBottom,
              total: pane.scroll.maxOffsetFromBottom + pane.scroll.viewportRows,
              cols: pane.innerRect.width,
              rows: pane.innerRect.height,
            }
          : undefined,
        bytes,
        parts,
        frame: cropped,
      });
    };
    // Wait for the requested geometry regardless of split ratio. New
    // frames replace the pending payload, never extend its deadline.
    if (this.fitResizeInFlight) {
      if (this.deferredFrame) {
        this.deferredFrame.emit = emitFrame;
      } else {
        const timer = setTimeout(() => {
          const pending = this.deferredFrame;
          if (pending?.timer !== timer) return;
          this.deferredFrame = null;
          this.fitResizeInFlight = false;
          pending.emit();
        }, FIT_DEFER_MS);
        this.deferredFrame = { timer, emit: emitFrame };
      }
      return;
    }
    this.clearDeferredFrame();
    emitFrame();
  }

  private clearDeferredFrame() {
    if (!this.deferredFrame) return;
    clearTimeout(this.deferredFrame.timer);
    this.deferredFrame = null;
  }

  private sendResize(size: { cols: number; rows: number }, reason: string) {
    this.client.resize(size.cols, size.rows);
    this.logger.info("herdr resize", {
      terminal: this.terminalId,
      pane: this.paneId,
      size: `${size.cols}x${size.rows}`,
      reason,
    });
  }

  resize(cols: number, rows: number, reason = "viewport") {
    if (
      !this.mirrored &&
      cols === this.paneSize.cols &&
      rows === this.paneSize.rows
    )
      return;
    this.mirrored = false;
    this.forgetLinkFrames();
    this.clearDeferredFrame();
    this.awaitingInitialSurface = false;
    this.paneSize = { cols, rows };
    this.fitAttempts = SURFACE_FIT_MAX_ATTEMPTS;
    const next = this.requestFor(this.latestSurface());
    if (
      next.cols === this.clientSurfaceSize.cols &&
      next.rows === this.clientSurfaceSize.rows
    )
      return;
    this.fitResizeInFlight = true;
    this.lastRequest = next;
    this.clientSurfaceSize = next;
    this.sendResize(next, reason);
  }

  // The wanted request for the latest observed geometry. The pane ratio
  // inverts the split so the cropped content lands on the xterm size;
  // without any observed pane the pane size itself is the best guess.
  private requestFor(surface: EndpointSurface | null) {
    const pane = surface?.panes.find((p) => p.paneId === this.paneId);
    if (!surface || !pane) return { ...this.paneSize };
    return this.sizeForPane(surface, pane);
  }

  // Endpoint dimensions describe the complete tab, unlike legacy direct
  // terminal attachments. Invert the observed pane ratio, including pane
  // decorations, so the first request already targets the wanted content
  // size instead of converging through visible reflows.
  private sizeForPane(
    surface: EndpointSurface,
    pane: NonNullable<EndpointSurface["panes"][number]>,
  ) {
    if (
      pane.rect.width < 1 ||
      pane.rect.height < 1 ||
      pane.innerRect.width < 1 ||
      pane.innerRect.height < 1
    )
      return { ...this.paneSize };
    const scale = (
      wanted: number,
      outer: number,
      inner: number,
      total: number,
    ) =>
      Math.max(
        1,
        Math.min(
          65_535,
          Math.round(((wanted + outer - inner) * total) / outer),
        ),
      );
    return {
      cols: scale(
        this.paneSize.cols,
        pane.rect.width,
        pane.innerRect.width,
        surface.frame.width,
      ),
      rows: scale(
        this.paneSize.rows,
        pane.rect.height,
        pane.innerRect.height,
        surface.frame.height,
      ),
    };
  }

  // Small undershoots leave harmless space. Overshoots hide content and
  // must converge even when the difference is only one cell.
  private isAxisOff(wanted: number, actual: number): boolean {
    return (
      actual > wanted ||
      (wanted - actual >= 2 && (wanted - actual) / wanted >= 0.02)
    );
  }

  private paneSizeFits(
    pane: NonNullable<EndpointSurface["panes"][number]>,
  ): boolean {
    return (
      !this.isAxisOff(this.paneSize.cols, pane.innerRect.width) &&
      !this.isAxisOff(this.paneSize.rows, pane.innerRect.height)
    );
  }

  // Convergence is content-shaped, not frame-shaped: once the cropped pane
  // content matches the xterm size the viewer sees the right geometry and
  // no further resize may fire, even if the frame is still settling.
  private fitSurface(
    surface: EndpointSurface,
    pane: NonNullable<EndpointSurface["panes"][number]>,
  ) {
    this.observedGeometry = {
      surfaceCols: surface.frame.width,
      surfaceRows: surface.frame.height,
      outerCols: pane.rect.width,
      outerRows: pane.rect.height,
      innerCols: pane.innerRect.width,
      innerRows: pane.innerRect.height,
      alternateScreen: pane.alternateScreen,
    };
    if (this.mirrored) return;
    if (this.awaitingInitialSurface) {
      this.awaitingInitialSurface = false;
      // When Herdr solved the initial surface size from `initial_pane_id` +
      // `initial_pane_size`, its frame dimensions are already this socket's
      // live size on the server.
      if (this.client.supportsScopedTabGeometry && !this.fitResizeInFlight) {
        this.lastRequest = {
          cols: surface.frame.width,
          rows: surface.frame.height,
        };
        this.clientSurfaceSize = { ...this.lastRequest };
        if (this.paneSizeFits(pane)) {
          this.fitAttempts = 0;
          return;
        }
      }
    }
    // Only the response to the latest request can settle or correct it.
    if (
      surface.frame.width !== this.lastRequest.cols ||
      surface.frame.height !== this.lastRequest.rows
    ) {
      // Another pane in the same split tab may have settled the tab surface at
      // an equilibrium that still fits our viewport without overshoot. Adopt it
      // so later `focus()` syncs our socket size instead of bouncing the tab.
      if (!this.fitResizeInFlight && this.paneSizeFits(pane)) {
        this.lastRequest = {
          cols: surface.frame.width,
          rows: surface.frame.height,
        };
        this.fitAttempts = 0;
      }
      return;
    }
    this.fitResizeInFlight = false;
    if (this.fitAttempts === 0) return;
    if (
      pane.innerRect.width === this.paneSize.cols &&
      pane.innerRect.height === this.paneSize.rows
    ) {
      this.fitAttempts = 0;
      this.fitResizeInFlight = false;
      return;
    }
    if (this.paneSizeFits(pane)) {
      this.fitAttempts = 0;
      return;
    }
    this.requestResize(this.sizeForPane(surface, pane), surface);
  }

  // Sends at most one in-flight frame request: stale surfaces (frames from
  // before the last request applied) never trigger another resize, and
  // repeat requests for the in-flight size are dropped. Corrections resume
  // once the server streams the requested frame.
  private requestResize(
    next: { cols: number; rows: number },
    surface: EndpointSurface,
  ) {
    if (
      next.cols === this.lastRequest.cols &&
      next.rows === this.lastRequest.rows
    )
      return;
    if (
      surface.frame.width !== this.lastRequest.cols ||
      surface.frame.height !== this.lastRequest.rows
    )
      return;
    if (this.fitAttempts > 0) this.fitAttempts -= 1;
    this.fitResizeInFlight = true;
    this.lastRequest = next;
    this.clientSurfaceSize = next;
    this.sendResize(next, "fit pane");
  }

  private sendInput(events: PaneInputEvent[], claimsGeometry: boolean) {
    if (!this.paneId || !events.length) return;
    if (claimsGeometry) this.syncAdoptedSurface();
    this.client.sendPaneInput(this.paneId, events, claimsGeometry);
  }

  /**
   * `claimsGeometry: false` marks input typed on a device that does not
   * display this pane, so Herdr keeps its size owner (where supported).
   */
  input(data: Buffer, claimsGeometry = true) {
    this.linkFrame = null;
    if (!this.paneId || this.closed) return;
    // Typing or application input supersedes a queued history gesture.
    if (data.length > 0) {
      this.scrollTarget = null;
      this.scrollDispatched = null;
    }
    const pane = this.latestSurface()?.panes.find(
      (p) => p.paneId === this.paneId,
    );
    const events = this.classifier.feed(data).filter((event) => {
      if (event.type !== "mouse") return true;
      if (
        !pane?.mouseReporting ||
        pane.innerRect.width < 1 ||
        pane.innerRect.height < 1
      ) {
        this.pressedMouseButtons.clear();
        return false;
      }
      const inside =
        event.column < pane.innerRect.width &&
        event.row < pane.innerRect.height;
      if (event.kind === MOUSE_KIND.Down) {
        this.pressedMouseButtons.delete(event.button!);
        if (inside) this.pressedMouseButtons.add(event.button!);
        return inside;
      }
      if (event.kind === MOUSE_KIND.Drag || event.kind === MOUSE_KIND.Up) {
        if (!this.pressedMouseButtons.has(event.button!)) return false;
        // The browser canvas can exceed the crop. A gesture that began inside
        // still owns its release when it crosses into that blank canvas area.
        event.column = Math.min(event.column, pane.innerRect.width - 1);
        event.row = Math.min(event.row, pane.innerRect.height - 1);
        if (event.kind === MOUSE_KIND.Up)
          this.pressedMouseButtons.delete(event.button!);
        return true;
      }
      return inside;
    });
    this.sendInput(events, claimsGeometry);
    if (this.escFlushTimer) clearTimeout(this.escFlushTimer);
    this.escFlushTimer = setTimeout(() => {
      this.escFlushTimer = null;
      if (!this.paneId || this.closed) return;
      const flushed = this.classifier.flush();
      this.sendInput(flushed, claimsGeometry);
    }, ESC_FLUSH_MS);
  }

  /** Browser key events, which Herdr encodes for the pane's protocol. */
  keys(keys: TerminalKey[], claimsGeometry = true) {
    this.linkFrame = null;
    if (!this.paneId || this.closed) return;
    this.scrollTarget = null;
    this.scrollDispatched = null;
    // A lone Escape still held for the byte path precedes this key.
    if (this.escFlushTimer) {
      clearTimeout(this.escFlushTimer);
      this.escFlushTimer = null;
    }
    const events = [...this.classifier.flush(), ...keys.map(paneKeyEvent)];
    this.sendInput(events, claimsGeometry);
  }

  scroll(
    direction: "up" | "down",
    lines: number,
    column?: number | null,
    row?: number | null,
    source: "wheel" | "page-key" = "wheel",
    claimsGeometry = true,
  ) {
    if (!this.paneId || !Number.isFinite(lines) || lines <= 0) return;
    lines = Math.max(1, Math.min(65535, Math.floor(lines)));
    const pane = this.latestSurface()?.panes.find(
      (p) => p.paneId === this.paneId,
    );
    // Touch scrolling uses the same bridge RPC as wheels. A page key remains
    // an explicit history action, as it was before endpoint mouse support.
    // A full-screen app without mouse reporting (less, man) gets the wheel
    // too where Herdr turns it into cursor keys, as terminals do in alternate
    // scroll mode; Herdr picks keys or scrollback from the app's own modes
    // (DECSET 1007, DECCKM) and its [terminal] alternate_scroll setting.
    const alternateScroll =
      source === "wheel" &&
      !!pane &&
      !pane.mouseReporting &&
      pane.alternateScreen &&
      this.client.supportsAlternateScroll;
    if (
      source === "wheel" &&
      pane &&
      (pane.mouseReporting || alternateScroll)
    ) {
      const inside =
        Number.isInteger(column) &&
        Number.isInteger(row) &&
        column! >= 0 &&
        row! >= 0 &&
        column! < pane.innerRect.width &&
        row! < pane.innerRect.height;
      if (!inside && !alternateScroll) return;
      this.linkFrame = null;
      if (alternateScroll) {
        // Keys to the app supersede a queued history gesture, as typing does.
        this.scrollTarget = null;
        this.scrollDispatched = null;
        lines = Math.min(ALTERNATE_SCROLL_MAX_LINES, lines);
      }
      this.sendInput(
        [
          {
            type: "mouse",
            kind:
              direction === "up" ? MOUSE_KIND.ScrollUp : MOUSE_KIND.ScrollDown,
            column: inside ? column! : 0,
            row: inside ? row! : 0,
            modifiers: 0,
            lines,
          },
        ],
        claimsGeometry,
      );
      return;
    }
    this.client.assertMethod("pane.scroll");
    if (!this.lastScroll) return;
    const delta = direction === "up" ? lines : -lines;
    const offset = Math.max(
      0,
      Math.min(
        this.lastScroll.maxOffsetFromBottom,
        (this.scrollTarget ?? this.lastScroll.offsetFromBottom) + delta,
      ),
    );
    if (offset === (this.scrollTarget ?? this.lastScroll.offsetFromBottom))
      return;
    this.scrollTarget = offset;
    this.flushScroll();
  }

  private settleScroll() {
    const sent = this.scrollDispatched;
    if (this.scrollInFlight || !sent?.observed) return;
    this.scrollDispatched = null;
    if (this.scrollTarget === sent.offset) this.scrollTarget = null;
    this.flushScroll();
  }

  private flushScroll() {
    if (
      this.closed ||
      this.scrollInFlight ||
      this.scrollDispatched ||
      this.scrollTarget === null
    )
      return;
    this.scrollInFlight = true;
    let sent: ScrollDispatch | null = null;
    this.enqueueCommand(async () => {
      const offset = this.scrollTarget;
      if (offset === null || !this.paneId || !this.lastScroll) return;
      if (offset === this.lastScroll.offsetFromBottom) {
        // Coalescing canceled the unsent movement; no RPC or repaint is needed.
        this.scrollTarget = null;
        return;
      }
      sent = {
        offset,
        startOffset: this.lastScroll.offsetFromBottom,
        observed: false,
      };
      this.scrollDispatched = sent;
      const surfaceAtDispatch = this.latestSurface();
      const result = await this.callPaneView("pane.scroll", {
        pane_id: this.paneId,
        offset_from_bottom: offset,
      });
      if (this.scrollDispatched !== sent) return;
      // Herdr 0.9.0 returns PaneInfo, including the applied (possibly clamped)
      // offset. Its revision is NOT a surface revision. Older/opaque results
      // still reconcile through surfaces; a confirmed no-op needs no repaint.
      const scroll = scrollResult(result, this.paneId);
      if (scroll && !sent.observed) {
        if (this.scrollTarget === sent.offset)
          this.scrollTarget = scroll.offset;
        else if (
          this.scrollTarget !== null &&
          this.latestSurface() === surfaceAtDispatch
        )
          this.scrollTarget = Math.min(this.scrollTarget, scroll.maxOffset);
        sent.offset = scroll.offset;
        if (scroll.offset === sent.startOffset) sent.observed = true;
      }
    })
      .then(() => {
        this.scrollInFlight = false;
        this.settleScroll();
        this.flushScroll();
      })
      .catch((e) => {
        this.scrollInFlight = false;
        if (this.scrollDispatched === sent) {
          this.scrollTarget = null;
          this.scrollDispatched = null;
        }
        this.logger.debug("endpoint pane.scroll failed", {
          error: e instanceof Error ? e.message : String(e),
        });
        this.flushScroll();
      });
  }

  private pruneLinkFrames() {
    const now = Date.now();
    const newest = this.linkFrames.at(-1);
    this.linkFrames = this.linkFrames.filter(
      (frame, index) =>
        frame === newest ||
        (index >= this.linkFrames.length - LINK_FRAME_HISTORY &&
          now - frame.at <= LINK_FRAME_HISTORY_MS),
    );
  }

  /** Geometry or the pane changed: no displayed frame can be looked up. */
  private forgetLinkFrames() {
    this.linkFrame = null;
    this.linkFrames = [];
    for (const wake of [...this.linkFrameWaiters]) wake();
  }

  /**
   * Read-only hit testing on the frame the viewer displayed (`token`), which
   * may be a few repaints old. OSC 8 targets come from that frame itself.
   * Herdr resolves plain URLs only on its current content, so the newest
   * frame is asked and its answer holds for the displayed one only where
   * every row it depends on is the same in both: a spinner or clock
   * elsewhere in the pane leaves a link usable, a change to the link does not.
   */
  async resolveLink(token: string, row: number, col: number) {
    this.pruneLinkFrames();
    const shown = this.linkFrames.find((frame) => frame.token === token);
    if (
      !shown ||
      this.closed ||
      this.connecting ||
      !Number.isInteger(row) ||
      !Number.isInteger(col) ||
      row < 0 ||
      col < 0 ||
      row >= shown.frame.height ||
      col >= shown.frame.width
    )
      throw new Error("Terminal link frame changed");
    // The public xterm buffer omits OSC8 IDs. Read the owned cropped frame,
    // without invoking plugins or requiring the optional plain-link resolver.
    const uri = frameHyperlinkAt(shown.frame, row, col);
    if (uri !== undefined) return { regions: [], url: null, uri };
    if (!this.negotiation?.methods.includes("pane.link.resolve"))
      return { regions: [], url: null };
    this.client.assertMethod("pane.link.resolve");
    return this.enqueueLinkResolve(async () => {
      let revisionAttempts = 0;
      let busyAttempts = 0;
      for (;;) {
        if (this.closed || !this.linkFrames.includes(shown))
          throw new Error("Terminal link frame changed");
        const latest = this.linkFrames.at(-1)!;
        if (!sameLinkRows(shown.frame, latest.frame, row, row))
          throw new Error("Terminal link frame changed");
        let result: unknown;
        try {
          // Optional hover reads must not block focus/scroll or close a healthy terminal.
          result = await this.callPaneView(
            "pane.link.resolve",
            {
              pane_id: this.paneId,
              viewport_row: row,
              col,
              content_revision: latest.contentRevision,
              ...(latest.offsetFromBottom === undefined
                ? {}
                : { offset_from_bottom: latest.offsetFromBottom }),
            },
            1500,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          // Herdr handles one endpoint command at a time; a scroll or focus RPC
          // in flight briefly rejects read-only hover lookups.
          if (/\bstill processing another command\b/i.test(message)) {
            busyAttempts += 1;
            if (busyAttempts >= LINK_RESOLVE_BUSY_ATTEMPTS || this.closed)
              throw error;
            await this.waitBriefly(LINK_RESOLVE_BUSY_RETRY_MS);
            if (this.closed || !this.linkFrames.includes(shown))
              throw new Error("Terminal link frame changed", { cause: error });
            continue;
          }
          // Herdr's content runs a surface ahead of the frames that reach the
          // bridge, so a pane repainting every few tens of milliseconds often
          // has moved past `latest`. Ask again about the frame that shows it.
          revisionAttempts += 1;
          if (
            revisionAttempts >= LINK_RESOLVE_ATTEMPTS ||
            !/\bchanged (?:before|during) link\b/.test(message) ||
            !(await this.newerLinkFrame(latest)) ||
            !this.linkFrames.includes(shown)
          )
            throw error;
          continue;
        }
        // Herdr answered for exactly `latest` (it rejects any other revision or
        // viewport); a resize or reconnect since then retired both frames.
        if (this.closed || !this.linkFrames.includes(latest))
          throw new Error("Terminal link frame changed");
        const link = resolvedFrameLink(result, latest.frame, row, col);
        const first = link.regions[0];
        const last = link.regions.at(-1);
        if (
          first &&
          last &&
          !sameLinkRows(
            shown.frame,
            latest.frame,
            // A region touching a row edge may continue across a soft wrap the
            // frames do not record, so the neighbouring row decides it as well.
            first.start_col === 0 ? first.row - 1 : first.row,
            last.end_col >= latest.frame.width - 2 ? last.row + 1 : last.row,
          )
        )
          throw new Error("Terminal link frame changed");
        return link;
      }
    });
  }

  /** Serializes optional link lookups against each other without blocking scroll/focus commands. */
  private enqueueLinkResolve<T>(run: () => Promise<T>): Promise<T> {
    const task = this.linkResolveChain.then(run, run);
    this.linkResolveChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private waitBriefly(ms: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.linkFrameWaiters.delete(onWake);
        resolve();
      };
      const onWake = () => {
        if (this.closed) done();
      };
      const timer = setTimeout(done, ms);
      this.linkFrameWaiters.add(onWake);
    });
  }

  /** Whether a frame newer than `frame` arrives (or already has) soon. */
  private newerLinkFrame(frame: LinkFrame): Promise<boolean> {
    const newer = () =>
      !this.closed &&
      this.linkFrames.length > 0 &&
      this.linkFrames.at(-1) !== frame;
    if (newer() || this.closed) return Promise.resolve(newer());
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.linkFrameWaiters.delete(done);
        resolve(newer());
      };
      const timer = setTimeout(done, LINK_RESOLVE_RETRY_WAIT_MS);
      this.linkFrameWaiters.add(done);
    });
  }

  close() {
    this.forgetLinkFrames();
    if (this.closed) return;
    this.closed = true;
    this.scrollTarget = null;
    this.scrollDispatched = null;
    this.pressedMouseButtons.clear();
    if (this.escFlushTimer) clearTimeout(this.escFlushTimer);
    this.clearDeferredFrame();
    this.client.close();
  }
}

function scrollResult(result: unknown, paneId: string) {
  if (
    !result ||
    typeof result !== "object" ||
    !("type" in result) ||
    result.type !== "pane_info" ||
    !("pane" in result)
  )
    return null;
  const pane = result.pane;
  if (
    !pane ||
    typeof pane !== "object" ||
    !("pane_id" in pane) ||
    pane.pane_id !== paneId ||
    !("scroll" in pane)
  )
    return null;
  const scroll = pane.scroll;
  if (
    !scroll ||
    typeof scroll !== "object" ||
    !("offset_from_bottom" in scroll) ||
    !("max_offset_from_bottom" in scroll)
  )
    return null;
  const offset = scroll.offset_from_bottom;
  const maxOffset = scroll.max_offset_from_bottom;
  if (
    typeof offset !== "number" ||
    typeof maxOffset !== "number" ||
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(maxOffset) ||
    offset < 0 ||
    maxOffset < offset
  )
    return null;
  return { offset, maxOffset };
}

/**
 * Whether rows `first..last` (clamped to the frame) show the same text and
 * link targets in both frames, which then share every link those rows hold.
 */
export function sameLinkRows(
  a: FrameData,
  b: FrameData,
  first: number,
  last: number,
): boolean {
  if (a === b) return true;
  if (a.width !== b.width || a.height !== b.height) return false;
  const target = (frame: FrameData, cell: CellData | undefined) =>
    cell?.hyperlink == null ? null : (frame.hyperlinks[cell.hyperlink] ?? "");
  for (let y = Math.max(0, first); y <= Math.min(a.height - 1, last); y++) {
    for (let x = 0; x < a.width; x++) {
      const i = y * a.width + x;
      const left = a.cells[i];
      const right = b.cells[i];
      if (left === right) continue;
      if (
        left?.symbol !== right?.symbol ||
        left?.skip !== right?.skip ||
        target(a, left) !== target(b, right)
      )
        return false;
    }
  }
  return true;
}

/** Whether two frames have the same cells and link targets; cursor aside. */
export function sameFrameContent(a: FrameData, b: FrameData): boolean {
  if (a === b) return true;
  if (
    a.width !== b.width ||
    a.height !== b.height ||
    a.cells.length !== b.cells.length ||
    a.hyperlinks.length !== b.hyperlinks.length
  )
    return false;
  for (let i = 0; i < a.hyperlinks.length; i++) {
    if (a.hyperlinks[i] !== b.hyperlinks[i]) return false;
  }
  for (let i = 0; i < a.cells.length; i++) {
    const left = a.cells[i];
    const right = b.cells[i];
    if (left === right) continue;
    if (
      !left ||
      !right ||
      left.symbol !== right.symbol ||
      left.fg !== right.fg ||
      left.bg !== right.bg ||
      left.modifier !== right.modifier ||
      left.skip !== right.skip ||
      left.hyperlink !== right.hyperlink
    )
      return false;
  }
  return true;
}

/** Crop one pane's content rect out of the tab surface. */
export function cropFrame(frame: FrameData, rect: Rect): FrameData {
  const width = Math.max(0, Math.min(rect.width, frame.width - rect.x));
  const height = Math.max(0, Math.min(rect.height, frame.height - rect.y));
  const cells = new Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      cells[y * width + x] =
        frame.cells[(rect.y + y) * frame.width + rect.x + x];
    }
  }
  let cursor = frame.cursor;
  if (cursor) {
    const x = cursor.x - rect.x;
    const y = cursor.y - rect.y;
    cursor =
      x >= 0 && x < width && y >= 0 && y < height ? { ...cursor, x, y } : null;
  }
  return { cells, width, height, cursor, hyperlinks: frame.hyperlinks };
}

/** Undefined means no OSC8; null means an invalid ID and must suppress labels. */
export function frameHyperlinkAt(
  frame: FrameData,
  row: number,
  col: number,
): string | null | undefined {
  for (let x = 0; x <= col; x++) {
    const cell = frame.cells[row * frame.width + x];
    if (!cell || cell.skip) continue;
    const width = Math.max(1, Bun.stringWidth(cell.symbol));
    if (col < x + width) {
      if (cell.hyperlink === null) return undefined;
      return frame.hyperlinks[cell.hyperlink] ?? null;
    }
    x += width - 1;
  }
  return undefined;
}

/** resolve returns regions, not a target; activate is unsafe (it runs plugins). */
export function resolvedFrameLink(
  result: unknown,
  frame: FrameData,
  row: number,
  col: number,
): TerminalLinkResolveResult {
  const empty = { regions: [], url: null };
  if (
    !result ||
    typeof result !== "object" ||
    !("type" in result) ||
    result.type !== "pane_link_resolved" ||
    !("regions" in result) ||
    !Array.isArray(result.regions) ||
    result.regions.length > frame.height
  )
    return empty;
  const regions: TerminalLinkResolveResult["regions"] = [];
  for (const region of result.regions) {
    if (
      !region ||
      typeof region !== "object" ||
      !Number.isInteger(region.row) ||
      !Number.isInteger(region.start_col) ||
      !Number.isInteger(region.end_col) ||
      region.row < 0 ||
      region.row >= frame.height ||
      region.start_col < 0 ||
      region.end_col < region.start_col ||
      region.end_col >= frame.width ||
      (regions.length && region.row <= regions[regions.length - 1]!.row)
    )
      return empty;
    regions.push({
      row: region.row,
      start_col: region.start_col,
      end_col: region.end_col,
    });
  }
  if (
    !regions.some(
      (r) => r.row === row && r.start_col <= col && col <= r.end_col,
    )
  )
    return empty;
  const first = regions[0]!;
  const last = regions[regions.length - 1]!;
  // No upstream read-only target API exists. At either viewport edge we cannot
  // prove the URL is complete (including a clipped prefix that itself is a URL).
  if (
    (first.row === 0 && first.start_col === 0) ||
    // A wide glyph wrapping below the viewport can leave one spacer cell.
    (last.row === frame.height - 1 && last.end_col >= frame.width - 2)
  )
    return { regions, url: null };
  let url = "";
  for (let i = 0; i < regions.length; i++) {
    const r = regions[i]!;
    const previous = regions[i - 1];
    const spacer = previous && frame.cells[r.row * frame.width - 1];
    const firstCell = frame.cells[r.row * frame.width];
    const wideWrap =
      previous?.end_col === frame.width - 2 &&
      spacer?.symbol === " " &&
      !spacer.skip &&
      spacer.hyperlink === null &&
      firstCell &&
      !firstCell.skip &&
      Bun.stringWidth(firstCell.symbol) === 2;
    if (
      previous &&
      (r.row !== previous.row + 1 ||
        r.start_col !== 0 ||
        (previous.end_col !== frame.width - 1 && !wideWrap))
    )
      return { regions, url: null };
    for (let x = r.start_col; x <= r.end_col; x++) {
      const cell = frame.cells[r.row * frame.width + x];
      if (!cell || cell.hyperlink !== null) return { regions, url: null };
      if (cell.skip) continue;
      url += cell.symbol;
      x += Math.max(0, Bun.stringWidth(cell.symbol) - 1);
    }
  }
  try {
    const parsed = new URL(url);
    if (
      !/^https?:\/\//i.test(url) ||
      !parsed.hostname ||
      /[\s\u0000-\u001f\u007f]/u.test(url)
    )
      return { regions, url: null };
  } catch {
    return { regions, url: null };
  }
  return { regions, url };
}
