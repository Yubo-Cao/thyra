import { agentAttentionPriority } from "./agentOrder";
import { t } from "./i18n";
import { customTabLabel, paneLocationName } from "./paneIdentity";
import type { Pane, Tab } from "./types";

// Tabs are what users navigate: a workspace holds tabs, a tab is a split
// tree of terminals. These name tabs and the terminals in them the same way
// in the sidebar, the tab strip and the switcher.

/**
 * A tab's name: its label, or "Tab N" by its place when the label is an
 * automatic one ("3", "Tab 3"), so the name follows the tab strip.
 */
export function tabName(tab?: Pick<Tab, "label" | "number">): string {
  if (!tab) return "";
  return customTabLabel(tab.label) || t("Tab {number}", { number: tab.number });
}

/** The name someone gave a tab: neither a number nor a new tab's "main". */
function ownTabName(tab?: Pick<Tab, "label">): string {
  const label = customTabLabel(tab?.label);
  return label === "main" ? "" : label;
}

const letters = (name: string) =>
  name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * What a tab's name adds beside the `title` of its only terminal: "" when one
 * says the other again ("SOLPS EIRENE GPU", "ptno-solps-eirene-gpu").
 */
export function tabNameBeside(title: string, tab?: Pick<Tab, "label">): string {
  const name = ownTabName(tab);
  const [a, b] = [letters(name), letters(title)];
  return a && (a.includes(b) || b.includes(a)) ? "" : name;
}

/** Paths and user@host prompts are what shells put in titles, not news. */
function tellingTitle(title: string, agent?: string): boolean {
  if (!title) return false;
  if (/^[~/]|^[A-Za-z]:[\\/]/.test(title) || title.includes("@")) return false;
  const name = agent?.trim().toLowerCase();
  return !name || title.toLowerCase() !== name;
}

/**
 * The name a terminal goes by in lists: the user's name for it, the title
 * its program set (an agent's current task), the name of `tab` when it has the
 * tab to itself, its folder, then its agent.
 */
export function terminalTitle(
  pane: Pick<
    Pane,
    "label" | "terminal_title_stripped" | "agent" | "cwd" | "foreground_cwd"
  >,
  tab?: Pick<Tab, "label">,
): string {
  const label = pane.label?.trim();
  if (label) return label;
  const title = pane.terminal_title_stripped?.trim() ?? "";
  if (tellingTitle(title, pane.agent)) return title;
  return (
    ownTabName(tab) ||
    paneLocationName(pane) ||
    pane.agent?.trim() ||
    t("Terminal")
  );
}

/** Where a terminal lives, for rows that list terminals across workspaces. */
export function terminalLocation(workspaceLabel: string, tab?: Tab): string {
  const name = tabName(tab);
  return name ? `${workspaceLabel} / ${name}` : workspaceLabel;
}

/** The status that most needs a look, by the agent list's attention order. */
export function mostUrgentAgentStatus(
  panes: readonly Pick<Pane, "agent_status">[],
): string | undefined {
  let best: string | undefined;
  for (const pane of panes) {
    if (
      best === undefined ||
      agentAttentionPriority(pane.agent_status) < agentAttentionPriority(best)
    )
      best = pane.agent_status;
  }
  return best;
}
