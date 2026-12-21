import { memo, useRef, useState } from "react";
import { agentStatusText } from "../agentOrder";
import { workspaceCan } from "../capabilities";
import { t } from "../i18n";
import { store, useStoreSelector } from "../store";
import { hoverTerminal } from "../terminalHover";
import { tabName, terminalTitle } from "../tabIdentity";
import type { Pane, Tab } from "../types";
import { tabSessionCountShown } from "../workspaceTreeSessions";
import { AgentStatusIcon } from "./AgentStatusIcon";
import { paneHasAgent } from "./agentSession";
import { TextInputDialog } from "./ModalDialogs";
import { requestCloseTab } from "./TabBar";
import {
  focusTreeItem,
  focusTreeParent,
  keyboardContextMenuPoint,
  treeKeyboardAction,
} from "./treeKeyboard";
import { treeInset } from "./treeIndent";
import { useLongPress } from "./useLongPress";
import { ContextMenu } from "./ui/ContextMenu";
import { Token } from "./ui/Token";

const MAX_AGENT_ICONS = 3;

/**
 * The agents of a folded workspace as their icons, each with its status dot,
 * the way the tab strip and the iOS home list show them.
 */
export function AgentIconStack({ panes }: { panes: readonly Pane[] }) {
  const agents = panes.filter(paneHasAgent);
  if (agents.length === 0) return null;
  const shown = agents.slice(0, MAX_AGENT_ICONS);
  const more = agents.length - shown.length;
  return (
    <span
      className="agent-icon-stack"
      title={agents
        .map(
          (pane) =>
            `${pane.agent} · ${terminalTitle(pane)} · ${agentStatusText(pane.agent_status)}`,
        )
        .join("\n")}
    >
      {shown.map((pane) => (
        <AgentStatusIcon
          key={pane.pane_id}
          agent={pane.agent}
          status={pane.agent_status}
        />
      ))}
      {more > 0 ? <span className="agent-icon-stack-more">+{more}</span> : null}
    </span>
  );
}

export interface TabMenuState {
  tab: Tab;
  x: number;
  y: number;
}

/**
 * A tab's heading in the workspace tree: its name in small muted text and,
 * when the tab is split, how many sessions it holds. The sessions follow
 * as their own rows. Memoized: handlers keep their identity across renders.
 */
export const TabHeadingRow = memo(function TabHeadingRow({
  tab,
  sessionCount,
  inset,
  level,
  current,
  onSelect,
  onOpenMenu,
}: {
  tab: Tab;
  sessionCount: number;
  /** Left padding in px, before the UI scale. */
  inset: number;
  /** aria-level of the row. */
  level: number;
  current: boolean;
  onSelect: (tab: Tab) => void;
  onOpenMenu: (tab: Tab, x: number, y: number) => void;
}) {
  const openMenu = (x: number, y: number) => onOpenMenu(tab, x, y);
  const longPress = useLongPress(openMenu);
  const name = tabName(tab);
  const counted = tabSessionCountShown(sessionCount);
  const sessions = t("{count} sessions", { count: sessionCount });
  const select = () => {
    void store.focusTab(tab.tab_id);
    onSelect(tab);
  };
  return (
    <div
      className={`tree-row tab-heading-row ${current ? "is-current" : ""}`}
      style={{ paddingLeft: treeInset(inset) }}
      role="treeitem"
      data-tab-id={tab.tab_id}
      aria-level={level}
      aria-current={current ? "page" : undefined}
      aria-label={counted ? `${name}, ${sessions}` : name}
      tabIndex={-1}
      onPointerEnter={(event) => hoverTerminal(event, { tabId: tab.tab_id })}
      onClick={(event) => {
        if (longPress.consumeClick(event)) return;
        select();
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        const action = treeKeyboardAction(event.key, event.shiftKey);
        if (!action) return;
        event.preventDefault();
        if (
          action === "next" ||
          action === "previous" ||
          action === "first" ||
          action === "last"
        ) {
          focusTreeItem(event.currentTarget, action);
        } else if (action === "expand") {
          focusTreeItem(event.currentTarget, "next");
        } else if (action === "collapse") {
          focusTreeParent(event.currentTarget);
        } else if (action === "activate") {
          event.stopPropagation();
          select();
        } else {
          event.stopPropagation();
          const point = keyboardContextMenuPoint(event.currentTarget);
          openMenu(point.x, point.y);
        }
      }}
      {...longPress.handlers}
      onContextMenu={(event) => {
        event.preventDefault();
        openMenu(event.clientX, event.clientY);
      }}
      title={counted ? `${name} · ${sessions}` : name}
    >
      <span className="tab-heading-label">{name}</span>
      {counted ? (
        <Token className="tab-heading-count" aria-hidden="true">
          {sessionCount}
        </Token>
      ) : null}
    </div>
  );
});

/** A tab row's right-click / long-press menu: go there, rename, close. */
export function TabContextMenu({
  state,
  onClose,
  onSelect,
}: {
  state: TabMenuState | null;
  onClose: () => void;
  onSelect: (tab: Tab) => void;
}) {
  const workspaces = useStoreSelector((snapshot) => snapshot.workspaces);
  const [renaming, setRenaming] = useState<Tab | null>(null);
  // The menu keeps its last tab while it animates closed.
  const shown = useRef<Tab | null>(null);
  if (state) shown.current = state.tab;
  const tab = shown.current;
  const workspace = workspaces.find(
    (candidate) => candidate.workspace_id === tab?.workspace_id,
  );
  const canEdit = workspaceCan(workspace, "edit");
  return (
    <>
      <ContextMenu
        position={state}
        onClose={onClose}
        aria-label={tab ? tabName(tab) : t("Tabs")}
        items={
          tab
            ? [
                {
                  id: "focus",
                  label: t("Focus tab"),
                  onAction: () => {
                    void store.focusTab(tab.tab_id);
                    onSelect(tab);
                  },
                },
                ...(canEdit
                  ? [
                      {
                        id: "rename",
                        label: t("Rename tab..."),
                        onAction: () => setRenaming(tab),
                      },
                      {
                        id: "close",
                        label: t("Close tab"),
                        danger: true,
                        onAction: () => requestCloseTab(tab.tab_id),
                      },
                    ]
                  : []),
              ]
            : []
        }
      />
      <TextInputDialog
        open={!!renaming}
        title={t("Rename Tab")}
        label={t("Tab name")}
        initialValue={renaming ? tabName(renaming) : ""}
        submitLabel={t("Rename")}
        onClose={() => setRenaming(null)}
        onSubmit={(value) => {
          const label = value.trim();
          if (renaming && label && label !== tabName(renaming))
            store.renameTab(renaming.tab_id, label);
          setRenaming(null);
        }}
      />
    </>
  );
}
