import { LoaderCircle, Mic, MicVocal, Square } from "lucide-react";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { RemoteMicStatus } from "../../../shared/remoteMic";
import type { ConnectionClient } from "../api";
import { t } from "../i18n";
import { shortcutMatches, shortcutTitle } from "../shortcutPreferences";
import {
  REMOTE_MIC_HOLD_MS,
  REMOTE_MIC_REPEAT_MS,
  REMOTE_MIC_TAIL_MS,
  type RemoteMicSession,
} from "../voice/remoteMicProtocol";
import "./TerminalRemoteMic.css";
import { IconButton } from "./ui/IconButton";
import { keyboardOverlayOpen } from "./ui/overlayState";

export type RemoteMicPhase = "idle" | "starting" | "recording" | "stopping";
export type TerminalRemoteMic = ReturnType<typeof useTerminalRemoteMic>;

const delay = (ms: number) =>
  new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/**
 * The host microphone for one terminal pane: the `terminal.remoteMic`
 * shortcut (Ctrl+M) streams this computer's microphone to the Thyra host's
 * virtual default source and holds the agent's voice key in the pane
 * (Claude Code's hold-mode `voice:pushToTalk`) by repeating it the way a
 * held key auto-repeats. Hold mode, unlike tap mode, starts with text
 * already in the prompt. The second press keeps streaming briefly so the
 * last words reach the host, lets go of the key (the agent stops and
 * inserts or sends), then releases the mic.
 *
 * Panes whose agent has no voice input (Codex, Cursor, a shell) dictate
 * instead: a hidden Claude Code on the host transcribes the stream, and the
 * text is pasted into the pane. So do panes on another computer, whose agent
 * cannot hear the host microphone. Where the host cannot dictate, the
 * shortcut runs `fallback` (Thyra's own voice typing) instead.
 *
 * Starting needs this pane to hold the keyboard focus; once recording, the
 * shortcut stops it from anywhere. Leaving the pane, unmounting or losing
 * the stream stops it too.
 */
export function useTerminalRemoteMic({
  enabled,
  container,
  client,
  assertInputAllowed,
  terminalId,
  pressVoiceKey,
  dictate,
  insertText,
  fallback,
  onError,
}: {
  /** The active pane, and the caller may type into it. */
  enabled: boolean;
  container: HTMLElement | null;
  client: ConnectionClient;
  assertInputAllowed: () => void;
  terminalId: () => string | null;
  pressVoiceKey: (terminalId: string) => Promise<void>;
  /** The pane's agent has no voice input of its own: dictate and paste. */
  dictate: boolean;
  insertText: (text: string) => Promise<void>;
  /** Used where the host microphone cannot serve the pane. */
  fallback: () => void;
  onError: (message: string) => void;
}) {
  const { connectionId } = client;
  const [phase, setPhase] = useState<RemoteMicPhase>("idle");
  const [level, setLevel] = useState(0);
  const [offered, setOffered] = useState(false);
  const [retry, setRetry] = useState(0);
  const phaseRef = useRef<RemoteMicPhase>("idle");
  const sessionRef = useRef<RemoteMicSession | null>(null);
  /** Stops repeating the voice key, which lets go of it. */
  const releaseRef = useRef<(() => void) | null>(null);
  const runRef = useRef(0);
  const starting = useRef<AbortController | null>(null);
  /** The running stream dictates (pastes) instead of holding a key. */
  const dictatingRef = useRef(false);
  /** The host's last answer, read synchronously inside the key press. */
  const statusRef = useRef<RemoteMicStatus | null>(null);
  const latest = useRef({
    client,
    assertInputAllowed,
    terminalId,
    pressVoiceKey,
    dictate,
    insertText,
    fallback,
    onError,
  });
  latest.current = {
    client,
    assertInputAllowed,
    terminalId,
    pressVoiceKey,
    dictate,
    insertText,
    fallback,
    onError,
  };

  useEffect(() => {
    if (!enabled || phase !== "idle") return;
    let current = true;
    void (async () => {
      const { remoteMicStatus, prepareRemoteMic } = await import(
        "../voice/remoteMic"
      );
      const status = await remoteMicStatus();
      if (!current) return;
      statusRef.current = status;
      const terminal = latest.current.terminalId();
      const dictating = !status.connections?.includes(connectionId) || dictate;
      const canStream = status.available && (!dictating || !!status.dictation);
      setOffered(canStream);
      if (status.prepare && canStream && terminal)
        await prepareRemoteMic(connectionId, terminal, dictating);
    })().catch(() => undefined);
    return () => {
      current = false;
    };
  }, [connectionId, dictate, enabled, phase, retry]);

  const set = (next: RemoteMicPhase) => {
    phaseRef.current = next;
    setPhase(next);
    if (next === "idle") setLevel(0);
  };

  const pressKey = async (terminal: string) => {
    try {
      await latest.current.pressVoiceKey(terminal);
      return true;
    } catch (error) {
      latest.current.onError(
        error instanceof Error ? error.message : String(error),
      );
      return false;
    }
  };

  /**
   * Press the voice key now and again every REMOTE_MIC_REPEAT_MS until the
   * returned function runs, like a held key. A failed press stops the
   * repeat and reports through `onFail`.
   */
  const holdKey = (terminal: string, onFail: () => void) => {
    let held = true;
    let timer = 0;
    const press = async () => {
      if (!held) return;
      const sentAt = performance.now();
      if (await pressKey(terminal)) {
        // Count the RPC round trip toward the repeat interval. Adding it
        // to every interval can release hold mode on a slower connection.
        if (held)
          timer = window.setTimeout(
            press,
            Math.max(0, REMOTE_MIC_REPEAT_MS - (performance.now() - sentAt)),
          );
      } else if (held) {
        held = false;
        onFail();
      }
    };
    void press();
    return () => {
      held = false;
      window.clearTimeout(timer);
    };
  };

  const releaseKey = () => {
    releaseRef.current?.();
    releaseRef.current = null;
  };

  const finish = useCallback(async () => {
    if (phaseRef.current !== "recording") return;
    const run = runRef.current;
    set("stopping");
    // The last syllables are still on their way to the host.
    await delay(REMOTE_MIC_TAIL_MS);
    if (runRef.current !== run) return;
    if (dictatingRef.current) {
      const session = sessionRef.current;
      try {
        const text = (await session?.transcribe())?.trim();
        if (text && runRef.current === run)
          await latest.current.insertText(text);
      } catch (error) {
        if (runRef.current !== run) return;
        latest.current.onError(
          error instanceof Error ? error.message : String(error),
        );
      }
      if (runRef.current === run) {
        sessionRef.current = null;
        set("idle");
      }
      return;
    }
    // The agent stops once the repeats stop; keep the source up meanwhile.
    releaseKey();
    await delay(REMOTE_MIC_HOLD_MS);
    if (runRef.current !== run) return;
    const session = sessionRef.current;
    sessionRef.current = null;
    await session?.stop();
    if (runRef.current === run) set("idle");
  }, []);

  const cancelStart = useCallback(() => {
    runRef.current++;
    starting.current?.abort();
    starting.current = null;
    releaseKey();
    sessionRef.current?.cancel();
    sessionRef.current = null;
    set("idle");
  }, []);

  const start = useCallback(() => {
    const terminal = latest.current.terminalId();
    if (!terminal) {
      latest.current.onError(t("No active pane"));
      return;
    }
    const status = statusRef.current;
    const { client, assertInputAllowed } = latest.current;
    const { connectionId } = client;
    // An agent on another computer cannot hear the host microphone, so the
    // host transcribes and pastes, whatever the agent is.
    const local = status
      ? status.connections?.includes(connectionId)
      : connectionId === "local";
    const dictating = !local || latest.current.dictate;
    if (status && (!status.available || (dictating && !status.dictation))) {
      setRetry((n) => n + 1);
      latest.current.fallback();
      return;
    }
    dictatingRef.current = dictating;
    // Created inside the key press, so the browser lets it play.
    let context: AudioContext;
    try {
      context = new AudioContext({ latencyHint: "interactive" });
    } catch (error) {
      latest.current.onError(
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    const run = ++runRef.current;
    const controller = new AbortController();
    starting.current = controller;
    set("starting");
    // Loaded on first use, like voice typing.
    void import("../voice/remoteMic")
      .then(({ startRemoteMic }) => {
        controller.signal.throwIfAborted();
        assertInputAllowed();
        return startRemoteMic({
          client,
          signal: controller.signal,
          terminalId: terminal,
          context,
          dictate: dictating,
          onLevel: (value) => {
            if (runRef.current === run) setLevel(value);
          },
          onEnd: (message) => {
            if (runRef.current !== run) return;
            latest.current.onError(message);
            // Let go of the key too, so the agent stops recording.
            releaseKey();
            sessionRef.current = null;
            set("idle");
          },
        });
      })
      .then(
        async (session) => {
          if (runRef.current !== run) {
            session.cancel();
            return;
          }
          starting.current = null;
          sessionRef.current = session;
          if (dictating) {
            set("recording");
            return;
          }
          releaseRef.current = holdKey(terminal, () => {
            if (runRef.current !== run) return;
            if (phaseRef.current === "recording") void finish();
            else cancelStart();
          });
          set("recording");
        },
        (error: unknown) => {
          void context.close().catch(() => undefined);
          if (runRef.current !== run) return;
          starting.current = null;
          set("idle");
          latest.current.onError(
            error instanceof Error ? error.message : String(error),
          );
        },
      );
  }, [cancelStart, finish]);

  const toggle = useCallback(() => {
    const current = phaseRef.current;
    if (current === "idle") start();
    else if (current === "starting") cancelStart();
    else if (current === "recording") void finish();
  }, [cancelStart, finish, start]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (!shortcutMatches(event, "terminal.remoteMic")) return;
      const busy = phaseRef.current !== "idle";
      if (!busy) {
        const focused =
          !!container && container.contains(document.activeElement);
        if (!enabled || !focused || keyboardOverlayOpen()) return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) toggle();
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () =>
      window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [container, enabled, toggle]);

  // Leaving the pane ends the dictation as the second press would.
  useEffect(() => {
    if (enabled) return;
    if (phaseRef.current === "recording") void finish();
    else if (phaseRef.current === "starting") cancelStart();
  }, [cancelStart, enabled, finish]);

  useEffect(
    () => () => {
      if (phaseRef.current === "recording") void finish();
      else cancelStart();
    },
    [cancelStart, finish],
  );

  return {
    phase,
    level,
    toggle,
    cancel: cancelStart,
    offered: enabled && offered,
    dictating: dictatingRef.current,
  };
}

/** The host control is separate from Thyra's own voice typing button. */
export function TerminalRemoteMicButton({
  mic,
  iconSize = 14,
  className,
}: {
  mic: TerminalRemoteMic;
  iconSize?: number;
  className?: string;
}) {
  const pressed = useRef<number | null>(null);
  if (!mic.offered) return null;
  return (
    <IconButton
      className={className}
      label={shortcutTitle(t("Host microphone"), "terminal.remoteMic")}
      aria-pressed={mic.phase !== "idle"}
      disabled={mic.phase === "stopping"}
      icon={<MicVocal size={iconSize} />}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        if (mic.phase === "idle") {
          pressed.current = event.pointerId;
          event.currentTarget.setPointerCapture(event.pointerId);
        }
        mic.toggle();
      }}
      onPointerUp={() => {
        pressed.current = null;
      }}
      onPointerCancel={(event) => {
        if (pressed.current !== event.pointerId) return;
        pressed.current = null;
        mic.cancel();
      }}
      onClick={(event) => {
        // Keyboard and assistive technology activate without pointer down.
        if (event.detail === 0) mic.toggle();
      }}
    />
  );
}

/** A small badge over the pane while the host microphone is live. */
export function TerminalRemoteMicIndicator({
  mic,
}: {
  mic: TerminalRemoteMic;
}) {
  if (mic.phase === "idle") return null;
  const label =
    mic.phase === "starting"
      ? t("Starting the host microphone…")
      : mic.phase === "stopping"
        ? mic.dictating
          ? t("Transcribing with Claude Code…")
          : t("Sending to the agent…")
        : t("Host microphone on");
  return (
    <div
      className={`terminal-remote-mic is-${mic.phase}`}
      role="status"
      aria-live="polite"
      style={{ "--remote-mic-level": mic.level } as CSSProperties}
    >
      <span className="terminal-remote-mic-icon" aria-hidden="true">
        {mic.phase === "recording" ? (
          <Mic size={14} />
        ) : (
          <LoaderCircle size={14} className="terminal-remote-mic-spin" />
        )}
      </span>
      <span className="terminal-remote-mic-label">{label}</span>
      {mic.phase !== "stopping" ? (
        <IconButton
          size="sm"
          label={shortcutTitle(
            mic.phase === "starting"
              ? t("Cancel")
              : mic.dictating
                ? t("Stop and paste into the pane")
                : t("Stop and send to the agent"),
            "terminal.remoteMic",
          )}
          icon={<Square size={12} />}
          onMouseDown={(event) => event.preventDefault()}
          onClick={mic.toggle}
        />
      ) : null}
    </div>
  );
}
