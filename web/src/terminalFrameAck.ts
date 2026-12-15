import type { ConnectionClient } from "./api";
import { encodeBinaryTerminalAck } from "./terminalBinaryCodec";

type FrameAckClient = Pick<
  ConnectionClient,
  "call" | "supports" | "notify" | "sendBinary"
> &
  Partial<Pick<ConnectionClient, "connectionId" | "serverRuntimeGeneration">>;

/**
 * Tells the bridge a frame arrived, which makes room for the next one in the
 * viewer's frame window. Sent as a compact binary 0x02 frame when the bridge
 * supports binary frames, falling back to one-way JSON notify and then RPC.
 * An acknowledgement that is lost is covered by the bridge's own
 * acknowledgement timeout.
 */
export function acknowledgeTerminalFrame(
  client: FrameAckClient,
  terminalId: string,
  seq: number,
): void {
  if (
    client.supports?.("terminal_binary_frames") &&
    client.sendBinary &&
    client.connectionId
  ) {
    const encoded = encodeBinaryTerminalAck({
      connection_id: client.connectionId,
      terminal_id: terminalId,
      seq,
      ...(client.serverRuntimeGeneration !== null &&
      client.serverRuntimeGeneration !== undefined
        ? { connection_generation: client.serverRuntimeGeneration }
        : {}),
    });
    if (encoded && client.sendBinary(encoded)) return;
  }
  const params = { terminal_id: terminalId, seq };
  if (
    client.supports?.("terminal_frame_ack_notify") &&
    client.notify?.("terminal.frame_ack", params)
  )
    return;
  void client.call("terminal.frame_ack", params).catch(() => {});
}

/**
 * Asks the bridge to restart a terminal's stream from a full frame. This
 * stays a request on every bridge: it is rare, and its retry timer covers a
 * lost one.
 */
export function requestTerminalResync(
  client: FrameAckClient,
  terminalId: string,
  disableBinary = false,
): void {
  if (disableBinary) {
    void client
      .call("terminal.stream", {
        terminal_id: terminalId,
        binary: false,
        resync: true,
      })
      .catch(() => {});
    return;
  }
  void client
    .call("terminal.frame_ack", { terminal_id: terminalId, resync: true })
    .catch(() => {});
}
