import type { RemoteMicStatus } from "../../../shared/protocol/generated";
import {
  isRemoteMicFrame,
  REMOTE_MIC_CLOSE,
  REMOTE_MIC_MAX_FRAME_BYTES,
  REMOTE_MIC_SAMPLE_RATE,
  parseRemoteMicClientMessage,
  type RemoteMicServerMessage,
} from "../../../shared/remoteMic";
import { thyraEnv } from "../config/environment";
import type { Logger } from "../utils/logger";
import type { ClaudeTranscriber, TranscriberTake } from "./claude-transcriber";

/**
 * The host microphone a remote browser speaks into (see shared/remoteMic.ts).
 *
 * While a page streams, `pw-cat` plays its PCM as a PipeWire node of class
 * `Audio/Source` named `thyra_remote_mic`, and that node is made the
 * configured default source, so any recorder that opens the default mic
 * (Claude Code's `arecord` or native capture) hears the remote speaker. The
 * node exists only while `pw-cat` runs: when the stream ends, the previous
 * configured default is written back. Writable viewers may keep the
 * silent node warm between presses. A crashed bridge leaves no node behind (`pw-cat`
 * exits on end of input), only the configured name, which WirePlumber skips
 * while the node is absent.
 *
 * One page streams at a time: the newest wins, and the previous page is told
 * (`REMOTE_MIC_CLOSE.superseded`). That suits moving between computers,
 * where the old page may still be open.
 */

export const REMOTE_MIC_SOURCE = "thyra_remote_mic";
const CONFIGURED_KEY = "default.configured.audio.source";
const DEFAULT_KEY = "default.audio.source";
/** Silence kept queued ahead of the clock so the node never runs dry. */
const LEAD_MS = 30;
/** Audio further ahead than this is dropped rather than delayed. */
const MAX_AHEAD_MS = 1_000;
const PACE_INTERVAL_MS = 10;
/** How long WirePlumber may take to switch the default to the new node. */
const DEFAULT_SWITCH_TIMEOUT_MS = 3_000;
const DEFAULT_POLL_MS = 10;
/** A streaming page that sends nothing for this long is closed. */
const IDLE_TIMEOUT_MS = 15_000;
const STATUS_TTL_MS = 30_000;
const STANDBY_MS = 30_000;

export type RemoteMicRun = (
  argv: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

export type RemoteMicPlayer = {
  write(bytes: Uint8Array): void;
  /** Close its input; `pw-cat` plays what is queued and exits. */
  end(): void;
  kill(): void;
  exited: Promise<number>;
};

export type RemoteMicPeer = {
  send(message: string): void;
  close(code: number, reason: string): void;
};

export type RemoteMicDeps = {
  run: RemoteMicRun;
  monitor?: (update: (line: string) => void, ended: () => void) => () => void;
  spawn: (argv: string[]) => RemoteMicPlayer;
  /** Synchronous runner for process exit, where nothing can be awaited. */
  runSync: (argv: string[]) => void;
  which: (command: string) => string | null;
  platform: string;
  env: Record<string, string | undefined>;
  logger: Pick<Logger, "info" | "warn" | "debug">;
  now?: () => number;
  /** Dictation for panes whose agent has no voice input of its own. */
  transcriber?: Pick<
    ClaudeTranscriber,
    "available" | "begin" | "stop" | "prepare"
  >;
};

/**
 * Feeds the player in real time: client audio is written as it arrives, and
 * silence tops the queue up to `LEAD_MS` ahead of the clock whenever the
 * network falls behind. Audio that would put the queue more than
 * `MAX_AHEAD_MS` ahead (a burst after a stall) is dropped to bound latency.
 */
export class PcmPacer {
  private startedAt = 0;
  private written = 0;

  constructor(
    private readonly rate = REMOTE_MIC_SAMPLE_RATE,
    private readonly leadMs = LEAD_MS,
    private readonly maxAheadMs = MAX_AHEAD_MS,
  ) {}

  private due(now: number) {
    return Math.floor(
      ((now - this.startedAt + this.leadMs) * this.rate) / 1000,
    );
  }

  /** The initial lead of silence. */
  start(now: number): Uint8Array {
    this.startedAt = now;
    this.written = 0;
    return this.tick(now) ?? new Uint8Array(0);
  }

  /** Client PCM to write now, or null when it would add too much delay. */
  push(bytes: Uint8Array, now: number): Uint8Array | null {
    const samples = bytes.byteLength >> 1;
    const limit = this.due(now) + (this.maxAheadMs * this.rate) / 1000;
    if (this.written + samples > limit) return null;
    this.written += samples;
    return bytes;
  }

  /** Do not pass a queued burst from one speaker to another. */
  backlogged(now: number) {
    return this.written > this.due(now) + (this.rate * PACE_INTERVAL_MS) / 1000;
  }

  /** Silence that keeps the lead, or null when the queue is full enough. */
  tick(now: number): Uint8Array | null {
    const missing = this.due(now) - this.written;
    // Spend one tick of the lead on jitter before inserting silence
    // between speech frames. The remaining lead covers two ticks.
    const jitter = Math.floor(
      (this.rate * Math.min(PACE_INTERVAL_MS, this.leadMs / 3)) / 1000,
    );
    if (missing <= jitter) return null;
    this.written += missing;
    // After suspend the player has already run dry. Do not replay
    // minutes of silence or allocate a buffer the size of the pause.
    const lead = Math.ceil((this.rate * this.leadMs) / 1000);
    return new Uint8Array(Math.min(missing, lead) * 2);
  }
}

/** The `pw-cat` command that plays stdin as the virtual source node. */
export function playerCommand(source = REMOTE_MIC_SOURCE): string[] {
  return [
    "pw-cat",
    "--playback",
    "--raw",
    "--latency",
    "10ms",
    "--rate",
    String(REMOTE_MIC_SAMPLE_RATE),
    "--channels",
    "1",
    "--channel-map",
    "mono",
    "--format",
    "s16",
    "-P",
    // always-process: consume input in real time even before a recorder
    // links, so queued audio never goes stale.
    `{ media.class = "Audio/Source", node.name = "${source}", node.description = "Thyra remote microphone", priority.session = 0, node.autoconnect = false, node.always-process = true }`,
    "-",
  ];
}

/** The JSON value `pw-metadata` printed for `key`, or null when unset. */
export function parseMetadataValue(output: string, key: string): string | null {
  for (const line of output.split("\n")) {
    const match = /key:'([^']*)' value:'(.*)' type:'[^']*'\s*$/.exec(line);
    if (match && match[1] === key) return match[2]!;
  }
  return null;
}

/** The node name in a default-node metadata value (`{ "name": "..." }`). */
export function metadataNodeName(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as { name?: unknown };
    return typeof parsed.name === "string" ? parsed.name : null;
  } catch {
    return null;
  }
}

const readMetadataArgv = (key: string) => [
  "pw-metadata",
  "-n",
  "default",
  "0",
  key,
];
const writeMetadataArgv = (key: string, value: string) => [
  "pw-metadata",
  "-n",
  "default",
  "0",
  key,
  value,
  "Spa:String:JSON",
];
const deleteMetadataArgv = (key: string) => [
  "pw-metadata",
  "-n",
  "default",
  "-d",
  "0",
  key,
];
const sourceValue = (name: string) => JSON.stringify({ name });

export type RemoteMicAvailability = Pick<
  RemoteMicStatus,
  "available" | "reason" | "dictation"
>;

type Session = {
  peer: RemoteMicPeer;
  state: "starting" | "streaming" | "finishing" | "closed";
  /** Set for a dictation stream: the hidden Claude Code's take. */
  dictate: boolean;
  take: TranscriberTake | null;
  collecting: Promise<unknown> | null;
  cancelled: ReturnType<typeof Promise.withResolvers<void>>;
  player: RemoteMicPlayer | null;
  pacer: PcmPacer;
  timer: ReturnType<typeof setInterval> | null;
  lastAudioAt: number;
  pending: Uint8Array | null;
  pendingLength: number;
  firstAudio: boolean;
  /** The configured default before this stream; undefined until read. */
  previous: string | null | undefined;
  /** Whether this stream wrote the configured default. */
  switched: boolean;
  teardown: Promise<void> | null;
};

export function createRemoteMic(deps: RemoteMicDeps) {
  const now = deps.now ?? (() => performance.now());
  const { logger } = deps;
  let cachedStatus: { at: number; value: RemoteMicAvailability } | null = null;
  let active: Session | null = null;
  let stopped = false;
  let owner: Session | null = null;
  let viewers = 0;
  const deadPlayers = new WeakSet<RemoteMicPlayer>();
  let stopMonitor: (() => void) | undefined;
  let configured: string | undefined;
  let effective: string | undefined;
  let changed = Promise.withResolvers<void>();
  // No poll processes on the warm path. On EOF, unrecognized removals or
  // hosts without a line-buffered monitor, fall back to fresh reads.
  function resetMonitor() {
    stopMonitor?.();
    stopMonitor = undefined;
    configured = effective = undefined;
    changed.resolve();
    changed = Promise.withResolvers<void>();
  }

  function watchDefaults() {
    if (stopMonitor || !deps.monitor) return;
    try {
      stopMonitor = deps.monitor((line) => {
        if (line.startsWith("remove:") || line.startsWith("delete")) {
          configured = effective = undefined;
        } else if (line.startsWith("update: id:0 ")) {
          if (line.includes("key:'" + CONFIGURED_KEY + "'"))
            configured = parseMetadataValue(line, CONFIGURED_KEY) ?? undefined;
          else if (line.includes("key:'" + DEFAULT_KEY + "'"))
            effective = parseMetadataValue(line, DEFAULT_KEY) ?? undefined;
          else return;
        } else return;
        changed.resolve();
        changed = Promise.withResolvers<void>();
      }, resetMonitor);
    } catch {
      /* pw-metadata without stdbuf still works */
    }
  }
  let standby: {
    player: RemoteMicPlayer;
    pacer: PcmPacer;
    timer: ReturnType<typeof setInterval>;
  } | null = null;
  // A timer can expire even while setup is waiting for the transcriber
  // or metadata. A replacement must not share the retiring node's name.
  let retiring = Promise.resolve();
  let retiringPlayer: RemoteMicPlayer | null = null;
  const cleanups = new Set<Promise<void>>();
  // Setup and teardown of successive streams run in order, so a new stream
  // reads the default its predecessor restored.
  let chain: Promise<void> = Promise.resolve();
  const serial = (task: () => Promise<void>) => {
    const next = chain.then(task, task);
    chain = next.catch(() => undefined);
    return next;
  };

  async function readMetadata(key: string): Promise<string | null> {
    const { code, stdout, stderr } = await deps.run(readMetadataArgv(key));
    if (code !== 0)
      throw new Error(`pw-metadata failed: ${stderr.trim() || code}`);
    return parseMetadataValue(stdout, key);
  }

  async function runChecked(argv: string[]) {
    const { code, stderr } = await deps.run(argv);
    if (code !== 0)
      throw new Error(`${argv[0]} failed: ${stderr.trim() || code}`);
  }

  async function availability(): Promise<RemoteMicAvailability> {
    const setting = thyraEnv("REMOTE_MIC", deps.env)?.trim().toLowerCase();
    if (setting && ["0", "off", "false", "no"].includes(setting))
      return {
        available: false,
        reason: "The host microphone is turned off (THYRA_REMOTE_MIC).",
      };
    if (deps.platform !== "linux")
      return {
        available: false,
        reason: "The host microphone needs a Linux host with PipeWire.",
      };
    const missing = ["pw-cat", "pw-metadata"].filter((c) => !deps.which(c));
    if (missing.length)
      return {
        available: false,
        reason: `The host has no ${missing.join(" or ")} (PipeWire tools).`,
      };
    if (
      cachedStatus &&
      (now() - cachedStatus.at < STATUS_TTL_MS || (configured && effective))
    )
      return cachedStatus.value;
    let value: RemoteMicAvailability;
    try {
      await readMetadata(DEFAULT_KEY);
      value = { available: true };
    } catch (error) {
      value = {
        available: false,
        reason: `PipeWire is not reachable on the host: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    if (value.available)
      value = {
        ...value,
        dictation: deps.transcriber?.available().available ?? false,
      };
    cachedStatus = { at: now(), value };
    return value;
  }

  function send(session: Session, message: RemoteMicServerMessage) {
    if (session.state === "closed") return;
    try {
      session.peer.send(JSON.stringify(message));
    } catch {}
  }

  function write(session: Session, bytes: Uint8Array | null) {
    if (!bytes || bytes.byteLength === 0 || !session.player) return;
    try {
      session.player.write(bytes);
    } catch (error) {
      fail(session, error);
    }
  }

  function pcm(session: Session, bytes: Uint8Array) {
    const audio = session.pacer.push(bytes, now());
    if (!audio) return;
    write(session, audio);
    if (session.firstAudio) {
      logger.debug("mic first PCM");
      session.firstAudio = false;
    }
  }

  function fail(session: Session, error: unknown) {
    if (session.state === "closed") return;
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("host microphone failed", { error: message });
    send(session, { type: "error", message });
    end(session, REMOTE_MIC_CLOSE.failed, "host microphone failed");
  }

  /** Close the page's socket and restore the host; idempotent. */
  function end(session: Session, code: number, reason: string) {
    if (session.state !== "closed") {
      session.state = "closed";
      try {
        session.peer.close(code, reason);
      } catch {}
    }
    return teardown(session);
  }

  function teardown(session: Session): Promise<void> {
    if (session.teardown) return session.teardown;
    session.state = "closed";
    session.pending = null;
    session.cancelled.resolve();
    const take = session.take;
    session.take = null;
    if (take) session.collecting = take.cancel().catch(() => undefined);
    if (active === session) active = null;
    if (session.timer) clearInterval(session.timer);
    session.timer = null;
    const release = serial(async () => {
      // Setup may have started the clock after the socket closed.
      if (session.timer) clearInterval(session.timer);
      session.timer = null;
      const player = session.player;
      session.player = null;
      const reusable = player && !stopped && !deadPlayers.has(player);
      // A direct handoff can keep both the device and the original restore
      // value. The successor owns restoration even if cancelled immediately.
      if (
        reusable &&
        active &&
        !active.dictate &&
        !session.pacer.backlogged(now()) &&
        session.switched &&
        metadataNodeName(configured ?? null) === REMOTE_MIC_SOURCE &&
        metadataNodeName(effective ?? null) === REMOTE_MIC_SOURCE
      ) {
        active.previous = session.previous;
        active.switched = true;
        session.switched = false;
        owner = active;
        park(player, session.pacer);
        return;
      }
      let restored = false;
      try {
        restored = await restoreDefault(session);
      } catch (error) {
        logger.warn("host microphone could not restore the default source", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (owner === session) owner = null;
      if (player) {
        if (
          restored &&
          reusable &&
          !stopped &&
          (viewers || active) &&
          session.previous &&
          metadataNodeName(session.previous)
        )
          park(player, session.pacer);
        else retire(player);
      }
      if (!standby && !active) resetMonitor();
      logger.info("host microphone stopped", { standby: !!standby, viewers });
    });
    // Neither a slow stdin drain nor the old editor handoff owns the
    // default-source lock. A new press only needs exclusive node ownership.
    const done = release.then(async () => {
      await Promise.all([retiring, session.collecting?.catch(() => undefined)]);
    });
    session.teardown = done;
    cleanups.add(done);
    void done.finally(() => cleanups.delete(done));
    return session.teardown;
  }

  async function restoreDefault(session: Session) {
    if (!session.switched) return false;
    // Leave a default someone chose while the stream ran.
    const current = metadataNodeName(await readMetadata(CONFIGURED_KEY));
    if (current !== REMOTE_MIC_SOURCE) return false;
    configured = effective = undefined;
    await runChecked(
      session.previous
        ? writeMetadataArgv(CONFIGURED_KEY, session.previous)
        : deleteMetadataArgv(CONFIGURED_KEY),
    );
    return true;
  }

  function retire(player: RemoteMicPlayer) {
    retiringPlayer = player;
    retiring = stopPlayer(player).finally(() => {
      if (retiringPlayer === player) retiringPlayer = null;
    });
  }

  async function stopPlayer(player: RemoteMicPlayer) {
    try {
      player.end();
    } catch {}
    let timer: ReturnType<typeof setTimeout> | null = null;
    const exited = await Promise.race([
      player.exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 1_000);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!exited) {
      try {
        player.kill();
      } catch {}
      await player.exited;
    }
  }

  function takeStandby() {
    const output = standby;
    if (output) clearInterval(output.timer);
    standby = null;
    return output;
  }

  function discardStandby() {
    const output = takeStandby();
    // pw-cat can be blocked reading the pipe. Stop feeding it, close
    // stdin and reap it just as we do for a completed recording.
    if (output) retire(output.player);
    if (!active) resetMonitor();
    return retiring;
  }

  function spawnPlayer() {
    const player = deps.spawn(playerCommand());
    // One listener per process, including when the same player is used for
    // many takes. No closed peers are retained by the exit promise.
    void player.exited.then((code) => {
      deadPlayers.add(player);
      if (standby?.player === player) {
        takeStandby();
        if (!active) resetMonitor();
      }
      if (active?.player === player) {
        active.player = null;
        fail(active, new Error(`pw-cat exited (${code})`));
      }
    });
    return player;
  }

  function park(player: RemoteMicPlayer, pacer: PcmPacer) {
    if (deadPlayers.has(player)) return;
    let last = now();
    let until = last + STANDBY_MS;
    const timer = setInterval(() => {
      const time = now();
      if (time - last > 1000 || (!viewers && time >= until)) {
        void discardStandby();
        return;
      }
      last = time;
      if (viewers) until = time + STANDBY_MS;
      try {
        const silence = pacer.tick(time);
        if (silence) player.write(silence);
      } catch {
        void discardStandby();
      }
    }, PACE_INTERVAL_MS);
    standby = { player, pacer, timer };
  }

  async function prepare(dictate: boolean) {
    if (stopped || active) return;
    const status = await availability();
    if (
      !status.available ||
      stopped ||
      active ||
      (dictate && !status.dictation)
    )
      return;
    if (dictate)
      void deps.transcriber?.prepare().catch((error: unknown) => {
        logger.debug("transcriber warmup failed", { error: String(error) });
      });
    await serial(async () => {
      if (stopped || active || standby) return;
      await retiring;
      const [configured, effective] = await Promise.all([
        readMetadata(CONFIGURED_KEY),
        readMetadata(DEFAULT_KEY),
      ]);
      const name = metadataNodeName(configured);
      // An unconfigured host could auto-select even a low priority virtual
      // source. Only prepare alongside an explicitly selected, present mic.
      if (
        !name ||
        name === REMOTE_MIC_SOURCE ||
        name !== metadataNodeName(effective) ||
        active ||
        stopped
      )
        return;
      watchDefaults();
      const player = spawnPlayer();
      const pacer = new PcmPacer();
      park(player, pacer);
      try {
        player.write(pacer.start(now()));
      } catch (error) {
        discardStandby();
        throw error;
      }
    });
  }

  async function setup(session: Session) {
    // The page may close at any await below.
    const closed = () => session.state === "closed";
    const status = await availability();
    if (!status.available) throw new Error(status.reason);
    if (closed()) return;
    if (session.dictate) {
      if (!status.dictation || !deps.transcriber)
        throw new Error("dictation is not available");
      // A cold launch can take seconds. Leave the desk mic alone until
      // the transcriber is warm, and let another page interrupt the wait.
      await Promise.race([
        deps.transcriber.prepare(),
        session.cancelled.promise,
      ]);
      if (closed()) return;
    }
    if (!session.switched) {
      const previous = configured ?? (await readMetadata(CONFIGURED_KEY));
      if (closed()) return;
      // A name left by a crashed bridge is not worth restoring.
      session.previous =
        metadataNodeName(previous) === REMOTE_MIC_SOURCE ? null : previous;
    }
    // A completed take can drain in standby. If the next speaker arrives
    // in the middle of a burst, discard that audio before switching.
    if (standby?.pacer.backlogged(now())) void discardStandby();
    const warm = takeStandby();
    if (!warm) {
      // Never wait out the graceful drain deadline on a new press.
      if (retiringPlayer) {
        try {
          retiringPlayer.kill();
        } catch {}
      }
      await retiring;
      if (closed()) return;
    }
    watchDefaults();
    const player = warm?.player ?? spawnPlayer();
    session.player = player;
    if (warm) session.pacer = warm.pacer;
    if (!warm) write(session, session.pacer.start(now()));
    if (closed()) return;
    session.timer = setInterval(() => {
      if (session.state === "closed") return;
      if (
        session.state === "streaming" &&
        now() - session.lastAudioAt > IDLE_TIMEOUT_MS
      ) {
        void end(session, REMOTE_MIC_CLOSE.idle, "no audio");
        return;
      }
      write(session, session.pacer.tick(now()));
    }, PACE_INTERVAL_MS);
    logger.debug("mic player primed", { warm: !!warm });
    if (!session.switched) {
      session.switched = true;
      owner = session;
      await runChecked(
        writeMetadataArgv(CONFIGURED_KEY, sourceValue(REMOTE_MIC_SOURCE)),
      );
    }
    // Recorders open the effective default, which WirePlumber moves to the
    // node once it appears.
    const deadline = now() + DEFAULT_SWITCH_TIMEOUT_MS;
    while (
      metadataNodeName(effective ?? (await readMetadata(DEFAULT_KEY))) !==
      REMOTE_MIC_SOURCE
    ) {
      if (closed()) return;
      if (now() > deadline)
        throw new Error(
          "PipeWire did not make the host microphone the default source",
        );
      const wake = Promise.withResolvers<void>();
      const timer = setTimeout(wake.resolve, DEFAULT_POLL_MS);
      await Promise.race([
        wake.promise,
        changed.promise,
        session.cancelled.promise,
      ]);
      clearTimeout(timer);
      if (metadataNodeName(effective ?? null) !== REMOTE_MIC_SOURCE)
        effective = undefined;
    }
    logger.debug("mic default switched");
    if (closed()) return;
    if (session.dictate) {
      if (!deps.transcriber) throw new Error("dictation is not available");
      const take = await deps.transcriber.begin();
      if (closed()) {
        session.collecting = take.cancel().catch(() => undefined);
        return;
      }
      session.take = take;
    }
  }

  /** The page asked to stop a dictation: transcribe and hand back the text. */
  async function finishDictation(session: Session) {
    const take = session.take;
    if (session.state !== "streaming" || !take) return;
    session.state = "finishing";
    session.take = null;
    try {
      const result = take.finish();
      session.collecting = result;
      const text = await result;
      send(session, { type: "transcript", text });
      logger.info("dictation transcribed", { chars: text.length });
      void end(session, 1000, "done");
    } catch (error) {
      fail(session, error);
    }
  }

  return {
    status: availability,
    retain() {
      viewers++;
      void prepare(false).catch((error) =>
        logger.debug("mic warmup failed", { error: String(error) }),
      );
      return () => {
        viewers--;
      };
    },
    prepare,

    /** Start a stream for a page; the previous page's stream ends. */
    open(peer: RemoteMicPeer, options: { dictate?: boolean } = {}) {
      logger.debug("mic start received");

      // Also interrupt a graceful drain that a concurrent prepare is
      // waiting for. Only the exit notification permits a new node.
      try {
        retiringPlayer?.kill();
      } catch {}
      const previous = active;
      const session: Session = {
        peer,
        dictate: !!options.dictate,
        take: null,
        collecting: null,
        cancelled: Promise.withResolvers<void>(),
        state: "starting",
        player: null,
        pacer: new PcmPacer(),
        timer: null,
        lastAudioAt: now(),
        pending: null,
        pendingLength: 0,
        firstAudio: true,
        previous: undefined,
        switched: false,
        teardown: null,
      };
      active = session;
      if (previous)
        void end(
          previous,
          REMOTE_MIC_CLOSE.superseded,
          "another page took the host microphone",
        );
      void serial(() => setup(session)).then(
        () => {
          if (session.state !== "starting") return;
          session.state = "streaming";
          session.lastAudioAt = now();
          if (session.pending) {
            pcm(session, session.pending.subarray(0, session.pendingLength));
            session.pending = null;
            if (!session.player) return;
          }
          logger.info("host microphone started", { source: REMOTE_MIC_SOURCE });
          send(session, { type: "ready", source: REMOTE_MIC_SOURCE });
        },
        (error) => fail(session, error),
      );
      return {
        /** A binary frame from the page. */
        audio(bytes: Uint8Array) {
          // A dictation keeps listening until the transcript is taken.
          if (session.state === "closed") return;
          if (!isRemoteMicFrame(bytes.byteLength)) {
            fail(session, new Error("invalid audio frame"));
            return;
          }
          session.lastAudioAt = now();
          if (session.state === "starting") {
            // The socket's view may be reused after the callback. Bound
            // retained PCM by bytes even for tiny, adversarial packets.
            if (
              session.pendingLength + bytes.length >
              REMOTE_MIC_MAX_FRAME_BYTES
            )
              return;
            session.pending ??= new Uint8Array(REMOTE_MIC_MAX_FRAME_BYTES);
            session.pending.set(bytes, session.pendingLength);
            session.pendingLength += bytes.length;
          } else pcm(session, bytes);
        },
        /** A text frame from the page. */
        control(text: string) {
          if (parseRemoteMicClientMessage(text)?.type === "stop")
            void finishDictation(session);
        },
        /** The page's socket closed. */
        close: () => teardown(session),
      };
    },

    /** End the stream on shutdown, restoring the default source. */
    async stop(): Promise<void> {
      stopped = true;
      deps.transcriber?.stop();
      if (active)
        void end(active, REMOTE_MIC_CLOSE.shutdown, "Thyra is stopping");
      await Promise.all([discardStandby(), chain, ...cleanups]);
      resetMonitor();
    },

    /** Best-effort restore at process exit, where nothing can be awaited. */
    stopSync() {
      resetMonitor();
      stopped = true;
      try {
        takeStandby()?.player.kill();
      } catch {}
      deps.transcriber?.stop();
      const session = owner ?? active;
      if (!session) return;
      session.state = "closed";
      active = null;
      if (session.timer) clearInterval(session.timer);
      if (session.switched) {
        session.switched = false;
        try {
          deps.runSync(
            session.previous
              ? writeMetadataArgv(CONFIGURED_KEY, session.previous)
              : deleteMetadataArgv(CONFIGURED_KEY),
          );
        } catch {}
      }
      try {
        session.player?.kill();
      } catch {}
    },
  };
}

export type RemoteMic = ReturnType<typeof createRemoteMic>;

/** The service with real processes. */
export function createHostRemoteMic(
  logger: RemoteMicDeps["logger"],
  transcriber?: RemoteMicDeps["transcriber"],
) {
  return createRemoteMic({
    logger,
    transcriber,
    platform: process.platform,
    env: process.env,
    which: (command) => Bun.which(command),
    monitor(update, ended) {
      const proc = Bun.spawn(
        ["stdbuf", "-oL", "pw-metadata", "-m", "-n", "default", "0"],
        { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
      );
      let closed = false;
      void (async () => {
        const decoder = new TextDecoder();
        let pending = "";
        for await (const bytes of proc.stdout) {
          if (closed) return;
          pending += decoder.decode(bytes, { stream: true });
          const lines = pending.split("\n");
          pending = lines.pop()!;
          for (const line of lines) update(line);
        }
      })()
        .catch(() => {})
        .finally(() => {
          if (!closed) ended();
        });
      return () => {
        closed = true;
        proc.kill();
      };
    },
    run: async (argv) => {
      const proc = Bun.spawn(argv, {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { code, stdout, stderr };
    },
    runSync: (argv) => {
      Bun.spawnSync(argv, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
    },
    spawn: (argv) => {
      const proc = Bun.spawn(argv, {
        stdin: "pipe",
        stdout: "ignore",
        stderr: "pipe",
      });
      const stderr = new Response(proc.stderr).text();
      return {
        write(bytes) {
          proc.stdin.write(bytes);
          void proc.stdin.flush();
        },
        end() {
          void proc.stdin.end();
        },
        kill() {
          proc.kill("SIGKILL");
        },
        exited: proc.exited.then(async (code) => {
          if (code !== 0)
            logger.debug("pw-cat exited", {
              code,
              stderr: (await stderr).trim().slice(0, 300),
            });
          return code;
        }),
      };
    },
  });
}
