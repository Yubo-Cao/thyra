import { msg, t } from "./i18n";
import type { Pane } from "./types";

const ATTENTION_STATUSES = [
  "blocked",
  "error",
  "done",
  "background",
  "working",
  "idle",
  "unknown",
] as const;

const AGENT_STATUS_TEXT: Record<string, string> = {
  // herdr-app's word for an agent waiting on a person.
  blocked: msg("Needs you"),
  error: msg("Error"),
  done: msg("Done"),
  working: msg("Working"),
  background: msg("Background"),
  idle: msg("Idle"),
  unknown: msg("Unknown"),
};

/** The status Herdr reports, translated when it is a known agent state. */
export function agentStatusText(status: string): string {
  const text = AGENT_STATUS_TEXT[status.toLowerCase()];
  return text ? t(text) : status;
}

/** A pane's status as text: what its agent waits for says more than "Background". */
export function paneStatusText(
  pane: Pick<Pane, "agent_status" | "waiting_for">,
): string {
  return pane.waiting_for
    ? t("Waiting for Slurm")
    : agentStatusText(pane.agent_status);
}

/** The jobs whose end will prompt the agent, a line for each watch. */
export const paneWaitDetail = (pane: Pick<Pane, "waiting_for">) =>
  pane.waiting_for
    ?.map(({ host, job_ids }) => `slurm:${host}/${job_ids}`)
    .join("\n");

export function agentAttentionPriority(status: string): number {
  const index = ATTENTION_STATUSES.indexOf(
    status.toLowerCase() as (typeof ATTENTION_STATUSES)[number],
  );
  return index < 0 ? ATTENTION_STATUSES.length - 1 : index;
}

/** Join server activity metadata; no activity history is tracked in the browser. */
export function withAgentActivity(
  panes: readonly Pane[],
  result: unknown,
): Pane[] {
  const agents =
    result && typeof result === "object" && "agents" in result
      ? result.agents
      : null;
  if (!Array.isArray(agents)) return [...panes];
  const byPane = new Map<string, Record<string, unknown>>();
  for (const agent of agents) {
    if (
      !agent ||
      typeof agent !== "object" ||
      typeof agent.pane_id !== "string"
    )
      continue;
    byPane.set(agent.pane_id, agent);
  }
  return panes.map((pane) => {
    const agent = byPane.get(pane.pane_id);
    // Done and Idle share Herdr's underlying Idle state and sequence; only
    // the seen flag changes. The list calls can straddle an acknowledgement.
    const sameCompletedState =
      (pane.agent_status === "idle" || pane.agent_status === "done") &&
      (agent?.agent_status === "idle" || agent?.agent_status === "done");
    // Still reject metadata from a replacement or an actual state transition.
    if (
      !agent ||
      agent.terminal_id !== pane.terminal_id ||
      agent.agent !== pane.agent ||
      (agent.agent_status !== pane.agent_status && !sameCompletedState)
    )
      return pane;
    const sequence = agent.state_change_seq;
    const activity = agent.last_activity_at;
    return {
      ...pane,
      ...(typeof sequence === "number" &&
      Number.isSafeInteger(sequence) &&
      sequence >= 0
        ? { state_change_seq: sequence }
        : {}),
      // Activity is kept only for settled agents. A working agent's
      // timestamp (or one whose background work runs on) moves on every
      // poll and would re-render the whole app.
      ...(typeof activity === "number" &&
      Number.isFinite(activity) &&
      activity > 0 &&
      !["working", "background"].includes(pane.agent_status.toLowerCase())
        ? { last_activity_at: activity }
        : {}),
    };
  });
}

/**
 * A pane without its activity timestamp. The bridge moves
 * `last_activity_at` whenever an idle agent writes its session file; a view
 * that does not show it must not re-render for it.
 */
export type PaneWithoutActivity = Omit<Pane, "last_activity_at">;

function sameFieldValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  return (
    typeof left === "object" &&
    typeof right === "object" &&
    left !== null &&
    right !== null &&
    JSON.stringify(left) === JSON.stringify(right)
  );
}

function sameFields(left: object, right: object): boolean {
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  return leftKeys.every((key) => key in b && sameFieldValue(a[key], b[key]));
}

/**
 * Derives activity-free panes whose identity follows their content: a pane
 * keeps its object, and the list its array, across refreshes that change
 * nothing but activity timestamps. `previous` is the last list derived.
 */
export function stablePanesWithoutActivity(
  panes: readonly Pane[],
  previous: readonly PaneWithoutActivity[],
): readonly PaneWithoutActivity[] {
  const previousById = new Map(previous.map((pane) => [pane.pane_id, pane]));
  let changed = panes.length !== previous.length;
  const next = panes.map((pane, index) => {
    const stripped: Pane = { ...pane };
    delete stripped.last_activity_at;
    const prior = previousById.get(pane.pane_id);
    const kept = prior && sameFields(prior, stripped) ? prior : stripped;
    if (kept !== previous[index]) changed = true;
    return kept;
  });
  return changed ? next : previous;
}

let activityFreeSource: readonly Pane[] | null = null;
let activityFreePanes: readonly PaneWithoutActivity[] = [];

/**
 * Store selector for the panes without their activity timestamps. Select
 * this instead of `state.panes` unless the view reads activity.
 */
export function selectPanesWithoutActivity(state: {
  panes: readonly Pane[];
}): PaneWithoutActivity[] {
  if (state.panes !== activityFreeSource) {
    activityFreePanes = stablePanesWithoutActivity(
      state.panes,
      activityFreePanes,
    );
    activityFreeSource = state.panes;
  }
  // Consumers hold the list as the store's own pane array type.
  return activityFreePanes as PaneWithoutActivity[];
}
