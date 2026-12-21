import { customTabLabel } from "./paneIdentity";
import type { Pane, Tab } from "./types";

// The sidebar lists every workspace open: its tabs, and under them each
// terminal ("session") by its own name. The rules for when a tab gets a
// heading follow herdr-app's workspace tree, so both apps show the same
// structure for the same `doc("herdr-app")`.

/** One line under a workspace: a tab heading or one of its sessions. */
export type WorkspaceTreeEntry<P extends Pick<Pane, "pane_id"> = Pane> =
  | {
      kind: "tab";
      tab: Tab;
      /** Sessions in the tab, shown beside the heading only when > 1. */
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
 * A tab gets a heading when someone named it, when it holds several
 * terminals, or when its workspace has several tabs. A lone unnamed tab
 * with one terminal is the workspace itself: its session sits directly
 * under the workspace.
 */
export function tabHasHeading(
  tab: Pick<Tab, "label">,
  sessionCount: number,
  workspaceTabCount: number,
): boolean {
  return (
    customTabLabel(tab.label) !== "" ||
    sessionCount > 1 ||
    workspaceTabCount > 1
  );
}

/** A tab heading counts its sessions only when there is more than one. */
export function tabSessionCountShown(sessionCount: number): boolean {
  return sessionCount > 1;
}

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
    const heading = tabHasHeading(tab, panes.length, tabs.length);
    if (heading) entries.push({ kind: "tab", tab, sessionCount: panes.length });
    for (const pane of panes)
      entries.push({ kind: "session", tab, pane, underHeading: heading });
  }
  return entries;
}
