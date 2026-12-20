import { Columns2, SquareTerminal } from "lucide-react";
import { memo, useRef, useState } from "react";
import { agentStatusText } from "../agentOrder";
import { workspaceCan } from "../capabilities";
import { t } from "../i18n";
import { store, useStoreSelector } from "../store";
import { hoverTerminal } from "../terminalHover";
import { mostUrgentAgentStatus, tabName, terminalTitle } from "../tabIdentity";
import type { Pane, Tab } from "../types";
import { AgentStatusIcon } from "./AgentStatusIcon";
import { paneHasAgent, shouldShowAgentStatusLabel } from "./agentSession";
import { TextInputDialog } from "./ModalDialogs";
import { PanePresence } from "./PanePresence";
import { requestCloseTab } from "./TabBar";
import {
  focusTreeItem,
  keyboardContextMenuPoint,
  treeKeyboardAction,
} from "./treeKeyboard";
import { TREE_DEPTH_INDENT, treeInset } from "./treeIndent";
import { useLongPress } from "./useLongPress";
import { agentStatusTone } from "./WorkspaceAgentRows";
import { ContextMenu } from "./ui/ContextMenu";
import { Token } from "./ui/Token";

const MAX_AGENT_ICONS = 3;

/**
 * The agents in a tab or workspace as their icons, each with its status dot,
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
 * One tab under its workspace: its agents (or a terminal glyph), its name, a
 * split mark when it holds several terminals, and the most urgent status.
 * Memoized: handlers keep their identity across renders.
 */
export const TabRow = memo(function TabRow({
  tab,
  panes,
  depth,
  current,
  onSelect,
  onOpenMenu,
}: {
  tab: Tab;
  /** The terminals of this tab. */
  panes: readonly Pane[];
  depth: number;
  current: boolean;
  onSelect: (tab: Tab) => void;
  onOpenMenu: (tab: Tab, x: number, y: number) => void;
}) {
  const openMenu = (x: number, y: number) => onOpenMenu(tab, x, y);
  const longPress = useLongPress(openMenu);
  const name = tabName(tab);
  const agents = panes.filter(paneHasAgent);
  const status = mostUrgentAgentStatus(agents);
  const splits = Math.max(panes.length, tab.pane_count);
  const select = () => {
    void store.focusTab(tab.tab_id);
    onSelect(tab);
  };
  const statusText = status ? agentStatusText(status) : "";
  return (
    <div
      className={`tree-row tab-row ${current ? "is-current" : ""}`}
      style={{ paddingLeft: treeInset(18 + depth * TREE_DEPTH_INDENT) }}
      role="treeitem"
      data-tab-id={tab.tab_id}
      aria-level={depth + 1}
      aria-selected={current}
      aria-label={[
        name,
        splits > 1 ? t("{count} splits", { count: splits }) : "",
        ...agents.map((pane) =>
          t("{agent}, status {status}", {
            agent: pane.agent ?? "",
            status: agentStatusText(pane.agent_status),
          }),
        ),
      ]
        .filter(Boolean)
        .join(", ")}
      tabIndex={current ? 0 : -1}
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
        } else if (action === "expand" || action === "collapse") {
          focusTreeItem(
            event.currentTarget,
            action === "expand" ? "next" : "previous",
          );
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
      title={
        splits > 1
          ? `${name} · ${t("{count} splits", { count: splits })}`
          : name
      }
    >
      <span className="tab-row-icons">
        {agents.length > 0 ? (
          <AgentIconStack panes={agents} />
        ) : (
          <SquareTerminal size={14} aria-hidden="true" />
        )}
      </span>
      <span className="tab-row-label">{name}</span>
      {splits > 1 ? (
        <Columns2 className="tab-row-split" size={12} aria-hidden="true" />
      ) : null}
      {status && shouldShowAgentStatusLabel(status) ? (
        <Token tone={agentStatusTone(status)} className="agent-row-status">
          {statusText}
        </Token>
      ) : null}
      <PanePresence paneIds={panes.map((pane) => pane.pane_id)} />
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
