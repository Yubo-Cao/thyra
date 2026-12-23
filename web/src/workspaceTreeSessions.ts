import { customTabLabel } from "./paneIdentity";
import { tabName } from "./tabIdentity";
import type { Pane, Tab } from "./types";

// The sidebar lists every workspace open, with each terminal ("session") by
// its own name and its tab's name right above: a line in the session's own row,
// or a heading over the sessions of a split tab.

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
      /** The name of the tab it has to itself, for its row to show. */
      tabTitle: string;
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
      entries.push({
        kind: "session",
        tab,
        pane,
        underHeading: heading,
        // A workspace's only tab goes unnamed until someone names it.
        tabTitle:
          !heading && (tabs.length > 1 || customTabLabel(tab.label))
            ? tabName(tab)
            : "",
      });
  }
  return entries;
}
