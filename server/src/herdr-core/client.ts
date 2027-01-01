import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as net from "node:net";
import { StringDecoder } from "node:string_decoder";
import { validateSshDestination } from "../bridge/ssh-command";
import type {
  HcAttachResult,
  HcCoreInfo,
  HcDisplayFacts,
  HcEvent,
  HcFactsPayload,
  HcHelloResult,
  HcSizeControl,
  HcStatusResult,
  HcSubscribeResult,
  HcTerminal,
  HerdrCoreTarget,
} from "./types";
import {
  decodeResizePayload,
  decodeSizeControlPayload,
  encodeCreditPayload,
  encodeFocusPayload,
  encodeFrame,
  encodeResizePayload,
  FRAME_AUTOMATIC_INPUT,
  FRAME_CLOSE,
  FRAME_CREDIT,
  FRAME_DATA,
  FRAME_FACTS,
  FRAME_FOCUS,
  FRAME_RESIZE,
  FRAME_SIZE_CONTROL,
  FrameDecoder,
  validateHcSessionName,
} from "./wire";

const DEFAULT_CALL_TIMEOUT_MS = 10_000;
const HELLO_TIMEOUT_MS = 8_000;
const MAX_HELLO_LINE_BYTES = 1024 * 1024;
const EVENT_CREDIT_THRESHOLD = 32 * 1024;

export function encodeFactsPayload(facts: HcFactsPayload): Uint8Array {
  // `herdr-core` deserializes `FRAME_FACTS` with `#[serde(flatten)] display: Display`,
  // so `fg`, `bg`, `cursor`, and `cell` must sit at the top level alongside `size`.
  const wire: Record<string, unknown> = {};
  const display = facts.display;
  if (display) {
    if (display.fg !== undefined) wire.fg = display.fg;
    if (display.bg !== undefined) wire.bg = display.bg;
    if (display.cursor !== undefined) wire.cursor = display.cursor;
    if (display.cell !== undefined) wire.cell = display.cell;
  }
  if (facts.size) wire.size = facts.size;
  return Buffer.from(JSON.stringify(wire), "utf8");
}

export class HcRpcError extends Error {
  readonly code: number;
  readonly kind?: string;
  readonly data?: unknown;

  constructor(message: string, code = -32000, kind?: string, data?: unknown) {
    super(message);
    this.name = "HcRpcError";
    this.code = code;
    this.kind = kind;
    this.data = data;
  }
}

export interface HcTerminalStreamHandlers {
  onData?: (bytes: Uint8Array) => void;
  onSizeControl?: (size: HcSizeControl) => void;
  onResize?: (size: { cols: number; rows: number }) => void;
  onClose?: (reason: string) => void;
}

export interface HcTerminalStream {
  readonly channel: number;
  readonly terminal: HcTerminal;
  readonly sizeControl: boolean;
  readonly automaticInput: boolean;
  readonly resizeNotifications: boolean;
  readonly closed: boolean;
  sendData(bytes: Uint8Array | string): void;
  sendAutomaticInput(bytes: Uint8Array | string): void;
  sendResize(cols: number, rows: number): void;
  sendFocus(focused: boolean): void;
  sendFacts(facts: HcFactsPayload): void;
  sendCredit(bytes: number): void;
  close(): void;
}

export interface HcEventSubscription {
  readonly channel: number;
  readonly seq: number;
  readonly terminals: HcTerminal[];
  close(): void;
}

export interface HcAttachOptions {
  cols: number;
  rows: number;
  observe?: boolean;
  resumed?: boolean;
  history?: number;
  display?: HcDisplayFacts;
  sizeControl?: boolean;
  resizeNotifications?: boolean;
  caller?: string;
  handlers?: HcTerminalStreamHandlers;
}

interface PendingRpc {
  method: string;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ChannelEntry {
  kind: "terminal" | "events";
  closed: boolean;
  onFrame: (kind: number, payload: Uint8Array) => void;
  onDisconnect: (reason: string) => void;
}

interface ByteTransport {
  write(chunk: Uint8Array | string): boolean;
  destroy(): void;
  onData(cb: (chunk: Buffer) => void): void;
  onClose(cb: () => void): void;
  onError(cb: (error: Error) => void): void;
}

function buildSshHcCommand(sshDestination: string, session?: string): string[] {
  const dest = validateSshDestination(sshDestination);
  const cleanSession = session ? validateHcSessionName(session) : "";
  const remoteArgs = cleanSession
    ? `hc connect --session ${cleanSession}`
    : "hc connect";
  return [
    "ssh",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "--",
    dest,
    remoteArgs,
  ];
}

function openTransport(target: HerdrCoreTarget): Promise<ByteTransport> {
  if (target.kind === "socket") {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: target.socketPath });
      let settled = false;
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(err);
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        socket.off("error", onError);
        resolve({
          write: (chunk) => socket.write(chunk),
          destroy: () => {
            try {
              socket.destroy();
            } catch {
              // Ignore teardown errors.
            }
          },
          onData: (cb) => {
            socket.on("data", cb);
          },
          onClose: (cb) => {
            socket.on("close", cb);
          },
          onError: (cb) => {
            socket.on("error", cb);
          },
        });
      });
    });
  }

  const command =
    target.kind === "ssh"
      ? buildSshHcCommand(target.sshDestination, target.session)
      : target.command;
  const [executable, ...args] = command;
  if (!executable) {
    return Promise.reject(new Error("empty herdr-core transport command"));
  }

  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(executable, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env:
          target.kind === "stdio" && target.env
            ? { ...process.env, ...target.env }
            : process.env,
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    let stderrText = "";
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrText.length < 4096) {
        stderrText += chunk.toString("utf8");
      }
    });

    let settled = false;
    const onSpawnError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const onEarlyExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      if (settled) return;
      settled = true;
      const detail = stderrText.trim();
      reject(
        new Error(
          detail ||
            `herdr-core transport exited (${code ?? signal ?? "unknown"})`,
        ),
      );
    };

    child.once("error", onSpawnError);
    child.once("exit", onEarlyExit);
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.off("error", onSpawnError);
      child.off("exit", onEarlyExit);

      const errorListeners: Array<(error: Error) => void> = [];
      const closeListeners: Array<() => void> = [];
      let closed = false;
      const emitClose = () => {
        if (closed) return;
        closed = true;
        for (const listener of closeListeners) listener();
      };
      child.on("error", (err) => {
        for (const listener of errorListeners) listener(err);
        emitClose();
      });
      child.on("close", (code, signal) => {
        if (code && code !== 0) {
          const detail = stderrText.trim();
          const err = new Error(
            detail || `herdr-core transport exited with code ${code}`,
          );
          for (const listener of errorListeners) listener(err);
        } else if (signal && !closed) {
          const err = new Error(
            `herdr-core transport killed by signal ${signal}`,
          );
          for (const listener of errorListeners) listener(err);
        }
        emitClose();
      });
      child.stdin.on("error", () => {
        // Closed pipe errors are surfaced via close.
      });

      resolve({
        write: (chunk) => {
          if (closed || child.stdin.destroyed) return false;
          return child.stdin.write(chunk);
        },
        destroy: () => {
          closed = true;
          try {
            child.stdin.destroy();
          } catch {
            // Ignore.
          }
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore.
          }
        },
        onData: (cb) => {
          child.stdout.on("data", cb);
        },
        onClose: (cb) => {
          closeListeners.push(cb);
        },
        onError: (cb) => {
          errorListeners.push(cb);
        },
      });
    });
  });
}

function parseCloseReason(payload: Uint8Array): string {
  if (payload.byteLength === 0) return "stream_closed";
  const text = Buffer.from(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  )
    .toString("utf8")
    .trim();
  if (!text) return "stream_closed";
  try {
    const parsed = JSON.parse(text) as
      | string
      | { reason?: unknown; message?: unknown };
    if (typeof parsed === "string") return parsed;
    if (typeof parsed?.reason === "string") return parsed.reason;
    if (typeof parsed?.message === "string") return parsed.message;
  } catch {
    // Plain text reason.
  }
  return text;
}

/**
 * Persistent framed multiplexed JSON-RPC 2.0 client for `herdr-core`.
 *
 * A single connection carries all concurrent RPC calls on channel 0, plus any
 * number of `terminal.attach` and `events.subscribe` streams on dedicated
 * channels with native credit flow control and in-band `SIZE_CONTROL`.
 */
export class HerdrCoreClient extends EventEmitter {
  private transport: ByteTransport | null = null;
  private connectPromise: Promise<HcHelloResult> | null = null;
  private helloResult: HcHelloResult | null = null;
  private nextRpcId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly channels = new Map<number, ChannelEntry>();
  private readonly frameDecoder = new FrameDecoder();
  private disposed = false;

  constructor(private readonly target: HerdrCoreTarget) {
    super();
  }

  get connected(): boolean {
    return this.transport !== null && this.helloResult !== null;
  }

  get helloInfo(): HcHelloResult | null {
    return this.helloResult;
  }

  /** Whether the connected core lists `feature` in its hello. */
  supports(feature: string): boolean {
    return this.helloResult?.features?.includes(feature) === true;
  }

  async connect(timeoutMs = HELLO_TIMEOUT_MS): Promise<HcHelloResult> {
    if (this.disposed) {
      throw new Error("herdr-core client is disposed");
    }
    if (this.transport && this.helloResult) {
      return this.helloResult;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this.establish(timeoutMs).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async establish(timeoutMs: number): Promise<HcHelloResult> {
    const transport = await openTransport(this.target);
    if (this.disposed) {
      transport.destroy();
      throw new Error("herdr-core client is disposed");
    }

    return await new Promise<HcHelloResult>((resolve, reject) => {
      const helloId = this.nextRpcId++;
      let handshakeDone = false;
      let handshakeBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

      const failHandshake = (err: Error) => {
        if (handshakeDone) return;
        handshakeDone = true;
        clearTimeout(timer);
        transport.destroy();
        reject(err);
      };

      const timer = setTimeout(() => {
        failHandshake(new Error("timed out waiting for herdr-core hello"));
      }, timeoutMs);

      const handlePostHandshakeBytes = (chunk: Uint8Array) => {
        if (chunk.byteLength === 0) return;
        let frames;
        try {
          frames = this.frameDecoder.push(chunk);
        } catch (error) {
          this.handleTransportDrop(
            error instanceof Error ? error : new Error(String(error)),
          );
          return;
        }
        for (const frame of frames) {
          this.dispatchFrame(frame.channel, frame.kind, frame.payload);
        }
      };

      transport.onError((err) => {
        if (!handshakeDone) {
          failHandshake(err);
        } else {
          this.handleTransportDrop(err);
        }
      });

      transport.onClose(() => {
        if (!handshakeDone) {
          failHandshake(
            new Error("herdr-core closed connection during hello handshake"),
          );
        } else {
          this.handleTransportDrop(new Error("herdr-core connection closed"));
        }
      });

      transport.onData((chunk) => {
        if (handshakeDone) {
          handlePostHandshakeBytes(chunk);
          return;
        }
        handshakeBuf =
          handshakeBuf.byteLength === 0
            ? chunk
            : Buffer.concat([handshakeBuf, chunk]);
        const newlineIndex = handshakeBuf.indexOf(0x0a);
        if (newlineIndex === -1) {
          if (handshakeBuf.byteLength > MAX_HELLO_LINE_BYTES) {
            failHandshake(new Error("herdr-core hello line is too large"));
          }
          return;
        }
        const line = handshakeBuf
          .subarray(0, newlineIndex)
          .toString("utf8")
          .trim();
        const remainder = handshakeBuf.subarray(newlineIndex + 1);
        handshakeBuf = Buffer.alloc(0);

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          failHandshake(new Error("invalid JSON in herdr-core hello response"));
          return;
        }
        if (parsed.error && typeof parsed.error === "object") {
          const errObj = parsed.error as {
            message?: unknown;
            code?: unknown;
            data?: { kind?: unknown };
          };
          failHandshake(
            new HcRpcError(
              typeof errObj.message === "string"
                ? errObj.message
                : "herdr-core hello failed",
              typeof errObj.code === "number" ? errObj.code : -32000,
              typeof errObj.data?.kind === "string"
                ? errObj.data.kind
                : undefined,
              errObj.data,
            ),
          );
          return;
        }
        const result = parsed.result as HcHelloResult | undefined;
        if (!result || result.framed !== true) {
          failHandshake(
            new Error("herdr-core refused framed mode during hello"),
          );
          return;
        }

        handshakeDone = true;
        clearTimeout(timer);
        this.frameDecoder.reset();
        this.transport = transport;
        this.helloResult = result;
        this.emit("connected", result);
        resolve(result);

        if (remainder.byteLength > 0) {
          handlePostHandshakeBytes(remainder);
        }
      });

      const helloRequest = `${JSON.stringify({
        jsonrpc: "2.0",
        id: helloId,
        method: "hello",
        params: { framed: true },
      })}\n`;
      transport.write(helloRequest);
    });
  }

  private handleTransportDrop(error: Error): void {
    if (!this.transport) return;
    const oldTransport = this.transport;
    this.transport = null;
    this.helloResult = null;
    this.frameDecoder.reset();
    oldTransport.destroy();

    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
    for (const [channel, entry] of this.channels) {
      if (!entry.closed) {
        entry.closed = true;
        entry.onDisconnect(error.message);
      }
      this.channels.delete(channel);
    }
    if (!this.disposed) {
      this.emit("disconnected", error);
    }
  }

  private dispatchFrame(
    channel: number,
    kind: number,
    payload: Uint8Array,
  ): void {
    if (channel === 0) {
      if (kind !== FRAME_DATA || payload.byteLength === 0) return;
      this.handleControlMessage(payload);
      return;
    }
    const entry = this.channels.get(channel);
    if (!entry) {
      this.bufferEarlyFrame(channel, kind, payload);
      return;
    }
    entry.onFrame(kind, payload);
  }

  private handleControlMessage(payload: Uint8Array): void {
    const text = Buffer.from(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength,
    ).toString("utf8");
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.emit("error", new Error("invalid JSON on herdr-core channel 0"));
        continue;
      }
      if (typeof msg.id === "number") {
        const pending = this.pending.get(msg.id);
        if (!pending) continue;
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error && typeof msg.error === "object") {
          const errObj = msg.error as {
            message?: unknown;
            code?: unknown;
            data?: { kind?: unknown };
          };
          pending.reject(
            new HcRpcError(
              typeof errObj.message === "string"
                ? errObj.message
                : `herdr-core ${pending.method} failed`,
              typeof errObj.code === "number" ? errObj.code : -32000,
              typeof errObj.data?.kind === "string"
                ? errObj.data.kind
                : undefined,
              errObj.data,
            ),
          );
        } else {
          pending.resolve(msg.result);
        }
      } else if (typeof msg.method === "string") {
        this.emit("notification", msg);
      }
    }
  }

  private writeFrame(
    channel: number,
    kind: number,
    payload?: Uint8Array,
  ): void {
    if (!this.transport) {
      throw new Error("herdr-core client is not connected");
    }
    this.transport.write(encodeFrame(channel, kind, payload));
  }

  async call<T = any>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<T> {
    await this.connect();
    const id = this.nextRpcId++;
    const payload = Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }),
      "utf8",
    );

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`herdr-core timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.writeFrame(0, FRAME_DATA, payload);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async serverStatus(timeoutMs = 5_000): Promise<HcStatusResult> {
    return await this.call<HcStatusResult>("server.status", {}, timeoutMs);
  }

  /**
   * Open a framed event subscription (`events.subscribe`) with automatic
   * credit replenishment. Passing `{}` receives both terminal and document
   * events in global sequence order.
   */
  async subscribeEvents(
    params: {
      terminal?: string;
      children_of?: string;
      labels?: Record<string, string>;
      docs?: string[];
    } = {},
    handlers: {
      onEvent?: (event: HcEvent) => void;
      onMissed?: (snapshot: { seq: number; terminals: HcTerminal[] }) => void;
      onHeartbeat?: (seq: number) => void;
      onClose?: (reason: string) => void;
    } = {},
  ): Promise<HcEventSubscription> {
    await this.connect();
    const result = await this.call<HcSubscribeResult>(
      "events.subscribe",
      params,
      10_000,
    );
    const channel = result.channel;
    if (typeof channel !== "number" || channel <= 0) {
      throw new Error("events.subscribe did not return a framed channel");
    }

    const decoder = new StringDecoder("utf8");
    let lineBuf = "";
    let uncreditedBytes = 0;

    const entry: ChannelEntry = {
      kind: "events",
      closed: false,
      onFrame: (kind, payload) => {
        if (kind === FRAME_CLOSE) {
          entry.closed = true;
          this.channels.delete(channel);
          handlers.onClose?.(parseCloseReason(payload));
          return;
        }
        if (kind !== FRAME_DATA) return;
        uncreditedBytes += payload.byteLength;
        if (uncreditedBytes >= EVENT_CREDIT_THRESHOLD) {
          const credit = uncreditedBytes;
          uncreditedBytes = 0;
          try {
            this.writeFrame(channel, FRAME_CREDIT, encodeCreditPayload(credit));
          } catch {
            // Connection dropped; disconnect handler will clean up.
          }
        }
        lineBuf += decoder.write(
          Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength),
        );
        let nl = lineBuf.indexOf("\n");
        while (nl !== -1) {
          const line = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          if (line) {
            try {
              const parsed = JSON.parse(line) as {
                method?: string;
                params?: Record<string, unknown>;
              };
              if (parsed.method === "event" && parsed.params) {
                handlers.onEvent?.(parsed.params as unknown as HcEvent);
              } else if (parsed.method === "missed" && parsed.params) {
                handlers.onMissed?.(
                  parsed.params as unknown as {
                    seq: number;
                    terminals: HcTerminal[];
                  },
                );
              } else if (parsed.method === "heartbeat" && parsed.params) {
                const seq = parsed.params.seq;
                if (typeof seq === "number") handlers.onHeartbeat?.(seq);
              }
            } catch {
              // Ignore malformed event line.
            }
          }
          nl = lineBuf.indexOf("\n");
        }
      },
      onDisconnect: (reason) => {
        handlers.onClose?.(reason);
      },
    };

    this.channels.set(channel, entry);
    this.flushEarlyChannelFrames(channel, entry);

    return {
      channel,
      seq: result.seq,
      terminals: result.terminals ?? [],
      close: () => {
        if (entry.closed) return;
        entry.closed = true;
        this.channels.delete(channel);
        try {
          this.writeFrame(channel, FRAME_CLOSE);
        } catch {
          // Ignore if already disconnected.
        }
      },
    };
  }

  /**
   * Attach to a live `herdr-core` terminal on a dedicated framed stream
   * channel with native `SIZE_CONTROL` and `CREDIT` flow control.
   */
  async attachTerminal(
    terminal: string,
    options: HcAttachOptions,
  ): Promise<HcTerminalStream> {
    await this.connect();

    const params: Record<string, unknown> = {
      terminal,
      cols: Math.max(1, Math.min(0xffff, Math.floor(options.cols))),
      rows: Math.max(1, Math.min(0xffff, Math.floor(options.rows))),
      size_control: options.sizeControl ?? true,
      resize_notifications: options.resizeNotifications ?? true,
    };
    if (options.observe !== undefined) params.observe = options.observe;
    if (options.resumed !== undefined) params.resumed = options.resumed;
    if (options.history !== undefined) params.history = options.history;
    if (options.display !== undefined) params.display = options.display;
    if (options.caller !== undefined) params.caller = options.caller;

    // `herdr-core` may queue SIZE_CONTROL + initial paint DATA frames right
    // after writing the attach reply on channel 0 in the same read chunk;
    // `dispatchFrame` buffers unknown channels in `earlyChannelFrames` and we
    // flush them synchronously as soon as `channel` is registered below.
    const result = await this.call<HcAttachResult>(
      "terminal.attach",
      params,
      10_000,
    );
    const channel = result.channel;
    const handlers = options.handlers ?? {};

    const entry: ChannelEntry = {
      kind: "terminal",
      closed: false,
      onFrame: (kind, payload) => {
        if (kind === FRAME_DATA) {
          handlers.onData?.(payload);
        } else if (kind === FRAME_SIZE_CONTROL) {
          const decoded = decodeSizeControlPayload(payload);
          if (decoded) handlers.onSizeControl?.(decoded);
        } else if (kind === FRAME_RESIZE) {
          const decoded = decodeResizePayload(payload);
          if (decoded) handlers.onResize?.(decoded);
        } else if (kind === FRAME_CLOSE) {
          entry.closed = true;
          this.channels.delete(channel);
          handlers.onClose?.(parseCloseReason(payload));
        }
      },
      onDisconnect: (reason) => {
        handlers.onClose?.(reason);
      },
    };

    this.channels.set(channel, entry);
    this.flushEarlyChannelFrames(channel, entry);

    const stream: HcTerminalStream = {
      channel,
      terminal: result.terminal,
      sizeControl: result.size_control,
      automaticInput: result.automatic_input,
      resizeNotifications: result.resize_notifications,
      get closed() {
        return entry.closed;
      },
      sendData: (bytes) => {
        if (entry.closed) return;
        const data =
          typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
        if (data.byteLength === 0) return;
        this.writeFrame(channel, FRAME_DATA, data);
      },
      sendAutomaticInput: (bytes) => {
        if (entry.closed) return;
        const data =
          typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
        if (data.byteLength === 0) return;
        this.writeFrame(
          channel,
          result.automatic_input ? FRAME_AUTOMATIC_INPUT : FRAME_DATA,
          data,
        );
      },
      sendResize: (cols, rows) => {
        if (entry.closed) return;
        this.writeFrame(channel, FRAME_RESIZE, encodeResizePayload(cols, rows));
      },
      sendFocus: (focused) => {
        if (entry.closed) return;
        this.writeFrame(channel, FRAME_FOCUS, encodeFocusPayload(focused));
      },
      sendFacts: (facts) => {
        if (entry.closed) return;
        this.writeFrame(channel, FRAME_FACTS, encodeFactsPayload(facts));
      },
      sendCredit: (bytes) => {
        if (entry.closed || bytes <= 0) return;
        this.writeFrame(channel, FRAME_CREDIT, encodeCreditPayload(bytes));
      },
      close: () => {
        if (entry.closed) return;
        entry.closed = true;
        this.channels.delete(channel);
        try {
          this.writeFrame(channel, FRAME_CLOSE);
        } catch {
          // Ignore if transport already dropped.
        }
      },
    };

    return stream;
  }

  private readonly earlyChannelFrames = new Map<
    number,
    Array<{ kind: number; payload: Uint8Array }>
  >();

  private bufferEarlyFrame(
    channel: number,
    kind: number,
    payload: Uint8Array,
  ): void {
    let queue = this.earlyChannelFrames.get(channel);
    if (!queue) {
      queue = [];
      this.earlyChannelFrames.set(channel, queue);
      // Drop orphaned frames if nothing registers the channel within 5s.
      setTimeout(() => {
        this.earlyChannelFrames.delete(channel);
      }, 5_000).unref?.();
    }
    if (queue.length < 256) {
      queue.push({ kind, payload });
    }
  }

  private flushEarlyChannelFrames(channel: number, entry: ChannelEntry): void {
    const queued = this.earlyChannelFrames.get(channel);
    if (!queued) return;
    this.earlyChannelFrames.delete(channel);
    for (const frame of queued) {
      if (entry.closed) break;
      entry.onFrame(frame.kind, frame.payload);
    }
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    const err = new Error("herdr-core client closed");
    if (this.transport) {
      const old = this.transport;
      this.transport = null;
      this.helloResult = null;
      old.destroy();
    }
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
    for (const [channel, entry] of this.channels) {
      if (!entry.closed) {
        entry.closed = true;
        entry.onDisconnect(err.message);
      }
      this.channels.delete(channel);
    }
    this.earlyChannelFrames.clear();
  }
}

/**
 * One-shot connectivity & version probe for profile testing and setup checks.
 */
export async function probeHerdrCore(
  target: HerdrCoreTarget,
  timeoutMs = 8_000,
): Promise<{
  ok: true;
  version: string;
  protocol: number;
  core: HcCoreInfo;
}> {
  const client = new HerdrCoreClient(target);
  try {
    const hello = await client.connect(timeoutMs);
    const status = await client.serverStatus(timeoutMs);
    return {
      ok: true,
      version: status.version || hello.version,
      protocol: typeof hello.protocol === "number" ? hello.protocol : 1,
      core: status.core ?? hello.core,
    };
  } finally {
    client.close();
  }
}
