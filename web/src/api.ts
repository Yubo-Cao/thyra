import {
  BridgeError,
  type BridgeErrorCode,
  type BridgeFailure,
  bridgeErrorFrom,
} from "./bridgeError";
import { msg, t } from "./i18n";
import {
  validateRemoteSocketPath,
  validateSshDestination,
} from "./sshProfileValidation";

export type ConnectionStatus = "connecting" | "connected" | "disconnected";

/** What carries the bridge: the WebSocket, or a peer-to-peer data channel. */
export type BridgeTransport = "websocket" | "p2p";

export type ConnectionLifecycleState =
  | "disconnected"
  | "connecting"
  | "ready"
  | "reconnecting"
  | "stopping"
  | "error";

export interface ConnectionSummary {
  id: string;
  label: string;
  source: string;
  is_default: boolean;
  state: ConnectionLifecycleState;
  generation: number;
  error?: { message: string };
  /** Present in profile-aware catalogs; optional during legacy bridge.status transition. */
  type?: "local" | "ssh";
  read_only?: boolean;
  auto_connect?: boolean;
  control_socket_path?: string;
  client_socket_path?: string;
  ssh_destination?: string;
  remote_control_socket_path?: string;
  remote_client_socket_path?: string;
}

const CONNECTION_LIFECYCLE_STATES = new Set<ConnectionLifecycleState>([
  "disconnected",
  "connecting",
  "ready",
  "reconnecting",
  "stopping",
  "error",
]);

/** Parse the public catalog boundary without trusting arbitrary WebSocket JSON. */
export function parseConnectionSummary(
  value: unknown,
): ConnectionSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (
    typeof item.id !== "string" ||
    item.id.length === 0 ||
    typeof item.label !== "string" ||
    typeof item.source !== "string" ||
    typeof item.is_default !== "boolean" ||
    typeof item.state !== "string" ||
    !CONNECTION_LIFECYCLE_STATES.has(item.state as ConnectionLifecycleState) ||
    typeof item.generation !== "number" ||
    !Number.isSafeInteger(item.generation) ||
    item.generation < 0
  ) {
    return null;
  }
  if (item.type !== undefined && item.type !== "local" && item.type !== "ssh") {
    return null;
  }
  if (item.type === "local") {
    if (
      typeof item.read_only !== "boolean" ||
      typeof item.auto_connect !== "boolean" ||
      typeof item.control_socket_path !== "string" ||
      !item.control_socket_path ||
      typeof item.client_socket_path !== "string" ||
      !item.client_socket_path ||
      item.ssh_destination !== undefined ||
      item.remote_control_socket_path !== undefined ||
      item.remote_client_socket_path !== undefined
    ) {
      return null;
    }
  }
  if (item.type === "ssh") {
    if (
      typeof item.read_only !== "boolean" ||
      typeof item.auto_connect !== "boolean" ||
      item.control_socket_path !== undefined ||
      item.client_socket_path !== undefined
    ) {
      return null;
    }
    try {
      const destination = validateSshDestination(item.ssh_destination);
      const controlPath = validateRemoteSocketPath(
        item.remote_control_socket_path,
        msg("Remote control socket"),
      );
      const clientPath = validateRemoteSocketPath(
        item.remote_client_socket_path,
        msg("Remote render socket"),
      );
      if (
        (controlPath && clientPath && controlPath === clientPath) ||
        !destination
      )
        return null;
    } catch {
      return null;
    }
  }
  const error =
    item.error &&
    typeof item.error === "object" &&
    !Array.isArray(item.error) &&
    typeof (item.error as { message?: unknown }).message === "string"
      ? { message: (item.error as { message: string }).message }
      : undefined;
  return {
    id: item.id,
    label: item.label,
    source: item.source,
    is_default: item.is_default,
    state: item.state as ConnectionLifecycleState,
    generation: item.generation,
    ...(error ? { error } : {}),
    ...(item.type === "local" || item.type === "ssh"
      ? { type: item.type }
      : {}),
    ...(typeof item.read_only === "boolean"
      ? { read_only: item.read_only }
      : {}),
    ...(typeof item.auto_connect === "boolean"
      ? { auto_connect: item.auto_connect }
      : {}),
    ...(typeof item.control_socket_path === "string"
      ? { control_socket_path: item.control_socket_path }
      : {}),
    ...(typeof item.client_socket_path === "string"
      ? { client_socket_path: item.client_socket_path }
      : {}),
    ...(typeof item.ssh_destination === "string"
      ? { ssh_destination: item.ssh_destination }
      : {}),
    ...(typeof item.remote_control_socket_path === "string"
      ? { remote_control_socket_path: item.remote_control_socket_path }
      : {}),
    ...(typeof item.remote_client_socket_path === "string"
      ? { remote_client_socket_path: item.remote_client_socket_path }
      : {}),
  };
}

/** Who the bridge authenticated this page as. */
export interface BridgePrincipal {
  /** `guest`: an anonymous visitor who opened a read-only share link. */
  kind: "local" | "user" | "guest";
  role: "admin" | "member" | "guest";
  /** Host-wide capabilities; `host`: instance-admin actions. */
  capabilities?: "host"[];
  user: {
    id: string;
    name: string;
    display_name: string;
    role: "admin" | "member";
    /** Uploaded profile picture (`/avatars/<hash>.webp`). */
    avatar_url?: string | null;
  } | null;
  session_id?: string;
  /** What a guest's share link shows, and until when. */
  share?: {
    connection_id: string;
    workspace_id: string;
    pane_id: string | null;
    label: string | null;
    shared_by: string | null;
    shared_by_avatar?: string | null;
    expires_at: number;
  };
}

export interface BridgeHello {
  hello: true;
  socket?: string;
  bridge_protocol_version: number;
  /** Entry script of the frontend build the bridge serves now. */
  web_entry?: string;
  default_connection_id: string;
  /** Presence participant id the bridge assigned to this page. */
  participant_id?: string;
  principal?: BridgePrincipal;
  /** Public listener: the tailnet origin of the direct path (directPath.ts). */
  direct_origin?: string;
  /** Public listener: the page may move to a data channel (rtcPath.ts). */
  rtc?: boolean;
  /** STUN URLs for that data channel. */
  rtc_ice_servers?: string[];
  capabilities: {
    connection_id?: boolean;
    connection_scoped_http?: boolean;
    connection_runtime_generation?: boolean;
    /** The bridge serves agent sessions (shared/agentSession.ts). */
    agent_sessions?: boolean;
    [key: string]: unknown;
  };
}

export interface HerdrEventMsg {
  connection_id: string;
  connection_generation?: number;
  event: string;
  /** Some Herdr events (e.g. pane.agent_status_changed) omit data.type. */
  data: { type?: string; [k: string]: unknown };
}

export interface TerminalPush {
  connection_id: string;
  connection_generation?: number;
  terminal_id: string;
  width: number;
  height: number;
  full: boolean;
  /** Whether the pane application reports mouse input; set on every frame. */
  mouse_reporting?: boolean;
  /** Another viewer sizes this stream: mirror this frame's size. */
  follow?: boolean;
  /** Opaque identity from this terminal socket's advertised read-only resolver. */
  link_frame?: string;
  graphics?: import("../../shared/terminalGraphics").TerminalGraphics;
  /** Absolute rows of a complete endpoint pane viewport. */
  history?: import("./terminalHistorySelection").TerminalHistoryViewport;
  /** base64-encoded ANSI bytes; absent on row-update frames. */
  bytes?: string;
  /** Row-update frames sent to viewers that attached with `frame_delta`. */
  frame_seq?: number;
  rows?: string[];
  base_seq?: number;
  changed?: [number, string][];
  tail?: string;
}

export interface TerminalClipboardPush {
  connection_id: string;
  connection_generation?: number;
  terminal_id: string;
  /** Standard base64 text emitted by Herdr's Clipboard server message. */
  data: string;
}

export interface TerminalClosedPush {
  connection_id: string;
  connection_generation?: number;
  terminal_id: string;
  /**
   * `terminal_replaced`: Herdr gave the pane a new terminal (live handoff);
   * `terminal_gone`: Herdr no longer has it. Otherwise the stream just ended.
   */
  reason?: string;
  pane_id?: string;
  replacement_terminal_id?: string;
}

export type BridgeControlMsg =
  | { type: "pause_connection"; reason?: string }
  | {
      type: "remote_mic";
      channel: number;
      message?: string;
      code?: number;
      reason?: string;
    };

type Pending = {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  connectionId: string | null;
  clientGeneration: number;
  serverRuntimeGeneration: number | null;
};

export interface CallOptions {
  /** Reply deadline; `null` waits indefinitely. Defaults to 30 seconds. */
  timeoutMs?: number | null;
  /**
   * Rejects the call with an `aborted` BridgeError and drops its reply. The
   * bridge has no cancel RPC, so the request itself still runs.
   */
  signal?: AbortSignal;
}

export interface ConnectionClient {
  readonly connectionId: string;
  readonly generation: number;
  readonly serverRuntimeGeneration: number | null;
  call(
    method: string,
    params?: Record<string, unknown>,
    options?: CallOptions,
  ): Promise<any>;
  isCurrent(): boolean;
  acceptsServerGeneration(value: unknown): boolean;
  /** Whether the bridge's hello named this protocol capability. */
  supports?(capability: BridgeCapability): boolean;
  /**
   * Sends a one-way message: no reply, no timer, nothing to await. False
   * when it was not sent (stale client, closed or congested socket); the
   * caller decides whether that matters.
   */
  notify?(method: string, params?: Record<string, unknown>): boolean;
  /**
   * Changes when the bridge moves to another socket without reconnecting
   * (WebSocket to data channel). The bridge orders pipelined requests per
   * socket only, so they must not straddle a change.
   */
  transportEpoch?(): number;
}

/** Optional protocol features a bridge announces in its hello. */
export type BridgeCapability =
  /** Terminal input may be sent before the previous input's reply. */
  | "terminal_input_pipeline"
  /** `terminal.frame_ack` may be sent without an `id`; it gets no reply. */
  | "terminal_frame_ack_notify";

const LEGACY_DEFAULT_CONNECTION_ID = "legacy-default";
const RPC_TIMEOUT_MS = 30000;
/** How long a replaced socket may stay open for replies it still owes. */
export const RETIRED_SOCKET_MAX_MS = 10 * 60_000;
const CONNECT_TIMEOUT_MS = 8000;
// Keep well under proxy idle timeouts (Cloudflare closes a WebSocket after
// 100 seconds without traffic); any close, including an edge restart,
// reconnects after reconnectDelayMs.
const HEARTBEAT_INTERVAL_MS = 10000;
const HEARTBEAT_TIMEOUT_MS = 6000;
const MAX_WS_BUFFERED_BYTES = 4 * 1024 * 1024;
const MAX_RECONNECT_DELAY_MS = 30000;

/**
 * How long to wait before reconnect attempt `attempt` (0 for the first):
 * the base delay doubled per failed attempt up to a cap, with the upper half
 * jittered so pages do not all return to a restarted server at once.
 */
export function reconnectDelay(
  baseMs: number,
  attempt: number,
  random = Math.random(),
): number {
  const ceiling = Math.min(
    Math.max(baseMs, MAX_RECONNECT_DELAY_MS),
    baseMs * 2 ** Math.min(attempt, 16),
  );
  return Math.round(ceiling * (0.5 + random / 2));
}

export function isBridgeGlobalMethod(method: string): boolean {
  return (
    method.startsWith("bridge.") ||
    method.startsWith("connections.") ||
    method.startsWith("message_board.")
  );
}

export async function logoutBrowserSession(): Promise<void> {
  const response = await fetch("/api/logout", {
    method: "POST",
    credentials: "same-origin",
    headers: { "x-thyra-logout": "1" },
  });
  if (!response.ok) throw new Error(t("Could not log out. Please try again."));
  location.replace("/login");
}

/**
 * Random per page load. Sent on every (re)connect so the bridge keeps
 * assigning this page the same presence participant id.
 */
const CLIENT_SESSION = Array.from(
  crypto.getRandomValues(new Uint8Array(16)),
  (byte) => byte.toString(16).padStart(2, "0"),
).join("");

function wsUrl(): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/ws?client_session=${CLIENT_SESSION}`;
}

function scopedPayload<T extends object>(
  connectionId: unknown,
  connectionGeneration: unknown,
  payload: T,
  requireGeneration: boolean,
): (T & { connection_id: string; connection_generation?: number }) | null {
  if (typeof connectionId !== "string" || connectionId.length === 0) {
    return null;
  }
  const validGeneration =
    typeof connectionGeneration === "number" &&
    Number.isSafeInteger(connectionGeneration) &&
    connectionGeneration >= 0;
  if (requireGeneration && !validGeneration) return null;
  return {
    ...payload,
    connection_id: connectionId,
    ...(validGeneration ? { connection_generation: connectionGeneration } : {}),
  };
}

function isBridgeHello(value: unknown): value is BridgeHello {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  if (
    message.hello !== true ||
    !Number.isSafeInteger(message.bridge_protocol_version) ||
    typeof message.default_connection_id !== "string" ||
    message.default_connection_id.length === 0 ||
    !message.capabilities ||
    typeof message.capabilities !== "object" ||
    Array.isArray(message.capabilities)
  ) {
    return false;
  }
  for (const field of [
    "connection_id",
    "connection_generation",
    "id",
    "result",
    "error",
    "event",
    "control",
    "terminal",
    "terminal_clipboard",
  ]) {
    if (Object.prototype.hasOwnProperty.call(message, field)) return false;
  }
  const capabilities = message.capabilities as Record<string, unknown>;
  for (const capability of [
    "connection_id",
    "connection_scoped_http",
    "connection_runtime_generation",
  ]) {
    const value = capabilities[capability];
    if (value !== undefined && typeof value !== "boolean") return false;
  }
  return true;
}

/**
 * Client for the local Thyra bridge (WebSocket).
 *
 * Downstream RPC: { id, method, params, connection_id }
 * Global RPC:     { id, method, params }
 * Scoped replies and pushes carry a top-level connection_id.
 */
export class Bridge {
  private ws: WebSocket | null = null;
  private seq = 0;
  private pending = new Map<string, Pending>();
  private eventHandlers = new Set<(e: HerdrEventMsg) => void>();
  private terminalHandlers = new Set<(t: TerminalPush) => void>();
  private terminalClipboardHandlers = new Set<
    (clipboard: TerminalClipboardPush) => void
  >();
  private terminalClosedHandlers = new Set<
    (closed: TerminalClosedPush) => void
  >();
  private statusHandlers = new Set<(s: ConnectionStatus) => void>();
  private controlHandlers = new Set<(c: BridgeControlMsg) => void>();
  private helloHandlers = new Set<(hello: BridgeHello) => void>();
  private transportHandlers = new Set<(transport: BridgeTransport) => void>();
  private socketSwapHandlers = new Set<() => void>();
  private _transport: BridgeTransport = "websocket";
  /** Counts socket adoptions (see `ConnectionClient.transportEpoch`). */
  private socketEpoch = 0;
  /** An adopted socket's hello is still due; it re-arms per-socket state. */
  private swapHelloTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Sockets that closed before a hello since the last accepted one. */
  private reconnectAttempts = 0;
  private sessionProbe: Promise<void> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatInFlight = false;
  private lastMessageAt = Number.NEGATIVE_INFINITY;
  private reconnectEnabled = true;
  private _status: ConnectionStatus = "disconnected";
  private _activeConnectionId = LEGACY_DEFAULT_CONNECTION_ID;
  private _clientGeneration = 0;
  private _hello: BridgeHello | null = null;
  private helloAcceptedForSocket = false;
  private readonly runtimeGenerations = new Map<string, number>();

  constructor(
    private readonly connectTimeoutMs = CONNECT_TIMEOUT_MS,
    private readonly reconnectDelayMs = 1500,
    /** Probe the round trip as soon as each connection opens. */
    private readonly probeOnConnect = true,
  ) {}

  get status() {
    return this._status;
  }

  get activeConnectionId() {
    return this._activeConnectionId;
  }

  get clientGeneration() {
    return this._clientGeneration;
  }

  get hello() {
    return this._hello;
  }

  get transport() {
    return this._transport;
  }

  /** Binary streams are scoped to the socket that authorized them. */
  binaryChannel() {
    const ws = this.ws;
    if (
      !ws ||
      !this.helloAcceptedForSocket ||
      this.swapHelloTimer ||
      // RTC can deliver the hello before the return path is responsive.
      // Leave time-sensitive streams on their fallback until a ping returns.
      (this.transport === "p2p" && !this.recentRoundTrips.length) ||
      ws.readyState !== WebSocket.OPEN
    )
      return null;
    return {
      current: () => ws === this.ws && ws.readyState === WebSocket.OPEN,
      bufferedAmount: () => ws.bufferedAmount,
      send: (bytes: Uint8Array<ArrayBuffer>) => ws.send(bytes),
    };
  }

  private setTransport(transport: BridgeTransport) {
    if (this._transport === transport) return;
    this._transport = transport;
    this.transportHandlers.forEach((handler) => handler(transport));
  }

  setConnectionRuntimeGenerations(
    connections: Array<Pick<ConnectionSummary, "id" | "generation">>,
  ): void {
    this.runtimeGenerations.clear();
    for (const connection of connections) {
      this.runtimeGenerations.set(connection.id, connection.generation);
    }
  }

  private pushGenerationMatches(
    connectionId: unknown,
    connectionGeneration: unknown,
  ): boolean {
    if (!this.helloAcceptedForSocket) return false;
    if (this._hello?.capabilities?.connection_runtime_generation !== true) {
      return true;
    }
    return (
      typeof connectionId === "string" &&
      this.runtimeGenerations.get(connectionId) === connectionGeneration
    );
  }

  /**
   * Advance the browser-side routing lease. Scoped requests from the previous
   * lease are rejected so their replies cannot publish into the new session.
   */
  setActiveConnection(connectionId: string): number {
    if (!connectionId)
      throw new BridgeError("protocol", t("invalid connection_id"));
    if (connectionId === this._activeConnectionId)
      return this._clientGeneration;
    this._activeConnectionId = connectionId;
    return this.advanceActiveConnectionGeneration();
  }

  /** Invalidate scoped clients after same-ID runtime replacement/reconnect. */
  advanceActiveConnectionGeneration(): number {
    this._clientGeneration += 1;
    this.rejectPending(
      {
        code: "connection_changed",
        message: msg("connection changed during request"),
      },
      (pending) => pending.connectionId !== null,
    );
    return this._clientGeneration;
  }

  connection(
    connectionId = this._activeConnectionId,
    serverRuntimeGeneration: number | null = null,
  ): ConnectionClient {
    const generation = this._clientGeneration;
    const requiresRuntimeGeneration = () =>
      this._hello?.capabilities?.connection_runtime_generation === true;
    const acceptsServerGeneration = (value: unknown) =>
      !requiresRuntimeGeneration() ||
      (serverRuntimeGeneration !== null && value === serverRuntimeGeneration);
    const isCurrent = () =>
      this.helloAcceptedForSocket &&
      generation === this._clientGeneration &&
      connectionId === this._activeConnectionId &&
      (!requiresRuntimeGeneration() ||
        (serverRuntimeGeneration !== null &&
          this.runtimeGenerations.get(connectionId) ===
            serverRuntimeGeneration));
    return {
      connectionId,
      generation,
      serverRuntimeGeneration,
      supports: (capability) =>
        this.helloAcceptedForSocket &&
        this._hello?.capabilities?.[capability] === true,
      transportEpoch: () => this.socketEpoch,
      notify: (method, params = {}) => {
        const ws = this.ws;
        if (
          !isCurrent() ||
          isBridgeGlobalMethod(method) ||
          !ws ||
          ws.readyState !== WebSocket.OPEN ||
          ws.bufferedAmount > MAX_WS_BUFFERED_BYTES
        )
          return false;
        try {
          ws.send(
            JSON.stringify({
              method,
              params,
              connection_id: connectionId,
              ...(serverRuntimeGeneration === null
                ? {}
                : { connection_generation: serverRuntimeGeneration }),
            }),
          );
          return true;
        } catch {
          return false;
        }
      },
      call: (method, params = {}, options) => {
        const fail = (code: BridgeErrorCode, message: string) =>
          Promise.reject(new BridgeError(code, message));
        if (!this.helloAcceptedForSocket) {
          return fail("hello_unavailable", t("bridge hello is unavailable"));
        }
        if (
          generation !== this._clientGeneration ||
          connectionId !== this._activeConnectionId
        ) {
          return fail(
            "connection_changed",
            t("connection changed during request"),
          );
        }
        if (
          requiresRuntimeGeneration() &&
          (serverRuntimeGeneration === null ||
            this.runtimeGenerations.get(connectionId) !==
              serverRuntimeGeneration)
        ) {
          return fail(
            "runtime_generation_unavailable",
            t("connection runtime generation is unavailable"),
          );
        }
        if (isBridgeGlobalMethod(method)) {
          return fail(
            "protocol",
            t("global RPC cannot use a connection client: {method}", {
              method,
            }),
          );
        }
        return this.sendCall(
          connectionId,
          generation,
          serverRuntimeGeneration,
          method,
          params,
          options,
        );
      },
      isCurrent,
      acceptsServerGeneration,
    };
  }

  private setStatus(s: ConnectionStatus) {
    if (this._status === s) return;
    this._status = s;
    this.statusHandlers.forEach((h) => h(s));
  }

  connect() {
    this.reconnectEnabled = true;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setStatus("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl());
    } catch {
      this.handleDisconnect(null, {
        code: "disconnected",
        message: msg("bridge connection could not be opened"),
      });
      return;
    }
    this.ws = ws;
    this.helloAcceptedForSocket = false;
    this.connectTimer = setTimeout(() => {
      if (this.ws !== ws || this.helloAcceptedForSocket) return;
      this.forceReconnect(
        ws.readyState === WebSocket.CONNECTING
          ? {
              code: "connect_timeout",
              message: msg("bridge connection timed out"),
            }
          : {
              code: "handshake_timeout",
              message: msg("bridge hello timed out"),
            },
      );
    }, this.connectTimeoutMs);

    this.setTransport("websocket");
    this.attachSocket(ws);
  }

  private attachSocket(ws: WebSocket) {
    ws.onopen = () => {
      // A TCP/WebSocket open is not a usable bridge connection. Keep the
      // connecting state and deadline until a valid, unscoped hello arrives.
      if (this.ws !== ws) return;
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = performance.now();
      this.onMessage(ev.data);
    };
    ws.onerror = () => {
      // onclose will handle reconnect.
    };
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.clearSwapHello();
      if (event?.code === 4001) {
        const guest = this._hello?.principal?.kind === "guest";
        this.disconnect({ code: "logged_out", message: msg("logged out") });
        // A guest's view ended (left, revoked or expired): the login page
        // drops its stale cookie. Logging out here could instead end an
        // account session the same browser also holds.
        if (guest) {
          location.replace("/login");
          return;
        }
        // Clear the shared cookie in every tab before navigating. A close frame
        // can arrive before the initiating tab receives its logout response.
        void logoutBrowserSession().catch(() => location.replace("/login"));
        return;
      }
      this.handleDisconnect(ws, {
        code: "disconnected",
        message: msg("bridge disconnected"),
      });
    };
  }

  /**
   * Move the bridge onto `next`, an open socket for the same session that
   * will send its own hello (the data channel of rtcTransport.ts). The page
   * stays connected throughout: no status change, no generation change.
   * Replies to requests sent on the old socket still arrive there; it closes
   * once they have. False when the bridge is not connected.
   */
  adoptSocket(next: WebSocket, transport: BridgeTransport): boolean {
    const old = this.ws;
    if (
      !old ||
      this._status !== "connected" ||
      !this.helloAcceptedForSocket ||
      next.readyState !== WebSocket.OPEN
    ) {
      return false;
    }
    this.ws = next;
    this.socketEpoch += 1;
    this.swapHelloTimer = setTimeout(() => {
      this.swapHelloTimer = null;
      if (this.ws !== next) return;
      this.forceReconnect({
        code: "handshake_timeout",
        message: msg("bridge hello timed out"),
      });
    }, this.connectTimeoutMs);
    this.attachSocket(next);
    this.retireSocket(old);
    this.setTransport(transport);
    return true;
  }

  private clearSwapHello() {
    if (!this.swapHelloTimer) return;
    clearTimeout(this.swapHelloTimer);
    this.swapHelloTimer = null;
  }

  /**
   * Close a replaced socket once the replies it still owes have arrived.
   * Each owed request leaves on its reply or its own timeout. The deadline
   * here is only a backstop for a request without a timeout on a socket that
   * died silently: the RPC timeout used to stand in for it and failed
   * long-running calls (a worktree being created) with "disconnected" on a
   * healthy connection.
   */
  private retireSocket(old: WebSocket) {
    const owed = new Set(this.pending.keys());
    const startedAt = performance.now();
    let timer: ReturnType<typeof setInterval> | null = null;
    const finish = (closeSocket: boolean) => {
      if (timer !== null) clearInterval(timer);
      timer = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      // Whatever is still owed will not arrive now.
      this.rejectPending(
        { code: "disconnected", message: msg("bridge disconnected") },
        (_pending, id) => owed.has(id),
      );
      if (closeSocket) {
        try {
          old.close(1000, "transport moved");
        } catch {
          // Already closed.
        }
      }
    };
    const check = () => {
      for (const id of owed) if (!this.pending.has(id)) owed.delete(id);
      if (
        owed.size === 0 ||
        performance.now() - startedAt > RETIRED_SOCKET_MAX_MS
      )
        finish(true);
    };
    old.onmessage = (ev) => {
      // Only replies: pushes now come over the new socket.
      this.onMessage(ev.data, true);
      check();
    };
    old.onclose = () => finish(false);
    old.onerror = null;
    timer = setInterval(check, 1000);
    check();
  }

  disconnect(
    reason: BridgeFailure = {
      code: "paused",
      message: msg("bridge connection paused"),
    },
  ) {
    this.reconnectEnabled = false;
    this.reconnectAttempts = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    this._hello = null;
    this.helloAcceptedForSocket = false;
    this.clearConnectTimer();
    this.clearSwapHello();
    this.stopHeartbeat();
    this.advanceActiveConnectionGeneration();
    this.rejectPending(reason);
    if (ws) {
      try {
        ws.close(1000, reason.message.slice(0, 120));
      } catch {
        // Ignore close errors; the socket is already considered inactive.
      }
    }
    this.setStatus("disconnected");
  }

  private startHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this.runHeartbeatProbe();
    }, HEARTBEAT_INTERVAL_MS);
    // A first round trip right away, so latency-driven choices (the local
    // editors' Auto mode) need not wait a whole interval after a connect.
    if (this.probeOnConnect) this.runHeartbeatProbe();
  }

  readonly recentRoundTrips: number[] = [];

  private runHeartbeatProbe() {
    if (this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    const probeStartedAt = performance.now();
    this.call("bridge.ping", {}, { timeoutMs: HEARTBEAT_TIMEOUT_MS }).then(
      () => {
        this.heartbeatInFlight = false;
        this.recentRoundTrips.push(performance.now() - probeStartedAt);
        if (this.recentRoundTrips.length > 9) this.recentRoundTrips.shift();
      },
      () => {
        this.heartbeatInFlight = false;
        // A rejected ping can also arrive because the socket was already
        // torn down (rejectPending during handleDisconnect). Only a live
        // connection may be force-reconnected; otherwise the extra
        // handleDisconnect would advance the client generation a second
        // time without a status transition, silently desyncing every
        // generation-scoped client captured at the first transition.
        // On a slow link the pong can sit behind frames still downloading.
        // Anything received during the probe proves the socket is alive;
        // reconnecting would only repeat the attach and its full repaints.
        if (
          this._status === "connected" &&
          this.lastMessageAt < probeStartedAt
        ) {
          this.forceReconnect({
            code: "heartbeat_timeout",
            message: msg("bridge heartbeat timed out"),
          });
        }
      },
    );
  }

  /**
   * Probes a seemingly connected socket right away. Mobile operating systems
   * can kill the WebSocket while the page is frozen without ever delivering
   * a close event, so on a foreground resume the next scheduled heartbeat
   * tick would be the first time a dead connection is noticed.
   */
  probeConnectionNow() {
    if (this._status !== "connected") {
      // Back in the foreground or online again: do not wait out the backoff.
      if (this.reconnectEnabled && this.reconnectTimer) this.connect();
      return;
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      // The close event never fired (the OS froze the page first), so drop
      // the stale socket instead of waiting for the heartbeat interval.
      this.forceReconnect({
        code: "disconnected",
        message: msg("bridge socket is no longer open"),
      });
      return;
    }
    this.runHeartbeatProbe();
  }

  private stopHeartbeat() {
    this.recentRoundTrips.length = 0;
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.heartbeatInFlight = false;
  }

  private clearConnectTimer() {
    if (!this.connectTimer) return;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private rejectPending(
    reason: BridgeFailure,
    predicate: (pending: Pending, id: string) => boolean = () => true,
  ) {
    for (const [id, pending] of this.pending) {
      if (!predicate(pending, id)) continue;
      pending.reject(bridgeErrorFrom(reason));
      this.pending.delete(id);
    }
  }

  private handleDisconnect(ws: WebSocket | null, reason: BridgeFailure) {
    if (ws && this.ws !== ws) return;
    // Defense in depth: once fully torn down, handleDisconnect is
    // idempotent. Stale close events are filtered by the socket-identity
    // check above and the heartbeat probe only force-reconnects a live
    // connection, but no current or future forceReconnect path may advance
    // the client generation twice without a status transition: listeners
    // captured the first advance and would never learn the second.
    if (!ws && this.ws === null && this._status === "disconnected") return;
    const reachedHello = this.helloAcceptedForSocket;
    this.ws = null;
    this._hello = null;
    this.helloAcceptedForSocket = false;
    this.clearConnectTimer();
    this.clearSwapHello();
    this.stopHeartbeat();
    this.advanceActiveConnectionGeneration();
    this.setStatus("disconnected");
    this.rejectPending(reason);
    if (!this.reconnectEnabled) return;
    // A socket the server refused never says why (the browser hides the
    // upgrade's status), so ask over HTTP whether the session still exists.
    if (!reachedHello) this.probeSession();
    if (!this.reconnectTimer) {
      const delay = reconnectDelay(
        this.reconnectDelayMs,
        reachedHello ? 0 : this.reconnectAttempts,
      );
      if (!reachedHello) this.reconnectAttempts++;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delay);
    }
  }

  /**
   * Leaves for the sign-in page when the session ended while the socket was
   * down: every later upgrade would be refused, and reconnecting would spin
   * on it for good.
   */
  private probeSession() {
    if (this.sessionProbe || typeof fetch !== "function") return;
    let probe: Promise<Response>;
    try {
      probe = fetch("/api/health", {
        credentials: "same-origin",
        cache: "no-store",
      });
    } catch {
      return;
    }
    this.sessionProbe = probe
      .then(
        (response) => {
          if (response.status !== 401 || !this.reconnectEnabled) return;
          if (this._status === "connected") return;
          this.disconnect({ code: "logged_out", message: msg("logged out") });
          location.replace("/login");
        },
        () => {
          // Offline or the server is down: keep reconnecting.
        },
      )
      .finally(() => {
        this.sessionProbe = null;
      });
  }

  private forceReconnect(reason: BridgeFailure) {
    const ws = this.ws;
    if (ws) {
      try {
        ws.close(4000, reason.message.slice(0, 120));
      } catch {
        // Some browsers throw if the close reason is not accepted.
      }
    }
    this.handleDisconnect(ws, reason);
  }

  private messageBoardUpdatedHandlers = new Set<(id: string) => void>();

  onMessageBoardUpdated(cb: (id: string) => void): () => void {
    this.messageBoardUpdatedHandlers.add(cb);
    return () => this.messageBoardUpdatedHandlers.delete(cb);
  }

  private messageBoardHandlers = new Set<(id: string) => void>();

  onMessageBoardCreated(cb: (id: string) => void): () => void {
    this.messageBoardHandlers.add(cb);
    return () => this.messageBoardHandlers.delete(cb);
  }

  private onMessage(raw: string, repliesOnly = false) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    // pi-lens-ignore: no-unsafe-dictionary-any
    const msg = parsed as Record<string, any>;
    if (
      (msg.type === "message_board.created" ||
        msg.type === "message_board.updated") &&
      typeof msg.message_id === "string" &&
      Object.keys(msg).every((key) => key === "type" || key === "message_id")
    ) {
      if (!repliesOnly)
        (msg.type === "message_board.created"
          ? this.messageBoardHandlers
          : this.messageBoardUpdatedHandlers
        ).forEach((cb) => cb(msg.message_id));
      return;
    }
    const owns = (field: string) =>
      Object.prototype.hasOwnProperty.call(msg, field);
    const hasHello = owns("hello");
    const hasReply = owns("id") || owns("result") || owns("error");
    const hasEvent = owns("event");
    const hasTerminal = owns("terminal");
    const hasClipboard = owns("terminal_clipboard");
    const hasTerminalClosed = owns("terminal_closed");
    const hasControl = owns("control");
    // Counted without an array: this runs for every message, frames included.
    const kindCount =
      Number(hasHello) +
      Number(hasReply) +
      Number(hasEvent) +
      Number(hasTerminal) +
      Number(hasClipboard) +
      Number(hasTerminalClosed) +
      Number(hasControl);
    if (kindCount !== 1) return;
    if (repliesOnly && !hasReply) return;

    if (hasHello && this.swapHelloTimer) {
      // The adopted socket's own hello: same session, fresh server state.
      if (!isBridgeHello(msg)) return;
      this.clearSwapHello();
      this._hello = msg;
      this.helloHandlers.forEach((handler) => handler(msg));
      this.socketSwapHandlers.forEach((handler) => handler());
      // Round trips now measure the new transport.
      this.stopHeartbeat();
      this.startHeartbeat();
      return;
    }

    if (hasHello) {
      if (this.helloAcceptedForSocket || !isBridgeHello(msg)) return;
      this.helloAcceptedForSocket = true;
      this._hello = msg;
      this.clearConnectTimer();
      if (this._activeConnectionId === LEGACY_DEFAULT_CONNECTION_ID) {
        this.setActiveConnection(msg.default_connection_id);
      }
      this.helloHandlers.forEach((handler) => handler(msg));
      this.setStatus("connected");
      this.reconnectAttempts = 0;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.startHeartbeat();
      return;
    }

    if (!this.helloAcceptedForSocket) return;

    if (hasReply) {
      const hasResult = owns("result");
      const hasError = owns("error");
      if (
        typeof msg.id !== "string" ||
        !this.pending.has(msg.id) ||
        hasResult === hasError
      ) {
        return;
      }
      const pending = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      const requiresRuntimeGeneration =
        this._hello?.capabilities?.connection_runtime_generation === true;
      if (
        pending.connectionId === null &&
        (owns("connection_id") || owns("connection_generation"))
      ) {
        pending.reject(
          new BridgeError(
            "protocol",
            t("global response contains connection identity"),
          ),
        );
      } else if (
        pending.connectionId !== null &&
        msg.connection_id !== pending.connectionId
      ) {
        pending.reject(
          new BridgeError("protocol", t("response connection_id mismatch")),
        );
      } else if (
        pending.connectionId !== null &&
        requiresRuntimeGeneration &&
        msg.connection_generation !== pending.serverRuntimeGeneration
      ) {
        pending.reject(
          new BridgeError(
            "protocol",
            t("response connection_generation mismatch"),
          ),
        );
      } else if (
        pending.connectionId !== null &&
        pending.clientGeneration !== this._clientGeneration
      ) {
        pending.reject(
          new BridgeError(
            "connection_changed",
            t("connection changed during request"),
          ),
        );
      } else if (
        hasError &&
        (!msg.error ||
          typeof msg.error !== "object" ||
          typeof msg.error.message !== "string")
      ) {
        pending.reject(
          new BridgeError("protocol", t("invalid error response")),
        );
      } else if (hasError) {
        pending.reject(new BridgeError("rpc", msg.error.message));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (hasEvent) {
      if (
        typeof msg.event !== "string" ||
        !msg.data ||
        typeof msg.data !== "object" ||
        Array.isArray(msg.data) ||
        !this.pushGenerationMatches(
          msg.connection_id,
          msg.connection_generation,
        )
      ) {
        return;
      }
      const event = scopedPayload(
        msg.connection_id,
        msg.connection_generation,
        { event: msg.event, data: msg.data },
        this._hello?.capabilities?.connection_runtime_generation === true,
      );
      if (event) this.eventHandlers.forEach((handler) => handler(event));
      return;
    }

    if (hasTerminal) {
      if (
        !msg.terminal ||
        typeof msg.terminal !== "object" ||
        typeof msg.terminal.terminal_id !== "string" ||
        msg.terminal.terminal_id.length === 0 ||
        typeof msg.terminal.width !== "number" ||
        !Number.isSafeInteger(msg.terminal.width) ||
        msg.terminal.width < 0 ||
        typeof msg.terminal.height !== "number" ||
        !Number.isSafeInteger(msg.terminal.height) ||
        msg.terminal.height < 0 ||
        typeof msg.terminal.full !== "boolean" ||
        (typeof msg.terminal.bytes !== "string" &&
          typeof msg.terminal.frame_seq !== "number") ||
        !this.pushGenerationMatches(
          msg.connection_id,
          msg.connection_generation,
        )
      ) {
        return;
      }
      const terminal = scopedPayload(
        msg.connection_id,
        msg.connection_generation,
        msg.terminal,
        this._hello?.capabilities?.connection_runtime_generation === true,
      );
      if (terminal) {
        this.terminalHandlers.forEach((handler) => handler(terminal));
      }
      return;
    }

    if (hasClipboard) {
      if (
        !msg.terminal_clipboard ||
        typeof msg.terminal_clipboard !== "object" ||
        typeof msg.terminal_clipboard.terminal_id !== "string" ||
        msg.terminal_clipboard.terminal_id.length === 0 ||
        typeof msg.terminal_clipboard.data !== "string" ||
        !this.pushGenerationMatches(
          msg.connection_id,
          msg.connection_generation,
        )
      ) {
        return;
      }
      const clipboard = scopedPayload(
        msg.connection_id,
        msg.connection_generation,
        msg.terminal_clipboard,
        this._hello?.capabilities?.connection_runtime_generation === true,
      );
      if (clipboard) {
        this.terminalClipboardHandlers.forEach((handler) => handler(clipboard));
      }
      return;
    }

    if (hasTerminalClosed) {
      if (
        !msg.terminal_closed ||
        typeof msg.terminal_closed !== "object" ||
        typeof msg.terminal_closed.terminal_id !== "string" ||
        msg.terminal_closed.terminal_id.length === 0 ||
        !this.pushGenerationMatches(
          msg.connection_id,
          msg.connection_generation,
        )
      ) {
        return;
      }
      const closed = scopedPayload(
        msg.connection_id,
        msg.connection_generation,
        msg.terminal_closed,
        this._hello?.capabilities?.connection_runtime_generation === true,
      );
      if (closed) {
        this.terminalClosedHandlers.forEach((handler) => handler(closed));
      }
      return;
    }

    if (
      msg.control &&
      typeof msg.control === "object" &&
      typeof msg.control.type === "string"
    ) {
      this.controlHandlers.forEach((handler) =>
        handler(msg.control as BridgeControlMsg),
      );
    }
  }

  private sendCall(
    connectionId: string | null,
    clientGeneration: number,
    serverRuntimeGeneration: number | null,
    method: string,
    params: Record<string, unknown>,
    { timeoutMs = RPC_TIMEOUT_MS, signal }: CallOptions = {},
  ): Promise<any> {
    const aborted = () =>
      new BridgeError("aborted", t("request aborted: {method}", { method }));
    if (signal?.aborted) return Promise.reject(aborted());
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new BridgeError("not_connected", t("not connected to bridge")),
      );
    }
    if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      const failure: BridgeFailure = {
        code: "send_buffer_full",
        message: msg("bridge send buffer is full"),
      };
      this.forceReconnect(failure);
      return Promise.reject(bridgeErrorFrom(failure));
    }
    const id = `c${++this.seq}_${Date.now().toString(36)}`;
    return new Promise((resolve, reject) => {
      // Every settlement path drops the pending entry, then cleans up here.
      const settle =
        <T>(finish: (value: T) => void) =>
        (value: T) => {
          if (timer !== null) clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          finish(value);
        };
      const fail = settle(reject);
      const expire = (error: () => BridgeError) => () => {
        if (this.pending.delete(id)) fail(error());
      };
      const abort = expire(aborted);
      const timer =
        timeoutMs === null
          ? null
          : setTimeout(
              expire(
                () =>
                  new BridgeError(
                    "timeout",
                    t("timeout: {method}", { method }),
                  ),
              ),
              timeoutMs,
            );
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, {
        resolve: settle(resolve),
        reject: fail,
        connectionId,
        clientGeneration,
        serverRuntimeGeneration,
      });
      try {
        ws.send(
          JSON.stringify({
            id,
            method,
            params,
            ...(connectionId === null
              ? {}
              : {
                  connection_id: connectionId,
                  ...(serverRuntimeGeneration === null
                    ? {}
                    : { connection_generation: serverRuntimeGeneration }),
                }),
          }),
        );
      } catch {
        this.pending.delete(id);
        const failure: BridgeFailure = {
          code: "send_failed",
          message: msg("bridge send failed"),
        };
        this.forceReconnect(failure);
        fail(bridgeErrorFrom(failure));
      }
    });
  }

  /**
   * Compatibility entry point. Global methods remain global; every downstream
   * method is explicitly scoped to the current browser routing lease.
   */
  call(
    method: string,
    params: Record<string, unknown> = {},
    options?: CallOptions,
  ): Promise<any> {
    if (isBridgeGlobalMethod(method)) {
      return this.sendCall(
        null,
        this._clientGeneration,
        null,
        method,
        params,
        options,
      );
    }
    const active = this._activeConnectionId;
    const scoped =
      this._hello?.capabilities?.connection_runtime_generation === true;
    return this.connection(
      active,
      scoped ? (this.runtimeGenerations.get(active) ?? null) : null,
    ).call(method, params, options);
  }

  onHello(cb: (hello: BridgeHello) => void): () => void {
    this.helloHandlers.add(cb);
    if (this._hello) cb(this._hello);
    return () => this.helloHandlers.delete(cb);
  }

  onTransport(cb: (transport: BridgeTransport) => void): () => void {
    this.transportHandlers.add(cb);
    return () => this.transportHandlers.delete(cb);
  }

  /** After an adopted socket's hello: re-attach per-socket server state. */
  onSocketSwap(cb: () => void): () => void {
    this.socketSwapHandlers.add(cb);
    return () => this.socketSwapHandlers.delete(cb);
  }

  onEvent(cb: (event: HerdrEventMsg) => void): () => void {
    this.eventHandlers.add(cb);
    return () => this.eventHandlers.delete(cb);
  }

  onTerminal(cb: (terminal: TerminalPush) => void): () => void {
    this.terminalHandlers.add(cb);
    return () => this.terminalHandlers.delete(cb);
  }

  onTerminalClipboard(
    cb: (clipboard: TerminalClipboardPush) => void,
  ): () => void {
    this.terminalClipboardHandlers.add(cb);
    return () => this.terminalClipboardHandlers.delete(cb);
  }

  onTerminalClosed(cb: (closed: TerminalClosedPush) => void): () => void {
    this.terminalClosedHandlers.add(cb);
    return () => this.terminalClosedHandlers.delete(cb);
  }

  onStatus(cb: (status: ConnectionStatus) => void): () => void {
    this.statusHandlers.add(cb);
    cb(this._status);
    return () => this.statusHandlers.delete(cb);
  }

  onControl(cb: (control: BridgeControlMsg) => void): () => void {
    this.controlHandlers.add(cb);
    return () => this.controlHandlers.delete(cb);
  }
}

export const bridge = new Bridge();
