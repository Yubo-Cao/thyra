import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { createSecureContext } from "node:tls";
import { parseArgs } from "node:util";
import { validateSshDestination } from "../bridge/ssh-command";
import { defaultHcSocketPath, validateHcSessionName } from "../herdr-core/wire";
import { type LogLevel, parseLogLevel, serverLogger } from "../utils/logger";
import { thyraEnv } from "./environment";

type CliArgs = Partial<{
  host: string;
  port: string;
  "tls-cert": string;
  "tls-key": string;
  "socket-path": string;
  "ssh-host": string;
  session: string;
  machine: string;
  "public-dir": string;
  "log-level": string;
  open: boolean;
  help: boolean;
  version: boolean;
}>;

export type ServerConfig = {
  appVersion: string;
  host: string;
  port: number;
  /** Non-loopback listener: every request logs in, even from this host. */
  authRequired: boolean;
  tls?: { cert: Buffer; key: Buffer };
  /** Local `herdr-core` socket/pipe path. */
  socketPath: string;
  publicDir: string;
  sshHost?: string;
  session?: string;
  machine?: string;
  openBrowserRequested: boolean;
  logLevel: LogLevel;
  hasExplicitSocketPath: boolean;
};

const cliOptions = {
  host: { type: "string" },
  port: { type: "string" },
  "tls-cert": { type: "string" },
  "tls-key": { type: "string" },
  "socket-path": { type: "string" },
  "ssh-host": { type: "string" },
  session: { type: "string" },
  machine: { type: "string" },
  "public-dir": { type: "string" },
  "log-level": { type: "string" },
  open: { type: "boolean" },
  help: { type: "boolean" },
  version: { type: "boolean", short: "V" },
} as const;

export function resolveServerLogLevel(
  cliValue: string | undefined,
  envValue: string | undefined,
): LogLevel {
  return parseLogLevel(cliValue ?? envValue ?? "info");
}

export function loadServerTls(
  certPath: string | undefined,
  keyPath: string | undefined,
): ServerConfig["tls"] {
  if (!certPath && !keyPath) return undefined;
  if (!certPath || !keyPath) {
    throw new Error(
      "TLS requires both --tls-cert and --tls-key (or THYRA_TLS_CERT and THYRA_TLS_KEY).",
    );
  }
  try {
    const tls = { cert: readFileSync(certPath), key: readFileSync(keyPath) };
    createSecureContext(tls);
    return tls;
  } catch (error) {
    throw new Error(`Invalid TLS configuration: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

export function loadServerConfig(
  appVersion: string,
  argv = process.argv.slice(2),
): ServerConfig {
  let args: CliArgs;
  try {
    args = parseArgs({
      args: argv,
      options: cliOptions,
      strict: true,
      allowPositionals: false,
    }).values as CliArgs;
  } catch (e) {
    console.error(`[bridge] ${(e as Error).message}`);
    console.error("Run `thyra --help` for usage.");
    process.exit(2);
  }

  if (args.help) {
    console.log(`Thyra — Web and mobile client for herdr-core (hc)

Usage: thyra [options]
       thyra service <action>
       thyra herdr <status|setup>
       thyra shell-integration install|uninstall|status [--shell bash|zsh|fish|all]
       thyra agent <claude|codex> [agent arguments...]   run an agent session in this hc terminal
       thyra user|session|grant|share ... accounts, logins and sharing (see \`thyra user --help\`)

Service actions:
  install [--force]           install and start the platform user service
  status                      show service status
  restart                     restart the managed service
  reload                      reload its definition and restart the service
  uninstall                   stop and remove the service definition
  Run \`thyra service --help\` for service details.

Options (flags override env vars):
  --host <addr>              listen address          (env HOST,             default 127.0.0.1)
  --port <n>                 listen port             (env PORT,             default 8787)
  --tls-cert <path>          PEM certificate chain   (env THYRA_TLS_CERT; requires --tls-key)
  --tls-key <path>           PEM private key         (env THYRA_TLS_KEY;  requires --tls-cert)
  --socket-path <path>       herdr-core socket path  (env HC_SOCKET)
  --ssh-host <user@host>     remote hc over SSH      (env THYRA_SSH_HOST)
  --session <name>           named hc session        (env HC_SESSION)
  --machine <name>           remote hc machine name  (env THYRA_HC_MACHINE)
  --public-dir <path>        static assets dir       (env PUBLIC_DIR,       default: embedded)
  --log-level <level>        error|warn|info|debug   (env THYRA_LOG_LEVEL,  default: info)
  --open                     open browser on start   (env OPEN_BROWSER=1)
  -V, --version              show version
  --help                     show this help
`);
    process.exit(0);
  }

  if (args.version) {
    console.log(`thyra ${appVersion}`);
    process.exit(0);
  }

  let logLevel: LogLevel;
  try {
    logLevel = resolveServerLogLevel(args["log-level"], thyraEnv("LOG_LEVEL"));
  } catch (error) {
    console.error(`[bridge] ${(error as Error).message}`);
    process.exit(2);
  }

  const host = String(args.host ?? process.env.HOST ?? "127.0.0.1");
  const port = Number(args.port ?? process.env.PORT ?? 8787);
  let tls: ServerConfig["tls"];
  try {
    tls = loadServerTls(
      args["tls-cert"] ?? thyraEnv("TLS_CERT"),
      args["tls-key"] ?? thyraEnv("TLS_KEY"),
    );
  } catch (error) {
    console.error(`[bridge] ${(error as Error).message}`);
    process.exit(2);
  }
  const authRequired = !isLocalHost(host);

  const sshHostValue =
    (typeof args["ssh-host"] === "string" && args["ssh-host"]) ||
    thyraEnv("SSH_HOST") ||
    undefined;
  let sshHost: string | undefined;
  try {
    sshHost = sshHostValue ? validateSshDestination(sshHostValue) : undefined;
  } catch (error) {
    console.error(`[bridge] ${(error as Error).message}`);
    process.exit(2);
  }

  const rawSession =
    (typeof args.session === "string" && args.session) ||
    process.env.HC_SESSION ||
    undefined;
  let session: string | undefined;
  try {
    session = rawSession
      ? validateHcSessionName(rawSession) || undefined
      : undefined;
  } catch (error) {
    console.error(`[bridge] ${(error as Error).message}`);
    process.exit(2);
  }

  const machine =
    (typeof args.machine === "string" && args.machine.trim()) ||
    thyraEnv("HC_MACHINE")?.trim() ||
    undefined;

  const hasExplicitSocketPath =
    (typeof args["socket-path"] === "string" &&
      args["socket-path"].length > 0) ||
    Boolean(process.env.HC_SOCKET?.trim());

  const socketPath = resolveSocketPath(args, session);

  return {
    appVersion,
    host,
    port,
    authRequired,
    tls,
    socketPath,
    publicDir: resolvePublicDir(args),
    sshHost,
    session,
    machine,
    openBrowserRequested:
      args.open === true || process.env.OPEN_BROWSER === "1",
    logLevel,
    hasExplicitSocketPath,
  };
}

function isLocalHost(host: string) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

export function nativeSocketPath(
  socketPath: string,
  platform: string = process.platform,
): string {
  const lowerPath = socketPath.toLowerCase();
  if (
    platform !== "win32" ||
    lowerPath.startsWith("\\\\.\\pipe\\") ||
    lowerPath.startsWith("\\\\?\\pipe\\")
  ) {
    return socketPath;
  }
  return `\\\\.\\pipe\\${socketPath}`;
}

function resolveSocketPath(args: CliArgs, session: string | undefined): string {
  const fromFlag = args["socket-path"];
  if (typeof fromFlag === "string" && fromFlag.trim().length > 0) {
    return nativeSocketPath(fromFlag.trim());
  }
  if (process.env.HC_SOCKET?.trim()) {
    return nativeSocketPath(process.env.HC_SOCKET.trim());
  }
  return defaultHcSocketPath({ session });
}

function resolvePublicDir(args: CliArgs): string {
  const fromFlag = args["public-dir"];
  if (typeof fromFlag === "string") return fromFlag;
  if (process.env.PUBLIC_DIR) return process.env.PUBLIC_DIR;
  const exeDir = dirname(process.execPath);
  const nextToExe = join(exeDir, "public");
  if (existsSync(nextToExe)) return nextToExe;
  return join(process.cwd(), "public");
}

export function getLanIPs(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((ifaces) => ifaces ?? [])
    .filter(({ family, internal }) => family === "IPv4" && !internal)
    .map(({ address }) => address);
}

export function isAnyHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::";
}

function formatUrlHost(host: string): string {
  if (host === "127.0.0.1" || host === "::1") return "localhost";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

export function browserUrlFor(host: string, port: number, tls = false): string {
  const browserHost = isAnyHost(host) ? "localhost" : formatUrlHost(host);
  return `${tls ? "https" : "http"}://${browserHost}:${port}`;
}

export function openBrowser(config: ServerConfig, url: string) {
  if (!config.openBrowserRequested) return;
  const opener =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const openerArgs =
    process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    Bun.spawn([opener, ...openerArgs], { stdout: "ignore", stderr: "ignore" });
  } catch (e) {
    serverLogger.child("browser").warn("failed to open browser", { error: e });
  }
}
