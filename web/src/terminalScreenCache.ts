import type { ConnectionClient } from "./api";
import { idlePrefetchAllowed } from "./idlePrefetch";
import type { TerminalCheckpoint } from "./terminalBinaryCodec";
import {
  registerTerminalConnectionDisposer,
  terminalMountKey,
} from "./terminalConnection";
import type { TerminalEngine } from "./terminalEngine";
import {
  parseHistoryRows,
  type WebScrollOverscanLayer,
} from "./terminalScrollOverscan";
import type { Pane } from "./types";

type Bitmap = NonNullable<ReturnType<WebScrollOverscanLayer["paintScreen"]>>;
type Screen = Bitmap & {
  style: string;
  expires: number;
  checkpoint?: TerminalCheckpoint | null;
  fromLive?: boolean;
};
const MAX_PIXELS = 12 * 1024 * 1024;
const MAX_SCREENS = 8;

function styleKey(term: TerminalEngine) {
  const { theme, fontSize, fontPreset, lineHeight, ligatures } = term.options;
  return JSON.stringify([
    theme,
    fontSize,
    fontPreset,
    lineHeight,
    ligatures,
    globalThis.devicePixelRatio,
  ]);
}

function painter(term: TerminalEngine) {
  const grid = term.deviceGrid();
  if (!grid || !term.drawing) return null;
  const { theme, fontSize } = term.options;
  return {
    style: styleKey(term),
    view: { ...grid, fontSize, theme, fontFamily: term.cssFontFamily },
    cols: term.cols,
    rows: term.rows,
  };
}

/** Page memory only. A read-only bitmap is independent of the exact stream
 * checkpoint. Only a complete live stream may supply the latter. */
export class TerminalScreenCache {
  private screens = new Map<string, Screen>();
  private pending = new Map<string, Promise<void>>();
  private pixels = 0;
  private active = new Map<TerminalEngine, WebScrollOverscanLayer>();
  private disposed = false;

  constructor(private client: ConnectionClient) {
    registerTerminalConnectionDisposer(client, () => {
      this.disposed = true;
      if (current?.cache === this) current = undefined;
      this.screens.clear();
      this.pending.clear();
      this.active.clear();
      this.pixels = 0;
    });
  }

  key(paneId: string, terminalId: string) {
    return terminalMountKey(this.client, paneId, terminalId);
  }

  forget(key: string) {
    const screen = this.screens.get(key);
    if (screen) this.pixels -= screen.canvas.width * screen.canvas.height;
    this.screens.delete(key);
    this.pending.delete(key);
  }

  get(key: string): Screen | undefined {
    const screen = this.screens.get(key);
    if (!screen) return;
    if (performance.now() >= screen.expires) {
      this.forget(key);
      return;
    }
    this.screens.delete(key);
    this.screens.set(key, screen);
    return screen;
  }

  keep(key: string, screen: Screen) {
    if (this.disposed || !this.client.isCurrent()) return;
    this.forget(key);
    this.screens.set(key, screen);
    this.pixels += screen.canvas.width * screen.canvas.height;
    while (this.pixels > MAX_PIXELS || this.screens.size > MAX_SCREENS)
      this.forget(this.screens.keys().next().value!);
  }

  /**
   * Store a passively refreshed row preview for an inactive pane. Never
   * overwrites a live canvas capture or binary decoder checkpoint.
   */
  keepPreviewRows(
    paneId: string,
    terminalId: string,
    rows: readonly import("./terminalScrollOverscan").CachedRow[],
    ttlMs = 30_000,
  ) {
    if (this.disposed || !this.client.isCurrent() || !rows.length) return;
    const key = this.key(paneId, terminalId);
    const existing = this.get(key);
    if (existing && (existing.checkpoint || existing.fromLive)) return;
    if (this.pending.has(key)) return;
    const source = this.active.keys().next().value;
    if (!source) return;
    const render = painter(source);
    const layer = this.active.get(source);
    if (!render || !layer) return;
    const bitmap = layer.paintScreen(rows.slice(-render.rows), render.view);
    if (bitmap) {
      this.keep(key, {
        ...bitmap,
        style: render.style,
        expires: performance.now() + ttlMs,
        fromLive: false,
      });
    }
  }

  /**
   * One passive viewport read at a time, with no attach or ownership change.
   * herdr-core's history read scrolls a full-screen program, which every
   * viewer would watch: read its preview text instead, which never does.
   */
  prefetch(pane: Pane) {
    const key = this.key(pane.pane_id, pane.terminal_id);
    if (
      this.disposed ||
      this.pending.size ||
      this.get(key) ||
      !this.client.isCurrent() ||
      !idlePrefetchAllowed() ||
      pane.scroll?.offset_from_bottom
    )
      return;
    const source = this.active.keys().next().value;
    if (!source) return;
    const render = painter(source);
    if (!render) return;
    const lines = Math.min(200, pane.scroll?.viewport_rows || source.rows);
    const method = this.client.supports?.("terminal_stream_continuous")
      ? "terminal.preview_text"
      : "terminal.history";
    const request = this.client
      .call(method, { pane_id: pane.pane_id, lines }, { timeoutMs: 1500 })
      .then((result) => {
        if (
          this.pending.get(key) !== request ||
          !this.client.isCurrent() ||
          typeof result?.text !== "string" ||
          !result.text.trim() ||
          result.text.length > 256 * 1024
        )
          return;
        // The hovered pane may have mounted while its request was in flight.
        const layer =
          this.active.get(source) ?? this.active.values().next().value;
        if (!layer) return;
        const rows = parseHistoryRows(
          result.text,
          render.cols,
          render.view.theme,
        );
        const bitmap = layer.paintScreen(rows.slice(-render.rows), render.view);
        const existing = this.get(key);
        if (bitmap && !(existing && (existing.checkpoint || existing.fromLive)))
          this.keep(key, {
            ...bitmap,
            style: render.style,
            expires: performance.now() + 5000,
            fromLive: false,
          });
      })
      .catch(() => {})
      .finally(() => {
        if (this.pending.get(key) === request) this.pending.delete(key);
      });
    this.pending.set(key, request);
    return request;
  }

  mount(term: TerminalEngine, layer: WebScrollOverscanLayer) {
    this.active.set(term, layer);
    let key: string | null = null;
    let preview: HTMLElement | null = null;
    let presented = false;
    const hide = () => {
      preview?.remove();
      preview = null;
    };
    void term.ready.catch(hide);
    const rendered = term.onSyncRender(() => {
      if (preview && presented && term.drawing) hide();
    });
    const display = (target: string) => {
      if (key !== target || presented || !this.client.isCurrent()) return;
      const screen = this.get(target);
      if (!screen || screen.style !== styleKey(term)) return;
      if (!preview) {
        preview = term.element.ownerDocument.createElement("div");
        preview.className = "terminal-engine-cached-screen";
        preview.setAttribute("aria-hidden", "true");
        preview.append(screen.canvas);
        term.element.append(preview);
      }
      return screen.checkpoint;
    };
    return {
      show: (paneId: string, terminalId: string) => {
        const target = this.key(paneId, terminalId);
        if (key !== target) {
          hide();
          presented = false;
          key = target;
          void this.pending.get(target)?.then(() => display(target));
        }
        return display(target);
      },
      presented: () => {
        presented = true;
      },
      clear: () => {
        if (key) this.forget(key);
        key = null;
        hide();
      },
      dispose: (checkpoint: TerminalCheckpoint | null) => {
        rendered.dispose();
        this.active.delete(term);
        const target = key;
        key = null;
        hide();
        if (!target || !presented || this.disposed || !this.client.isCurrent())
          return;
        try {
          const render = painter(term);
          const state = render && term.currentRenderState();
          if (!state || !render) return;
          const old = this.get(target);
          const bitmap = layer.paintScreen(
            state,
            render.view,
            old?.style === render.style ? old : undefined,
          );
          if (bitmap)
            this.keep(target, {
              ...bitmap,
              style: render.style,
              checkpoint,
              fromLive: true,
              expires: performance.now() + 60_000,
            });
        } catch {
          // A lost canvas or renderer must never interrupt terminal detach.
          this.forget(target);
        }
      },
    };
  }
}

let current:
  | { client: ConnectionClient; cache: TerminalScreenCache }
  | undefined;
export function terminalScreenCache(
  client: ConnectionClient,
): TerminalScreenCache {
  if (
    !current ||
    current.client.generation !== client.generation ||
    current.client.connectionId !== client.connectionId ||
    current.client.serverRuntimeGeneration !== client.serverRuntimeGeneration
  ) {
    current = { client, cache: new TerminalScreenCache(client) };
  }
  return current.cache;
}
