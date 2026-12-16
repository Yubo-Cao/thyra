import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  decodeCompressedEnvelope,
  encodeCompressedEnvelope,
} from "../../server/src/bridge/compressed-envelope";
import {
  encodeRtcClose,
  encodeRtcMessage,
  RtcFrameDecoder,
} from "../../shared/rtcFrames";
import {
  Bridge,
  type BridgeTransport,
  type ConnectionStatus,
  RETIRED_SOCKET_MAX_MS,
} from "./api";
import { preferRtc, rtcOptedOut, rtcRetryDelay } from "./rtcPath";
import { RtcBridgeSocket } from "./rtcTransport";

const originalWebSocket = globalThis.WebSocket;
const originalLocation = Object.getOwnPropertyDescriptor(
  globalThis,
  "location",
);

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static created: FakeSocket[] = [];

  readyState = FakeSocket.CONNECTING;
  bufferedAmount = 0;
  sent: string[] = [];
  closedWith: number | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;

  constructor() {
    FakeSocket.created.push(this);
  }

  open() {
    this.readyState = FakeSocket.OPEN;
    return this;
  }

  receive(message: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  hello(extra: Record<string, unknown> = {}) {
    this.receive({
      hello: true,
      bridge_protocol_version: 2,
      default_connection_id: "local",
      capabilities: { connection_id: true },
      ...extra,
    });
  }

  lastCall() {
    return JSON.parse(this.sent[this.sent.length - 1]!) as {
      id: string;
      method: string;
    };
  }

  close(code = 1000) {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.closedWith = code;
    this.onclose?.({ code });
  }

  send(data: string) {
    this.sent.push(data);
  }
}

const bridges: Bridge[] = [];

function connectedBridge() {
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { protocol: "https:", host: "thyra.example" },
  });
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  FakeSocket.created = [];
  const bridge = new Bridge(1000, 60_000, false);
  bridges.push(bridge);
  const statuses: ConnectionStatus[] = [];
  const transports: BridgeTransport[] = [];
  const hellos: unknown[] = [];
  let swaps = 0;
  bridge.onStatus((status) => statuses.push(status));
  bridge.onTransport((transport) => transports.push(transport));
  bridge.onHello((hello) => hellos.push(hello));
  bridge.onSocketSwap(() => swaps++);
  bridge.connect();
  const ws = FakeSocket.created[0]!.open();
  ws.hello({ rtc: true });
  return {
    bridge,
    ws,
    statuses,
    transports,
    hellos,
    swaps: () => swaps,
  };
}

afterEach(() => {
  bridges.splice(0).forEach((bridge) => bridge.disconnect());
  globalThis.WebSocket = originalWebSocket;
  if (originalLocation)
    Object.defineProperty(globalThis, "location", originalLocation);
  else Reflect.deleteProperty(globalThis, "location");
});

describe("bridge socket swap", () => {
  test("binary streaming waits for the adopted peer's first round trip", () => {
    const { bridge } = connectedBridge();
    const original = bridge.binaryChannel();
    expect(original?.current()).toBe(true);
    const peer = new FakeSocket().open();
    bridge.adoptSocket(peer as unknown as WebSocket, "p2p");
    peer.hello();
    expect(original?.current()).toBe(false);
    expect(bridge.binaryChannel()).toBeNull();
    bridge.recentRoundTrips.push(15);
    const channel = bridge.binaryChannel();
    expect(channel?.current()).toBe(true);
    bridge.disconnect();
    expect(channel?.current()).toBe(false);
  });

  test("moves to the adopted socket without leaving connected", async () => {
    const { bridge, ws, statuses, transports, hellos, swaps } =
      connectedBridge();
    expect(bridge.hello?.rtc).toBe(true);
    // A call is in flight on the WebSocket when the channel opens.
    const owed = bridge.call("bridge.status");
    const owedId = ws.lastCall().id;
    const channel = new FakeSocket().open();
    expect(bridge.adoptSocket(channel as unknown as WebSocket, "p2p")).toBe(
      true,
    );
    expect(bridge.transport).toBe("p2p");
    expect(transports).toEqual(["p2p"]);
    channel.hello();
    expect(hellos).toHaveLength(2);
    expect(swaps()).toBe(1);

    // New requests use the channel.
    const ping = bridge.call("bridge.ping");
    const pingCall = channel.lastCall();
    expect(pingCall.method).toBe("bridge.ping");
    channel.receive({ id: pingCall.id, result: { ok: true } });
    expect(await ping).toEqual({ ok: true });

    // Pushes on the old socket are dropped; its owed reply still lands,
    // and then it closes.
    let events = 0;
    bridge.onEvent(() => events++);
    ws.receive({
      connection_id: "local",
      event: "x",
      data: { type: "x" },
    });
    expect(events).toBe(0);
    expect(ws.closedWith).toBeNull();
    ws.receive({ id: owedId, result: { clients: 1 } });
    expect(await owed).toEqual({ clients: 1 });
    expect(ws.closedWith).toBe(1000);

    expect(statuses).toEqual(["disconnected", "connecting", "connected"]);
  });

  test("a slow owed call survives the swap; only a dead socket's is failed", async () => {
    jest.useFakeTimers();
    try {
      const { bridge, ws } = connectedBridge();
      // No timeout of its own, as for a worktree being created.
      const slow = bridge.call("bridge.status", {}, { timeoutMs: null });
      const slowId = ws.lastCall().id;
      const lost = bridge.call("bridge.status", {}, { timeoutMs: null });
      const failure = lost.catch((error: Error) => error.message);
      const channel = new FakeSocket().open();
      const send = channel.send.bind(channel);
      channel.send = (data) => {
        send(data);
        const call = JSON.parse(data) as { id: string; method: string };
        // Keep the heartbeat on the new transport answered.
        if (call.method === "bridge.ping")
          channel.receive({ id: call.id, result: { ok: true } });
      };
      bridge.adoptSocket(channel as unknown as WebSocket, "p2p");
      channel.hello();
      // Well past the RPC timeout that used to fail it as "disconnected".
      jest.advanceTimersByTime(45_000);
      expect(ws.closedWith).toBeNull();
      ws.receive({ id: slowId, result: { ok: true } });
      expect(await slow).toEqual({ ok: true });
      expect(bridge.status).toBe("connected");
      // The other reply never comes: the old socket is not kept for good.
      expect(ws.closedWith).toBeNull();
      jest.advanceTimersByTime(RETIRED_SOCKET_MAX_MS);
      expect(ws.closedWith).toBe(1000);
      expect(await failure).toContain("disconnected");
      expect(bridge.status).toBe("connected");
    } finally {
      jest.useRealTimers();
    }
  });

  test("a dropped channel falls back to a WebSocket reconnect", () => {
    const { bridge, statuses, transports } = connectedBridge();
    const channel = new FakeSocket().open();
    bridge.adoptSocket(channel as unknown as WebSocket, "p2p");
    channel.hello();
    channel.close(1006);
    expect(statuses[statuses.length - 1]).toBe("disconnected");
    bridge.connect();
    expect(transports).toEqual(["p2p", "websocket"]);
    expect(FakeSocket.created[FakeSocket.created.length - 1]).not.toBe(channel);
  });

  test("a channel without its hello is abandoned", async () => {
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { protocol: "https:", host: "thyra.example" },
    });
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    FakeSocket.created = [];
    const bridge = new Bridge(20, 60_000, false);
    bridges.push(bridge);
    bridge.connect();
    FakeSocket.created[0]!.open().hello({ rtc: true });
    const channel = new FakeSocket().open();
    bridge.adoptSocket(channel as unknown as WebSocket, "p2p");
    await Bun.sleep(40);
    expect(channel.closedWith).toBe(4000);
    expect(bridge.status).toBe("disconnected");
  });

  test("adopts only while connected", () => {
    const { bridge } = connectedBridge();
    bridge.disconnect();
    expect(
      bridge.adoptSocket(
        new FakeSocket().open() as unknown as WebSocket,
        "p2p",
      ),
    ).toBe(false);
  });
});

describe("rtc path policy", () => {
  test("opt-out by query or storage, opt back in by query", () => {
    expect(rtcOptedOut("", null)).toBe(false);
    expect(rtcOptedOut("?rtc=0", null)).toBe(true);
    expect(rtcOptedOut("", "off")).toBe(true);
    expect(rtcOptedOut("?rtc=1", "off")).toBe(false);
  });

  test("keeps a better WebSocket and rejects a one-way RTC path", () => {
    expect(preferRtc(null, [])).toBe(false);
    expect(preferRtc(90, [])).toBe(true);
    expect(preferRtc(245, [180, 190, 2000])).toBe(false);
    expect(preferRtc(80, [180, 190, 2000])).toBe(true);
    expect(preferRtc(55, [30])).toBe(true);
  });

  test("retries after 30 seconds, 2 minutes, then every 10 minutes", () => {
    expect([0, 1, 2, 3, 4, 9].map(rtcRetryDelay)).toEqual([
      0, 30_000, 120_000, 600_000, 600_000, 600_000,
    ]);
  });
});

describe("rtc bridge socket", () => {
  function fakePeer() {
    const sent: Uint8Array[] = [];
    const channel = {
      binaryType: "blob",
      readyState: "open",
      bufferedAmount: 0,
      onmessage: null as ((event: { data: unknown }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      send(data: Uint8Array) {
        sent.push(data);
      },
      close() {
        this.readyState = "closed";
      },
    };
    const pc = {
      connectionState: "connected",
      onconnectionstatechange: null as (() => void) | null,
      close() {},
    };
    const socket = new RtcBridgeSocket(
      pc as unknown as RTCPeerConnection,
      channel as unknown as RTCDataChannel,
    );
    const deliver = (chunk: Uint8Array) =>
      channel.onmessage?.({ data: chunk.slice().buffer });
    return { socket, channel, pc, sent, deliver };
  }

  test("an open channel with no ping reply times out", async () => {
    jest.useFakeTimers();
    try {
      globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
      const { socket, deliver } = fakePeer();
      const ping = socket.probe();
      encodeRtcMessage('{"hello":true}').forEach(deliver);
      jest.advanceTimersByTime(5000);
      expect(await ping).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test("a round-trip probe consumes only its reply and keeps hello for adoption", async () => {
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const { socket, deliver, channel } = fakePeer();
    const ping = socket.probe();
    encodeRtcMessage('{"hello":true}').forEach(deliver);
    encodeRtcMessage('{"id":"rtc-probe","result":{"ok":true}}').forEach(
      deliver,
    );
    expect(await ping).toBeGreaterThanOrEqual(0);
    const got: unknown[] = [];
    socket.onmessage = (event) => got.push(event.data);
    expect(got).toEqual(['{"hello":true}']);
    socket.onmessage = null;
    const failed = socket.probe();
    channel.onclose?.();
    expect(await failed).toBeNull();
  });

  test("a queued RTC hello cannot put fresh attach requests on the retiring socket", async () => {
    const { bridge, ws } = connectedBridge();
    bridge.probeConnectionNow();
    const { socket, deliver, sent } = fakePeer();
    const receive = (message: object) =>
      encodeRtcMessage(JSON.stringify(message)).forEach(deliver);
    receive({
      hello: true,
      bridge_protocol_version: 2,
      default_connection_id: "local",
      capabilities: { connection_id: true },
    });
    let attached: Promise<unknown> | undefined;
    bridge.onSocketSwap(() => {
      attached = bridge.call("terminal.attach", { terminal_id: "t1" });
    });
    bridge.adoptSocket(socket as unknown as WebSocket, "p2p");
    ws.close(1006);
    await Promise.resolve();
    expect(bridge.status).toBe("connected");
    const message = new RtcFrameDecoder().push(sent[0]!);
    if (message?.kind !== "message" || typeof message.data !== "string")
      throw new Error("missing attach");
    const { id } = JSON.parse(message.data);
    receive({ id, connection_id: "local", result: { ok: true } });
    expect(await attached).toEqual({ ok: true });
  });

  test("keeps messages until onmessage is set and reassembles chunks", () => {
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const { socket, deliver, channel } = fakePeer();
    expect(channel.binaryType).toBe("arraybuffer");
    const big = JSON.stringify({ terminal: { bytes: "b".repeat(100_000) } });
    encodeRtcMessage('{"hello":true}').forEach(deliver);
    encodeRtcMessage(big).forEach(deliver);
    const got: Array<string | ArrayBuffer> = [];
    socket.onmessage = (event) => got.push(event.data);
    expect(got).toEqual(['{"hello":true}', big]);
  });

  test("preserves binary ArrayBuffer frames end-to-end without UTF-8 corruption", () => {
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const { socket, deliver } = fakePeer();
    const raw = new Uint8Array([0x01, 0xff, 0xfe, 0x00, 0x80, 0xab, 0xcd]);
    encodeRtcMessage(raw).forEach(deliver);
    const got: Array<string | ArrayBuffer> = [];
    socket.onmessage = (event) => got.push(event.data);
    expect(got).toHaveLength(1);
    expect(got[0]).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(got[0] as ArrayBuffer)).toEqual(raw);
  });

  test("sends chunks and reports close codes like a WebSocket", () => {
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const { socket, sent, deliver } = fakePeer();
    socket.send("x".repeat(40_000));
    const decoder = new RtcFrameDecoder();
    const decoded = sent.map((chunk) => decoder.push(chunk)).filter(Boolean);
    expect(decoded).toEqual([{ kind: "message", data: "x".repeat(40_000) }]);
    const pcm = new Uint8Array([0, 2, 0, 0, 0, 1, 128, 255]);
    socket.send(pcm);
    expect(decoder.push(sent[sent.length - 1]!)).toEqual({
      kind: "message",
      data: pcm,
    });
    const closes: number[] = [];
    socket.onclose = (event) => closes.push(event.code);
    deliver(encodeRtcClose(4001, "Session ended"));
    expect(closes).toEqual([4001]);
    expect(socket.readyState).toBe(FakeSocket.CLOSED);
    expect(() => socket.send("late")).toThrow();
  });

  test("a failed peer connection closes the socket", () => {
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const { socket, pc } = fakePeer();
    const closes: number[] = [];
    socket.onclose = (event) => closes.push(event.code);
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.();
    expect(closes).toEqual([1006]);
  });

  test("handles bidirectional 0x03 compressed JSON envelopes over WebRTC P2P", async () => {
    const { bridge, ws } = connectedBridge();
    const owed = bridge.call("bridge.status");
    const owedId = ws.lastCall().id;

    const peer = new FakeSocket().open();
    const sentRaw: Array<string | Uint8Array> = [];
    (peer as unknown as { send: (d: string | Uint8Array) => void }).send = (
      data,
    ) => {
      sentRaw.push(data);
    };
    bridge.adoptSocket(peer as unknown as WebSocket, "p2p");

    // Server sends Zstd-compressed 0x03 hello over WebRTC.
    const helloWire = encodeCompressedEnvelope(
      JSON.stringify({
        hello: true,
        bridge_protocol_version: 2,
        default_connection_id: "local",
        capabilities: {
          connection_id: true,
          compressed_envelope: true,
          terminal_binary_zstd: true,
        },
        padding: "x".repeat(200),
      }),
      new Set(["zstd", "deflate"]),
    )!;
    (peer.onmessage as unknown as (ev: { data: ArrayBuffer }) => void)({
      data: helloWire.slice().buffer,
    });
    expect(bridge.hello?.capabilities.compressed_envelope).toBe(true);

    // Client sends large RPC over WebRTC -> compressed synchronously as 0x03.
    const bigPrompt =
      "Analyze server/src/bridge/terminal-frame-stream.ts ".repeat(20);
    const rpcPromise = bridge.call("terminal.input", {
      terminal_id: "t1",
      data: bigPrompt,
    });
    const lastSent = sentRaw[sentRaw.length - 1]!;
    expect(lastSent).toBeInstanceOf(Uint8Array);
    expect((lastSent as Uint8Array)[0]).toBe(3);
    const decodedReq = JSON.parse(
      decodeCompressedEnvelope(lastSent as Uint8Array),
    ) as { id: string; method: string };
    expect(decodedReq.method).toBe("terminal.input");

    // Server replies with Zstd-compressed 0x03 envelope.
    const replyWire = encodeCompressedEnvelope(
      JSON.stringify({
        id: decodedReq.id,
        connection_id: "local",
        result: { ok: true, echo: "ok ".repeat(80) },
      }),
      new Set(["zstd", "deflate"]),
    )!;
    (peer.onmessage as unknown as (ev: { data: ArrayBuffer }) => void)({
      data: replyWire.slice().buffer,
    });
    expect(await rpcPromise).toMatchObject({ ok: true });

    // Owed reply on retired WebSocket also decodes 0x03 compressed envelopes.
    const owedWire = encodeCompressedEnvelope(
      JSON.stringify({
        id: owedId,
        result: { clients: 2, pad: "a".repeat(200) },
      }),
      new Set(["zstd", "deflate"]),
    )!;
    (ws.onmessage as unknown as (ev: { data: ArrayBuffer }) => void)({
      data: owedWire.slice().buffer,
    });
    expect(await owed).toMatchObject({ clients: 2 });
    expect(ws.closedWith).toBe(1000);
  });
});
