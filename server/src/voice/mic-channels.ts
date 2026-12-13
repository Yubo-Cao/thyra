import { MIC_HEADER_BYTES, MIC_OP } from "../../../shared/remoteMic";
import type { RemoteMic } from "./remote-mic";

type Stream = ReturnType<RemoteMic["open"]>;
type Grant = { id: number; expires: number; open: () => Stream | null };

/**
 * One pending permission and one live take per authenticated bridge socket.
 * Older clients confirm after authorization. A confirmed press can also
 * consume its grant immediately after the ordered reply.
 */
export function createMicChannels() {
  const grants = new WeakMap<object, Grant>();
  const live = new WeakMap<object, { id: number; stream: Stream }>();
  let next = 0;
  function start(socket: object, id: number) {
    const grant = grants.get(socket);
    if (grant?.id !== id) return;
    grants.delete(socket);
    if (performance.now() > grant.expires) return;
    const stream = grant.open();
    if (stream) live.set(socket, { id, stream });
  }
  return {
    start,
    grant(socket: object, open: (id: number) => Stream | null) {
      const id = ++next >>> 0;
      grants.set(socket, {
        id,
        expires: performance.now() + 5000,
        open: () => open(id),
      });
      return id;
    },
    receive(socket: object, bytes: Uint8Array) {
      if (bytes.length < MIC_HEADER_BYTES) return;
      const op = bytes[1];
      const id = new DataView(bytes.buffer, bytes.byteOffset).getUint32(2);
      if (op === MIC_OP.start) return start(socket, id);
      const take = live.get(socket);
      if (take?.id !== id) return;
      if (op === MIC_OP.audio)
        take.stream.audio(bytes.subarray(MIC_HEADER_BYTES));
      else if (op === MIC_OP.stop) take.stream.control('{"type":"stop"}');
      else if (op === MIC_OP.close) {
        live.delete(socket);
        void take.stream.close();
      }
    },
    ended(socket: object, id: number) {
      if (live.get(socket)?.id === id) live.delete(socket);
    },
    disconnect(socket: object) {
      grants.delete(socket);
      const take = live.get(socket);
      live.delete(socket);
      void take?.stream.close();
    },
  };
}
