import type { Pane, Tab } from "./types";

// The sidebar lists every workspace open, with each terminal ("session") by
// its own name. Only a split tab has a heading over its sessions: a tab with
// one terminal mostly has that session's name, so the two share a row, with
// the tab's name beside the session's where it says more.

/** One line under a workspace: a tab heading or one of its sessions. */
export type WorkspaceTreeEntry<P extends Pick<Pane, "pane_id"> = Pane> =
  | {
      kind: "tab";
      tab: Tab;
      sessionCount: number;
    }
  | {
      kind: "session";
      tab: Tab;
      pane: P;
      /** Whether the session sits under a tab heading (one level deeper). */
      underHeading: boolean;
    };

/**
 * The lines under one workspace, in tab order and, within a tab, in the
 * split order the panes come in. Tabs with no live terminal are skipped.
 */
export function workspaceTreeEntries<P extends Pick<Pane, "pane_id">>(
  tabs: readonly Tab[],
  panesByTab: ReadonlyMap<string, readonly P[]>,
): WorkspaceTreeEntry<P>[] {
  const entries: WorkspaceTreeEntry<P>[] = [];
  for (const tab of tabs) {
    const panes = panesByTab.get(tab.tab_id) ?? [];
    if (panes.length === 0) continue;
    const heading = panes.length > 1;
    if (heading) entries.push({ kind: "tab", tab, sessionCount: panes.length });
    for (const pane of panes)
      entries.push({ kind: "session", tab, pane, underHeading: heading });
  }
  return entries;
}
