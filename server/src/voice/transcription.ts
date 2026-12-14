import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip, inflate, inflateRaw } from "node:zlib";
import { thyraEnv } from "../config/environment";
import { decodeThyraAdpcmToWav } from "./adpcm";
import {
  cleanDictation,
  isVoiceCleanupMode,
  VOICE_CLEANUP_MAX_CHARS,
  type VoiceCleanupConfig,
} from "./cleanup";
import {
  applyAliases,
  type DictionaryEntry,
  dictionaryHints,
  dictionaryKeyterms,
  voiceDictionary,
} from "./dictionary";

/**
 * Browser audio is 16 kHz mono PCM16 WAV: VAD segments commit within 12 s,
 * and the whole-dictation pass sent on stop is capped like Aoide at 5 min.
 */
export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_MAX_SECONDS = 300;
export const VOICE_MAX_BYTES = 44 + VOICE_MAX_SECONDS * VOICE_SAMPLE_RATE * 2;
const TRANSCRIBE_TIMEOUT_MS = 120_000;
const unzip = promisify(gunzip);
const inflateZlib = promisify(inflate);
const inflateBare = promisify(inflateRaw);

class AudioTooLarge extends Error {
  constructor() {
    super("audio segment is too large");
  }
}

/** Bound both chunked uploads and decoder output, even without Content-Length. */
async function readAudio(stream: ReadableStream<Uint8Array> | null) {
  if (!stream) throw new Error("audio segment is empty");
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > VOICE_MAX_BYTES) {
        void reader.cancel().catch(() => {});
        throw new AudioTooLarge();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, length);
  } finally {
    reader.releaseLock();
  }
}

async function uploadAudio(req: Request) {
  const encoding = req.headers.get("content-encoding")?.trim().toLowerCase();
  const data = await readAudio(req.body);
  if (!encoding || encoding === "identity") return data;
  if (encoding !== "gzip" && encoding !== "deflate")
    throw new Error("unsupported audio content encoding");
  const limits = { maxOutputLength: VOICE_MAX_BYTES };
  try {
    if (encoding === "gzip") return await unzip(data, limits);
    // HTTP deflate is zlib-wrapped; some native codecs emit bare DEFLATE.
    // Do not retry on an output cap error.
    return await inflateZlib(data, limits).catch((error) => {
      if (error.code !== "Z_DATA_ERROR") throw error;
      return inflateBare(data, limits);
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE")
      throw new AudioTooLarge();
    throw new Error("invalid compressed audio", { cause: error });
  }
}

/** Only command providers need PCM. Restrict ffmpeg to audio from stdin;
 * bitexact suppresses the LIST metadata that would displace the data chunk. */
async function m4aToWav(audio: Uint8Array) {
  const ffmpeg = Bun.which("ffmpeg");
  if (!ffmpeg) throw new Error("ffmpeg is required for local M4A recognition");
  const proc = Bun.spawn(
    [
      ffmpeg,
      "-nostdin",
      "-protocol_whitelist",
      "pipe",
      "-format_whitelist",
      "mov,aac",
      "-i",
      "pipe:0",
      "-vn",
      "-bitexact",
      "-f",
      "wav",
      "-ar",
      "16000",
      "-ac",
      "1",
      "-acodec",
      "pcm_s16le",
      "pipe:1",
    ],
    { stdin: audio, stdout: "pipe", stderr: "ignore" },
  );
  const timer = setTimeout(() => proc.kill(9), 30_000);
  try {
    const wav = await readAudio(proc.stdout);
    if ((await proc.exited) !== 0 || wav.length < 46)
      throw new Error("invalid M4A audio");
    // stdout is not seekable, so ffmpeg leaves both length fields at -1.
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.writeUInt32LE(wav.length - 44, 40);
    assertVoiceWav(wav);
    return wav;
  } finally {
    clearTimeout(timer);
    if (proc.exitCode === null) proc.kill(9);
  }
}

export type VoiceProvider =
  | { kind: "command"; label: string; argv: string[] }
  | {
      kind: "openai";
      label: string;
      baseUrl: string;
      model: string;
      apiKey: string;
      language?: string;
      /** Multi-language hint for GPT-Transcribe when no language is pinned. */
      languages?: string[];
    }
  | {
      kind: "elevenlabs";
      label: string;
      apiKey: string;
      model: string;
      language?: string;
      /** Send dictionary terms as hard keyword bias (`keyterms`). */
      keyterms?: boolean;
      /** `enable_logging=false`; zero retention needs an enterprise plan. */
      zeroRetention?: boolean;
    };

type Environment = Record<string, string | undefined>;

/**
 * Fun-ASR-Nano without its FSMN VAD: browser segments are already single
 * utterances, and re-segmenting them drops speech at the split points.
 */
function funAsrCommand(environment: Environment): string[] | null {
  const modelDir = thyraEnv("VOICE_FUNASR_MODEL_DIR", environment)?.trim();
  if (!modelDir) return null;
  const cli =
    thyraEnv("VOICE_FUNASR_CLI", environment)?.trim() || "llama-funasr-cli";
  return [
    cli,
    "--enc",
    join(modelDir, "funasr-encoder-f16.gguf"),
    "-m",
    join(modelDir, "qwen3-0.6b-q4km.gguf"),
    "-a",
    "{input}",
  ];
}

function parseCommand(value: string): string[] {
  let argv: unknown;
  try {
    argv = JSON.parse(value);
  } catch {
    throw new Error("THYRA_VOICE_COMMAND must be a JSON array of strings");
  }
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    !argv.every((part) => typeof part === "string" && part.length > 0) ||
    !argv.some((part) => part.includes("{input}"))
  ) {
    throw new Error(
      'THYRA_VOICE_COMMAND must be a JSON array of strings containing "{input}"',
    );
  }
  return argv as string[];
}

/**
 * Resolve the speech-to-text chain from the service environment: the primary
 * provider first, then every other configured provider as a fallback. Keys
 * stay on the bridge host; the browser only ever sees provider labels.
 * `THYRA_VOICE_PROVIDER` picks the primary; `THYRA_VOICE_FALLBACK=off`
 * disables fallback.
 */
export function voiceProvidersFromEnv(
  environment: Environment = process.env,
): VoiceProvider[] {
  const requested = thyraEnv("VOICE_PROVIDER", environment)
    ?.trim()
    .toLowerCase();
  if (requested === "off") return [];
  const language = thyraEnv("VOICE_LANGUAGE", environment)?.trim() || undefined;
  const command = thyraEnv("VOICE_COMMAND", environment)?.trim();
  const funAsr = funAsrCommand(environment);
  const apiKey = thyraEnv("VOICE_API_KEY", environment)?.trim();
  const elevenLabsKey = environment.ELEVENLABS_API_KEY?.trim();
  const enabled = (name: string) =>
    /^(1|true|on|yes)$/i.test(thyraEnv(name, environment)?.trim() ?? "");
  const openAiModel =
    thyraEnv("VOICE_MODEL", environment)?.trim() || "gpt-transcribe";
  const languages = (thyraEnv("VOICE_LANGUAGES", environment) ?? "zh,en")
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean);

  // An explicit command wins; cloud keys outrank the local fallback.
  const configured: Array<[string, VoiceProvider | null]> = [
    [
      "command",
      command
        ? { kind: "command", label: "command", argv: parseCommand(command) }
        : null,
    ],
    [
      "elevenlabs",
      elevenLabsKey
        ? {
            kind: "elevenlabs",
            label: "ElevenLabs",
            apiKey: elevenLabsKey,
            model:
              thyraEnv("VOICE_ELEVENLABS_MODEL", environment)?.trim() ||
              "scribe_v2",
            language,
            ...(enabled("VOICE_DICTIONARY_KEYTERMS") ? { keyterms: true } : {}),
            ...(enabled("VOICE_ELEVENLABS_ZERO_RETENTION")
              ? { zeroRetention: true }
              : {}),
          }
        : null,
    ],
    [
      "openai",
      apiKey
        ? {
            kind: "openai",
            label: "openai-compatible",
            baseUrl: (
              thyraEnv("VOICE_BASE_URL", environment)?.trim() ||
              "https://api.openai.com/v1"
            ).replace(/\/+$/, ""),
            model: openAiModel,
            apiKey,
            language,
            ...(openAiModel === "gpt-transcribe" &&
            !language &&
            languages.length
              ? { languages }
              : {}),
          }
        : null,
    ],
    [
      "funasr",
      funAsr ? { kind: "command", label: "Fun-ASR", argv: funAsr } : null,
    ],
  ];
  if (requested && !configured.some(([name]) => name === requested))
    throw new Error(`unknown THYRA_VOICE_PROVIDER: ${requested}`);
  const ordered = requested
    ? [
        ...configured.filter(([name]) => name === requested),
        ...configured.filter(([name]) => name !== requested),
      ]
    : configured;
  const providers = ordered
    .map(([, provider]) => provider)
    .filter((provider): provider is VoiceProvider => provider !== null);
  if (requested && ordered[0]?.[1] === null) return [];
  const fallback = thyraEnv("VOICE_FALLBACK", environment)
    ?.trim()
    .toLowerCase();
  return fallback === "off" ? providers.slice(0, 1) : providers;
}

/** The primary provider alone, for callers that do not fall back. */
export function voiceProviderFromEnv(
  environment: Environment = process.env,
): VoiceProvider | null {
  return voiceProvidersFromEnv(environment)[0] ?? null;
}

/** Accept only the canonical 44-byte PCM16 mono 16 kHz WAV the browser emits. */
export function assertVoiceWav(bytes: Uint8Array) {
  if (bytes.length < 46) throw new Error("audio segment is empty");
  if (bytes.length > VOICE_MAX_BYTES)
    throw new Error(`audio segment exceeds ${VOICE_MAX_SECONDS} seconds`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) =>
    String.fromCharCode(...bytes.subarray(offset, offset + 4));
  const valid =
    tag(0) === "RIFF" &&
    tag(8) === "WAVE" &&
    tag(12) === "fmt " &&
    view.getUint32(16, true) === 16 &&
    view.getUint16(20, true) === 1 &&
    view.getUint16(22, true) === 1 &&
    view.getUint32(24, true) === VOICE_SAMPLE_RATE &&
    view.getUint16(34, true) === 16 &&
    tag(36) === "data" &&
    view.getUint32(40, true) === bytes.length - 44;
  if (!valid) throw new Error("audio must be 16 kHz mono PCM16 WAV");
}

/** Same cleanup as Koushu: runtimes print only transcript lines on stdout. */
export function cleanTranscript(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
}

function runCommand(argv: string[], wavPath: string, timeoutMs: number) {
  const [program, ...args] = argv.map((part) =>
    part.replaceAll("{input}", wavPath),
  );
  return new Promise<string>((resolve, reject) => {
    const child = spawn(program!, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stderrBytes = 0;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("speech recognition timed out"));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes > 16_384) return;
      stderrBytes += chunk.length;
      stderr.push(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`speech recognizer could not start: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(cleanTranscript(Buffer.concat(stdout).toString("utf8")));
        return;
      }
      const detail = Buffer.concat(stderr).toString("utf8").trim().split("\n");
      reject(
        new Error(
          `speech recognizer exited ${code}: ${detail.at(-1)?.slice(0, 300) ?? ""}`,
        ),
      );
    });
  });
}

async function readProviderText(response: Response, label: string) {
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(
      `${label} transcription failed (${response.status}) ${detail}`,
    );
  }
  const body = (await response.json()) as { text?: unknown };
  return typeof body.text === "string" ? body.text.trim() : "";
}

/**
 * Recognize one segment. Dictionary terms go to OpenAI as a free-text prompt
 * and optionally to ElevenLabs as keyterms; confirmed aliases are then
 * replaced in every provider's transcript.
 */
export async function transcribeVoice(
  provider: VoiceProvider,
  audio: Uint8Array,
  fetchImpl: typeof fetch = fetch,
  dictionary: DictionaryEntry[] = voiceDictionary(),
  format: "wav" | "m4a" = "wav",
): Promise<string> {
  return applyAliases(
    await recognize(provider, audio, fetchImpl, dictionary, format),
    dictionary,
  );
}

async function recognize(
  provider: VoiceProvider,
  audio: Uint8Array,
  fetchImpl: typeof fetch,
  dictionary: DictionaryEntry[],
  format: "wav" | "m4a",
): Promise<string> {
  if (format === "wav") assertVoiceWav(audio);
  else if (!audio.length || audio.length > VOICE_MAX_BYTES)
    throw new Error("invalid M4A size");
  const signal = AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS);
  if (provider.kind === "command") {
    const wav = format === "wav" ? audio : await m4aToWav(audio);
    const path = join(
      tmpdir(),
      `thyra-voice-${randomBytes(8).toString("hex")}.wav`,
    );
    await writeFile(path, wav, { mode: 0o600, flag: "wx" });
    try {
      return await runCommand(provider.argv, path, TRANSCRIBE_TIMEOUT_MS);
    } finally {
      await rm(path, { force: true });
    }
  }
  const form = new FormData();
  const file = new Blob([new Uint8Array(audio)], {
    type: format === "wav" ? "audio/wav" : "audio/mp4",
  });
  form.append("file", file, `segment.${format}`);
  if (provider.kind === "openai") {
    form.append("model", provider.model);
    form.append("response_format", "json");
    if (provider.language) form.append("language", provider.language);
    for (const code of provider.languages ?? [])
      form.append("languages[]", code);
    const prompt = dictionaryHints(dictionary);
    if (prompt) form.append("prompt", prompt);
    const response = await fetchImpl(
      `${provider.baseUrl}/audio/transcriptions`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${provider.apiKey}` },
        body: form,
        signal,
      },
    );
    return readProviderText(response, provider.label);
  }
  form.append("model_id", provider.model);
  form.append("tag_audio_events", "false");
  if (provider.language) form.append("language_code", provider.language);
  if (provider.keyterms)
    for (const term of dictionaryKeyterms(dictionary))
      form.append("keyterms", term);
  if (provider.zeroRetention) form.append("enable_logging", "false");
  const response = await fetchImpl(
    "https://api.elevenlabs.io/v1/speech-to-text",
    {
      method: "POST",
      headers: { "xi-api-key": provider.apiKey },
      body: form,
      signal,
    },
  );
  return readProviderText(response, provider.label);
}

/**
 * HTTP surface: GET status, POST one audio segment, and POST dictated text for
 * cleanup. Recognition tries each provider in order and is capped at a small
 * concurrency so one busy browser cannot starve the host.
 */
export function createVoiceHandlers(options: {
  providers: () => VoiceProvider[];
  cleanup?: () => VoiceCleanupConfig | null;
  transcribe?: typeof transcribeVoice;
  cleanText?: typeof cleanDictation;
  maxConcurrent?: number;
  maxQueued?: number;
}) {
  const transcribe = options.transcribe ?? transcribeVoice;
  const cleanText = options.cleanText ?? cleanDictation;
  const maxConcurrent = options.maxConcurrent ?? 2;
  const maxQueued = options.maxQueued ?? 8;
  let active = 0;
  const waiting: Array<() => void> = [];
  const noStore = { "cache-control": "private, no-store" };

  const acquire = async () => {
    if (active < maxConcurrent) {
      active++;
      return;
    }
    if (waiting.length >= maxQueued) throw new Error("busy");
    await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
  };
  const release = () => {
    active--;
    waiting.shift()?.();
  };

  const resolve = <T>(read: () => T, empty: T) => {
    try {
      return { value: read(), error: null };
    } catch (error) {
      return { value: empty, error: (error as Error).message };
    }
  };

  return {
    status(): Response {
      const { value: providers, error } = resolve(options.providers, []);
      const { value: cleanup } = resolve(
        () => options.cleanup?.() ?? null,
        null,
      );
      const supportsM4a =
        providers.some((p) => p.kind !== "command") || !!Bun.which("ffmpeg");
      return Response.json(
        providers.length
          ? {
              available: true,
              encodings: ["wav", "adpcm", ...(supportsM4a ? ["m4a"] : [])],
              gzip: true,
              provider: providers[0]!.label,
              fallbacks: providers.slice(1).map((provider) => provider.label),
              cleanup: cleanup
                ? { available: true, model: cleanup.model }
                : { available: false },
            }
          : { available: false, ...(error ? { error } : {}) },
        { headers: noStore },
      );
    },
    async transcribe(req: Request): Promise<Response> {
      const { value: providers, error } = resolve(options.providers, []);
      if (!providers.length) {
        return Response.json(
          { error: error ?? "voice input is not configured on this server" },
          { status: 503, headers: noStore },
        );
      }
      const declared = Number(req.headers.get("content-length") ?? "0");
      if (declared > VOICE_MAX_BYTES) {
        return Response.json(
          { error: "audio segment is too large" },
          { status: 413, headers: noStore },
        );
      }
      const type = req.headers.get("content-type")?.toLowerCase() ?? "";
      const m4a = ["audio/mp4", "audio/m4a", "audio/aac"].some((t) =>
        type.startsWith(t),
      );
      let audio: Uint8Array;
      try {
        audio = await uploadAudio(req);
        if (!audio.length) throw new Error("audio segment is empty");
        if (type.startsWith("audio/x-thyra-adpcm"))
          audio = decodeThyraAdpcmToWav(audio);
        if (!m4a) assertVoiceWav(audio);
      } catch (cause) {
        return Response.json(
          { error: (cause as Error).message },
          {
            status: cause instanceof AudioTooLarge ? 413 : 400,
            headers: noStore,
          },
        );
      }
      try {
        await acquire();
      } catch {
        return Response.json(
          { error: "speech recognition is busy; try again" },
          { status: 429, headers: noStore },
        );
      }
      const failures: string[] = [];
      let converted: Promise<Uint8Array> | undefined;
      try {
        for (const provider of providers) {
          try {
            const text =
              m4a && provider.kind !== "command"
                ? await transcribe(provider, audio, undefined, undefined, "m4a")
                : await transcribe(
                    provider,
                    m4a ? await (converted ??= m4aToWav(audio)) : audio,
                  );
            return Response.json(
              {
                text,
                provider: provider.label,
                ...(failures.length ? { fallback: true } : {}),
              },
              { headers: noStore },
            );
          } catch (cause) {
            failures.push(`${provider.label}: ${(cause as Error).message}`);
          }
        }
        return Response.json(
          { error: failures.join("; ").slice(0, 1000) },
          { status: 502, headers: noStore },
        );
      } finally {
        release();
      }
    },
    async cleanup(req: Request): Promise<Response> {
      const { value: config, error } = resolve(
        () => options.cleanup?.() ?? null,
        null,
      );
      if (!config) {
        return Response.json(
          { error: error ?? "voice cleanup is not configured on this server" },
          { status: 503, headers: noStore },
        );
      }
      const body = (await req.json().catch(() => null)) as {
        text?: unknown;
        mode?: unknown;
      } | null;
      const text = typeof body?.text === "string" ? body.text : "";
      const mode = typeof body?.mode === "string" ? body.mode : "";
      if (!isVoiceCleanupMode(mode) || !text.trim()) {
        return Response.json(
          { error: "cleanup needs text and a mode" },
          { status: 400, headers: noStore },
        );
      }
      if (text.length > VOICE_CLEANUP_MAX_CHARS) {
        return Response.json(
          { error: "dictation is too long to clean up" },
          { status: 413, headers: noStore },
        );
      }
      try {
        const cleaned = await cleanText(config, mode, text);
        return Response.json(
          { text: cleaned, model: config.model },
          { headers: noStore },
        );
      } catch (cause) {
        return Response.json(
          { error: (cause as Error).message },
          { status: 502, headers: noStore },
        );
      }
    },
  };
}
