// Per-terminal XDG Desktop Portal appearance proxy for Linux TUI apps.
//
// Apps like Grok Build (`GROK_THEME=auto`) read `org.freedesktop.appearance` /
// `color-scheme` from `org.freedesktop.portal.Settings` on the session bus and
// live-reload on `SettingChanged` without any terminal input. Running a tiny
// per-terminal Unix socket lets each Thyra terminal follow its active viewer's
// light/dark appearance immediately — even while an agent is busy, blocked on a
// modal, or holding unsent draft text — while transparently forwarding every
// other D-Bus call to the host's real session bus when one is available.
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import type { Socket, SocketListener } from "bun";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "../utils/logger";

export type PortalAppearance = "dark" | "light";

/** XDG Desktop Portal `org.freedesktop.appearance.color-scheme` values. */
const SCHEME_DARK = 1;
const SCHEME_LIGHT = 2;

const PORTAL_BUS_NAME = "org.freedesktop.portal.Desktop";
const PORTAL_PATH = "/org/freedesktop/portal/desktop";
const PORTAL_SETTINGS_IFACE = "org.freedesktop.portal.Settings";
const DBUS_BUS_NAME = "org.freedesktop.DBus";
const DBUS_PATH = "/org/freedesktop/DBus";
const DBUS_PROPERTIES_IFACE = "org.freedesktop.DBus.Properties";
const APPEARANCE_NS = "org.freedesktop.appearance";
const COLOR_SCHEME_KEY = "color-scheme";
const VIRTUAL_PORTAL_OWNER = ":1.0";

/** Label stored on `herdr-core` terminals so restarts can re-bind the same socket. */
export const APPEARANCE_PORTAL_LABEL = "thyra.portal";

const MSG_METHOD_CALL = 1;
const MSG_METHOD_RETURN = 2;
const MSG_ERROR = 3;
const MSG_SIGNAL = 4;
const FLAG_NO_REPLY_EXPECTED = 0x01;

const HDR_PATH = 1;
const HDR_INTERFACE = 2;
const HDR_MEMBER = 3;
const HDR_ERROR_NAME = 4;
const HDR_REPLY_SERIAL = 5;
const HDR_DESTINATION = 6;
const HDR_SENDER = 7;
const HDR_SIGNATURE = 8;

function align(offset: number, boundary: number): number {
  const rem = offset % boundary;
  return rem === 0 ? offset : offset + (boundary - rem);
}

class DbusWriter {
  private buf: Buffer;
  private len = 0;

  constructor(initial = 128) {
    this.buf = Buffer.alloc(initial);
  }

  private ensure(extra: number) {
    if (this.len + extra <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < this.len + extra) next *= 2;
    const grown = Buffer.alloc(next);
    this.buf.copy(grown, 0, 0, this.len);
    this.buf = grown;
  }

  pad(boundary: number) {
    const next = align(this.len, boundary);
    if (next > this.len) {
      this.ensure(next - this.len);
      this.buf.fill(0, this.len, next);
      this.len = next;
    }
  }

  byte(value: number) {
    this.ensure(1);
    this.buf[this.len++] = value & 0xff;
  }

  u32(value: number) {
    this.pad(4);
    this.ensure(4);
    this.buf.writeUInt32LE(value >>> 0, this.len);
    this.len += 4;
  }

  bool(value: boolean) {
    this.u32(value ? 1 : 0);
  }

  string(value: string) {
    const bytes = Buffer.from(value, "utf8");
    this.u32(bytes.length);
    this.ensure(bytes.length + 1);
    bytes.copy(this.buf, this.len);
    this.len += bytes.length;
    this.buf[this.len++] = 0;
  }

  signature(value: string) {
    const bytes = Buffer.from(value, "utf8");
    this.ensure(bytes.length + 2);
    this.buf[this.len++] = bytes.length & 0xff;
    bytes.copy(this.buf, this.len);
    this.len += bytes.length;
    this.buf[this.len++] = 0;
  }

  raw(bytes: Buffer) {
    this.ensure(bytes.length);
    bytes.copy(this.buf, this.len);
    this.len += bytes.length;
  }

  get length() {
    return this.len;
  }

  setU32(offset: number, value: number) {
    this.buf.writeUInt32LE(value >>> 0, offset);
  }

  finish(): Buffer {
    return this.buf.subarray(0, this.len);
  }
}

class DbusReader {
  offset = 0;
  constructor(
    private readonly buf: Buffer,
    private readonly le: boolean,
  ) {}

  pad(boundary: number) {
    this.offset = align(this.offset, boundary);
  }

  byte(): number {
    if (this.offset >= this.buf.length) throw new Error("dbus eof");
    return this.buf[this.offset++]!;
  }

  u32(): number {
    this.pad(4);
    if (this.offset + 4 > this.buf.length) throw new Error("dbus eof");
    const v = this.le
      ? this.buf.readUInt32LE(this.offset)
      : this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  string(): string {
    const len = this.u32();
    if (this.offset + len + 1 > this.buf.length) throw new Error("dbus eof");
    const text = this.buf.toString("utf8", this.offset, this.offset + len);
    this.offset += len + 1;
    return text;
  }

  signature(): string {
    const len = this.byte();
    if (this.offset + len + 1 > this.buf.length) throw new Error("dbus eof");
    const text = this.buf.toString("utf8", this.offset, this.offset + len);
    this.offset += len + 1;
    return text;
  }

  stringArray(): string[] {
    const byteLen = this.u32();
    const end = this.offset + byteLen;
    if (end > this.buf.length) throw new Error("dbus eof");
    const out: string[] = [];
    while (this.offset < end) out.push(this.string());
    return out;
  }
}

export interface ParsedDbusMessage {
  raw: Buffer;
  le: boolean;
  type: number;
  flags: number;
  serial: number;
  path?: string;
  iface?: string;
  member?: string;
  errorName?: string;
  replySerial?: number;
  destination?: string;
  sender?: string;
  signature?: string;
  body: Buffer;
}

/**
 * Parse one complete D-Bus message from the front of `buf`, or return `null`
 * if more bytes are needed.
 */
export function parseDbusMessage(
  buf: Buffer,
): { msg: ParsedDbusMessage; consumed: number } | null {
  if (buf.length < 16) return null;
  const endian = buf[0];
  if (endian !== 0x6c && endian !== 0x42) {
    throw new Error(`invalid dbus endian byte: 0x${endian?.toString(16)}`);
  }
  const le = endian === 0x6c;
  const type = buf[1]!;
  const flags = buf[2]!;
  const bodyLen = le ? buf.readUInt32LE(4) : buf.readUInt32BE(4);
  const serial = le ? buf.readUInt32LE(8) : buf.readUInt32BE(8);
  const fieldsLen = le ? buf.readUInt32LE(12) : buf.readUInt32BE(12);
  const headerEnd = align(16 + fieldsLen, 8);
  const totalLen = headerEnd + bodyLen;
  if (buf.length < totalLen) return null;

  const reader = new DbusReader(buf.subarray(0, headerEnd), le);
  reader.offset = 16;
  const fieldsEnd = 16 + fieldsLen;
  const msg: ParsedDbusMessage = {
    raw: buf.subarray(0, totalLen),
    le,
    type,
    flags,
    serial,
    body: buf.subarray(headerEnd, totalLen),
  };

  while (reader.offset < fieldsEnd) {
    reader.pad(8);
    if (reader.offset >= fieldsEnd) break;
    const code = reader.byte();
    const sig = reader.signature();
    let val: string | number | undefined;
    if (sig === "s" || sig === "o") val = reader.string();
    else if (sig === "g") val = reader.signature();
    else if (sig === "u") val = reader.u32();
    else if (sig === "y") val = reader.byte();
    else if (sig === "q" || sig === "n") {
      reader.pad(2);
      reader.offset += 2;
    } else if (sig === "i" || sig === "b" || sig === "h") {
      reader.u32();
    } else if (sig === "t" || sig === "x" || sig === "d") {
      reader.pad(8);
      reader.offset += 8;
    } else {
      // Unknown header field type: stop decoding fields safely, keep raw frame.
      break;
    }
    if (code === HDR_PATH && typeof val === "string") msg.path = val;
    else if (code === HDR_INTERFACE && typeof val === "string") msg.iface = val;
    else if (code === HDR_MEMBER && typeof val === "string") msg.member = val;
    else if (code === HDR_ERROR_NAME && typeof val === "string")
      msg.errorName = val;
    else if (code === HDR_REPLY_SERIAL && typeof val === "number")
      msg.replySerial = val;
    else if (code === HDR_DESTINATION && typeof val === "string")
      msg.destination = val;
    else if (code === HDR_SENDER && typeof val === "string") msg.sender = val;
    else if (code === HDR_SIGNATURE && typeof val === "string")
      msg.signature = val;
  }

  return { msg, consumed: totalLen };
}

interface BuildMessageOptions {
  type: number;
  serial: number;
  path?: string;
  iface?: string;
  member?: string;
  errorName?: string;
  replySerial?: number;
  destination?: string;
  sender?: string;
  signature?: string;
  body?: Buffer;
}

export function buildDbusMessage(opts: BuildMessageOptions): Buffer {
  const body = opts.body ?? Buffer.alloc(0);
  const w = new DbusWriter(128 + body.length);
  w.byte(0x6c); // little-endian 'l'
  w.byte(opts.type);
  w.byte(0); // flags
  w.byte(1); // protocol v1
  w.u32(body.length);
  w.u32(opts.serial);
  const fieldsLenOffset = w.length;
  w.u32(0); // placeholder for header fields array length
  const fieldsStart = w.length;

  const fieldStr = (code: number, sig: "s" | "o", value: string) => {
    w.pad(8);
    w.byte(code);
    w.signature(sig);
    w.string(value);
  };
  if (opts.path) fieldStr(HDR_PATH, "o", opts.path);
  if (opts.iface) fieldStr(HDR_INTERFACE, "s", opts.iface);
  if (opts.member) fieldStr(HDR_MEMBER, "s", opts.member);
  if (opts.errorName) fieldStr(HDR_ERROR_NAME, "s", opts.errorName);
  if (opts.replySerial !== undefined) {
    w.pad(8);
    w.byte(HDR_REPLY_SERIAL);
    w.signature("u");
    w.u32(opts.replySerial);
  }
  if (opts.destination) fieldStr(HDR_DESTINATION, "s", opts.destination);
  if (opts.sender) fieldStr(HDR_SENDER, "s", opts.sender);
  if (opts.signature) {
    w.pad(8);
    w.byte(HDR_SIGNATURE);
    w.signature("g");
    w.signature(opts.signature);
  }

  w.setU32(fieldsLenOffset, w.length - fieldsStart);
  w.pad(8);
  if (body.length > 0) w.raw(body);
  return Buffer.from(w.finish());
}

function encodeVariantU32(value: number): Buffer {
  const w = new DbusWriter(16);
  w.signature("u");
  w.u32(value);
  return Buffer.from(w.finish());
}

function encodeNestedVariantU32(value: number): Buffer {
  const w = new DbusWriter(16);
  w.signature("v");
  w.signature("u");
  w.u32(value);
  return Buffer.from(w.finish());
}

function encodeReadAllAppearance(value: number): Buffer {
  // Body for signature `a{sa{sv}}` with {"org.freedesktop.appearance": {"color-scheme": v(u(value))}}
  const inner = new DbusWriter(48);
  inner.pad(8);
  inner.string(COLOR_SCHEME_KEY);
  inner.signature("u");
  inner.u32(value);
  const innerBytes = inner.finish();

  const outerEntry = new DbusWriter(64 + innerBytes.length);
  outerEntry.string(APPEARANCE_NS);
  outerEntry.u32(innerBytes.length);
  outerEntry.pad(8);
  outerEntry.raw(innerBytes);
  const outerEntryBytes = outerEntry.finish();

  const body = new DbusWriter(16 + outerEntryBytes.length);
  body.u32(outerEntryBytes.length);
  body.pad(8);
  body.raw(outerEntryBytes);
  return Buffer.from(body.finish());
}

function encodeSettingChangedBody(value: number): Buffer {
  const w = new DbusWriter(64);
  w.string(APPEARANCE_NS);
  w.string(COLOR_SCHEME_KEY);
  w.signature("u");
  w.u32(value);
  return Buffer.from(w.finish());
}

function encodeStringBody(value: string): Buffer {
  const w = new DbusWriter(32 + value.length);
  w.string(value);
  return Buffer.from(w.finish());
}

function encodeBoolBody(value: boolean): Buffer {
  const w = new DbusWriter(8);
  w.bool(value);
  return Buffer.from(w.finish());
}

function schemeFor(appearance: PortalAppearance): number {
  return appearance === "light" ? SCHEME_LIGHT : SCHEME_DARK;
}

/**
 * Parse a `DBUS_SESSION_BUS_ADDRESS` into a local filesystem Unix socket path
 * when present (`unix:path=/...`). Abstract sockets (`unix:abstract=...`) or
 * non-Unix transports return `null`, in which case the portal serves standalone.
 */
export function parseUnixBusPath(address: string | undefined): string | null {
  if (!address) return null;
  for (const part of address.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith("unix:")) continue;
    const params = trimmed.slice("unix:".length).split(",");
    for (const kv of params) {
      if (kv.startsWith("path=")) {
        const raw = kv.slice("path=".length);
        try {
          const decoded = decodeURIComponent(raw);
          if (decoded && existsSync(decoded)) return decoded;
        } catch {
          if (raw && existsSync(raw)) return raw;
        }
      }
    }
  }
  return null;
}

/**
 * Check whether the local user explicitly configured `theme = "terminal"` in
 * Grok Build's config (meaning ANSI-16 terminal palette colors should be kept
 * instead of `GROK_THEME=auto`). Read-only; never touches `~/.grok/*`.
 */
export function grokUsesTerminalTheme(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const configured = env.GROK_THEME?.trim().toLowerCase();
  if (configured === "terminal") return true;
  const grokHome = env.GROK_HOME || join(homedir(), ".grok");
  const configPath = join(grokHome, "config.toml");
  try {
    const raw = readFileSync(configPath, "utf8");
    return /^\s*theme\s*=\s*["']terminal["']/m.test(raw);
  } catch {
    return false;
  }
}

function isSettingsMatchRule(rule: string): boolean {
  return (
    rule.includes(PORTAL_SETTINGS_IFACE) ||
    rule.includes("member='SettingChanged'") ||
    rule.includes('member="SettingChanged"') ||
    rule.includes("member=SettingChanged") ||
    rule.includes(PORTAL_PATH)
  );
}

function isAppearanceSettingChanged(msg: ParsedDbusMessage): boolean {
  if (
    msg.type !== MSG_SIGNAL ||
    msg.iface !== PORTAL_SETTINGS_IFACE ||
    msg.member !== "SettingChanged"
  ) {
    return false;
  }
  try {
    const r = new DbusReader(msg.body, msg.le);
    return r.string() === APPEARANCE_NS && r.string() === COLOR_SCHEME_KEY;
  } catch {
    return false;
  }
}

interface ClientConn {
  socket: Socket<ClientConn>;
  phase: "nul" | "sasl" | "dbus";
  buf: Buffer;
  uniqueName: string;
  helloSerial?: number;
  subscribed: boolean;
  nextSerial: number;
  upstream?: Socket<UpstreamData>;
  upstreamPending: boolean;
  upstreamReady: boolean;
  upstreamBuf: Buffer;
  upstreamQueue: ParsedDbusMessage[];
  closed: boolean;
}

interface UpstreamData {
  client: ClientConn;
}

interface PortalEndpoint {
  token: string;
  socketPath: string;
  appearance: PortalAppearance;
  appearanceSet: boolean;
  listener?: SocketListener<ClientConn>;
  clients: Set<ClientConn>;
  nextClientNum: number;
  terminalId?: string;
}

export interface AppearancePortal {
  /** Whether the local host supports per-terminal Unix portal sockets. */
  readonly supported: boolean;
  /**
   * Allocate a portal socket for a new terminal, returning the `herdr-core`
   * label + child `env` entries to merge into `terminal.run`.
   */
  prepareLaunch(initial?: PortalAppearance): {
    token: string;
    socketPath: string;
    labels: Record<string, string>;
    env: Record<string, string>;
  } | null;
  /** Associate a prepared portal token with its spawned `terminal_id`. */
  bindTerminal(terminalId: string, token: string): void;
  /** Discard an unused portal token if `terminal.run` failed before spawn. */
  discardToken(token: string): void;
  /**
   * Re-bind an existing terminal's portal socket by its persisted label token
   * (e.g. after `thyra.service` restarts while `grok` keeps running).
   */
  ensureTerminal(
    terminalId: string,
    token: string,
    initial?: PortalAppearance,
  ): void;
  /** Update a terminal's appearance and live-push `SettingChanged` to subscribers. */
  setAppearance(terminalId: string, appearance: PortalAppearance): boolean;
  /** True when at least one client (e.g. `grok`) is subscribed on this terminal's portal. */
  hasSubscriber(terminalId: string): boolean;
  /** Terminal IDs that currently have an active portal endpoint. */
  terminalIds(): string[];
  /** Remove stale socket files not owned by any currently live terminal token. */
  pruneOrphans(liveTokens: Iterable<string>): void;
  /** Stop and unlink the portal socket for a closed/exited terminal. */
  removeTerminal(terminalId: string): void;
  /** Close every active portal listener and unlink its socket. */
  dispose(): void;
}

function defaultPortalDir(): string {
  const base =
    process.env.XDG_RUNTIME_DIR ||
    join(tmpdir(), `thyra-portal-${process.getuid?.() ?? 0}`);
  return join(base, "thyra-portal");
}

function safeUnlink(path: string) {
  try {
    unlinkSync(path);
  } catch {
    // Already removed.
  }
}

export function createAppearancePortal(options?: {
  dir?: string;
  upstreamAddress?: string;
  logger?: Logger;
  forceEnable?: boolean;
  env?: Record<string, string | undefined>;
}): AppearancePortal {
  const supported = options?.forceEnable ?? process.platform === "linux";
  const dir = options?.dir ?? defaultPortalDir();
  const logger = options?.logger;
  const env = options?.env ?? process.env;
  const upstreamPath = () =>
    parseUnixBusPath(
      options?.upstreamAddress !== undefined
        ? options.upstreamAddress
        : env.DBUS_SESSION_BUS_ADDRESS,
    );

  const byToken = new Map<string, PortalEndpoint>();
  const byTerminal = new Map<string, PortalEndpoint>();
  const uidHex = Buffer.from(String(process.getuid?.() ?? 0), "ascii").toString(
    "hex",
  );
  let disposed = false;

  const sendToClient = (conn: ClientConn, data: Buffer | string) => {
    if (conn.closed) return;
    try {
      conn.socket.write(data);
    } catch {
      // Closed concurrently.
    }
  };

  const forwardUpstream = (conn: ClientConn, msg: ParsedDbusMessage) => {
    if (conn.upstream && conn.upstreamReady) {
      try {
        conn.upstream.write(msg.raw);
      } catch {
        // Upstream dropped.
      }
      return;
    }
    if (conn.upstreamPending) {
      conn.upstreamQueue.push(msg);
    }
  };

  const fallbackQueued = (ep: PortalEndpoint, conn: ClientConn) => {
    conn.upstream = undefined;
    conn.upstreamPending = false;
    conn.upstreamReady = false;
    const queued = conn.upstreamQueue;
    conn.upstreamQueue = [];
    for (const msg of queued) {
      if (!conn.closed) handleDbusMessage(ep, conn, msg);
    }
  };

  const openUpstream = (ep: PortalEndpoint, conn: ClientConn, path: string) => {
    let phase: "sasl" | "dbus" = "sasl";
    conn.upstreamPending = true;
    void Bun.connect<UpstreamData>({
      unix: path,
      data: { client: conn },
      socket: {
        open(up) {
          if (conn.closed) {
            up.end();
            return;
          }
          conn.upstream = up;
          up.write(`\0AUTH EXTERNAL ${uidHex}\r\n`);
        },
        data(up, chunk) {
          if (conn.closed) {
            up.end();
            return;
          }
          conn.upstreamBuf = Buffer.concat([
            conn.upstreamBuf,
            Buffer.from(chunk),
          ]);
          if (phase === "sasl") {
            const idx = conn.upstreamBuf.indexOf("\r\n");
            if (idx === -1) return;
            const line = conn.upstreamBuf.toString("ascii", 0, idx);
            conn.upstreamBuf = conn.upstreamBuf.subarray(idx + 2);
            if (!line.startsWith("OK ")) {
              up.end();
              fallbackQueued(ep, conn);
              return;
            }
            phase = "dbus";
            up.write("BEGIN\r\n");
            conn.upstreamPending = false;
            conn.upstreamReady = true;
            for (const queued of conn.upstreamQueue) up.write(queued.raw);
            conn.upstreamQueue = [];
          }
          while (conn.upstreamBuf.length > 0) {
            let parsed: { msg: ParsedDbusMessage; consumed: number } | null;
            try {
              parsed = parseDbusMessage(conn.upstreamBuf);
            } catch {
              up.end();
              conn.upstream = undefined;
              conn.upstreamReady = false;
              return;
            }
            if (!parsed) break;
            conn.upstreamBuf = conn.upstreamBuf.subarray(parsed.consumed);
            const { msg } = parsed;
            if (
              msg.type === MSG_METHOD_RETURN &&
              conn.helloSerial !== undefined &&
              msg.replySerial === conn.helloSerial
            ) {
              try {
                const name = new DbusReader(msg.body, msg.le).string();
                if (name) conn.uniqueName = name;
              } catch {
                // Keep fallback uniqueName.
              }
              conn.helloSerial = undefined;
            }
            // Suppress host desktop appearance signals so Thyra stays authoritative.
            if (isAppearanceSettingChanged(msg)) continue;
            sendToClient(conn, msg.raw);
          }
        },
        close() {
          if (conn.upstreamPending) fallbackQueued(ep, conn);
          else {
            conn.upstream = undefined;
            conn.upstreamReady = false;
          }
        },
        error() {
          if (conn.upstreamPending) fallbackQueued(ep, conn);
          else {
            conn.upstream = undefined;
            conn.upstreamReady = false;
          }
        },
      },
    }).catch(() => {
      if (conn.upstreamPending) fallbackQueued(ep, conn);
      else {
        conn.upstream = undefined;
        conn.upstreamReady = false;
      }
    });
  };

  const replyReturn = (
    conn: ClientConn,
    req: ParsedDbusMessage,
    opts?: { sender?: string; signature?: string; body?: Buffer },
  ) => {
    if (req.flags & FLAG_NO_REPLY_EXPECTED) return;
    sendToClient(
      conn,
      buildDbusMessage({
        type: MSG_METHOD_RETURN,
        serial: conn.nextSerial++,
        replySerial: req.serial,
        destination: conn.uniqueName,
        sender: opts?.sender ?? DBUS_BUS_NAME,
        signature: opts?.signature,
        body: opts?.body,
      }),
    );
  };

  const replyError = (
    conn: ClientConn,
    req: ParsedDbusMessage,
    errorName: string,
    message: string,
    sender = VIRTUAL_PORTAL_OWNER,
  ) => {
    if (req.flags & FLAG_NO_REPLY_EXPECTED) return;
    sendToClient(
      conn,
      buildDbusMessage({
        type: MSG_ERROR,
        serial: conn.nextSerial++,
        replySerial: req.serial,
        destination: conn.uniqueName,
        sender,
        errorName,
        signature: "s",
        body: encodeStringBody(message),
      }),
    );
  };

  const sendSettingChanged = (
    conn: ClientConn,
    appearance: PortalAppearance,
  ) => {
    sendToClient(
      conn,
      buildDbusMessage({
        type: MSG_SIGNAL,
        serial: conn.nextSerial++,
        path: PORTAL_PATH,
        iface: PORTAL_SETTINGS_IFACE,
        member: "SettingChanged",
        sender: VIRTUAL_PORTAL_OWNER,
        signature: "ssv",
        body: encodeSettingChangedBody(schemeFor(appearance)),
      }),
    );
  };

  const handleDbusMessage = (
    ep: PortalEndpoint,
    conn: ClientConn,
    msg: ParsedDbusMessage,
  ) => {
    const scheme = schemeFor(ep.appearance);
    const hasUpstream = !!conn.upstream || conn.upstreamPending;

    if (msg.type === MSG_METHOD_CALL) {
      // 1. Portal Settings Read / ReadOne / ReadAll
      if (
        (msg.destination === PORTAL_BUS_NAME ||
          msg.destination === VIRTUAL_PORTAL_OWNER ||
          msg.path === PORTAL_PATH) &&
        msg.iface === PORTAL_SETTINGS_IFACE
      ) {
        if (msg.member === "Read" || msg.member === "ReadOne") {
          try {
            const r = new DbusReader(msg.body, msg.le);
            const ns = r.string();
            const key = r.string();
            if (ns === APPEARANCE_NS && key === COLOR_SCHEME_KEY) {
              replyReturn(conn, msg, {
                sender: VIRTUAL_PORTAL_OWNER,
                signature: "v",
                body:
                  msg.member === "Read"
                    ? encodeNestedVariantU32(scheme)
                    : encodeVariantU32(scheme),
              });
              return;
            }
          } catch {
            // Fall through to upstream or NotFound.
          }
          if (hasUpstream) {
            forwardUpstream(conn, msg);
            return;
          }
          replyError(
            conn,
            msg,
            "org.freedesktop.portal.Error.NotFound",
            "Requested setting not found",
          );
          return;
        }
        if (msg.member === "ReadAll") {
          let wantsAppearance: boolean;
          try {
            const namespaces = new DbusReader(msg.body, msg.le).stringArray();
            wantsAppearance =
              namespaces.length === 0 ||
              namespaces.includes("") ||
              namespaces.includes(APPEARANCE_NS);
          } catch {
            wantsAppearance = true;
          }
          if (wantsAppearance) {
            replyReturn(conn, msg, {
              sender: VIRTUAL_PORTAL_OWNER,
              signature: "a{sa{sv}}",
              body: encodeReadAllAppearance(scheme),
            });
            return;
          }
          if (hasUpstream) {
            forwardUpstream(conn, msg);
            return;
          }
          replyReturn(conn, msg, {
            sender: VIRTUAL_PORTAL_OWNER,
            signature: "a{sa{sv}}",
            body: Buffer.alloc(4),
          });
          return;
        }
      }

      // 2. Portal Settings Properties.Get("org.freedesktop.portal.Settings", "version")
      if (
        (msg.destination === PORTAL_BUS_NAME ||
          msg.destination === VIRTUAL_PORTAL_OWNER) &&
        msg.path === PORTAL_PATH &&
        msg.iface === DBUS_PROPERTIES_IFACE &&
        msg.member === "Get"
      ) {
        try {
          const r = new DbusReader(msg.body, msg.le);
          const iface = r.string();
          const prop = r.string();
          if (iface === PORTAL_SETTINGS_IFACE && prop === "version") {
            replyReturn(conn, msg, {
              sender: VIRTUAL_PORTAL_OWNER,
              signature: "v",
              body: encodeVariantU32(2),
            });
            return;
          }
        } catch {
          // Fall through.
        }
      }

      // 3. org.freedesktop.DBus bus management
      if (msg.destination === DBUS_BUS_NAME || msg.iface === DBUS_BUS_NAME) {
        if (msg.member === "Hello") {
          if (hasUpstream) {
            conn.helloSerial = msg.serial;
            forwardUpstream(conn, msg);
            return;
          }
          replyReturn(conn, msg, {
            signature: "s",
            body: encodeStringBody(conn.uniqueName),
          });
          sendToClient(
            conn,
            buildDbusMessage({
              type: MSG_SIGNAL,
              serial: conn.nextSerial++,
              path: DBUS_PATH,
              iface: DBUS_BUS_NAME,
              member: "NameAcquired",
              destination: conn.uniqueName,
              sender: DBUS_BUS_NAME,
              signature: "s",
              body: encodeStringBody(conn.uniqueName),
            }),
          );
          return;
        }
        if (msg.member === "AddMatch") {
          let rule: string;
          try {
            rule = new DbusReader(msg.body, msg.le).string();
          } catch {
            rule = "";
          }
          if (isSettingsMatchRule(rule)) {
            const first = !conn.subscribed;
            conn.subscribed = true;
            replyReturn(conn, msg);
            if (first && ep.appearanceSet) {
              sendSettingChanged(conn, ep.appearance);
            }
            return;
          }
          if (hasUpstream) {
            forwardUpstream(conn, msg);
            return;
          }
          replyReturn(conn, msg);
          return;
        }
        if (msg.member === "RemoveMatch") {
          let rule: string;
          try {
            rule = new DbusReader(msg.body, msg.le).string();
          } catch {
            rule = "";
          }
          if (isSettingsMatchRule(rule)) {
            conn.subscribed = false;
            replyReturn(conn, msg);
            return;
          }
          if (hasUpstream) {
            forwardUpstream(conn, msg);
            return;
          }
          replyReturn(conn, msg);
          return;
        }
        if (msg.member === "GetNameOwner") {
          try {
            const name = new DbusReader(msg.body, msg.le).string();
            if (name === PORTAL_BUS_NAME) {
              replyReturn(conn, msg, {
                signature: "s",
                body: encodeStringBody(VIRTUAL_PORTAL_OWNER),
              });
              return;
            }
          } catch {
            // Fall through.
          }
        }
        if (msg.member === "NameHasOwner") {
          try {
            const name = new DbusReader(msg.body, msg.le).string();
            if (name === PORTAL_BUS_NAME) {
              replyReturn(conn, msg, {
                signature: "b",
                body: encodeBoolBody(true),
              });
              return;
            }
          } catch {
            // Fall through.
          }
        }
      }
    }

    if (hasUpstream) {
      forwardUpstream(conn, msg);
      return;
    }

    if (msg.type === MSG_METHOD_CALL) {
      replyError(
        conn,
        msg,
        "org.freedesktop.DBus.Error.ServiceUnknown",
        `Service ${msg.destination ?? ""} is unavailable`,
        DBUS_BUS_NAME,
      );
    }
  };

  const broadcastAppearance = (
    ep: PortalEndpoint,
    appearance: PortalAppearance,
  ) => {
    let pushed = false;
    for (const conn of ep.clients) {
      if (conn.closed || conn.phase !== "dbus" || !conn.subscribed) continue;
      sendSettingChanged(conn, appearance);
      pushed = true;
    }
    return pushed;
  };

  const openEndpoint = (
    token: string,
    initial: PortalAppearance = "dark",
    appearanceSet = false,
  ): PortalEndpoint | null => {
    if (!supported || disposed) return null;
    const existing = byToken.get(token);
    if (existing) return existing;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      logger?.warn("appearance portal dir failed", {
        dir,
        error: String(error),
      });
      return null;
    }
    const socketPath = join(dir, `${token}.sock`);
    safeUnlink(socketPath);
    const guid = randomBytes(16).toString("hex");
    const ep: PortalEndpoint = {
      token,
      socketPath,
      appearance: initial,
      appearanceSet,
      clients: new Set(),
      nextClientNum: 1,
    };
    const listener = Bun.listen<ClientConn>({
      unix: socketPath,
      socket: {
        open(socket) {
          const conn: ClientConn = {
            socket,
            phase: "nul",
            buf: Buffer.alloc(0),
            uniqueName: `:1.${++ep.nextClientNum}`,
            subscribed: false,
            nextSerial: 1,
            upstreamPending: false,
            upstreamReady: false,
            upstreamBuf: Buffer.alloc(0),
            upstreamQueue: [],
            closed: false,
          };
          socket.data = conn;
          ep.clients.add(conn);
        },
        data(socket, chunk) {
          const conn = socket.data;
          if (!conn || conn.closed) return;
          conn.buf = Buffer.concat([conn.buf, Buffer.from(chunk)]);

          if (conn.phase === "nul") {
            if (conn.buf.length === 0) return;
            if (conn.buf[0] !== 0) {
              socket.end();
              return;
            }
            conn.buf = conn.buf.subarray(1);
            conn.phase = "sasl";
          }

          while (conn.phase === "sasl") {
            const idx = conn.buf.indexOf("\r\n");
            if (idx === -1) return;
            const line = conn.buf.toString("ascii", 0, idx);
            conn.buf = conn.buf.subarray(idx + 2);
            if (line === "BEGIN") {
              conn.phase = "dbus";
              const up = upstreamPath();
              if (up && up !== socketPath) openUpstream(ep, conn, up);
              break;
            }
            if (line === "AUTH" || line.startsWith("AUTH ")) {
              if (line.startsWith("AUTH EXTERNAL")) {
                if (line.trim() === "AUTH EXTERNAL") {
                  sendToClient(conn, "DATA\r\n");
                } else {
                  sendToClient(conn, `OK ${guid}\r\n`);
                }
              } else if (line.startsWith("AUTH ANONYMOUS")) {
                sendToClient(conn, `OK ${guid}\r\n`);
              } else {
                sendToClient(conn, "REJECTED EXTERNAL\r\n");
              }
            } else if (line === "DATA" || line.startsWith("DATA ")) {
              sendToClient(conn, `OK ${guid}\r\n`);
            } else if (line === "NEGOTIATE_UNIX_FD") {
              sendToClient(conn, "ERROR\r\n");
            } else if (line === "CANCEL") {
              sendToClient(conn, "REJECTED EXTERNAL\r\n");
            } else {
              sendToClient(conn, "ERROR\r\n");
            }
          }

          while (conn.phase === "dbus" && conn.buf.length > 0) {
            let parsed: { msg: ParsedDbusMessage; consumed: number } | null;
            try {
              parsed = parseDbusMessage(conn.buf);
            } catch {
              socket.end();
              return;
            }
            if (!parsed) break;
            conn.buf = conn.buf.subarray(parsed.consumed);
            handleDbusMessage(ep, conn, parsed.msg);
          }
        },
        close(socket) {
          const conn = socket.data;
          if (!conn) return;
          conn.closed = true;
          conn.upstream?.end();
          ep.clients.delete(conn);
        },
        error(socket) {
          const conn = socket.data;
          if (!conn) return;
          conn.closed = true;
          conn.upstream?.end();
          ep.clients.delete(conn);
        },
      },
    });
    ep.listener = listener;
    byToken.set(token, ep);
    return ep;
  };

  const closeEndpoint = (ep: PortalEndpoint) => {
    byToken.delete(ep.token);
    if (ep.terminalId && byTerminal.get(ep.terminalId) === ep) {
      byTerminal.delete(ep.terminalId);
    }
    for (const conn of ep.clients) {
      conn.closed = true;
      conn.upstream?.end();
      try {
        conn.socket.end();
      } catch {
        // Already closed.
      }
    }
    ep.clients.clear();
    try {
      ep.listener?.stop(true);
    } catch {
      // Already stopped.
    }
    safeUnlink(ep.socketPath);
  };

  return {
    supported,

    prepareLaunch(initial = "dark") {
      if (!supported || disposed) return null;
      const token = `ap${randomBytes(6).toString("hex")}`;
      const ep = openEndpoint(token, initial);
      if (!ep) return null;
      const launchEnv: Record<string, string> = {
        DBUS_SESSION_BUS_ADDRESS: `unix:path=${ep.socketPath}`,
      };
      if (!grokUsesTerminalTheme(env)) {
        launchEnv.GROK_THEME = "auto";
      }
      return {
        token,
        socketPath: ep.socketPath,
        labels: { [APPEARANCE_PORTAL_LABEL]: token },
        env: launchEnv,
      };
    },

    bindTerminal(terminalId, token) {
      const ep = byToken.get(token);
      if (!ep) return;
      ep.terminalId = terminalId;
      byTerminal.set(terminalId, ep);
    },

    discardToken(token) {
      const ep = byToken.get(token);
      if (ep && !ep.terminalId) closeEndpoint(ep);
    },

    ensureTerminal(terminalId, token, initial) {
      if (
        !supported ||
        disposed ||
        !token ||
        !/^[a-zA-Z0-9_-]{4,40}$/.test(token)
      )
        return;
      if (byTerminal.has(terminalId)) return;
      const ep = openEndpoint(token, initial ?? "dark", initial !== undefined);
      if (!ep) return;
      ep.terminalId = terminalId;
      byTerminal.set(terminalId, ep);
    },

    setAppearance(terminalId, appearance) {
      const ep = byTerminal.get(terminalId);
      if (!ep) return false;
      const changed = ep.appearance !== appearance || !ep.appearanceSet;
      ep.appearance = appearance;
      ep.appearanceSet = true;
      if (!changed) return ep.clients.size > 0;
      return broadcastAppearance(ep, appearance);
    },

    hasSubscriber(terminalId) {
      const ep = byTerminal.get(terminalId);
      if (!ep) return false;
      for (const conn of ep.clients) {
        if (!conn.closed && conn.phase === "dbus" && conn.subscribed)
          return true;
      }
      return false;
    },

    terminalIds() {
      return [...byTerminal.keys()];
    },

    pruneOrphans(liveTokens) {
      if (!supported || disposed) return;
      const live = new Set(liveTokens);
      for (const token of byToken.keys()) live.add(token);
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        if (!name.endsWith(".sock")) continue;
        const token = name.slice(0, -".sock".length);
        if (!live.has(token)) safeUnlink(join(dir, name));
      }
    },

    removeTerminal(terminalId) {
      const ep = byTerminal.get(terminalId);
      if (ep) closeEndpoint(ep);
    },

    dispose() {
      disposed = true;
      for (const ep of [...byToken.values()]) closeEndpoint(ep);
      byToken.clear();
      byTerminal.clear();
    },
  };
}
