import type { EndpointWelcome } from "../../../shared/protocol/generated";
export type { EndpointWelcome } from "../../../shared/protocol/generated";
import { EventEmitter } from "node:events";
import * as net from "node:net";
import { BinReader, BinWriter, encodeFrame } from "./bincode";
import type { FrameData } from "./frame-codec";
import {
  SurfaceReader,
  type SurfaceBaseline,
  SURFACE_DELTA_KIND,
  SURFACE_REUSE_KIND,
  readFullSurface,
  readSurfacePatch,
  readSurfaceDelta,
  readSurfaceReuse,
} from "./endpoint-surface";

import { type PaneInputEvent, encodePaneInput } from "./vt-input-classifier";
import { isTerminalClipboardPayload } from "./terminal-clipboard";
import type { OwnShellClients } from "./own-shell-clients";

const HANDSHAKE_TIMEOUT_MS = 8_000;

// ClientMessage tags used by the stable endpoint contract. The variant order is
// frozen for endpoint generation 1; compatible behavior arrives through
// EndpointControl, not new variants.
const CM = {
  ClientShellResize: 12,
  ClientShellPaneInput: 13,
  ClientShellEndpointRequest: 15,
  ClientShellHostTheme: 17,
  ClientShellFocus: 18,
  EndpointControl: 20,
} as const;

// ClientHostThemeUpdate variants and enum values from Herdr's wire protocol.
const HOST_THEME_DEFAULT_COLOR = 0;
const HOST_THEME_PALETTE = 1;
const HOST_THEME_APPEARANCE = 2;
const HOST_COLOR_FOREGROUND = 0;
const HOST_COLOR_BACKGROUND = 1;

export interface HostRgb {
  r: number;
  g: number;
  b: number;
}

/**
 * The colors this client "shows" panes with, reported the way a TUI client
 * reports its outer terminal. Herdr answers pane OSC 10/11/4 queries and
 * color-scheme (?996/?997) reports from the foreground client's theme, so
 * without it Codex and Claude Code guess a dark terminal on a light page.
 */
export interface EndpointHostTheme {
  appearance: "light" | "dark";
  foreground: HostRgb;
  background: HostRgb;
  palette: [number, HostRgb][];
}

// ServerMessage tags (frozen for endpoint generation 1).
const SM = {
  Welcome: 0,
  Clipboard: 5,
  ClientShellSnapshot: 12,
  PaneSurface: 13,
  ClientShellError: 15,
  ClientShellEndpointResponseChunk: 18,
  PaneSurfacePatch: 19,
  EndpointControl: 20,
} as const;

const ENDPOINT_GENERATION = 1;
const HELLO_KIND = "endpoint.hello.v1";
const WELCOME_KIND = "endpoint.welcome.v1";
const SNAPSHOT_KIND = "shell.snapshot.v1";
const HEALTH_PING_KIND = "endpoint.health.ping.v1";
const HEALTH_PONG_KIND = "endpoint.health.pong.v1";
/**
 * Herdr fork capability: pane input may be told not to claim Herdr's
 * foreground client and tab size owner (`endpoint.input-geometry.v1`).
 * Stock Herdr lacks it, and every keystroke from this shell claims them.
 */
export const INPUT_GEOMETRY_CAPABILITY = "input_geometry";
const INPUT_GEOMETRY_KIND = "endpoint.input-geometry.v1";
/**
 * Herdr fork capability: a wheel in pane input over an alternate-screen app
 * without mouse reporting becomes its `lines` of Up/Down cursor keys (DECSET
 * 1007 alternate scroll, Herdr's `[terminal] alternate_scroll`). Older Herdr
 * sends at most one key per wheel, so the bridge scrolls history there.
 */
export const ALTERNATE_SCROLL_CAPABILITY = "alternate_scroll";
/**
 * Herdr fork capability: `endpoint.hello.v1` accepts `tab_scoped_geometry`,
 * `initial_pane_id`, and `initial_pane_size` so a single-pane client scopes
 * its PTY geometry strictly to its own tab and lands on the exact solved
 * surface size on initial connect.
 */
export const SCOPED_TAB_GEOMETRY_CAPABILITY = "scoped_tab_geometry";

export interface EndpointConnectOptions {
  /** Scope PTY geometry strictly to the tab this shell views. */
  tabScopedGeometry?: boolean;
  /** Seed this shell's initial location on this pane's tab before first resize. */
  initialPaneId?: string;
  /** Desired inner content size for `initialPaneId`. */
  initialPaneSize?: { cols: number; rows: number };
}

export interface EndpointSnapshot {
  bootId: string;
  revision: number;
  /** Parsed shell.snapshot.v1 JSON; additive fields are ignored. */
  raw: Record<string, unknown>;
}

export interface PaneSurfacePaneMeta {
  contentRevision: number;
  paneId: string;
  rect: { x: number; y: number; width: number; height: number };
  /** Content area inside decorations; crop targets this rect. */
  innerRect: { x: number; y: number; width: number; height: number };
  scroll: {
    offsetFromBottom: number;
    maxOffsetFromBottom: number;
    viewportRows: number;
  } | null;
  focused: boolean;
  mouseReporting: boolean;
  /** The pane's app is on the alternate screen (a full-screen app). */
  alternateScreen: boolean;
}

export interface EndpointSurface {
  graphics?: import("./endpoint-graphics").EndpointGraphics;
  frame: FrameData;
  surfaceRevision: number;
  panes: PaneSurfacePaneMeta[];
}

/**
 * Client-owned shell connection to a Herdr >= 0.9.0 server over
 * herdr-client.sock, speaking the stable endpoint generation 1 contract:
 * bincode-envelope `EndpointControl` with JSON payloads, plus the frozen
 * PaneSurface/PaneSurfacePatch codecs and negotiated delta/reuse controls.
 *
 * `connect` waits for both the welcome and the first valid shell.snapshot.v1
 * so endpoint methods can use its boot ID. Full surfaces replace the
 * composed frame; patches are applied to it. Consumers only ever see a
 * complete `FrameData` per `surface` event.
 *
 * Input is intentionally not implemented here yet; see the bridge for the
 * semantic-input classifier.
 */
export class EndpointClient extends EventEmitter {
  private sock: net.Socket | null = null;
  private buf: Buffer = Buffer.alloc(0);
  // Chunks of a frame whose length prefix is known but which is incomplete.
  private pendingChunks: Buffer[] = [];
  private pendingBytes = 0;
  private pendingNeeded = 0;
  private closed = false;
  private welcomed = false;
  private welcome: EndpointWelcome | null = null;
  private pendingWelcome:
    | {
        resolve: () => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  private surface: SurfaceBaseline | null = null;
  private bootId = "";
  private requestSeq = 0;
  private pendingRequests = new Map<
    string,
    {
      resolve: (result: unknown) => void;
      reject: (error: Error) => void;
      // Raw bytes: a chunk boundary may split a multi-byte character.
      chunks: Buffer[];
      timer?: ReturnType<typeof setTimeout>;
    }
  >();

  private hostTheme: EndpointHostTheme | null = null;
  // Matches `input_claims_geometry` in the hello.
  private inputClaimsGeometry = true;

  constructor(
    private socketPath: string,
    private surfaceCodecsEnabled = true,
    /** Registers this shell so presence does not list it as a collaborator. */
    private ownShellClients?: OwnShellClients,
    private cellSize = { width: 0, height: 0 },
  ) {
    super();
  }

  get isClosed() {
    return this.closed;
  }

  /** Latest composed surface, for consumers that join mid-stream. */
  get currentSurface(): EndpointSurface | null {
    return this.surface;
  }

  /** Advertisement belongs to this socket only, never a server-wide cache. */
  get negotiation(): EndpointWelcome | null {
    return this.closed || !this.welcome
      ? null
      : {
          ...this.welcome,
          methods: [...this.welcome.methods],
          capabilities: [...this.welcome.capabilities],
        };
  }

  assertMethod(method: string): void {
    if (this.closed) throw new Error("endpoint client closed");
    if (!this.welcome)
      throw new Error("Herdr endpoint availability is still loading");
    if (!this.welcome.methods.includes(method))
      throw new Error(`Herdr endpoint does not advertise ${method}`);
  }

  async connect(
    cols: number,
    rows: number,
    options?: EndpointConnectOptions,
  ): Promise<void> {
    if (this.sock) throw new Error("endpoint client is already connected");
    if (this.closed) throw new Error("endpoint client is closed");
    if (!this.ownShellClients) return this.open(cols, rows, options);
    await this.ownShellClients.track(async () => {
      await this.open(cols, rows, options);
      return this.bootId || undefined;
    });
  }

  private async open(
    cols: number,
    rows: number,
    options?: EndpointConnectOptions,
  ): Promise<void> {
    if (this.sock) throw new Error("endpoint client is already connected");
    if (this.closed) throw new Error("endpoint client is closed");
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ path: this.socketPath });
      this.sock = sock;
      const timer = setTimeout(() => {
        this.rejectWelcome(
          new Error(
            "timed out waiting for Herdr endpoint welcome and snapshot",
          ),
        );
        this.close();
      }, HANDSHAKE_TIMEOUT_MS);
      this.pendingWelcome = { resolve, reject, timer };
      sock.once("connect", () => this.sendHello(cols, rows, options));
      sock.on("data", (c) =>
        this.onData(Buffer.isBuffer(c) ? c : Buffer.from(c)),
      );
      sock.on("error", (e) => {
        this.rejectWelcome(e);
        this.emit("error", e);
      });
      sock.on("close", () => {
        this.close();
        this.emit("close");
      });
    });
  }

  private sendHello(
    cols: number,
    rows: number,
    options?: EndpointConnectOptions,
  ) {
    const hello: Record<string, unknown> = {
      generation: ENDPOINT_GENERATION,
      cell_width_px: this.cellSize.width,
      cell_height_px: this.cellSize.height,
      surface_size: { cols, rows },
      pixel_mouse: false,
      direct_graphics: false,
      endpoint_keybindings: false,
      mouse_capture: false,
      surface_active: true,
      surface_delta: this.surfaceCodecsEnabled,
      surface_reuse: this.surfaceCodecsEnabled,
      // Ignored by servers without the input_geometry capability.
      input_claims_geometry: true,
      snapshot_codecs: ["shell.snapshot.v1"],
      surface_codecs: ["shell.surface.v1"],
      input_codecs: ["shell.input.semantic.v1"],
      blob_codecs: ["shell.blob.v1"],
    };
    // Ignored by servers without the scoped_tab_geometry capability.
    if (options?.tabScopedGeometry) hello.tab_scoped_geometry = true;
    if (options?.initialPaneId) hello.initial_pane_id = options.initialPaneId;
    if (options?.initialPaneSize) {
      hello.initial_pane_size = {
        cols: options.initialPaneSize.cols,
        rows: options.initialPaneSize.rows,
      };
    }
    this.sendControl(HELLO_KIND, JSON.stringify(hello));
  }

  private sendControl(kind: string, data: string) {
    const w = new BinWriter();
    w.variant(CM.EndpointControl);
    w.string(kind);
    w.string(data);
    this.write(w.toBuffer());
  }

  private assertNegotiatedCodecs() {
    if (this.closed) throw new Error("endpoint client closed");
    if (!this.welcome)
      throw new Error("Herdr endpoint codecs have not been negotiated");
  }

  resize(cols: number, rows: number) {
    this.assertNegotiatedCodecs();
    const w = new BinWriter();
    w.variant(CM.ClientShellResize);
    w.varint(0); // cell_width_px
    w.varint(0); // cell_height_px
    w.varint(cols);
    w.varint(rows);
    w.bool(false); // pixel_mouse
    this.write(w.toBuffer());
  }

  /** Report the browser's terminal theme; resent after every (re)welcome. */
  setHostTheme(theme: EndpointHostTheme | null) {
    this.hostTheme = theme;
    if (this.welcome && !this.closed) this.sendHostTheme();
  }

  /** Report focus of the viewer; apps re-read colors on focus regained. */
  sendFocus(focused: boolean) {
    if (!this.welcome || this.closed) return;
    const w = new BinWriter();
    w.variant(CM.ClientShellFocus);
    w.bool(focused);
    this.write(w.toBuffer());
  }

  private sendHostTheme() {
    const theme = this.hostTheme;
    if (!theme) return;
    const rgb = (w: BinWriter, color: HostRgb) => {
      w.u8(color.r);
      w.u8(color.g);
      w.u8(color.b);
    };
    const update = (fill: (w: BinWriter) => void) => {
      const w = new BinWriter();
      w.variant(CM.ClientShellHostTheme);
      fill(w);
      this.write(w.toBuffer());
    };
    for (const [kind, color] of [
      [HOST_COLOR_FOREGROUND, theme.foreground],
      [HOST_COLOR_BACKGROUND, theme.background],
    ] as const) {
      update((w) => {
        w.variant(HOST_THEME_DEFAULT_COLOR);
        w.variant(kind);
        rgb(w, color);
      });
    }
    if (theme.palette.length > 0) {
      update((w) => {
        w.variant(HOST_THEME_PALETTE);
        w.varint(theme.palette.length);
        for (const [index, color] of theme.palette) {
          w.u8(index);
          rgb(w, color);
        }
      });
    }
    // Appearance last: apps told of a scheme change re-query OSC 11 and must
    // already see the new background.
    update((w) => {
      w.variant(HOST_THEME_APPEARANCE);
      w.variant(theme.appearance === "light" ? 1 : 0);
    });
  }

  /** Probe the server; any inbound message (pong or otherwise) is liveness. */
  ping() {
    if (this.welcome?.capabilities.includes("health_check"))
      this.sendControl(HEALTH_PING_KIND, "{}");
  }

  /** Whether Herdr can keep pane input from claiming its size owner. */
  get supportsInputGeometry(): boolean {
    return (
      !this.closed &&
      this.welcome?.capabilities.includes(INPUT_GEOMETRY_CAPABILITY) === true
    );
  }

  /** Whether Herdr turns a wheel over a full-screen app into cursor keys. */
  get supportsAlternateScroll(): boolean {
    return (
      !this.closed &&
      this.welcome?.capabilities.includes(ALTERNATE_SCROLL_CAPABILITY) === true
    );
  }

  /** Whether Herdr scopes this shell's geometry to its tab and solves initial surface size. */
  get supportsScopedTabGeometry(): boolean {
    return (
      !this.closed &&
      this.welcome?.capabilities.includes(SCOPED_TAB_GEOMETRY_CAPABILITY) ===
        true
    );
  }

  /**
   * Choose whether the following pane input may make this shell Herdr's
   * foreground client and its tab's size owner. Sent only on change, and
   * ordered before the input on the same socket. Returns false when Herdr
   * lacks the capability (the input then claims them as before).
   */
  setInputClaimsGeometry(claims: boolean): boolean {
    if (!this.supportsInputGeometry) return false;
    if (this.inputClaimsGeometry === claims) return true;
    this.inputClaimsGeometry = claims;
    this.sendControl(
      INPUT_GEOMETRY_KIND,
      JSON.stringify({ claims_geometry: claims }),
    );
    return true;
  }

  /**
   * Deliver classified semantic input to one pane. `claimsGeometry: false`
   * keeps it from moving Herdr's size owner to this shell where supported.
   */
  sendPaneInput(
    paneId: string,
    events: PaneInputEvent[],
    claimsGeometry = true,
  ) {
    if (events.length === 0) return;
    this.assertNegotiatedCodecs();
    this.setInputClaimsGeometry(claimsGeometry);
    this.write(encodePaneInput(paneId, events));
  }

  /** Invoke an advertised endpoint method (e.g. pane.focus, pane.scroll). */
  callEndpoint(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("endpoint client closed"));
    }
    if (!this.bootId) {
      return Promise.reject(new Error("endpoint snapshot has not arrived yet"));
    }
    try {
      this.assertMethod(method);
    } catch (error) {
      return Promise.reject(error);
    }
    const requestId = `gui_${++this.requestSeq}`;
    const w = new BinWriter();
    w.variant(CM.ClientShellEndpointRequest);
    w.string(this.bootId);
    w.string(JSON.stringify({ id: requestId, method, params }));
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              this.pendingRequests.delete(requestId);
              reject(new Error(`Endpoint ${method} timed out`));
            }, timeoutMs);
      this.pendingRequests.set(requestId, {
        resolve,
        reject,
        chunks: [],
        timer,
      });
      this.write(w.toBuffer());
    });
  }

  close() {
    this.closed = true;
    this.surface = null;
    this.rejectWelcome(new Error("endpoint client closed during handshake"));
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("endpoint client closed"));
    }
    this.pendingRequests.clear();
    this.sock?.destroy();
  }

  private write(msg: Buffer) {
    if (this.sock && !this.closed) this.sock.write(encodeFrame(msg));
  }

  private resolveWelcome() {
    if (!this.welcomed || !this.bootId) return;
    const pending = this.pendingWelcome;
    if (!pending) return;
    this.pendingWelcome = undefined;
    clearTimeout(pending.timer);
    pending.resolve();
  }

  private rejectWelcome(error: Error) {
    const pending = this.pendingWelcome;
    if (!pending) return;
    this.pendingWelcome = undefined;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private onData(chunk: Buffer) {
    // A large frame arrives as many chunks. Hold them apart until the frame is
    // complete so each byte is copied once, not once per later chunk.
    if (this.pendingChunks.length > 0) {
      this.pendingChunks.push(chunk);
      this.pendingBytes += chunk.length;
      if (this.pendingBytes < this.pendingNeeded) return;
      this.buf = Buffer.concat(this.pendingChunks, this.pendingBytes);
      this.pendingChunks = [];
      this.pendingBytes = 0;
      this.pendingNeeded = 0;
    } else {
      this.buf =
        this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    }
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32LE(0);
      if (len > 32 * 1024 * 1024) {
        const error = new Error(`oversized frame: ${len}`);
        this.buf = Buffer.alloc(0);
        this.rejectWelcome(error);
        this.close();
        this.emit("error", error);
        return;
      }
      if (this.buf.length < 4 + len) {
        this.pendingChunks = [this.buf];
        this.pendingBytes = this.buf.length;
        this.pendingNeeded = 4 + len;
        this.buf = Buffer.alloc(0);
        return;
      }
      const payload = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      this.handlePayload(payload);
      if (this.closed) return;
    }
  }

  private handlePayload(payload: Buffer) {
    if (this.closed) return;
    try {
      const r = new BinReader(payload);
      const variant = r.variant();
      if (variant === SM.EndpointControl) {
        this.handleControl(r.string(), r.string());
      } else if (variant === SM.Clipboard) {
        // Tagged 0.9.0: one base64 String, with no producing pane identity.
        const data = r.string();
        if (r.remaining === 0 && isTerminalClipboardPayload(data)) {
          this.emit("clipboard", { data });
        }
      } else if (
        variant === SM.PaneSurface ||
        variant === SM.PaneSurfacePatch
      ) {
        this.assertNegotiatedCodecs();
        const reader = new SurfaceReader(payload);
        reader.variant();
        this.acceptSurface(
          variant === SM.PaneSurface
            ? readFullSurface(reader)
            : readSurfacePatch(reader, this.surface),
        );
      } else if (variant === SM.ClientShellSnapshot) {
        // The server delivers snapshots as EndpointControl JSON; this variant
        // exists in the frozen enum but is not currently sent.
      } else if (variant === SM.ClientShellError) {
        this.emit("shell_error", r.string());
      } else if (variant === SM.ClientShellEndpointResponseChunk) {
        r.string(); // boot_id
        const requestId = r.string();
        const finalChunk = r.bool();
        const data = r.bytes();
        const pending = this.pendingRequests.get(requestId);
        if (pending) {
          pending.chunks.push(data);
          if (finalChunk) {
            clearTimeout(pending.timer);
            this.pendingRequests.delete(requestId);
            try {
              const parsed = JSON.parse(
                Buffer.concat(pending.chunks).toString("utf8"),
              );
              if (parsed.error) {
                pending.reject(
                  new Error(parsed.error.message ?? "endpoint request failed"),
                );
              } else {
                pending.resolve(parsed.result);
              }
            } catch (e) {
              pending.reject(e instanceof Error ? e : new Error(String(e)));
            }
          }
        }
      } else if (variant === SM.Welcome) {
        // Legacy same-install welcome: means the server predates endpoint
        // generation 1 and could not parse our hello as EndpointControl.
        const error = new Error(
          "Herdr server does not speak endpoint generation 1 (needs >= 0.9.0)",
        );
        this.rejectWelcome(error);
        this.close();
        this.emit("error", error);
      }
      // Other optional server messages are ignored.
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      this.rejectWelcome(error);
      this.close();
      this.emit("error", error);
    }
  }

  private handleControl(kind: string, data: string) {
    if (kind === WELCOME_KIND) {
      let parsed: any;
      try {
        parsed = JSON.parse(data);
      } catch {
        const error = new Error("malformed endpoint welcome");
        this.rejectWelcome(error);
        this.close();
        this.emit("error", error);
        return;
      }
      if (parsed.error) {
        const error = new Error(
          `Herdr rejected endpoint hello (${parsed.error.code}): ${parsed.error.message}`,
        );
        this.rejectWelcome(error);
        this.close();
        this.emit("error", error);
        return;
      }
      if (
        parsed.generation !== ENDPOINT_GENERATION ||
        parsed.snapshot_codec !== "shell.snapshot.v1" ||
        parsed.surface_codec !== "shell.surface.v1" ||
        parsed.input_codec !== "shell.input.semantic.v1" ||
        parsed.blob_codec !== "shell.blob.v1"
      ) {
        throw new Error("Unsupported Herdr endpoint generation or codecs");
      }
      for (const field of ["methods", "capabilities"]) {
        if (
          parsed[field] !== undefined &&
          (!Array.isArray(parsed[field]) ||
            parsed[field].some((v: unknown) => typeof v !== "string"))
        )
          throw new Error(`Malformed Herdr endpoint ${field}`);
      }
      const welcome: EndpointWelcome = {
        generation: parsed.generation,
        serverVersion: parsed.server_version,
        methods: parsed.methods ?? [],
        capabilities: parsed.capabilities ?? [],
      };
      this.welcome = welcome;
      // Before any focus/input promotes this client to foreground: an empty
      // theme there resets every pane's reported colors.
      this.sendHostTheme();
      this.welcomed = true;
      this.emit("welcome", welcome);
      this.resolveWelcome();
      return;
    }
    if (kind === SNAPSHOT_KIND) {
      try {
        const raw = JSON.parse(data);
        const snapshot: EndpointSnapshot = {
          bootId: typeof raw.boot_id === "string" ? raw.boot_id : "",
          revision: raw.revision ?? 0,
          raw,
        };
        if (this.bootId && snapshot.bootId && this.bootId !== snapshot.bootId) {
          this.close();
          throw new Error("Herdr endpoint boot changed; reconnect required");
        }
        this.bootId = snapshot.bootId;
        this.emit("snapshot", snapshot);
        this.resolveWelcome();
      } catch (e) {
        this.emit("error", e instanceof Error ? e : new Error(String(e)));
      }
      return;
    }
    if (kind === HEALTH_PING_KIND) {
      if (this.welcome?.capabilities.includes("health_check"))
        this.sendControl(HEALTH_PONG_KIND, data);
      return;
    }
    if (kind === SURFACE_DELTA_KIND || kind === SURFACE_REUSE_KIND) {
      const capability =
        kind === SURFACE_DELTA_KIND ? "surface_delta" : "surface_reuse";
      if (
        !this.surfaceCodecsEnabled ||
        !this.welcome?.capabilities.includes(capability)
      )
        throw new Error(`Herdr sent unnegotiated ${capability}`);
      this.acceptSurface(
        kind === SURFACE_DELTA_KIND
          ? readSurfaceDelta(data, this.surface)
          : readSurfaceReuse(data, this.surface),
      );
      return;
    }
    // Unknown named controls are optional and ignored per the contract.
  }

  private acceptSurface(surface: SurfaceBaseline) {
    if (
      surface.bootId !== this.bootId ||
      (this.surface &&
        (surface.surfaceRevision <= this.surface.surfaceRevision ||
          surface.projectionRevision < this.surface.projectionRevision))
    )
      throw new Error(
        "Invalid endpoint surface identity or revision; reconnect required",
      );
    this.surface = surface;
    this.emit("surface", surface);
  }
}
