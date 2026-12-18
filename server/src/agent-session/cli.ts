import { isAgentSessionKind } from "../../../shared/agentSession";
import { agentServiceEnvironment, agentSessionArgs } from "./default-args";
import { createHerdrReporter } from "./herdr-report";
import { type AgentHost, startAgentHost } from "./host";
import { agentSocketDir } from "./paths";

const USAGE = `Usage: thyra agent <claude|codex> [agent arguments...]

Runs a coding agent in this herdr-core terminal as an agent session: Thyra shows
it as a conversation instead of the agent's terminal UI. The terminal shows a
plain log; Ctrl+C ends the session.

Given no arguments but a conversation to resume, the session starts with
THYRA_AGENT_CLAUDE_ARGS or THYRA_AGENT_CODEX_ARGS, from the environment or
Thyra's service environment file. Codex given no approval or sandbox choice
runs in full access (--yolo).`;

/** `thyra agent <kind> [args...]`: host one agent session in this terminal. */
export async function runAgentCommand(argv: string[]): Promise<number | null> {
  if (argv[0] !== "agent") return null;
  const kind = argv[1];
  if (kind === "--help" || kind === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (!isAgentSessionKind(kind)) {
    console.error(USAGE);
    return 2;
  }
  if (process.platform === "win32") {
    console.error("thyra agent is not available on Windows.");
    return 1;
  }
  const paneId = process.env.HC_TERMINAL_ID;
  const herdrSocketPath = process.env.HC_TERMINAL_SOCKET;
  if (!paneId || !herdrSocketPath) {
    console.error(
      "thyra agent must run inside a herdr-core terminal: HC_TERMINAL_ID and HC_TERMINAL_SOCKET are not set.\nOpen a terminal in herdr-core (or Thyra) and run it there.",
    );
    return 1;
  }
  const write = (value: string) => {
    try {
      process.stdout.write(value);
    } catch {
      // The terminal is gone; the session ends with its hangup signal.
    }
  };
  process.stdout.on("error", () => undefined);
  let host: AgentHost;
  try {
    host = await startAgentHost({
      kind,
      args: agentSessionArgs(kind, argv.slice(2), agentServiceEnvironment()),
      paneId,
      herdrSocketPath,
      cwd: process.cwd(),
      socketDir: agentSocketDir(),
      write,
      reporter: createHerdrReporter({ kind, write }),
    });
  } catch (error) {
    console.error(`thyra agent: ${(error as Error).message}`);
    return 1;
  }
  if (host.failedToStart) return 1;
  let code = 0;
  const stop = (exitCode: number) => () => {
    code = exitCode;
    void host.shutdown();
  };
  process.on("SIGINT", stop(130));
  process.on("SIGTERM", stop(143));
  process.on("SIGHUP", stop(129));
  await host.closed;
  return code;
}
