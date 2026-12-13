import { MIC_OP, micPacket } from "../../../shared/remoteMic";
import { bridge, type ConnectionClient, type ProtocolClient } from "../api";
import { remoteMicUrl } from "./remoteMicProtocol";

export type MicSocket = {
  readonly readyState: number;
  readonly bufferedAmount: number;
  onmessage: ((event: MessageEvent) => unknown) | null;
  onclose: ((event: CloseEvent) => unknown) | null;
  close(): void;
  send(data: string | Uint8Array<ArrayBuffer>): void;
};

/** Use the existing ordered transport. A public socket still negotiating
 * a direct path can be retired at any time, so keep that take independent. */
export function openMicSocket(
  client: ConnectionClient,
  terminalId: string,
  dictate = false,
): MicSocket {
  if (!client.isCurrent()) throw new DOMException("Cancelled", "AbortError");
  const { connectionId } = client;
  const link = bridge.binaryChannel();
  const hello = bridge.hello;
  if (
    !link ||
    bridge.activeConnectionId !== connectionId ||
    hello?.capabilities.remote_mic_channel !== true ||
    (bridge.transport === "websocket" && (hello.rtc || hello.direct_origin))
  ) {
    return new WebSocket(
      remoteMicUrl(location, connectionId, terminalId, dictate),
    );
  }

  const immediate = hello.capabilities.remote_mic_start === true;
  let channel: number | undefined;
  let closed = false;
  const unlisten: (() => void)[] = [];
  const finish = (code: number, reason = "") => {
    if (closed) return;
    closed = true;
    for (const off of unlisten) off();
    socket.onclose?.(new CloseEvent("close", { code, reason }));
  };
  const send = (op: number, audio?: Uint8Array) => {
    if (channel === undefined || closed) return;
    if (!link.current()) return finish(1006);
    try {
      link.send(micPacket(channel, op, audio));
    } catch {
      finish(1006);
    }
  };
  const socket: MicSocket = {
    onmessage: null,
    onclose: null,
    get readyState() {
      return closed
        ? WebSocket.CLOSED
        : channel === undefined
          ? WebSocket.CONNECTING
          : WebSocket.OPEN;
    },
    get bufferedAmount() {
      return link.bufferedAmount();
    },
    send(data) {
      if (typeof data === "string") send(MIC_OP.stop);
      else send(MIC_OP.audio, data);
    },
    close() {
      send(MIC_OP.close);
      finish(1000);
    },
  };
  unlisten.push(
    bridge.onControl((event) => {
      if (
        event.type !== "remote_mic" ||
        channel === undefined ||
        event.channel !== channel
      )
        return;
      if (typeof event.code === "number") finish(event.code, event.reason);
      else if (typeof event.message === "string")
        socket.onmessage?.(
          new MessageEvent("message", { data: event.message }),
        );
    }),
    bridge.onSocketSwap(() => finish(1006)),
    bridge.onStatus((status) => {
      if (status !== "connected") finish(1006);
    }),
  );
  const rpc: ProtocolClient = client;
  void rpc
    .call("terminal.remote_mic", {
      terminal_id: terminalId,
      mode: dictate ? "dictate" : "agent",
      ...(immediate ? { start: true } : {}),
    })
    .then(
      (result) => {
        if (!Number.isInteger(result?.channel)) return finish(1006);
        // The user may have left the pane during authorization. Close only
        // this take, on the very same transport that issued the request.
        if (closed) {
          if (immediate && link.current()) {
            try {
              link.send(micPacket(result.channel, MIC_OP.close));
            } catch {}
          }
          return;
        }
        channel = result.channel;
        if (!immediate) send(MIC_OP.start);
      },
      (error: unknown) =>
        finish(4101, error instanceof Error ? error.message : String(error)),
    );
  return socket;
}
