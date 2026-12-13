import {
  parseRemoteMicServerMessage,
  REMOTE_MIC_STATUS_PATH,
  REMOTE_MIC_MAX_FRAME_BYTES,
  type RemoteMicStatus,
} from "../../../shared/remoteMic";
import type { ConnectionClient } from "../api";
import { t } from "../i18n";
import {
  type RemoteMicCallbacks,
  type RemoteMicSession,
  remoteMicCloseMessage,
  remoteMicUrl,
} from "./remoteMicProtocol";
import { openMicSocket, type MicSocket } from "./remoteMicChannel";
import workletUrl from "./remoteMicCapture.worklet.ts?worker&url";

const READY_TIMEOUT_MS = 8_000;
/** Dictation may first start the host's hidden Claude Code. */
const DICTATE_READY_TIMEOUT_MS = 45_000;
const TRANSCRIPT_TIMEOUT_MS = 30_000;

export async function remoteMicStatus(): Promise<RemoteMicStatus> {
  const response = await fetch(REMOTE_MIC_STATUS_PATH, {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) return { available: false, connections: [] };
  return (await response.json()) as RemoteMicStatus;
}

export async function prepareRemoteMic(
  connectionId: string,
  terminalId: string,
  dictate: boolean,
) {
  const query = new URL(
    remoteMicUrl(location, connectionId, terminalId, dictate),
  ).search;
  await fetch(REMOTE_MIC_STATUS_PATH + query, {
    method: "POST",
    credentials: "same-origin",
  });
}

function microphoneError(error: unknown): Error {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return new Error(
      t(
        "Microphone access was denied. Allow it for this site in the browser, then try again.",
      ),
    );
  if (name === "NotFoundError")
    return new Error(t("This computer has no microphone."));
  return error instanceof Error ? error : new Error(String(error));
}

/** Open the stream and wait until the host made its source the default. */
function connect(socket: MicSocket, timeoutMs: number): Promise<MicSocket> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      socket.close();
      reject(new Error(t("The host microphone did not start in time.")));
    }, timeoutMs);
    let failure = "";
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      const message = parseRemoteMicServerMessage(event.data);
      if (message?.type === "error") failure = message.message;
      if (message?.type !== "ready") return;
      window.clearTimeout(timer);
      socket.onmessage = null;
      socket.onclose = null;
      resolve(socket);
    };
    socket.onclose = (event) => {
      window.clearTimeout(timer);
      reject(
        new Error(
          failure ||
            event.reason ||
            t(
              "The host microphone is not available for this pane. It works for panes on the Thyra host when you may type into them.",
            ),
        ),
      );
    };
  });
}

/**
 * Stream this computer's microphone to the Thyra host's virtual source.
 * `context` is created during the key press so it may start audio. Resolves
 * once the host plays the stream as its default microphone.
 */
export async function startRemoteMic(
  options: {
    client: ConnectionClient;
    terminalId: string;
    context: AudioContext;
    /** Transcribe on the host instead of the pane's agent listening. */
    dictate?: boolean;
    signal: AbortSignal;
  } & RemoteMicCallbacks,
): Promise<RemoteMicSession> {
  const { context } = options;
  const { signal } = options;
  let stream: MediaStream | undefined;
  let socket: MicSocket | undefined;
  let abandoned = false;
  const abort = () => {
    abandoned = true;
    socket?.close();
    for (const track of stream?.getTracks() ?? []) track.stop();
    void context.close().catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia)
      throw new Error(
        t(
          "The host microphone needs a secure origin (HTTPS or localhost) with microphone access.",
        ),
      );
    // The bridge checks pane permissions and locality. Request capture,
    // load the worklet and prepare the host concurrently on the first press.
    socket = openMicSocket(options.client, options.terminalId, options.dictate);
    const [media, ready] = await Promise.all([
      navigator.mediaDevices
        .getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        })
        .then(
          (value) => {
            if (abandoned) {
              for (const track of value.getTracks()) track.stop();
              throw new DOMException("Cancelled", "AbortError");
            }
            stream = value;
            return value;
          },
          (error: unknown) => {
            throw microphoneError(error);
          },
        ),
      connect(
        socket,
        options.dictate ? DICTATE_READY_TIMEOUT_MS : READY_TIMEOUT_MS,
      ),
      context.audioWorklet.addModule(workletUrl),
      context.resume(),
    ]);
    signal.throwIfAborted();
    return capture(options, media, ready);
  } catch (error) {
    abort();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function capture(
  callbacks: RemoteMicCallbacks & { context: AudioContext },
  stream: MediaStream,
  socket: MicSocket,
): RemoteMicSession {
  const { context } = callbacks;
  const source = context.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(context, "thyra-remote-mic-capture", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
  });
  const mute = context.createGain();
  mute.gain.value = 0;
  source.connect(node);
  // The worklet outputs silence; routing it keeps the graph pulling audio.
  node.connect(mute).connect(context.destination);

  let released = false;
  let nextLevelAt = 0;
  let flushed: (() => void) | null = null;
  /** Waiting for the host's transcript. */
  let answer: {
    resolve: (text: string) => void;
    reject: (error: Error) => void;
  } | null = null;
  let failure = "";
  socket.onmessage = (event) => {
    if (typeof event.data !== "string") return;
    const message = parseRemoteMicServerMessage(event.data);
    if (message?.type === "error") failure = message.message;
    if (message?.type !== "transcript" || !answer) return;
    const done = answer;
    answer = null;
    release();
    done.resolve(message.text);
  };
  const resume = () => {
    if (!released && context.state !== "running" && !document.hidden)
      void context.resume().catch(() => undefined);
  };
  context.addEventListener("statechange", resume);
  document.addEventListener("visibilitychange", resume);

  const release = () => {
    if (released) return;
    released = true;
    context.removeEventListener("statechange", resume);
    document.removeEventListener("visibilitychange", resume);
    node.port.onmessage = null;
    socket.onclose = null;
    socket.onmessage = null;
    source.disconnect();
    node.disconnect();
    for (const track of stream.getTracks()) track.stop();
    void context.close().catch(() => undefined);
    socket.close();
    flushed?.();
  };

  node.port.onmessage = (
    event: MessageEvent<
      | { type: "frame"; pcm: Uint8Array<ArrayBuffer>; rms: number }
      | { type: "flushed" }
    >,
  ) => {
    const message = event.data;
    if (message.type === "flushed") {
      flushed?.();
      return;
    }
    // Bound queued audio if the uplink stalls. A second of stale speech
    // would already exceed the host pacer's burst budget.
    if (
      socket.readyState === WebSocket.OPEN &&
      socket.bufferedAmount < REMOTE_MIC_MAX_FRAME_BYTES
    )
      socket.send(message.pcm);
    // Keep the terminal render rate independent of PCM packet frequency.
    const now = performance.now();
    if (now >= nextLevelAt) {
      callbacks.onLevel(Math.min(1, message.rms * 4));
      nextLevelAt = now + 30;
    }
  };
  socket.onclose = (event) => {
    if (released) return;
    release();
    const message = failure || remoteMicCloseMessage(event.code, event.reason);
    if (answer) {
      const done = answer;
      answer = null;
      done.reject(new Error(message));
      return;
    }
    callbacks.onEnd(message);
  };
  // It may have closed while the worklet loaded.
  if (socket.readyState !== WebSocket.OPEN) {
    release();
    throw new Error(t("The connection to the host microphone was lost."));
  }

  return {
    async stop() {
      if (released) return;
      await new Promise<void>((resolve) => {
        flushed = resolve;
        node.port.postMessage({ type: "flush" });
        window.setTimeout(resolve, 200);
      });
      flushed = null;
      release();
    },
    transcribe() {
      if (released)
        return Promise.reject(
          new Error(t("The connection to the host microphone was lost.")),
        );
      return new Promise<string>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          answer = null;
          release();
          reject(new Error(t("The host did not finish transcribing in time.")));
        }, TRANSCRIPT_TIMEOUT_MS);
        answer = {
          resolve: (text) => {
            window.clearTimeout(timer);
            resolve(text);
          },
          reject: (error) => {
            window.clearTimeout(timer);
            reject(error);
          },
        };
        socket.send(JSON.stringify({ type: "stop" }));
      });
    },
    cancel() {
      answer?.reject(new DOMException("Cancelled", "AbortError"));
      answer = null;
      release();
    },
  };
}
