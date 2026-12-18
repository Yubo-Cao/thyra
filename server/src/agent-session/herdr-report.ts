import type {
  AgentSessionKind,
  AgentSessionStatus,
} from "../../../shared/agentSession";

/**
 * Reports the hosted agent's state to `herdr-core` via native OSC 7501
 * (Program Status Protocol) written to the terminal's stdout, so the workspace
 * tree and task notifications treat a `thyra agent` terminal identically to one
 * running the agent's own TUI.
 */

export type HerdrAgentState = "idle" | "working" | "blocked";

export function herdrStateOf(status: AgentSessionStatus): HerdrAgentState {
  if (status === "running") return "working";
  if (status === "awaiting_approval") return "blocked";
  return "idle";
}

export function encodeOsc7501(args: {
  state: HerdrAgentState;
  app: string;
  message?: string;
}): string {
  const fields = [`state=${args.state}`];
  if (args.app) fields.push(`app=${args.app}`);
  if (args.message) {
    fields.push(`msg=${Buffer.from(args.message, "utf8").toString("base64")}`);
  }
  return `\x1b]7501;${fields.join(":")}\x1b\\`;
}

export function encodeOsc7501Clear(): string {
  return "\x1b]7501;state=clear\x1b\\";
}

export function createHerdrReporter(args: {
  kind: AgentSessionKind;
  write: (text: string) => void;
}) {
  let last: { state: HerdrAgentState; message?: string } | null = null;
  let released = false;

  return {
    /** Report a state; identical consecutive states are emitted once. */
    report(state: HerdrAgentState, message?: string) {
      if (released) return;
      if (last?.state === state && last.message === message) return;
      last = { state, ...(message ? { message } : {}) };
      args.write(encodeOsc7501({ state, app: args.kind, message }));
    },
    /** The agent is gone: clear the OSC 7501 status record on the terminal. */
    release(): Promise<void> {
      if (released) return Promise.resolve();
      released = true;
      args.write(encodeOsc7501Clear());
      return Promise.resolve();
    },
  };
}

export type HerdrReporter = ReturnType<typeof createHerdrReporter>;
