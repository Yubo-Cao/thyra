import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  Bridge,
  type ConnectionStatus,
  logoutBrowserSession,
  parseConnectionSummary,
  reconnectDelay,
} from "./api";
import { BridgeError, type BridgeFailure } from "./bridgeError";
import { installCatalog } from "./i18n";
import zhCN from "./locales/zh-CN";

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;
const originalLocation = Object.getOwnPropertyDescriptor(
  globalThis,
  "location",
);
const testBridges: Bridge[] = [];

class HangingWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = HangingWebSocket.CONNECTING;
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event?: Pick<CloseEvent, "code">) => void) | null = null;

  close() {
    this.readyState = HangingWebSocket.CLOSED;
    this.onclose?.();
  }

  send() {}
}

function installBrowserGlobals(webSocket: typeof WebSocket) {
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { protocol: "http:", host: "localhost:5173" },
  });
  globalThis.WebSocket = webSocket;
}

function createTestBridge(
  connectTimeoutMs = 5,
  reconnectDelayMs = 1000,
  probeOnConnect = false,
) {
  const bridge = new Bridge(connectTimeoutMs, reconnectDelayMs, probeOnConnect);
  testBridges.push(bridge);
  return bridge;
}

function sendHello(
  socket: HangingWebSocket,
  defaultConnectionId = "legacy-default",
) {
  socket.onmessage?.({
    data: JSON.stringify({
      hello: true,
      bridge_protocol_version: 2,
      default_connection_id: defaultConnectionId,
      capabilities: { connection_id: true, connection_scoped_http: true },
    }),
  } as MessageEvent);
}

afterEach(() => {
  testBridges.splice(0).forEach((bridge) => bridge.disconnect());
  globalThis.WebSocket = originalWebSocket;
  globalThis.fetch = originalFetch;
  if (originalLocation) {
    Object.defineProperty(globalThis, "location", originalLocation);
  } else {
    Reflect.deleteProperty(globalThis, "location");
  }
});

describe("browser logout", () => {
  test.each([204, 500])(
    "only redirects after cookie removal succeeds (%s)",
    async (status) => {
      let destination = "";
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: {
          replace(value: string) {
            destination = value;
          },
        },
      });
      const response = Promise.withResolvers<Response>();
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        value: (url: string, init: RequestInit) => {
          expect(url).toBe("/api/logout");
          expect(init).toMatchObject({
            method: "POST",
            credentials: "same-origin",
            headers: { "x-thyra-logout": "1" },
          });
          return response.promise;
        },
      });
      const logout = logoutBrowserSession();
      expect(destination).toBe("");
      response.resolve(new Response(null, { status }));
      if (status === 204) {
        await logout;
        expect(destination).toBe("/login");
      } else {
        await expect(logout).rejects.toThrow("Could not log out");
        expect(destination).toBe("");
      }
    },
  );

  test("a logout close stops reconnection and clears the cookie before leaving another tab", async () => {
    class LogoutSocket extends HangingWebSocket {
      static instance: LogoutSocket;
      constructor() {
        super();
        LogoutSocket.instance = this;
      }
    }
    installBrowserGlobals(LogoutSocket as unknown as typeof WebSocket);
    const navigated = Promise.withResolvers<string>();
    Object.assign(location, { replace: navigated.resolve });
    const response = Promise.withResolvers<Response>();
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: () => response.promise,
    });
    const bridge = createTestBridge(1000);
    bridge.connect();
    const socket = LogoutSocket.instance;
    socket.readyState = WebSocket.OPEN;
    sendHello(socket);
    socket.readyState = WebSocket.CLOSED;
    socket.onclose?.({ code: 4001 });
    expect(bridge.status).toBe("disconnected");
    expect(
      (bridge as unknown as { reconnectEnabled: boolean }).reconnectEnabled,
    ).toBe(false);
    response.resolve(new Response(null, { status: 204 }));
    expect(await navigated.promise).toBe("/login");
  });

  test("an ended guest view goes to the login page without logging out an account", async () => {
    class GuestSocket extends HangingWebSocket {
      static instance: GuestSocket;
      constructor() {
        super();
        GuestSocket.instance = this;
      }
    }
    installBrowserGlobals(GuestSocket as unknown as typeof WebSocket);
    const navigated = Promise.withResolvers<string>();
    Object.assign(location, { replace: navigated.resolve });
    let logouts = 0;
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: () => {
        logouts += 1;
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    const bridge = createTestBridge(1000);
    bridge.connect();
    const socket = GuestSocket.instance;
    socket.readyState = WebSocket.OPEN;
    socket.onmessage?.({
      data: JSON.stringify({
        hello: true,
        bridge_protocol_version: 2,
        default_connection_id: "legacy-default",
        principal: { kind: "guest", role: "guest", user: null },
        capabilities: { connection_id: true, connection_scoped_http: true },
      }),
    } as MessageEvent);
    socket.readyState = WebSocket.CLOSED;
    socket.onclose?.({ code: 4001 });
    expect(await navigated.promise).toBe("/login");
    expect(logouts).toBe(0);
  });
});

describe("bridge connection lifecycle", () => {
  test("marks the bridge connected only after a valid hello", async () => {
    class OpeningWebSocket extends HangingWebSocket {
      static instance: OpeningWebSocket;

      constructor() {
        super();
        OpeningWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = OpeningWebSocket.OPEN;
          this.onopen?.();
        });
      }
    }
    installBrowserGlobals(OpeningWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(50);

    bridge.connect();
    await Bun.sleep(1);
    expect(bridge.status).toBe("connecting");

    sendHello(OpeningWebSocket.instance);
    expect(bridge.status).toBe("connected");
    await Bun.sleep(60);
    expect(bridge.status).toBe("connected");
  });

  test("rejects an open socket that never sends a valid hello", async () => {
    class SilentWebSocket extends HangingWebSocket {
      constructor() {
        super();
        queueMicrotask(() => {
          this.readyState = SilentWebSocket.OPEN;
          this.onopen?.();
        });
      }
    }
    installBrowserGlobals(SilentWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(5, 1000);

    bridge.connect();
    await Bun.sleep(15);

    expect(bridge.status).toBe("disconnected");
  });

  test("ignores a hello with malformed known capabilities", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(50);
    bridge.connect();
    await Bun.sleep(1);

    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        hello: true,
        bridge_protocol_version: 2,
        default_connection_id: "alpha",
        capabilities: { connection_id: "yes" },
      }),
    } as MessageEvent);
    expect(bridge.status).toBe("connecting");

    sendHello(ManualWebSocket.instance, "alpha");
    expect(bridge.status).toBe("connected");
  });

  test("leaves connecting state when the WebSocket handshake hangs", async () => {
    installBrowserGlobals(HangingWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    const statuses: ConnectionStatus[] = [];
    bridge.onStatus((status) => statuses.push(status));

    bridge.connect();
    await Bun.sleep(15);

    expect(statuses).toEqual(["disconnected", "connecting", "disconnected"]);
    expect(bridge.status).toBe("disconnected");
  });

  test("retries after a timed-out WebSocket handshake", async () => {
    class RecoveringWebSocket extends HangingWebSocket {
      static instances = 0;

      constructor() {
        super();
        RecoveringWebSocket.instances += 1;
        if (RecoveringWebSocket.instances === 2) {
          queueMicrotask(() => {
            this.readyState = RecoveringWebSocket.OPEN;
            this.onopen?.();
            sendHello(this);
          });
        }
      }
    }
    installBrowserGlobals(RecoveringWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(5, 1);
    const connected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timed out waiting for reconnect")),
        100,
      );
      bridge.onStatus((status) => {
        if (status !== "connected") return;
        clearTimeout(timer);
        resolve();
      });
    });

    bridge.connect();
    await connected;

    expect(RecoveringWebSocket.instances).toBe(2);
    expect(bridge.status).toBe("connected");
  });

  test("recovers when opening the WebSocket throws synchronously", () => {
    class ThrowingWebSocket {
      constructor() {
        throw new Error("blocked");
      }
    }
    installBrowserGlobals(ThrowingWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    const statuses: ConnectionStatus[] = [];
    bridge.onStatus((status) => statuses.push(status));

    bridge.connect();

    expect(statuses).toEqual(["disconnected", "connecting", "disconnected"]);
    expect(bridge.status).toBe("disconnected");
  });

  test("measures a round trip as soon as the connection opens", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;
      sent: string[] = [];

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(5, 1000, true);
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);

    const ping = JSON.parse(ManualWebSocket.instance.sent[0]);
    expect(ping.method).toBe("bridge.ping");
    expect(bridge.recentRoundTrips).toEqual([]);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({ id: ping.id, result: {} }),
    } as MessageEvent);
    await Bun.sleep(1);
    expect(bridge.recentRoundTrips).toHaveLength(1);
  });

  test("allows a long-running RPC to rely on connection lifetime", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;
      sent: string[] = [];

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);

    const response = bridge.call(
      "worktree.remove",
      { workspace_id: "w1" },
      { timeoutMs: null },
    );
    const request = JSON.parse(ManualWebSocket.instance.sent[0]);
    await Bun.sleep(5);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "legacy-default",
        id: request.id,
        result: { ok: true },
      }),
    } as MessageEvent);

    await expect(response).resolves.toEqual({ ok: true });
  });

  test("an aborted call rejects with a typed error and drops its reply", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;
      sent: string[] = [];

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);
    const client = bridge.connection();

    const alreadyAborted = client.call(
      "git.diff",
      {},
      { signal: AbortSignal.abort() },
    );
    await expect(alreadyAborted).rejects.toMatchObject({ code: "aborted" });
    expect(ManualWebSocket.instance.sent).toHaveLength(0);

    const controller = new AbortController();
    const response = client.call("git.diff", {}, { signal: controller.signal });
    const request = JSON.parse(ManualWebSocket.instance.sent[0]);
    controller.abort();
    await expect(response).rejects.toMatchObject({
      name: "BridgeError",
      code: "aborted",
    });
    // A late reply is ignored, and aborting again is harmless.
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "legacy-default",
        id: request.id,
        result: { ok: true },
      }),
    } as MessageEvent);
    controller.abort();

    const settled = new AbortController();
    const answered = client.call("git.diff", {}, { signal: settled.signal });
    const next = JSON.parse(ManualWebSocket.instance.sent[1]);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "legacy-default",
        id: next.id,
        result: { ok: true },
      }),
    } as MessageEvent);
    await expect(answered).resolves.toEqual({ ok: true });
    settled.abort();
    await expect(answered).resolves.toEqual({ ok: true });
  });

  test("dispatches terminal clipboard pushes and removes listeners", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    const received: Array<{
      connection_id: string;
      terminal_id: string;
      data: string;
    }> = [];
    const remove = bridge.onTerminalClipboard((clipboard) =>
      received.push(clipboard),
    );
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);

    const push = { terminal_id: "term_1", data: "Y29weQ==" };
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "legacy-default",
        terminal_clipboard: push,
      }),
    } as MessageEvent);
    remove();
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "legacy-default",
        terminal_clipboard: push,
      }),
    } as MessageEvent);

    expect(received).toEqual([{ connection_id: "legacy-default", ...push }]);
  });

  test("dispatches private board invalidations separately and rejects overlapping envelopes", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;
      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    const created: string[] = [];
    const updated: string[] = [];
    const stop = bridge.onMessageBoardCreated((id) => created.push(id));
    bridge.onMessageBoardUpdated((id) => updated.push(id));
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);
    const push = (value: unknown) =>
      ManualWebSocket.instance.onmessage?.({
        data: JSON.stringify(value),
      } as MessageEvent);
    push({ type: "message_board.created", message_id: "first" });
    push({ type: "message_board.updated", message_id: "first" });
    push({
      type: "message_board.created",
      message_id: "spoof",
      id: 123,
      result: {},
    });
    stop();
    push({ type: "message_board.created", message_id: "after-stop" });
    expect(created).toEqual(["first"]);
    expect(updated).toEqual(["first"]);
  });

  test("dispatches agent status events that omit data.type", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    const events: unknown[] = [];
    bridge.onEvent((event) => events.push(event));
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);

    const statusEvent = {
      event: "pane.agent_status_changed",
      data: {
        pane_id: "w1:p1",
        workspace_id: "w1",
        agent_status: "working",
        agent: "pi",
      },
    };
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "legacy-default",
        ...statusEvent,
      }),
    } as MessageEvent);

    expect(events).toEqual([
      { connection_id: "legacy-default", ...statusEvent },
    ]);
  });

  test("routes terminal_closed pushes to closed listeners", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    const closed: unknown[] = [];
    const terminals: unknown[] = [];
    bridge.onTerminalClosed((push) => closed.push(push));
    bridge.onTerminal((terminal) => terminals.push(terminal));
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);

    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "legacy-default",
        terminal_closed: { terminal_id: "term_1", reason: "stream_closed" },
      }),
    } as MessageEvent);

    expect(closed).toEqual([
      {
        connection_id: "legacy-default",
        terminal_id: "term_1",
        reason: "stream_closed",
      },
    ]);
    expect(terminals).toEqual([]);
  });

  test("keeps event and terminal listeners compatible with scoped pushes", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    const events: unknown[] = [];
    const terminals: unknown[] = [];
    bridge.onEvent((event) => events.push(event));
    bridge.onTerminal((terminal) => terminals.push(terminal));
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);

    const event = {
      event: "workspace.updated",
      data: { type: "workspace", workspace_id: "same" },
    };
    const terminal = {
      terminal_id: "same",
      width: 80,
      height: 24,
      full: true,
      bytes: "",
    };
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({ connection_id: "legacy-default", ...event }),
    } as MessageEvent);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({ connection_id: "legacy-default", terminal }),
    } as MessageEvent);

    expect(events).toEqual([
      {
        connection_id: "legacy-default",
        ...event,
      },
    ]);
    expect(terminals).toEqual([
      { connection_id: "legacy-default", ...terminal },
    ]);
  });

  test("sends explicit identity for downstream calls and none for global calls", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;
      sent: string[] = [];

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);
    bridge.setActiveConnection("alpha");

    const downstream = bridge.call("workspace.list");
    const global = bridge.call("message_board.list");
    const [downstreamRequest, globalRequest] =
      ManualWebSocket.instance.sent.map((raw) => JSON.parse(raw));

    expect(downstreamRequest.connection_id).toBe("alpha");
    expect(globalRequest).not.toHaveProperty("connection_id");
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        id: downstreamRequest.id,
        connection_id: "alpha",
        result: { workspaces: [] },
      }),
    } as MessageEvent);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        id: globalRequest.id,
        result: { connections: [] },
      }),
    } as MessageEvent);

    await expect(downstream).resolves.toEqual({ workspaces: [] });
    await expect(global).resolves.toEqual({ connections: [] });
  });

  test("binds scoped clients, replies, and pushes to server runtime generation", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;
      sent: string[] = [];

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    const events: unknown[] = [];
    const terminals: unknown[] = [];
    const clipboards: unknown[] = [];
    bridge.onEvent((event) => events.push(event));
    bridge.onTerminal((terminal) => terminals.push(terminal));
    bridge.onTerminalClipboard((clipboard) => clipboards.push(clipboard));
    bridge.connect();
    await Bun.sleep(1);
    bridge.setActiveConnection("alpha");
    const clientCreatedBeforeHello = bridge.connection("alpha", 7);
    await expect(
      clientCreatedBeforeHello.call("workspace.list"),
    ).rejects.toThrow("bridge hello is unavailable");
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "alpha",
        event: "workspace.updated",
        data: { type: "workspace" },
      }),
    } as MessageEvent);
    expect(events).toEqual([]);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        hello: true,
        bridge_protocol_version: 2,
        default_connection_id: "alpha",
        capabilities: { connection_runtime_generation: true },
      }),
    } as MessageEvent);

    await expect(
      clientCreatedBeforeHello.call("workspace.list"),
    ).rejects.toThrow("connection runtime generation is unavailable");
    const uncataloged = bridge.connection("alpha", 7);
    await expect(uncataloged.call("workspace.list")).rejects.toThrow(
      "connection runtime generation is unavailable",
    );
    expect(ManualWebSocket.instance.sent).toEqual([]);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "alpha",
        connection_generation: 7,
        event: "workspace.updated",
        data: { type: "workspace" },
      }),
    } as MessageEvent);
    expect(events).toEqual([]);
    bridge.setConnectionRuntimeGenerations([{ id: "alpha", generation: 7 }]);
    const client = bridge.connection("alpha", 7);
    const response = client.call("workspace.list");
    const request = JSON.parse(ManualWebSocket.instance.sent[0]);
    expect(request).toMatchObject({
      connection_id: "alpha",
      connection_generation: 7,
    });
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        id: request.id,
        connection_id: "alpha",
        connection_generation: 8,
        result: { workspaces: [] },
      }),
    } as MessageEvent);
    await expect(response).rejects.toThrow(
      "response connection_generation mismatch",
    );

    const compatibilityResponse = bridge.call("workspace.list");
    const compatibilityRequest = JSON.parse(ManualWebSocket.instance.sent[1]);
    expect(compatibilityRequest).toMatchObject({
      connection_id: "alpha",
      connection_generation: 7,
    });
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        id: compatibilityRequest.id,
        connection_id: "alpha",
        connection_generation: 7,
        result: { workspaces: [] },
      }),
    } as MessageEvent);
    await expect(compatibilityResponse).resolves.toEqual({ workspaces: [] });

    const push = (connectionGeneration: number | undefined) => {
      const identity = {
        connection_id: "alpha",
        ...(connectionGeneration === undefined
          ? {}
          : { connection_generation: connectionGeneration }),
      };
      ManualWebSocket.instance.onmessage?.({
        data: JSON.stringify({
          ...identity,
          event: "workspace.updated",
          data: { type: "workspace" },
        }),
      } as MessageEvent);
      ManualWebSocket.instance.onmessage?.({
        data: JSON.stringify({
          ...identity,
          terminal: {
            terminal_id: "same",
            width: 80,
            height: 24,
            full: true,
            bytes: "",
          },
        }),
      } as MessageEvent);
      ManualWebSocket.instance.onmessage?.({
        data: JSON.stringify({
          ...identity,
          terminal_clipboard: { terminal_id: "same", data: "YQ==" },
        }),
      } as MessageEvent);
    };
    push(undefined);
    push(6);
    push(7);
    expect(events).toEqual([
      expect.objectContaining({
        connection_id: "alpha",
        connection_generation: 7,
      }),
    ]);
    expect(terminals).toEqual([
      expect.objectContaining({
        connection_id: "alpha",
        connection_generation: 7,
        terminal_id: "same",
      }),
    ]);
    expect(clipboards).toEqual([
      expect.objectContaining({
        connection_id: "alpha",
        connection_generation: 7,
        terminal_id: "same",
      }),
    ]);
    expect(client.acceptsServerGeneration(6)).toBe(false);
    expect(client.acceptsServerGeneration(7)).toBe(true);
  });

  test("rejects mismatched scoped replies", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;
      sent: string[] = [];

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);
    bridge.setActiveConnection("alpha");

    const response = bridge.call("workspace.list");
    const request = JSON.parse(ManualWebSocket.instance.sent[0]);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        id: request.id,
        connection_id: "beta",
        result: { workspaces: [] },
      }),
    } as MessageEvent);

    await expect(response).rejects.toThrow("response connection_id mismatch");
  });

  test("invalidates pending scoped clients across an active switch", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;
      sent: string[] = [];

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);
    bridge.setActiveConnection("alpha");
    const alpha = bridge.connection();

    const pending = alpha.call("workspace.list");
    bridge.setActiveConnection("beta");

    await expect(pending).rejects.toThrow("connection changed during request");
    await expect(alpha.call("workspace.list")).rejects.toThrow(
      "connection changed during request",
    );
  });

  test("invalidates pending work across a same-ID client generation change", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;
      sent: string[] = [];

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ManualWebSocket.instance);
    bridge.setActiveConnection("alpha");
    const alpha = bridge.connection();

    const pending = alpha.call("workspace.list");
    bridge.advanceActiveConnectionGeneration();

    await expect(pending).rejects.toThrow("connection changed during request");
    expect(alpha.isCurrent()).toBe(false);
  });

  test("exposes hello metadata and preserves identities on all scoped pushes", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    const hellos: unknown[] = [];
    const events: unknown[] = [];
    const terminals: unknown[] = [];
    const clipboards: unknown[] = [];
    bridge.onHello((hello) => hellos.push(hello));
    bridge.onEvent((event) => events.push(event));
    bridge.onTerminal((terminal) => terminals.push(terminal));
    bridge.onTerminalClipboard((clipboard) => clipboards.push(clipboard));
    bridge.connect();
    await Bun.sleep(1);

    const hello = {
      hello: true,
      bridge_protocol_version: 2,
      default_connection_id: "alpha",
      capabilities: { connection_id: true, connection_scoped_http: true },
    };
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify(hello),
    } as MessageEvent);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "beta",
        event: "workspace.updated",
        data: { type: "workspace" },
      }),
    } as MessageEvent);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "beta",
        terminal: {
          terminal_id: "same",
          width: 80,
          height: 24,
          full: true,
          bytes: "",
        },
      }),
    } as MessageEvent);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "beta",
        terminal_clipboard: { terminal_id: "same", data: "YQ==" },
      }),
    } as MessageEvent);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "beta",
        terminal: { width: 80, height: 24, full: true, bytes: "ignored" },
        terminal_clipboard: { data: "aWdub3JlZA==" },
      }),
    } as MessageEvent);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "beta",
        event: "workspace.updated",
        data: null,
      }),
    } as MessageEvent);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "beta",
        terminal: {
          terminal_id: "same",
          width: "80",
          height: 24,
          full: true,
          bytes: 7,
        },
      }),
    } as MessageEvent);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "beta",
        terminal_clipboard: { terminal_id: "same", data: 7 },
      }),
    } as MessageEvent);

    expect(hellos).toEqual([hello]);
    expect(bridge.activeConnectionId).toBe("alpha");
    expect(events).toEqual([
      {
        connection_id: "beta",
        event: "workspace.updated",
        data: { type: "workspace" },
      },
    ]);
    expect(terminals).toEqual([
      {
        connection_id: "beta",
        terminal_id: "same",
        width: 80,
        height: 24,
        full: true,
        bytes: "",
      },
    ]);
    expect(clipboards).toEqual([
      { connection_id: "beta", terminal_id: "same", data: "YQ==" },
    ]);
  });

  test("rejects overlapping wire envelopes before they can spoof hello or RPC replies", async () => {
    class ManualWebSocket extends HangingWebSocket {
      static instance: ManualWebSocket;
      sent: string[] = [];

      constructor() {
        super();
        ManualWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ManualWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(ManualWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    const hellos: unknown[] = [];
    const events: unknown[] = [];
    bridge.onHello((hello) => hellos.push(hello));
    bridge.onEvent((event) => events.push(event));
    bridge.connect();
    await Bun.sleep(1);

    const hello = {
      hello: true,
      bridge_protocol_version: 2,
      default_connection_id: "alpha",
      capabilities: { connection_runtime_generation: true },
    };
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify(hello),
    } as MessageEvent);
    bridge.setConnectionRuntimeGenerations([{ id: "alpha", generation: 7 }]);

    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        connection_id: "alpha",
        connection_generation: 7,
        event: "workspace.updated",
        data: { type: "workspace" },
        hello: true,
        bridge_protocol_version: 2,
        default_connection_id: "alpha",
        capabilities: { connection_runtime_generation: false },
      }),
    } as MessageEvent);
    expect(hellos).toEqual([hello]);
    expect(events).toEqual([]);
    expect(bridge.hello?.capabilities.connection_runtime_generation).toBe(true);

    const identityResponse = bridge.call("connections.list");
    const identityRequest = JSON.parse(
      ManualWebSocket.instance.sent[ManualWebSocket.instance.sent.length - 1],
    );
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        id: identityRequest.id,
        connection_id: "alpha",
        connection_generation: 7,
        result: { forged: true },
      }),
    } as MessageEvent);
    await expect(identityResponse).rejects.toThrow(
      "global response contains connection identity",
    );

    const malformedResponse = bridge.call("connections.list");
    const malformedRequest = JSON.parse(
      ManualWebSocket.instance.sent[ManualWebSocket.instance.sent.length - 1],
    );
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({ id: malformedRequest.id }),
    } as MessageEvent);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({ id: malformedRequest.id, error: null }),
    } as MessageEvent);
    await expect(malformedResponse).rejects.toThrow("invalid error response");

    const globalResponse = bridge.call("connections.list");
    const globalRequest = JSON.parse(
      ManualWebSocket.instance.sent[ManualWebSocket.instance.sent.length - 1],
    );
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        id: globalRequest.id,
        result: { forged: true },
        connection_id: "alpha",
        connection_generation: 7,
        event: "workspace.updated",
        data: { type: "workspace" },
      }),
    } as MessageEvent);
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({ id: globalRequest.id, result: { trusted: true } }),
    } as MessageEvent);
    await expect(globalResponse).resolves.toEqual({ trusted: true });
    expect(events).toEqual([]);

    const scopedResponse = bridge.call("workspace.list");
    const scopedRequest = JSON.parse(
      ManualWebSocket.instance.sent[ManualWebSocket.instance.sent.length - 1],
    );
    expect(scopedRequest).toMatchObject({
      connection_id: "alpha",
      connection_generation: 7,
    });
    ManualWebSocket.instance.onmessage?.({
      data: JSON.stringify({
        id: scopedRequest.id,
        connection_id: "alpha",
        connection_generation: 7,
        result: { workspaces: [] },
      }),
    } as MessageEvent);
    await expect(scopedResponse).resolves.toEqual({ workspaces: [] });
  });

  test("parses profile-aware catalogs while tolerating transition statuses", () => {
    const base = {
      id: "alpha",
      label: "Alpha",
      source: "local-profile",
      is_default: true,
      state: "ready" as const,
      generation: 3,
    };
    expect(parseConnectionSummary(base)).toEqual(base);
    expect(
      parseConnectionSummary({
        ...base,
        type: "local",
        read_only: false,
        auto_connect: true,
        socket_path: "/tmp/herdr-core.sock",
        session: "dev",
      }),
    ).toMatchObject({
      type: "local",
      read_only: false,
      auto_connect: true,
      socket_path: "/tmp/herdr-core.sock",
      session: "dev",
    });
    expect(
      parseConnectionSummary({
        ...base,
        source: "ssh-profile",
        type: "ssh",
        read_only: false,
        auto_connect: false,
        ssh_destination: "operator@dev-box",
        session: "work",
        machine: "gpu1",
      }),
    ).toMatchObject({
      type: "ssh",
      ssh_destination: "operator@dev-box",
      session: "work",
      machine: "gpu1",
    });
    expect(
      parseConnectionSummary({
        ...base,
        source: "ssh-profile",
        type: "ssh",
        read_only: false,
        auto_connect: false,
        ssh_destination: "operator@dev-box",
      }),
    ).toMatchObject({
      type: "ssh",
      ssh_destination: "operator@dev-box",
    });
    for (const invalidSsh of [
      {
        type: "ssh",
        ssh_destination: "operator@dev-box",
      },
      {
        type: "ssh",
        read_only: false,
        auto_connect: false,
        ssh_destination: "@dev-box",
      },
      {
        type: "ssh",
        read_only: false,
        auto_connect: false,
        ssh_destination: "operator@dev-box",
        socket_path: "/tmp/forged.sock",
      },
    ]) {
      expect(parseConnectionSummary({ ...base, ...invalidSsh })).toBeNull();
    }
    expect(parseConnectionSummary({ ...base, type: "unknown" })).toBeNull();
    expect(parseConnectionSummary({ ...base, state: "bogus" })).toBeNull();
  });

  test("probeConnectionNow is a no-op while disconnected", () => {
    installBrowserGlobals(HangingWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge();
    expect(() => bridge.probeConnectionNow()).not.toThrow();
    expect(bridge.status).toBe("disconnected");
  });

  test("probeConnectionNow reconnects at once instead of waiting out the backoff", async () => {
    class ClosingWebSocket extends HangingWebSocket {
      static instances: ClosingWebSocket[] = [];

      constructor() {
        super();
        ClosingWebSocket.instances.push(this);
        queueMicrotask(() => {
          this.readyState = ClosingWebSocket.OPEN;
          this.onopen?.();
        });
      }
    }
    installBrowserGlobals(ClosingWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(50, 60_000);
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ClosingWebSocket.instances[0]);
    ClosingWebSocket.instances[0].close();
    expect(bridge.status).toBe("disconnected");
    expect(ClosingWebSocket.instances.length).toBe(1);

    bridge.probeConnectionNow();
    expect(bridge.status).toBe("connecting");
    expect(ClosingWebSocket.instances.length).toBe(2);
  });

  test("probeConnectionNow drops a socket that closed without a close event", async () => {
    class FrozenWebSocket extends HangingWebSocket {
      static instances: FrozenWebSocket[] = [];

      constructor() {
        super();
        FrozenWebSocket.instances.push(this);
        queueMicrotask(() => {
          this.readyState = FrozenWebSocket.OPEN;
          this.onopen?.();
        });
      }

      // Simulates the OS killing the socket while the page was frozen: the
      // readyState moves on but no close event is ever delivered.
      closeSilently() {
        this.readyState = FrozenWebSocket.CLOSED;
      }
    }
    installBrowserGlobals(FrozenWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(50, 1);
    bridge.connect();
    await Bun.sleep(1);
    sendHello(FrozenWebSocket.instances[0]);
    expect(bridge.status).toBe("connected");

    FrozenWebSocket.instances[0].closeSilently();
    bridge.probeConnectionNow();
    expect(bridge.status).toBe("disconnected");

    await Bun.sleep(10);
    expect(FrozenWebSocket.instances.length).toBe(2);
  });

  test("does not advance the client generation twice when a probe rejects during teardown", async () => {
    class ProbedWebSocket extends HangingWebSocket {
      static instance: ProbedWebSocket;
      sent: string[] = [];

      constructor() {
        super();
        ProbedWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ProbedWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(ProbedWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(50);
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ProbedWebSocket.instance);
    const generation = bridge.clientGeneration;

    // Simulate the frozen-page resume burst: a heartbeat probe goes out on
    // the zombie socket, then the delayed close event arrives. rejectPending
    // rejects the probe, whose handler must not force a second teardown.
    bridge.probeConnectionNow();
    expect(ProbedWebSocket.instance.sent.length).toBe(1);
    ProbedWebSocket.instance.onclose?.();
    await Bun.sleep(1);

    expect(bridge.clientGeneration).toBe(generation + 1);
  });

  for (const locale of ["en", "zh-CN"] as const) {
    test(`reconnect failures carry typed codes in ${locale}`, async () => {
      class OpeningWebSocket extends HangingWebSocket {
        static instance: OpeningWebSocket;

        constructor() {
          super();
          OpeningWebSocket.instance = this;
          queueMicrotask(() => {
            this.readyState = OpeningWebSocket.OPEN;
            this.onopen?.();
          });
        }
      }
      installBrowserGlobals(OpeningWebSocket as unknown as typeof WebSocket);
      installCatalog(locale, locale === "zh-CN" ? zhCN : {});
      try {
        const bridge = createTestBridge(50);
        const offline = await bridge.call("bridge.ping").catch((e) => e);
        expect(offline).toBeInstanceOf(BridgeError);
        expect(offline.code).toBe("not_connected");
        expect(offline.message).toBe(
          locale === "zh-CN"
            ? zhCN["not connected to bridge"]
            : "not connected to bridge",
        );

        bridge.connect();
        await Bun.sleep(1);
        sendHello(OpeningWebSocket.instance);
        const pending = bridge.call("bridge.ping").catch((e) => e);
        OpeningWebSocket.instance.onclose?.();
        const dropped = await pending;
        expect(dropped).toBeInstanceOf(BridgeError);
        expect(dropped.code).toBe("disconnected");
        expect(dropped.message).toBe(
          locale === "zh-CN"
            ? zhCN["bridge disconnected"]
            : "bridge disconnected",
        );
      } finally {
        installCatalog("en", {});
      }
    });
  }

  test("handleDisconnect stays idempotent once the socket is fully torn down", async () => {
    class OpeningWebSocket extends HangingWebSocket {
      static instance: OpeningWebSocket;

      constructor() {
        super();
        OpeningWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = OpeningWebSocket.OPEN;
          this.onopen?.();
        });
      }
    }
    installBrowserGlobals(OpeningWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(50);
    bridge.connect();
    await Bun.sleep(1);
    sendHello(OpeningWebSocket.instance);
    const generation = bridge.clientGeneration;

    OpeningWebSocket.instance.onclose?.();
    expect(bridge.clientGeneration).toBe(generation + 1);

    // A repeated teardown with no live socket must not advance the client
    // generation again: status handlers only fire on transitions, so
    // generation-scoped clients captured the first advance and would never
    // learn a second one.
    const internals = bridge as unknown as {
      handleDisconnect(ws: WebSocket | null, reason: BridgeFailure): void;
    };
    internals.handleDisconnect(null, {
      code: "disconnected",
      message: "stale repeated teardown",
    });
    expect(bridge.clientGeneration).toBe(generation + 1);
  });

  test("probeConnectionNow pings an open socket and stays connected on reply", async () => {
    class ProbedWebSocket extends HangingWebSocket {
      static instance: ProbedWebSocket;
      sent: string[] = [];

      constructor() {
        super();
        ProbedWebSocket.instance = this;
        queueMicrotask(() => {
          this.readyState = ProbedWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(ProbedWebSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(50);
    bridge.connect();
    await Bun.sleep(1);
    sendHello(ProbedWebSocket.instance);

    bridge.probeConnectionNow();
    expect(ProbedWebSocket.instance.sent.length).toBe(1);
    const ping = JSON.parse(ProbedWebSocket.instance.sent[0]);
    expect(ping.method).toBe("bridge.ping");

    ProbedWebSocket.instance.onmessage?.({
      data: JSON.stringify({ id: ping.id, result: { ok: true } }),
    } as MessageEvent);
    await Bun.sleep(5);
    expect(bridge.status).toBe("connected");
  });

  test("rejects malformed null or non-object RPC success replies as post-dispatch protocol errors", async () => {
    class MalformedReplySocket extends HangingWebSocket {
      static instance: MalformedReplySocket;
      sent: string[] = [];
      constructor() {
        super();
        MalformedReplySocket.instance = this;
        queueMicrotask(() => {
          this.readyState = MalformedReplySocket.OPEN;
          this.onopen?.();
        });
      }
      send(raw = "") {
        this.sent.push(raw);
      }
    }
    installBrowserGlobals(MalformedReplySocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(50);
    bridge.connect();
    await Bun.sleep(1);
    sendHello(MalformedReplySocket.instance);

    const callPromise = bridge.call("pane.send_input", {
      pane_id: "p1",
      text: "hello",
      keys: ["enter"],
    });
    const sent = JSON.parse(MalformedReplySocket.instance.sent[0]);
    MalformedReplySocket.instance.onmessage?.({
      data: JSON.stringify({ id: sent.id, result: null }),
    } as MessageEvent);

    let caught: unknown;
    try {
      await callPromise;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BridgeError);
    expect((caught as BridgeError).code).toBe("protocol");
    expect((caught as BridgeError).uncertainDelivery).toBe(true);
  });
});

describe("reconnect backoff", () => {
  test("doubles per failed attempt up to a cap, jittered downward", () => {
    expect(reconnectDelay(1500, 0, 1)).toBe(1500);
    expect(reconnectDelay(1500, 0, 0)).toBe(750);
    expect(reconnectDelay(1500, 1, 1)).toBe(3000);
    expect(reconnectDelay(1500, 3, 1)).toBe(12000);
    expect(reconnectDelay(1500, 10, 1)).toBe(30000);
    expect(reconnectDelay(1500, 1000, 0)).toBe(15000);
  });

  class CountingSocket extends HangingWebSocket {
    static instances: CountingSocket[] = [];
    constructor() {
      super();
      CountingSocket.instances.push(this);
    }
  }
  const refuse = (socket: CountingSocket) => {
    socket.readyState = WebSocket.CLOSED;
    socket.onclose?.({ code: 1006 });
  };
  const reconnectState = (bridge: Bridge) =>
    bridge as unknown as {
      reconnectAttempts: number;
      reconnectEnabled: boolean;
    };

  test("refused sockets back off and a hello resets the count", () => {
    CountingSocket.instances = [];
    installBrowserGlobals(CountingSocket as unknown as typeof WebSocket);
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: () => new Promise<Response>(() => {}),
    });
    const bridge = createTestBridge(60_000, 1000);
    bridge.connect();
    refuse(CountingSocket.instances[0]);
    expect(reconnectState(bridge).reconnectAttempts).toBe(1);
    // A return to the foreground reconnects without waiting out the delay.
    bridge.probeConnectionNow();
    expect(CountingSocket.instances).toHaveLength(2);
    refuse(CountingSocket.instances[1]);
    expect(reconnectState(bridge).reconnectAttempts).toBe(2);
    bridge.probeConnectionNow();
    const socket = CountingSocket.instances[2];
    socket.readyState = WebSocket.OPEN;
    sendHello(socket);
    expect(bridge.status).toBe("connected");
    expect(reconnectState(bridge).reconnectAttempts).toBe(0);
    // A drop of a working connection retries promptly.
    refuse(socket);
    expect(reconnectState(bridge).reconnectAttempts).toBe(0);
  });

  test("a refused socket with an ended session leaves for sign-in", async () => {
    CountingSocket.instances = [];
    installBrowserGlobals(CountingSocket as unknown as typeof WebSocket);
    const navigated = Promise.withResolvers<string>();
    Object.assign(location, { replace: navigated.resolve });
    const requested: string[] = [];
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async (url: string) => {
        requested.push(url);
        return new Response("unauthorized", { status: 401 });
      },
    });
    const bridge = createTestBridge(60_000, 1000);
    bridge.connect();
    refuse(CountingSocket.instances[0]);
    expect(await navigated.promise).toBe("/login");
    expect(requested).toEqual(["/api/health"]);
    expect(bridge.status).toBe("disconnected");
    expect(reconnectState(bridge).reconnectEnabled).toBe(false);
    expect(CountingSocket.instances).toHaveLength(1);
  });

  test("an unreachable server keeps reconnecting", async () => {
    CountingSocket.instances = [];
    installBrowserGlobals(CountingSocket as unknown as typeof WebSocket);
    let navigated = false;
    Object.assign(location, { replace: () => (navigated = true) });
    for (const answer of [
      () => Promise.reject(new TypeError("offline")),
      async () => new Response("bad gateway", { status: 502 }),
    ]) {
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        value: answer,
      });
      const bridge = createTestBridge(60_000, 1000);
      bridge.connect();
      refuse(CountingSocket.instances[CountingSocket.instances.length - 1]);
      await Bun.sleep(0);
      expect(reconnectState(bridge).reconnectEnabled).toBe(true);
      expect(navigated).toBe(false);
    }
  });
});

describe("one-way messages and protocol capabilities", () => {
  class RecordingSocket extends HangingWebSocket {
    static instance: RecordingSocket;
    sent: Record<string, unknown>[] = [];

    constructor(readonly url: string) {
      super();
      RecordingSocket.instance = this;
      this.readyState = HangingWebSocket.OPEN;
    }

    override send(payload?: string) {
      this.sent.push(JSON.parse(payload ?? "null"));
    }
  }
  const connect = (capabilities: Record<string, unknown>) => {
    installBrowserGlobals(RecordingSocket as unknown as typeof WebSocket);
    const bridge = createTestBridge(60_000);
    bridge.connect();
    const socket = RecordingSocket.instance;
    socket.onmessage?.({
      data: JSON.stringify({
        hello: true,
        bridge_protocol_version: 2,
        default_connection_id: "alpha",
        capabilities: { connection_id: true, ...capabilities },
      }),
    } as MessageEvent);
    expect(bridge.status).toBe("connected");
    return { bridge, socket, client: bridge.connection("alpha") };
  };
  const pendingCount = (bridge: Bridge) =>
    (bridge as unknown as { pending: Map<string, unknown> }).pending.size;

  test.each([1, 3])(
    "unreadable binary message %i recovers with a compatible transport",
    (magic) => {
      const { bridge, socket } = connect({ terminal_binary_frames: true });
      socket.onmessage?.({
        data: new Uint8Array([magic, 255]),
      } as MessageEvent);
      expect(bridge.status).toBe("disconnected");
      bridge.connect();
      const replacement = RecordingSocket.instance;
      expect(new URL(replacement.url).searchParams.has("enc")).toBe(
        magic !== 3,
      );
      replacement.onmessage?.({
        data: JSON.stringify({
          hello: true,
          bridge_protocol_version: 2,
          default_connection_id: "alpha",
          capabilities: { connection_id: true, terminal_binary_frames: true },
        }),
      } as MessageEvent);
      expect(
        bridge.connection("alpha").supports?.("terminal_binary_frames"),
      ).toBe(magic !== 1);
      socket.onmessage?.({ data: new Uint8Array([1]) } as MessageEvent);
      expect(bridge.status).toBe("connected");
    },
  );

  test("background pushes cannot hide a broken return path indefinitely", async () => {
    jest.useFakeTimers();
    try {
      const { bridge, socket } = connect({});
      for (let i = 0; i < 2; i++) {
        bridge.probeConnectionNow();
        expect(socket.sent[socket.sent.length - 1]?.method).toBe("bridge.ping");
        socket.onmessage?.({
          data: JSON.stringify({
            connection_id: "alpha",
            event: "collaboration.updated",
            data: {},
          }),
        } as MessageEvent);
        jest.advanceTimersByTime(6000);
        await Promise.resolve();
        expect(bridge.status).toBe(i === 0 ? "connected" : "disconnected");
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test("the scheduled heartbeat recovers a silent close without a focus event", () => {
    jest.useFakeTimers();
    try {
      const { bridge, socket } = connect({});
      socket.readyState = HangingWebSocket.CLOSED;
      jest.advanceTimersByTime(10000);
      expect(bridge.status).toBe("disconnected");
    } finally {
      jest.useRealTimers();
    }
  });

  test("high-RTT links scale heartbeat timeout so slow pongs do not drop the socket", async () => {
    jest.useFakeTimers();
    try {
      const { bridge, socket } = connect({});
      bridge.recentRoundTrips.push(2500, 2600, 2400);
      bridge.probeConnectionNow();
      const ping = socket.sent[socket.sent.length - 1];
      expect(ping?.method).toBe("bridge.ping");
      // Past the 6s baseline timeout, still well within the 12.5s adaptive window.
      jest.advanceTimersByTime(7000);
      await Promise.resolve();
      expect(bridge.status).toBe("connected");
      socket.onmessage?.({
        data: JSON.stringify({ id: ping?.id, result: { ok: true } }),
      } as MessageEvent);
      await Promise.resolve();
      expect(bridge.status).toBe("connected");
    } finally {
      jest.useRealTimers();
    }
  });

  test("a bridge that names no terminal capability offers none", () => {
    const { client } = connect({});
    expect(client.supports?.("terminal_input_pipeline")).toBe(false);
    expect(client.supports?.("terminal_frame_ack_notify")).toBe(false);
  });

  test("capabilities come from the hello, and only as `true`", () => {
    const { client } = connect({
      terminal_input_pipeline: true,
      terminal_frame_ack_notify: "yes",
    });
    expect(client.supports?.("terminal_input_pipeline")).toBe(true);
    expect(client.supports?.("terminal_frame_ack_notify")).toBe(false);
  });

  test("a one-way message has no id, no pending entry and no timer", () => {
    jest.useFakeTimers();
    try {
      const { bridge, socket, client } = connect({
        terminal_frame_ack_notify: true,
      });
      expect(
        client.notify?.("terminal.frame_ack", { terminal_id: "t1", seq: 3 }),
      ).toBe(true);
      expect(socket.sent).toEqual([
        {
          method: "terminal.frame_ack",
          params: { terminal_id: "t1", seq: 3 },
          connection_id: "alpha",
        },
      ]);
      expect(pendingCount(bridge)).toBe(0);
      // The request form keeps a pending entry and a 30 s deadline.
      const failures: string[] = [];
      client
        .call("terminal.frame_ack", { terminal_id: "t1", seq: 4 })
        .catch((error: BridgeError) => failures.push(error.code));
      expect(socket.sent[1]).toMatchObject({ id: expect.any(String) });
      expect(pendingCount(bridge)).toBe(1);
      jest.advanceTimersByTime(30_000);
      expect(pendingCount(bridge)).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a one-way message is refused by a stale client or a closed socket", () => {
    const { bridge, socket, client } = connect({});
    bridge.advanceActiveConnectionGeneration();
    expect(client.notify?.("terminal.frame_ack", { seq: 1 })).toBe(false);
    const fresh = bridge.connection("alpha");
    expect(fresh.notify?.("bridge.ping")).toBe(false);
    socket.readyState = HangingWebSocket.CLOSED;
    expect(fresh.notify?.("terminal.frame_ack", { seq: 1 })).toBe(false);
    expect(socket.sent).toEqual([]);
  });

  test("Round 5 F9: connection_changed_during_request RPC error maps to uncertain BridgeError(connection_changed, sent=true)", async () => {
    const { socket, client } = connect({});
    const callP = client.call("pane.send_input", {
      pane_id: "p1",
      text: "hello",
    });
    const req = socket.sent.at(-1) as { id: string };
    socket.onmessage?.({
      data: JSON.stringify({
        connection_id: "alpha",
        id: req.id,
        error: {
          code: "connection_changed_during_request",
          message: "Connection changed during request",
        },
      }),
    } as MessageEvent);
    let caught: unknown;
    try {
      await callP;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BridgeError);
    expect((caught as BridgeError).code).toBe("connection_changed");
    expect((caught as BridgeError).uncertainDelivery).toBe(true);
  });
});
