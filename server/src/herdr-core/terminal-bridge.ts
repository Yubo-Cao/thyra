import type { ServerWebSocket } from "bun";
import type {
  EndpointWelcome,
  TerminalHistoryData,
} from "../../../shared/protocol/generated";
import { parseTerminalKeys } from "../../../shared/terminalKey";
import type { SafeSend } from "../bridge/client-registry";
import { encodeBinaryFrame } from "../bridge/terminal-binary";
import { optionalNumber, optionalString } from "../utils/rpc-params";
import type { Logger } from "../utils/logger";
import type { HerdrCoreClient, HcTerminalStream } from "./client";
import { normalizeHcKey } from "./rpc-adapter";
import {
  encodeTerminalKeys,
  KeyboardModeTracker,
  legacySingleKeyToTerminalKey,
} from "./terminal-key-encoder";
import type { HcDisplayFacts, HcReadResult } from "./types";

const MAX_TERMINAL_COLS = 1000;
const MAX_TERMINAL_ROWS = 500;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const STREAM_CREDIT_CHUNK = 16 * 1024;
const MAX_HISTORY_LINES = 1000;
const MAX_PREVIEW_LINES = 200;

export type HostRgb = { r: number; g: number; b: number };
export interface ParsedHostTheme {
  appearance: "dark" | "light";
  foreground: HostRgb;
  background: HostRgb;
  palette: Array<[number, HostRgb]>;
}

const HEX_RGB_PATTERN = /^#([0-9a-fA-F]{6})$/;

function parseHexRgb(value: unknown): HostRgb | null {
  if (typeof value !== "string") return null;
  const match = HEX_RGB_PATTERN.exec(value.trim());
  if (!match) return null;
  const hex = match[1]!;
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
}

export function parseHostTheme(
  params: Record<string, unknown>,
): ParsedHostTheme | null {
  const appearance = params.appearance;
  if (appearance !== "dark" && appearance !== "light") return null;
  const foreground = parseHexRgb(params.foreground);
  const background = parseHexRgb(params.background);
  if (!foreground || !background) return null;
  const palette: Array<[number, HostRgb]> = [];
  if (Array.isArray(params.palette)) {
    const limit = Math.min(params.palette.length, 256);
    for (let i = 0; i < limit; i++) {
      const rgb = parseHexRgb(params.palette[i]);
      if (rgb) palette.push([i, rgb]);
    }
  }
  return { appearance, foreground, background, palette };
}

function rgbToHex({ r, g, b }: HostRgb): string {
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

function toHcDisplayFacts(theme: ParsedHostTheme): HcDisplayFacts {
  const palette: Record<number, string> = {};
  for (const [idx, rgb] of theme.palette) {
    palette[idx] = rgbToHex(rgb);
  }
  return {
    appearance: theme.appearance,
    fg: rgbToHex(theme.foreground),
    bg: rgbToHex(theme.background),
    ...(theme.palette.length > 0 ? { palette } : {}),
  };
}

function clampDim(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

/**
 * Extract any complete OSC 52 clipboard payloads (`ESC ] 52 ; <sel> ; <b64> BEL/ST`)
 * from a VT byte chunk so browsers receive `terminal_clipboard` pushes.
 */
function extractOsc52ClipboardPayloads(bytes: Uint8Array): string[] {
  const text = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).toString("latin1");
  if (!text.includes("\x1b]52;")) return [];
  const results: string[] = [];
  const regex = /\x1b\]52;[^;]*;([A-Za-z0-9+/=]+)(?:\x07|\x1b\\)/g;
  for (const match of text.matchAll(regex)) {
    if (match[1] && match[1] !== "?") {
      results.push(match[1]);
    }
  }
  return results;
}

/** Detect mouse-tracking DECSET/DECRST toggles in the raw VT stream. */
function updateMouseReportingState(
  current: boolean,
  bytes: Uint8Array,
): boolean {
  const text = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).toString("latin1");
  if (!text.includes("\x1b[?")) return current;
  let state = current;
  const regex = /\x1b\[\?([0-9;]+)([hl])/g;
  for (const match of text.matchAll(regex)) {
    const codes = match[1]!.split(";");
    if (codes.some((c) => c === "1000" || c === "1002" || c === "1003")) {
      state = match[2] === "h";
    }
  }
  return state;
}

/** Detect alternate-screen buffer enter/leave (`?1049h/l`, `?1047h/l`, `?47h/l`). */
function updateAlternateScreenState(
  current: boolean,
  bytes: Uint8Array,
): boolean {
  const text = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).toString("latin1");
  if (!text.includes("\x1b[?")) return current;
  let state = current;
  const regex = /\x1b\[\?([0-9;]+)([hl])/g;
  for (const match of text.matchAll(regex)) {
    const codes = match[1]!.split(";");
    if (codes.some((c) => c === "1049" || c === "1047" || c === "47")) {
      state = match[2] === "h";
    }
  }
  return state;
}

export type PaneTerminal = {
  paneId?: string;
  terminalId?: string;
  workspaceId?: string;
};

interface ViewerAttachment {
  ws: ServerWebSocket<unknown>;
  terminalId: string;
  paneId: string | null;
  stream: HcTerminalStream;
  cols: number;
  rows: number;
  leads: boolean;
  canSize: boolean;
  binary: boolean;
  paused: boolean;
  mouseReporting: boolean;
  alternateScreen: boolean;
  keyboardMode: KeyboardModeTracker;
  frameSeq: number;
  hasSentFirstPaint: boolean;
  uncreditedBytes: number;
  releaseMic?: () => void;
}

/**
 * Direct `herdr-core` terminal streaming bridge.
 *
 * Streams raw VT bytes straight from `hc`'s framed `terminal.attach` channel
 * to Web (`restty` / `libghostty-vt`) and Apple (`ThyraKit`) clients using
 * Thyra's `ByteFrame` / `BinaryFrame` wire envelopes, driven natively by `hc`'s
 * in-band `SIZE_CONTROL` and `CREDIT` flow control.
 */
/**
 * Methods a herdr-core terminal endpoint serves: the terminal stream methods
 * handled here, plus the pane/tab/workspace controls the rpc-adapter
 * implements. `pane.scroll` and `pane.link.resolve` are deliberately absent:
 * the adapter only stubs them.
 */
const HERDR_CORE_ENDPOINT_METHODS = [
  "terminal.attach",
  "terminal.detach",
  "terminal.input",
  "terminal.key",
  "terminal.resize",
  "terminal.focus",
  "terminal.host_theme",
  "terminal.history",
  "terminal.preview_text",
  "pane.focus",
  "tab.create",
  "workspace.create",
] as const;

export function createHerdrCoreTerminalBridge(args: {
  connectionId: string;
  connectionGeneration: number;
  client: HerdrCoreClient;
  resolveTerminalId: (paneOrTerminalId: string) => Promise<string>;
  lookupPaneId?: (terminalId: string) => Promise<string | null>;
  logger: Logger;
  safeSend: SafeSend;
  clientLabel: (ws: ServerWebSocket<unknown>) => string;
  markRpcError: (
    ws: ServerWebSocket<unknown>,
    id: string | null | undefined,
    detail?: string,
  ) => void;
  onPaneInput?: (paneId: string) => void;
  onPaneAlternateScreen?: (paneId: string, active: boolean) => void;
  onForgetPane?: (paneId: string) => void;
  onWorkspaceGone?: (workspaceId: string) => void;
}) {
  // Each WebSocket may attach multiple terminals simultaneously (e.g. splits).
  const bySocket = new Map<
    ServerWebSocket<unknown>,
    Map<string, ViewerAttachment>
  >();
  const lastTerminalBySocket = new Map<ServerWebSocket<unknown>, string>();
  const allAttachments = new Set<ViewerAttachment>();
  let disposed = false;

  const endpointWelcome = (extra: string[] = []): EndpointWelcome => ({
    generation: 1,
    serverVersion: args.client.helloInfo?.version ?? "herdr-core",
    methods: [...HERDR_CORE_ENDPOINT_METHODS],
    capabilities: ["herdr-core", ...extra],
  });

  const sendJson = (
    ws: ServerWebSocket<unknown>,
    payload: Record<string, unknown>,
    context: string,
  ) => {
    return args.safeSend(
      ws,
      JSON.stringify({
        connection_id: args.connectionId,
        connection_generation: args.connectionGeneration,
        ...payload,
      }),
      context,
    );
  };

  const reply = (
    ws: ServerWebSocket<unknown>,
    id: string,
    result: unknown,
    context: string,
  ) => {
    sendJson(ws, { id, result }, context);
  };

  const replyError = (
    ws: ServerWebSocket<unknown>,
    id: string,
    _context: string,
    error: unknown,
  ) => {
    const message = error instanceof Error ? error.message : String(error);
    args.markRpcError(ws, id, message);
    sendJson(ws, { id, error: { message } }, _context);
  };

  const getAttachment = (
    ws: ServerWebSocket<unknown>,
    terminalId?: string,
  ): ViewerAttachment | undefined => {
    const map = bySocket.get(ws);
    if (!map) return undefined;
    const target = terminalId ?? lastTerminalBySocket.get(ws);
    return target ? map.get(target) : undefined;
  };

  const detachEntry = (
    entry: ViewerAttachment,
    notifyClosedReason?: string,
  ) => {
    const map = bySocket.get(entry.ws);
    if (map?.get(entry.terminalId) === entry) {
      map.delete(entry.terminalId);
      if (map.size === 0) bySocket.delete(entry.ws);
    }
    if (lastTerminalBySocket.get(entry.ws) === entry.terminalId) {
      const remaining = map ? [...map.keys()].at(-1) : undefined;
      if (remaining) lastTerminalBySocket.set(entry.ws, remaining);
      else lastTerminalBySocket.delete(entry.ws);
    }
    allAttachments.delete(entry);
    entry.releaseMic?.();
    entry.releaseMic = undefined;
    entry.stream.close();
    if (notifyClosedReason) {
      sendJson(
        entry.ws,
        {
          terminal_closed: {
            terminal_id: entry.terminalId,
            ...(entry.paneId ? { pane_id: entry.paneId } : {}),
            reason: notifyClosedReason,
          },
        },
        "terminal-closed",
      );
    }
  };

  const emitFrame = (
    entry: ViewerAttachment,
    bytes: Uint8Array,
    full: boolean,
  ) => {
    if (disposed || entry.paused) return;

    const prevAlt = entry.alternateScreen;
    entry.mouseReporting = updateMouseReportingState(
      entry.mouseReporting,
      bytes,
    );
    entry.alternateScreen = updateAlternateScreenState(
      entry.alternateScreen,
      bytes,
    );
    if (entry.paneId && entry.alternateScreen !== prevAlt) {
      args.onPaneAlternateScreen?.(entry.paneId, entry.alternateScreen);
    }

    for (const clip of extractOsc52ClipboardPayloads(bytes)) {
      sendJson(
        entry.ws,
        { terminal_clipboard: { terminal_id: entry.terminalId, data: clip } },
        "terminal-clipboard",
      );
    }

    const baseSeq = !full && entry.frameSeq > 0 ? entry.frameSeq : undefined;
    const frameSeq = ++entry.frameSeq;
    const follow = !entry.leads;

    if (entry.binary && args.safeSend.binary) {
      const wire = encodeBinaryFrame({
        connection_id: args.connectionId,
        terminal_id: entry.terminalId,
        width: entry.cols,
        height: entry.rows,
        full,
        follow,
        mouse_reporting: entry.mouseReporting,
        frame_seq: frameSeq,
        ...(baseSeq !== undefined ? { base_seq: baseSeq } : {}),
        compression: 0,
        dict_reset: full,
        payload: bytes,
      });
      if (wire) {
        args.safeSend.binary(entry.ws, wire, "terminal-binary-frame");
        return;
      }
    }

    sendJson(
      entry.ws,
      {
        terminal: {
          terminal_id: entry.terminalId,
          width: entry.cols,
          height: entry.rows,
          full,
          follow,
          mouse_reporting: entry.mouseReporting,
          frame_seq: frameSeq,
          ...(baseSeq !== undefined ? { base_seq: baseSeq } : {}),
          bytes: Buffer.from(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength,
          ).toString("base64"),
        },
      },
      "terminal-frame",
    );
  };

  async function handleAttach(
    ws: ServerWebSocket<unknown>,
    id: string,
    params: Record<string, unknown>,
    requestIsCurrent: () => boolean,
    canSizeTerminal: boolean,
    retainMic?: () => () => void,
  ) {
    const requestedId = optionalString(params, "terminal_id");
    if (!requestedId) {
      throw new Error("terminal_id is required");
    }
    const terminalId = await args.resolveTerminalId(requestedId);
    const paneId =
      optionalString(params, "pane_id") ??
      (await args.lookupPaneId?.(terminalId).catch(() => null)) ??
      null;

    const cols = clampDim(
      optionalNumber(params, "cols"),
      DEFAULT_COLS,
      MAX_TERMINAL_COLS,
    );
    const rows = clampDim(
      optionalNumber(params, "rows"),
      DEFAULT_ROWS,
      MAX_TERMINAL_ROWS,
    );

    const observe = !canSizeTerminal || params.follow === true;
    const resumed = params.preserve_size === true || params.display === "join";
    const parsedTheme =
      params.host_theme && typeof params.host_theme === "object"
        ? parseHostTheme(params.host_theme as Record<string, unknown>)
        : null;
    if (params.host_theme !== undefined && !parsedTheme) {
      throw new Error("invalid host_theme");
    }
    const display = parsedTheme ? toHcDisplayFacts(parsedTheme) : undefined;

    const binaryRequested = params.binary === true;

    // Close any prior attachment of the same socket to the same terminal.
    const existing = bySocket.get(ws)?.get(terminalId);
    if (existing) detachEntry(existing);

    const entry: ViewerAttachment = {
      ws,
      terminalId,
      paneId,
      // Assigned immediately after attach resolves.
      stream: null as unknown as HcTerminalStream,
      cols,
      rows,
      leads: !observe,
      canSize: canSizeTerminal,
      binary: binaryRequested,
      paused: false,
      mouseReporting: false,
      alternateScreen: false,
      keyboardMode: new KeyboardModeTracker(),
      frameSeq: 0,
      hasSentFirstPaint: false,
      uncreditedBytes: 0,
    };

    const stream = await args.client.attachTerminal(terminalId, {
      cols,
      rows,
      observe,
      resumed,
      sizeControl: true,
      resizeNotifications: true,
      ...(display ? { display } : {}),
      handlers: {
        onSizeControl: (size) => {
          entry.cols = size.cols || entry.cols;
          entry.rows = size.rows || entry.rows;
          entry.leads = size.leads;
        },
        onResize: (size) => {
          entry.cols = size.cols || entry.cols;
          entry.rows = size.rows || entry.rows;
        },
        onData: (bytes) => {
          if (bytes.byteLength === 0) return;
          entry.keyboardMode.feed(bytes);
          // `herdr-core` begins every initial paint and 4 MiB stall repaint
          // with CAN (`0x18`) + reset (`\x1bc` / `\x1b[!p`).
          const isRepaint =
            !entry.hasSentFirstPaint ||
            (bytes[0] === 0x18 && bytes.byteLength > 2 && bytes[1] === 0x1b);
          entry.hasSentFirstPaint = true;
          emitFrame(entry, bytes, isRepaint);

          entry.uncreditedBytes += bytes.byteLength;
          if (entry.uncreditedBytes >= STREAM_CREDIT_CHUNK) {
            const credit = entry.uncreditedBytes;
            entry.uncreditedBytes = 0;
            entry.stream.sendCredit(credit);
          }
        },
        onClose: (reason) => {
          if (!allAttachments.has(entry)) return;
          const mappedReason =
            reason.includes("exited") ||
            reason.includes("killed") ||
            reason.includes("removed")
              ? "terminal_gone"
              : reason;
          detachEntry(entry, mappedReason);
        },
      },
    });

    if (disposed || !requestIsCurrent()) {
      stream.close();
      return;
    }

    entry.stream = stream;
    entry.cols = stream.terminal.cols || cols;
    entry.rows = stream.terminal.rows || rows;
    if (retainMic) {
      entry.releaseMic = retainMic();
    }

    let socketMap = bySocket.get(ws);
    if (!socketMap) {
      socketMap = new Map();
      bySocket.set(ws, socketMap);
    }
    socketMap.set(terminalId, entry);
    lastTerminalBySocket.set(ws, terminalId);
    allAttachments.add(entry);

    if (params.display === "take" && canSizeTerminal) {
      stream.sendFocus(true);
      stream.sendResize(cols, rows);
    }

    reply(
      ws,
      id,
      {
        ok: true,
        endpoint: endpointWelcome(stream.sizeControl ? ["size_control"] : []),
        controls_display: entry.leads,
      },
      "terminal-attach",
    );
  }

  async function handleTerminalRpc(
    ws: ServerWebSocket<unknown>,
    id: string,
    method: string,
    params: Record<string, unknown>,
    requestIsCurrent: () => boolean,
    _filterDisplay?: (result: unknown) => unknown,
    canSizeTerminal: boolean | (() => boolean) = true,
    retainMic?: () => () => void,
  ): Promise<void> {
    const canSize =
      typeof canSizeTerminal === "function"
        ? canSizeTerminal()
        : canSizeTerminal;
    try {
      switch (method) {
        case "terminal.attach":
          await handleAttach(
            ws,
            id,
            params,
            requestIsCurrent,
            canSize,
            retainMic,
          );
          return;

        case "terminal.detach": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (entry) detachEntry(entry);
          reply(ws, id, { ok: true }, "terminal-detach");
          return;
        }

        case "terminal.input": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (!entry) throw new Error("terminal is not attached");
          const b64 = optionalString(params, "data");
          if (!b64) throw new Error("non-empty base64 data required");
          const decoded = Buffer.from(b64, "base64");
          if (decoded.byteLength === 0) {
            throw new Error("invalid base64 input");
          }
          entry.stream.sendData(decoded);
          if (entry.paneId) args.onPaneInput?.(entry.paneId);
          reply(ws, id, { ok: true }, "terminal-input");
          return;
        }

        case "terminal.key": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (params.keys !== undefined) {
            if (!entry) throw new Error("terminal is not attached");
            const keys = parseTerminalKeys(params.keys);
            if (!keys) throw new Error("invalid keys");
            const encoded = encodeTerminalKeys(
              keys,
              entry.keyboardMode.snapshot(),
            );
            if (encoded.byteLength > 0) {
              entry.stream.sendData(encoded);
            }
            if (entry.paneId) args.onPaneInput?.(entry.paneId);
            reply(ws, id, { ok: true }, "terminal-key");
            return;
          }
          const terminalId = entry?.terminalId ?? target;
          if (!terminalId) throw new Error("terminal is not attached");
          const key = optionalString(params, "key");
          if (!key) throw new Error("key is required");
          if (entry) {
            const parsed = legacySingleKeyToTerminalKey(params);
            if (parsed) {
              const encoded = encodeTerminalKeys(
                [parsed],
                entry.keyboardMode.snapshot(),
              );
              if (encoded.byteLength > 0) {
                entry.stream.sendData(encoded);
              }
              if (entry.paneId) args.onPaneInput?.(entry.paneId);
              reply(ws, id, { ok: true }, "terminal-key");
              return;
            }
          }
          const mods: string[] = [];
          if (params.ctrl === true) mods.push("ctrl");
          if (params.alt === true) mods.push("alt");
          if (params.shift === true) mods.push("shift");
          if (params.super === true || params.meta === true) mods.push("super");
          const spec =
            mods.length > 0
              ? `${mods.join("+")}+${normalizeHcKey(key)}`
              : normalizeHcKey(key);
          await args.client.call("terminal.keys", {
            terminal: terminalId,
            keys: [spec],
          });
          if (entry?.paneId) args.onPaneInput?.(entry.paneId);
          reply(ws, id, { ok: true }, "terminal-key");
          return;
        }

        case "terminal.resize": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (!entry) throw new Error("terminal is not attached");
          const cols = clampDim(
            optionalNumber(params, "cols"),
            entry.cols,
            MAX_TERMINAL_COLS,
          );
          const rows = clampDim(
            optionalNumber(params, "rows"),
            entry.rows,
            MAX_TERMINAL_ROWS,
          );
          if (entry.canSize && params.passive !== true) {
            entry.stream.sendResize(cols, rows);
          } else {
            entry.stream.sendFacts({ size: { cols, rows } });
          }
          reply(ws, id, { ok: true, cols, rows }, "terminal-resize");
          return;
        }

        case "terminal.focus": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (!entry) throw new Error("terminal is not attached");
          const focused = params.focused !== false;
          entry.stream.sendFocus(focused);
          reply(ws, id, { ok: true }, "terminal-focus");
          return;
        }

        case "terminal.display": {
          const action = optionalString(params, "action");
          const paneId = optionalString(params, "pane_id");
          const map = bySocket.get(ws);
          const entry =
            (paneId &&
              map &&
              [...map.values()].find((e) => e.paneId === paneId)) ||
            getAttachment(ws);
          if (entry) {
            if (action === "take" && entry.canSize) {
              entry.stream.sendFocus(true);
              entry.stream.sendResize(entry.cols, entry.rows);
            } else if (action === "release" || action === "join") {
              entry.stream.sendFocus(false);
            }
          }
          reply(ws, id, { display_owners: [] }, "terminal-display");
          return;
        }

        case "terminal.host_theme": {
          const theme = parseHostTheme(params);
          if (!theme) throw new Error("invalid host_theme");
          const facts = toHcDisplayFacts(theme);
          const target = optionalString(params, "terminal_id");
          if (target) {
            const entry = getAttachment(ws, target);
            entry?.stream.sendFacts({ display: facts });
          } else {
            const map = bySocket.get(ws);
            if (map) {
              for (const entry of map.values()) {
                entry.stream.sendFacts({ display: facts });
              }
            }
          }
          reply(ws, id, { ok: true }, "terminal-host-theme");
          return;
        }

        case "terminal.stream": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (!entry) {
            reply(ws, id, { ok: false }, "terminal-stream");
            return;
          }
          if (typeof params.paused === "boolean") {
            entry.paused = params.paused;
          }
          if (typeof params.binary === "boolean") {
            entry.binary = params.binary;
          }
          if (params.resync === true) {
            // Re-attach cleanly to trigger a fresh `first_paint` from `herdr-core`.
            const read = (await args.client.call("terminal.read", {
              terminal: entry.terminalId,
              lines: 0,
            })) as HcReadResult;
            const repaint = `\x1bc${read?.text ?? ""}`;
            emitFrame(entry, Buffer.from(repaint, "utf8"), true);
          }
          reply(ws, id, { ok: true, paused: entry.paused }, "terminal-stream");
          return;
        }

        case "terminal.scroll": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (!entry) throw new Error("terminal is not attached");
          const delta = optionalNumber(params, "delta") ?? 0;
          if (delta !== 0) {
            const encoded = encodeTerminalKeys(
              [
                {
                  key: delta < 0 ? "PageUp" : "PageDown",
                  mods: 0,
                  kind: "press",
                },
              ],
              entry.keyboardMode.snapshot(),
            );
            if (encoded.byteLength > 0) {
              entry.stream.sendData(encoded);
            }
          }
          reply(ws, id, { ok: true }, "terminal-scroll");
          return;
        }

        case "terminal.frame_ack": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (entry && entry.uncreditedBytes > 0) {
            const credit = entry.uncreditedBytes;
            entry.uncreditedBytes = 0;
            entry.stream.sendCredit(credit);
          }
          if (id) reply(ws, id, { ok: true }, "terminal-frame-ack");
          return;
        }

        case "terminal.history": {
          const paneId = optionalString(params, "pane_id");
          if (!paneId) throw new Error("pane_id is required");
          const lines = clampDim(
            optionalNumber(params, "lines"),
            200,
            MAX_HISTORY_LINES,
          );
          const terminalId = await args.resolveTerminalId(paneId);
          const read = (await args.client.call("terminal.read", {
            terminal: terminalId,
            lines,
          })) as HcReadResult;
          const result: TerminalHistoryData = {
            text: read?.text ?? "",
            truncated: read?.complete === false,
          };
          reply(ws, id, result, "terminal-history");
          return;
        }

        case "terminal.preview_text": {
          const paneId = optionalString(params, "pane_id");
          if (!paneId) throw new Error("pane_id is required");
          const lines = clampDim(
            optionalNumber(params, "lines"),
            80,
            MAX_PREVIEW_LINES,
          );
          const terminalId = await args.resolveTerminalId(paneId);
          const read = (await args.client.call("terminal.read", {
            terminal: terminalId,
            lines,
          })) as HcReadResult;
          const result: TerminalHistoryData = {
            text: Bun.stripANSI(read?.text ?? ""),
            truncated: read?.complete === false,
          };
          reply(ws, id, result, "terminal-preview-text");
          return;
        }

        case "terminal.link.resolve": {
          reply(ws, id, { url: null, regions: [] }, "terminal-link-resolve");
          return;
        }

        default:
          throw new Error(`unsupported terminal RPC: ${method}`);
      }
    } catch (error) {
      if (id) replyError(ws, id, `${method}-error`, error);
    }
  }

  function acknowledgeFrame(
    ws: ServerWebSocket<unknown>,
    terminalId: string | null,
    params?: Record<string, unknown>,
  ) {
    const target =
      terminalId ??
      (params ? optionalString(params, "terminal_id") : undefined);
    const entry = getAttachment(ws, target);
    if (entry && entry.uncreditedBytes > 0) {
      const credit = entry.uncreditedBytes;
      entry.uncreditedBytes = 0;
      entry.stream.sendCredit(credit);
    }
  }

  function handleBinaryAck(
    ws: ServerWebSocket<unknown>,
    ack: { terminal_id: string; resync?: boolean },
  ) {
    const entry = getAttachment(ws, ack.terminal_id);
    if (!entry) return;
    if (entry.uncreditedBytes > 0) {
      const credit = entry.uncreditedBytes;
      entry.uncreditedBytes = 0;
      entry.stream.sendCredit(credit);
    }
    if (ack.resync) {
      void args.client
        .call("terminal.read", { terminal: entry.terminalId, lines: 0 })
        .then((read: HcReadResult) => {
          emitFrame(
            entry,
            Buffer.from(`\x1bc${read?.text ?? ""}`, "utf8"),
            true,
          );
        })
        .catch(() => undefined);
    }
  }

  function cleanupWs(ws: ServerWebSocket<unknown>) {
    const map = bySocket.get(ws);
    if (!map) return;
    for (const entry of [...map.values()]) {
      detachEntry(entry);
    }
    bySocket.delete(ws);
    lastTerminalBySocket.delete(ws);
  }

  function notePaneInput(_ws: ServerWebSocket<unknown>, paneId: string) {
    args.onPaneInput?.(paneId);
  }

  function viewedTerminals(ws?: ServerWebSocket<unknown>): string[] {
    if (ws) return [...(bySocket.get(ws)?.keys() ?? [])];
    const out = new Set<string>();
    for (const entry of allAttachments) out.add(entry.terminalId);
    return [...out];
  }

  function statusTerminals(): Array<{ terminal_id: string; viewers: number }> {
    const counts = new Map<string, number>();
    for (const entry of allAttachments) {
      counts.set(entry.terminalId, (counts.get(entry.terminalId) ?? 0) + 1);
    }
    return [...counts.entries()].map(([terminal_id, viewers]) => ({
      terminal_id,
      viewers,
    }));
  }

  function paneRemoved(paneId?: string, reason?: string, workspaceId?: string) {
    void reason;
    void workspaceId;
    if (paneId) args.onForgetPane?.(paneId);
    for (const entry of [...allAttachments]) {
      if (paneId && (entry.paneId === paneId || entry.terminalId === paneId)) {
        detachEntry(entry, "terminal_gone");
      }
    }
  }

  function forgetPane(paneId: string) {
    args.onForgetPane?.(paneId);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const entry of [...allAttachments]) {
      detachEntry(entry);
    }
    bySocket.clear();
    lastTerminalBySocket.clear();
    allAttachments.clear();
  }

  return {
    currentTerminalId: (ws: ServerWebSocket<unknown>): string | null =>
      lastTerminalBySocket.get(ws) ?? null,
    /**
     * Every herdr-core terminal is served by the same adapter, so all advertise
     * the same methods. Entries are complete `EndpointWelcome` values: native
     * clients decode `generation` and `serverVersion` as required fields.
     */
    endpointAvailability: (
      terminalIds: Iterable<string>,
    ): Record<string, EndpointWelcome> =>
      Object.fromEntries(
        Array.from(new Set(terminalIds), (terminalId) => [
          terminalId,
          endpointWelcome(),
        ]),
      ),
    handleTerminalRpc,
    acknowledgeFrame,
    handleBinaryAck,
    cleanupWs,
    notePaneInput,
    viewedTerminals,
    statusTerminals,
    refreshSurfaceCodecs: () => undefined,
    reconcileTerminals: async () => undefined,
    paneRemoved,
    forgetPane,
    dispose,
  };
}

export type HerdrCoreTerminalBridge = ReturnType<
  typeof createHerdrCoreTerminalBridge
>;
