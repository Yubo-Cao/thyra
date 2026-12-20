import { normalizeSearchText } from "./searchText";
import { paneHasAgent } from "./components/agentSession";
import { mostUrgentAgentStatus, tabName, terminalTitle } from "./tabIdentity";
import type { Pane, PaneLayout, Tab, Workspace } from "./types";

/**
 * One switcher entry: a tab, or an agent terminal inside a split tab. A tab
 * lands on the terminal last focused in it; an agent on its own terminal.
 */
export type JumpEntry = {
  /** Unique among entries: `tab:<id>` or `agent:<pane id>`. */
  key: string;
  kind: "tab" | "agent";
  tabId: string;
  /** The terminal an agent entry lands on. */
  paneId?: string;
  /** The tab's name, or the agent terminal's title. */
  title: string;
  workspaceLabel: string;
  tabLabel: string;
  cwd: string;
  /** Agents shown as icons: the tab's, or the agent itself. */
  agents: { paneId: string; agent: string; status: string }[];
  /** The tab's most urgent agent status, or the agent's own. */
  agentStatus?: string;
  /** Terminals in the entry's tab. */
  splitCount: number;
  current: boolean;
  /** What a typed search matches: every name, folder and agent it covers. */
  search: string;
};

export type JumpTarget = { tabId: string; paneId?: string };

type ActivePaneSnapshot = {
  selectedPaneId?: string | null;
  layout?: Pick<PaneLayout, "panes" | "focused_pane_id"> | null;
};

type JumpSnapshot = {
  layout?: Pick<PaneLayout, "panes"> | null;
  panes: Pane[];
  recentPaneIds: string[];
  tabs: Tab[];
  workspaces: Workspace[];
};

/** Resolves selection only when it still belongs to the active layout. */
export function activePaneIdForSnapshot(
  snapshot: ActivePaneSnapshot,
): string | undefined {
  return snapshot.selectedPaneId &&
    snapshot.layout?.panes.some(
      (pane) => pane.pane_id === snapshot.selectedPaneId,
    )
    ? snapshot.selectedPaneId
    : snapshot.layout?.focused_pane_id;
}

/** A pane can be closed inline only while a sibling keeps its tab alive. */
export function paneCanClose(
  panes: readonly Pick<Pane, "pane_id" | "tab_id">[],
  paneId: string,
): boolean {
  const target = panes.find((pane) => pane.pane_id === paneId);
  return (
    !!target &&
    panes.some(
      (pane) => pane.pane_id !== paneId && pane.tab_id === target.tab_id,
    )
  );
}

/** The recently visited tabs, most recent first, for the held-key switcher. */
export function recentTabJumpEntries(
  snapshot: JumpSnapshot,
  activePaneId?: string | null,
): JumpEntry[] {
  return jumpEntries(snapshot, activePaneId, false);
}

/**
 * Every open tab and the agents inside split tabs, filtered by workspace,
 * tab, directory, agent, status or title. Recent tabs come first, then the
 * rest in workspace and tab order; matches keep that order rather than a
 * relevance ranking, so the list stays stable while the query grows.
 */
export function tabJumpSearchEntries(
  snapshot: JumpSnapshot,
  query: string,
  activePaneId?: string | null,
): JumpEntry[] {
  const entries = jumpEntries(snapshot, activePaneId, true);
  const tokens = normalizeSearchText(query).split(" ").filter(Boolean);
  if (tokens.length === 0) return entries;
  return entries.filter((entry) => {
    const haystack = normalizeSearchText(entry.search);
    return tokens.every((token) => haystack.includes(token));
  });
}

/** Returns where to go, excluding an invalid or already-current entry. */
export function jumpTarget(
  entries: readonly JumpEntry[],
  index: number,
): JumpTarget | null {
  const entry = entries[index];
  if (!entry || entry.current) return null;
  return entry.paneId
    ? { tabId: entry.tabId, paneId: entry.paneId }
    : { tabId: entry.tabId };
}

function jumpEntries(
  snapshot: JumpSnapshot,
  activePaneId: string | null | undefined,
  everything: boolean,
): JumpEntry[] {
  const paneById = new Map(snapshot.panes.map((pane) => [pane.pane_id, pane]));
  const tabById = new Map(snapshot.tabs.map((tab) => [tab.tab_id, tab]));
  const workspaceById = new Map(
    snapshot.workspaces.map((workspace) => [workspace.workspace_id, workspace]),
  );
  const panesByTab = new Map<string, Pane[]>();
  for (const pane of snapshot.panes) {
    const panes = panesByTab.get(pane.tab_id);
    if (panes) panes.push(pane);
    else panesByTab.set(pane.tab_id, [pane]);
  }
  const activeTabId = activePaneId
    ? paneById.get(activePaneId)?.tab_id
    : undefined;
  // A tab goes by the terminal last visited in it.
  const leadPane = new Map<string, Pane>();
  const orderedPaneIds = [
    ...snapshot.recentPaneIds,
    ...(snapshot.layout?.panes.map((pane) => pane.pane_id) ?? []),
  ];
  const tabIds: string[] = [];
  for (const paneId of orderedPaneIds) {
    const pane = paneById.get(paneId);
    if (!pane || !tabById.has(pane.tab_id) || leadPane.has(pane.tab_id))
      continue;
    leadPane.set(pane.tab_id, pane);
    tabIds.push(pane.tab_id);
  }
  if (everything) {
    const workspaceNumber = (tab: Tab) =>
      workspaceById.get(tab.workspace_id)?.number ?? Number.MAX_SAFE_INTEGER;
    const rest = snapshot.tabs
      .filter((tab) => !leadPane.has(tab.tab_id) && panesByTab.has(tab.tab_id))
      .sort(
        (a, b) =>
          workspaceNumber(a) - workspaceNumber(b) || a.number - b.number,
      );
    for (const tab of rest) tabIds.push(tab.tab_id);
  }

  return tabIds.flatMap((tabId) => {
    const tab = tabById.get(tabId)!;
    const panes = panesByTab.get(tabId) ?? [];
    const workspace = workspaceById.get(tab.workspace_id);
    const workspaceLabel = workspace?.label || tab.workspace_id;
    const name = tabName(tab);
    const lead = leadPane.get(tabId) ?? panes[0];
    const agents = panes.filter(paneHasAgent);
    const tabEntry: JumpEntry = {
      key: `tab:${tabId}`,
      kind: "tab",
      tabId,
      title: name,
      workspaceLabel,
      tabLabel: name,
      cwd: lead ? paneCwd(lead) : "",
      agents: agents.map(agentMark),
      agentStatus: mostUrgentAgentStatus(agents),
      splitCount: panes.length,
      current: tabId === activeTabId,
      search: searchValue(workspaceLabel, name, panes),
    };
    // A single terminal is its tab: only splits list their agents apart.
    if (!everything || panes.length < 2) return [tabEntry];
    return [
      tabEntry,
      ...agents.map(
        (pane): JumpEntry => ({
          key: `agent:${pane.pane_id}`,
          kind: "agent",
          tabId,
          paneId: pane.pane_id,
          title: terminalTitle(pane),
          workspaceLabel,
          tabLabel: name,
          cwd: paneCwd(pane),
          agents: [agentMark(pane)],
          agentStatus: pane.agent_status,
          splitCount: panes.length,
          current: pane.pane_id === activePaneId,
          search: searchValue(workspaceLabel, name, [pane]),
        }),
      ),
    ];
  });
}

function paneCwd(pane: Pick<Pane, "cwd" | "foreground_cwd">) {
  return pane.foreground_cwd ?? pane.cwd ?? "";
}

function agentMark(pane: Pane & { agent: string }) {
  return { paneId: pane.pane_id, agent: pane.agent, status: pane.agent_status };
}

function searchValue(
  workspaceLabel: string,
  tabLabel: string,
  panes: readonly Pane[],
): string {
  return [
    workspaceLabel,
    tabLabel,
    ...panes.flatMap((pane) => [
      terminalTitle(pane),
      paneCwd(pane),
      pane.agent ? `${pane.agent} ${pane.agent_status}` : "",
    ]),
  ]
    .filter(Boolean)
    .join(" ");
}
