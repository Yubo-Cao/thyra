/**
 * The host-microphone stream (`terminal.remote_mic` or `/ws/mic`): a browser on another computer
 * speaks into a virtual PipeWire source on the Thyra host, which agents'
 * own voice input (Claude Code's `/voice`) records as the default mic.
 *
 * Browser to bridge: binary frames of 16 kHz mono signed 16-bit
 * little-endian PCM, any whole number of samples up to `MAX_FRAME_BYTES`.
 * Closing the channel or socket ends the stream.
 *
 * Bridge to browser: JSON text frames (`RemoteMicServerMessage`). Early PCM is
 * buffered for up to one second until `ready`, which the bridge sends once the virtual source is
 * the host's default; the browser holds the agent's voice key only then.
 *
 * Dictation (`mode=dictate` in the query) is for panes whose agent has no
 * voice input: a hidden Claude Code on the host records the source, and
 * `ready` waits until it does. The browser sends `{"type":"stop"}` as a text
 * frame, keeps streaming, and gets `transcript` before the bridge closes;
 * it then pastes the text into the pane.
 */

export const REMOTE_MIC_PATH = "/ws/mic";
export const REMOTE_MIC_STATUS_PATH = "/api/remote-mic";
export const REMOTE_MIC_SAMPLE_RATE = 16_000;
/** 10 ms frames keep latency low without flooding the socket. */
export const REMOTE_MIC_FRAME_SAMPLES = 160;
/** One second of audio: a frame larger than this is a protocol error. */
export const REMOTE_MIC_MAX_FRAME_BYTES = REMOTE_MIC_SAMPLE_RATE * 2;

/** Close codes the bridge uses so the page can explain the end. */
export const REMOTE_MIC_CLOSE = {
  /** Another page took the host microphone (newest stream wins). */
  superseded: 4100,
  /** The virtual source could not be created or failed. */
  failed: 4101,
  /** No audio arrived for too long. */
  idle: 4102,
  /** The bridge is shutting down. */
  shutdown: 4103,
} as const;

export type RemoteMicServerMessage =
  | { type: "ready"; source: string }
  | { type: "transcript"; text: string }
  | { type: "error"; message: string };

export type RemoteMicClientMessage = { type: "stop" };

export function parseRemoteMicClientMessage(
  text: string,
): RemoteMicClientMessage | null {
  try {
    const value = JSON.parse(text) as { type?: unknown } | null;
    return value?.type === "stop" ? { type: "stop" } : null;
  } catch {
    return null;
  }
}

export type RemoteMicStatus = {
  available: boolean;
  /** Why the host cannot offer it (no PipeWire tools, not Linux, disabled). */
  reason?: string;
  /** Connections whose panes run on this host; others cannot hear it. */
  connections: string[];
  /** Panes without their own voice input can dictate through Claude Code. */
  dictation?: boolean;
  /** The authorized prepare endpoint can warm a future take. */
  prepare?: boolean;
};

export function parseRemoteMicServerMessage(
  text: string,
): RemoteMicServerMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const message = value as Record<string, unknown>;
  if (message.type === "ready" && typeof message.source === "string")
    return { type: "ready", source: message.source };
  if (message.type === "transcript" && typeof message.text === "string")
    return { type: "transcript", text: message.text };
  if (message.type === "error" && typeof message.message === "string")
    return { type: "error", message: message.message };
  return null;
}

/** Whether a binary frame is well-formed PCM (whole samples, bounded). */
export function isRemoteMicFrame(byteLength: number): boolean {
  return (
    byteLength > 0 &&
    byteLength % 2 === 0 &&
    byteLength <= REMOTE_MIC_MAX_FRAME_BYTES
  );
}

/** Float samples in [-1, 1] to s16le bytes, clipping out-of-range input. */
export function floatToS16le(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index++) {
    const clamped = Math.max(-1, Math.min(1, samples[index]!));
    view.setInt16(
      index * 2,
      Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff),
      true,
    );
  }
  return bytes;
}

/** On the ordered bridge, tag each binary frame with its socket-local take.
 * The leading zero distinguishes it from a binary JSON RPC envelope. */
export const MIC_OP = { start: 1, audio: 2, stop: 3, close: 4 } as const;
export const MIC_HEADER_BYTES = 6;

export function micPacket(id: number, op: number, audio?: Uint8Array) {
  const bytes = new Uint8Array(MIC_HEADER_BYTES + (audio?.length ?? 0));
  bytes[1] = op;
  new DataView(bytes.buffer).setUint32(2, id);
  if (audio) bytes.set(audio, MIC_HEADER_BYTES);
  return bytes;
}
