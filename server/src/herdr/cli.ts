import { loadServerConfig } from "../config/server-config";
import { probeHerdrCore } from "../herdr-core/client";
import {
  detectHerdrSetup,
  type HerdrSetupGuard,
  type HerdrSetupResult,
  type HerdrSetupState,
  setupHerdr,
  stopManagedHerdr,
} from "./bootstrap";
import { removeLegacyHerdrService } from "./legacy-service";

function herdrHelp(): string {
  return `Set up, inspect or stop the local herdr-core server (\`hc\`).

Usage:
  thyra herdr setup
  thyra herdr status
  thyra herdr uninstall

Setup installs the herdr-core build this Thyra is tested with when there is
none, starts it, and lets Thyra start it again after a reboot. Status checks
whether herdr-core is reachable or installed. Uninstall stops a herdr-core that
setup started, which ends its terminals, and removes the Herdr service of Thyra
0.12 and older; binaries and data are kept.
`;
}

export interface HerdrCommandDeps {
  loadConfig?: typeof loadServerConfig;
  detect?: () => Promise<HerdrSetupState>;
  setup?: () => Promise<HerdrSetupResult>;
  uninstall?: () => string[];
  log?: (message: string) => void;
  error?: (message: string) => void;
}

// loadServerConfig parses process.argv strictly, so remove the herdr words
// first. Guarded so tests (and unusual argv layouts) never mutate argv.
function stripHerdrArgv(action: string) {
  if (process.argv[2] === "herdr" && process.argv[3] === action) {
    process.argv.splice(2, 2);
  }
}

function uninstallHerdr(): string[] {
  const removed: string[] = [];
  if (stopManagedHerdr()) removed.push("Stopped herdr-core.");
  if (removeLegacyHerdrService())
    removed.push("Removed the Herdr service of an earlier Thyra version.");
  return removed;
}

/**
 * Handle `thyra herdr ...`. Returns null when argv is not a herdr command,
 * matching the runServiceCommand convention.
 */
export async function runHerdrCommand(
  args: string[],
  appVersion: string,
  dependencies: HerdrCommandDeps = {},
): Promise<number | null> {
  if (args[0] !== "herdr") return null;
  const log = dependencies.log ?? console.log;
  const error = dependencies.error ?? console.error;
  const action = args[1];
  if (
    args.length === 1 ||
    action === "help" ||
    action === "--help" ||
    action === "-h"
  ) {
    log(herdrHelp());
    return 0;
  }
  if (action !== "setup" && action !== "status" && action !== "uninstall") {
    error(`unknown herdr action: ${action}`);
    error("Run `thyra herdr --help` for usage.");
    return 1;
  }

  try {
    if (action === "uninstall") {
      const removed = (dependencies.uninstall ?? uninstallHerdr)();
      for (const line of removed) log(line);
      if (removed.length === 0)
        log("Thyra has not set up a Herdr server here.");
      return 0;
    }
    stripHerdrArgv(action);
    const loadConfig = dependencies.loadConfig ?? loadServerConfig;
    const config = loadConfig(appVersion);
    const guard: HerdrSetupGuard = {
      sshHost: config.sshHost,
      session: config.session,
      machine: config.machine,
      hasExplicitSocketPath: config.hasExplicitSocketPath,
    };
    const target = config.sshHost
      ? {
          kind: "ssh" as const,
          sshDestination: config.sshHost,
          ...(config.session ? { session: config.session } : {}),
        }
      : { kind: "socket" as const, socketPath: config.socketPath };
    const ping = async () => {
      const info = await probeHerdrCore(target);
      return { version: info.version, protocol: info.protocol };
    };
    const detect =
      dependencies.detect ??
      (() => detectHerdrSetup({ guard, socketPath: config.socketPath, ping }));

    if (action === "status") {
      const state = await detect();
      if (state.state === "running") {
        log(
          `herdr-core is running (version ${state.version}, protocol ${state.protocol}).`,
        );
      } else if (state.state === "installed") {
        log(`herdr-core is installed but not running: ${state.binaryPath}`);
        log("Run `thyra herdr setup` or `hc server start` to start it.");
      } else {
        log("herdr-core (`hc`) is not installed.");
        log("Run `thyra herdr setup` to install and start it.");
      }
      return 0;
    }

    const setup =
      dependencies.setup ??
      (() => setupHerdr({ guard, socketPath: config.socketPath, ping }));
    const result = await setup();
    if (result.outcome === "already-running") {
      log(
        `herdr-core is already running (version ${result.version}, protocol ${result.protocol}).`,
      );
    } else {
      log(`Started herdr-core ${result.version}.`);
      log(`Binary: ${result.binaryPath}`);
    }
    return 0;
  } catch (cause) {
    error(`thyra herdr: ${(cause as Error).message}`);
    error("Run `thyra herdr --help` for usage.");
    return 1;
  }
}
