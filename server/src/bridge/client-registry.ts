import { createMicChannels } from "../voice/mic-channels";
import type { ServerWebSocket } from "bun";
import type { Principal } from "../auth/principal";
import type { ConnectionManager } from "../connections/manager";
import type { LegacyConnectionRuntime } from "../connections/runtime";
import type { createIdentityServiceFromEnv } from "../identity/from-env";
import type { Logger } from "../utils/logger";
import { isRtcSocket } from "./socket-data";
import {
  sendWebSocketMessage,
  WebSocketCleanupTracker,
} from "./websocket-send";

export type ClientIdentity = ReturnType<
  typeof createIdentityServiceFromEnv<ServerWebSocket<unknown>>
>;

interface WebSocketCleanupSnapshot {
  client: string;
  viewedTerminals: string[];
}

export type ClientRegistry = ReturnType<typeof createClientRegistry>;

// Text-only callers and test transports need not support binary messages.
export interface SafeSend {
  (
    ws: ServerWebSocket<unknown>,
    payload: string,
    context?: string,
    coalesceKey?: string,
  ): boolean;
  binary?: (
    ws: ServerWebSocket<unknown>,
    payload: Uint8Array,
    context?: string,
  ) => boolean;
}

/**
 * The browser sockets of this process and the state kept per socket: the
 * principal fixed at upgrade, the presence participant, the log label and
 * the pending RPC outcome. It owns their cleanup and every send to them.
 *
 * The identity service and the connection manager are created after the
 * registry and read when a socket is cleaned up, never at creation.
 */
export function createClientRegistry(deps: {
  logger: Logger;
  clientIdentity: () => ClientIdentity;
  connectionManager: () => ConnectionManager<LegacyConnectionRuntime>;
}) {
  const { logger } = deps;
  const micChannels = createMicChannels();
  const clients = new Set<ServerWebSocket<unknown>>();
  /** Agent-browser VNC sockets: outside `clients`, no RPC or events. */
  const vncSockets = new Map<
    ServerWebSocket<unknown>,
    { message(data: Uint8Array): void; close(): void }
  >();
  /** Host-microphone streams (voice/remote-mic.ts): outside `clients` too. */
  const micSockets = new Map<
    ServerWebSocket<unknown>,
    {
      audio(data: Uint8Array): void;
      control(text: string): void;
      close(): void;
    }
  >();
  /** VS Code sockets (vscode/proxy.ts): outside `clients` like VNC. */
  const vscodeSockets = new Map<
    ServerWebSocket<unknown>,
    { message(data: string | Uint8Array<ArrayBuffer>): void; close(): void }
  >();
  /** Principal of each browser socket, fixed at its upgrade. */
  const socketPrincipals = new WeakMap<ServerWebSocket<unknown>, Principal>();
  /** Principal key owning each live presence participant. */
  const participantPrincipals = new Map<string, string>();
  /**
   * The collaboration service holding each browser socket's presence, so a
   * closed page leaves at once instead of lingering until its lease expires.
   */
  const socketPresence = new Map<
    ServerWebSocket<unknown>,
    LegacyConnectionRuntime["collaboration"]
  >();

  function leaveSocketPresence(ws: ServerWebSocket<unknown>) {
    const collaboration = socketPresence.get(ws);
    socketPresence.delete(ws);
    const participantId = participantIds.get(ws);
    if (!participantId) return;
    const connected = () =>
      [...clients].some((other) => participantIds.get(other) === participantId);
    if (!collaboration) {
      if (!connected()) participantPrincipals.delete(participantId);
      return;
    }
    // A page that already reconnected keeps its id on the new socket.
    for (const other of socketPresence.keys()) {
      if (participantIds.get(other) === participantId) return;
    }
    deps.clientIdentity().forgetParticipant(participantId);
    // Keep the departing writer identifiable while Herdr processes leave.
    // Otherwise the new display owner's first resize can see its own
    // person's input claim as a stranger's and lose the handoff.
    const params = { participant_id: participantId };
    void collaboration
      .call("collaboration.leave", params)
      .then((result) => {
        if (connected()) return;
        deps.connectionManager().forEachCurrentRuntime((runtime) => {
          if (runtime.collaboration === collaboration)
            runtime.claims.observeResult("collaboration.leave", params, result);
        });
      })
      .catch(() => {
        // The runtime may be gone; its lease expires on its own.
      })
      .finally(() => {
        if (!connected()) participantPrincipals.delete(participantId);
      });
  }
  const clientIds = new WeakMap<ServerWebSocket<unknown>, number>();
  /** Presence participant ids are assigned by the bridge, one per socket. */
  const participantIds = new WeakMap<ServerWebSocket<unknown>, string>();
  let nextClientId = 1;

  /**
   * The failure recorded for each request a socket has in flight, for its
   * completion log. Entries exist only between `trackRpc` and
   * `takeRpcOutcome`, which every dispatched request reaches, and belong to
   * the socket object, so they cannot outlive it.
   */
  const rpcOutcomes = new WeakMap<
    ServerWebSocket<unknown>,
    Map<string, { status: "error"; detail?: string } | null>
  >();

  function clientLabel(ws: ServerWebSocket<unknown>): string {
    const id = clientIds.get(ws);
    return id ? `c${id}` : "unknown";
  }

  function assignClientId(ws: ServerWebSocket<unknown>): string {
    clientIds.set(ws, nextClientId++);
    return clientLabel(ws);
  }

  /** Start recording the outcome of a dispatched request. */
  function trackRpc(ws: ServerWebSocket<unknown>, id: string | null) {
    if (!id) return;
    let outcomes = rpcOutcomes.get(ws);
    if (!outcomes) {
      outcomes = new Map();
      rpcOutcomes.set(ws, outcomes);
    }
    if (!outcomes.has(id)) outcomes.set(id, null);
  }

  /**
   * Record a request's failure for its completion log. A failure reported
   * once the request has settled, or for one never dispatched, has no log
   * line left to feed and is not kept.
   */
  function markRpcError(
    ws: ServerWebSocket<unknown>,
    id: string | null | undefined,
    detail?: string,
  ) {
    if (!id) return;
    const outcomes = rpcOutcomes.get(ws);
    if (outcomes?.has(id)) outcomes.set(id, { status: "error", detail });
  }

  /** The recorded outcome of a settled request; ends its tracking. */
  function takeRpcOutcome(ws: ServerWebSocket<unknown>, id: string | null) {
    if (!id) return null;
    const outcomes = rpcOutcomes.get(ws);
    if (!outcomes) return null;
    const outcome = outcomes.get(id) ?? null;
    outcomes.delete(id);
    if (outcomes.size === 0) rpcOutcomes.delete(ws);
    return outcome;
  }

  /** Requests whose outcome is still tracked for a socket (tests). */
  function trackedRpcCount(ws: ServerWebSocket<unknown>): number {
    return rpcOutcomes.get(ws)?.size ?? 0;
  }

  /** Browser sockets grouped by device (tabs and merged contexts count once). */
  function countDevices(sockets: Iterable<ServerWebSocket<unknown>>): number {
    const devices = new Set<string>();
    for (const socket of sockets) {
      devices.add(
        deps.clientIdentity().deviceKeyOf(socket) ?? clientLabel(socket),
      );
    }
    return devices.size;
  }

  const webSocketCleanup = new WebSocketCleanupTracker<
    ServerWebSocket<unknown>,
    WebSocketCleanupSnapshot
  >((ws) => {
    // Remove the socket before broadcasting a handoff. A late reply can
    // trigger cleanup again after close while the first leave is pending.
    const wasConnected = clients.delete(ws);
    const viewedTerminals: string[] = [];
    deps.connectionManager().forEachCurrentRuntime((runtime) => {
      viewedTerminals.push(...runtime.terminalBridge.viewedTerminals(ws));
      runtime.terminalBridge.cleanupWs(ws);
      runtime.shell.unsubscribe(ws);
    });
    const snapshot = {
      client: clientLabel(ws),
      viewedTerminals,
    };
    micChannels.disconnect(ws);
    if (wasConnected) leaveSocketPresence(ws);
    deps.clientIdentity().detach(ws);
    return snapshot;
  });

  function send(
    ws: ServerWebSocket<unknown>,
    payload: string | Uint8Array,
    context = "message",
    coalesceKey?: string,
  ): boolean {
    // A visibilitychange can send a final presence update just before
    // navigation closes the page. Its async reply outlives the socket.
    if (!clients.has(ws)) return false;
    return sendWebSocketMessage(ws, payload, {
      cleanup: () => {
        webSocketCleanup.cleanup(ws);
      },
      coalesceKey,
      context,
      warn: (message) =>
        logger.warn("websocket send failed", {
          client: clientLabel(ws),
          transport: isRtcSocket(ws) ? "rtc" : "ws",
          readyState: ws.readyState,
          detail: message.replace(/^\[bridge\] /, ""),
        }),
    });
  }

  const safeSend: SafeSend = Object.assign(send, { binary: send });

  function closeSockets(
    predicate: (principal: Principal) => boolean,
    code: number,
    reason: string,
  ) {
    // VNC, microphone and VS Code sockets carry the same principal as the
    // page that opened them and end with it; their close handlers release
    // the proxies.
    for (const client of [
      ...clients,
      ...vncSockets.keys(),
      ...micSockets.keys(),
      ...vscodeSockets.keys(),
    ]) {
      const principal = socketPrincipals.get(client);
      if (!principal || !predicate(principal)) continue;
      webSocketCleanup.cleanup(client);
      client.close(code, reason);
    }
  }

  return {
    clients,
    vncSockets,
    micSockets,
    micChannels,
    vscodeSockets,
    socketPrincipals,
    participantPrincipals,
    participantIds,
    socketPresence,
    webSocketCleanup,
    safeSend,
    closeSockets,
    clientLabel,
    assignClientId,
    trackRpc,
    markRpcError,
    takeRpcOutcome,
    trackedRpcCount,
    countDevices,
  };
}
