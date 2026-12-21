import { hoverTerminal } from "../terminalHover";
import { BellRing, SquareTerminal } from "lucide-react";
import { memo, useRef, useState } from "react";
import { useLongPress } from "./useLongPress";
import {
  focusTreeItem,
  focusTreeParent,
  keyboardContextMenuPoint,
  treeKeyboardAction,
} from "./treeKeyboard";
import { treeInset } from "./treeIndent";
import { useWorkspaceCan } from "../capabilities";
import { store, useStoreSelector } from "../store";
import type { Pane } from "../types";
import { formatMemoryLimit } from "../utils";
import { setPaneWatched, usePaneWatched } from "../paneWatch";
import { agentStatusText } from "../agentOrder";
import { t } from "../i18n";
import { terminalTitle } from "../tabIdentity";
import {
  agentStateKind,
  paneHasAgent,
  shouldShowAgentStatusLabel,
  type AgentStateKind,
} from "./agentSession";
import { AgentStatusIcon } from "./AgentStatusIcon";
import { TextInputDialog } from "./ModalDialogs";
import { PanePresence } from "./PanePresence";
import { ContextMenu } from "./ui/ContextMenu";
import { Token, type TokenTone } from "./ui/Token";
import "./WorkspaceSessionRows.css";

const AGENT_STATUS_TONES: Record<AgentStateKind, TokenTone> = {
  working: "warning",
  background: "neutral",
  blocked: "danger",
  error: "danger",
  done: "success",
  idle: "accent",
  unknown: "neutral",
};

/** Token tone for an agent status label (rows, the history header). */
export function agentStatusTone(status?: string): TokenTone {
  return AGENT_STATUS_TONES[agentStateKind(status)];
}

export interface SessionMenuState {
  pane: Pane;
  x: number;
  y: number;
}

/**
 * One terminal in the workspace tree, under its tab: the agent's icon with
 * its status dot (or a terminal glyph), the session's own name (the agent's
 * task title, the terminal's title, else its folder), and the agent's status
 * while it is not idle. Selecting it shows its tab with this terminal
 * focused. Memoized: pass handlers with a stable identity so a row
 * re-renders only when its own terminal does.
 */
export const SessionRow = memo(function SessionRow({
  pane,
  inset,
  level,
  selected,
  onSelect,
  onOpenMenu,
}: {
  pane: Pane;
  /** Left padding in px, before the UI scale. */
  inset: number;
  /** aria-level of the row. */
  level: number;
  selected: boolean;
  onSelect?: (pane: Pane) => void;
  onOpenMenu: (pane: Pane, x: number, y: number) => void;
}) {
  const connectionId = useStoreSelector((state) => state.activeConnectionId);
  const watched = usePaneWatched(connectionId, pane.pane_id);
  const openMenu = (x: number, y: number) => {
    onOpenMenu(pane, x, y);
  };
  const longPress = useLongPress(openMenu);
  const agent = paneHasAgent(pane) ? pane.agent : undefined;
  const showStatus = !!agent && shouldShowAgentStatusLabel(pane.agent_status);
  const title = terminalTitle(pane);
  const select = () => {
    void store.focusPane(pane.pane_id);
    onSelect?.(pane);
  };

  return (
    <div
      className={`tree-row session-row ${selected ? "is-selected" : ""}`}
      style={{ paddingLeft: treeInset(inset) }}
      role="treeitem"
      aria-level={level}
      aria-selected={selected}
      data-pane-id={pane.pane_id}
      tabIndex={selected ? 0 : -1}
      onPointerEnter={(event) => hoverTerminal(event, { paneId: pane.pane_id })}
      onClick={(e) => {
        if (longPress.consumeClick(e)) return;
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
        } else if (action === "collapse") {
          focusTreeParent(event.currentTarget);
        } else if (action === "activate") {
          event.stopPropagation();
          select();
        } else if (action === "context-menu") {
          event.stopPropagation();
          const point = keyboardContextMenuPoint(event.currentTarget);
          openMenu(point.x, point.y);
        }
      }}
      {...longPress.handlers}
      onContextMenu={(e) => {
        e.preventDefault();
        openMenu(e.clientX, e.clientY);
      }}
      title={[title, agent, pane.foreground_cwd ?? pane.cwd]
        .filter(Boolean)
        .join(" · ")}
      aria-label={
        agent
          ? t("{name}, {agent}, status {status}", {
              name: title,
              agent,
              status: agentStatusText(pane.agent_status),
            })
          : title
      }
    >
      <span className="session-row-icon">
        {agent ? (
          <AgentStatusIcon agent={agent} status={pane.agent_status} />
        ) : (
          <SquareTerminal size={14} aria-hidden="true" />
        )}
      </span>
      <span className="session-row-label">{title}</span>
      {pane.memory_incident ? (
        <Token
          tone="danger"
          className="session-row-status"
          title={
            pane.memory_incident.processes === 1
              ? t(
                  "The kernel killed {count} process in this terminal at its {limit} memory limit",
                  {
                    count: pane.memory_incident.processes,
                    limit: formatMemoryLimit(pane.memory_incident.limit_bytes),
                  },
                )
              : t(
                  "The kernel killed {count} processes in this terminal at its {limit} memory limit",
                  {
                    count: pane.memory_incident.processes,
                    limit: formatMemoryLimit(pane.memory_incident.limit_bytes),
                  },
                )
          }
        >
          {t("killed")}
        </Token>
      ) : null}
      {showStatus ? (
        <Token
          tone={agentStatusTone(pane.agent_status)}
          className={`session-row-status is-${agentStateKind(pane.agent_status)}`}
        >
          {agentStatusText(pane.agent_status)}
        </Token>
      ) : null}
      <PanePresence paneIds={[pane.pane_id]} />
      {watched ? (
        <BellRing
          className="session-row-watched"
          size={12}
          aria-label={t("Watched")}
        />
      ) : null}
    </div>
  );
});

/** A session row's right-click / long-press menu. */
export function SessionContextMenu({
  state,
  onClose,
  onFocus,
  onOpenEditor,
  onClosePane,
}: {
  state: SessionMenuState | null;
  onClose: () => void;
  onFocus: (pane: Pane) => void;
  onOpenEditor?: (pane: Pane) => void;
  onClosePane: (pane: Pane) => void;
}) {
  // The last session keeps the menu's content while it animates closed.
  const lastPaneRef = useRef<Pane | null>(null);
  if (state) lastPaneRef.current = state.pane;
  const pane = lastPaneRef.current;
  const [renaming, setRenaming] = useState<Pane | null>(null);
  const canEdit = useWorkspaceCan(pane?.workspace_id, "edit");
  const connectionId = useStoreSelector((state) => state.activeConnectionId);
  const watched = usePaneWatched(connectionId, pane?.pane_id ?? "");
  if (!pane) return null;
  const agent = paneHasAgent(pane) ? pane.agent : undefined;

  return (
    <>
      <ContextMenu
        position={state ? { x: state.x, y: state.y } : null}
        onClose={onClose}
        aria-label={t("Terminal actions")}
        header={{
          title: terminalTitle(pane),
          subtitle: agent
            ? [agent, agentStatusText(pane.agent_status)].join(" · ")
            : (pane.foreground_cwd ?? pane.cwd ?? ""),
        }}
        items={[
          {
            title: t("Open"),
            items: [
              {
                id: "open-terminal",
                label: t("Open terminal"),
                onAction: () => onFocus(pane),
              },
              {
                id: "open-editor",
                label: t("Open Workspace Inspector"),
                onAction: () => onOpenEditor?.(pane),
              },
            ],
          },
          {
            title: t("Notifications"),
            items: [
              {
                id: "watch-pane",
                label: watched
                  ? t("Stop watching")
                  : t("Watch: chime when it finishes"),
                onAction: () =>
                  setPaneWatched(connectionId, pane.pane_id, !watched),
              },
            ],
          },
          ...(canEdit
            ? [
                {
                  title: t("Terminal"),
                  items: [
                    {
                      id: "rename-pane",
                      label: t("Rename terminal..."),
                      onAction: () => setRenaming(pane),
                    },
                    {
                      id: "close-pane",
                      label: t("Close terminal"),
                      danger: true,
                      onAction: () => onClosePane(pane),
                    },
                  ],
                },
              ]
            : []),
        ]}
      />
      <TextInputDialog
        open={!!renaming}
        title={t("Rename Terminal")}
        label={t("Terminal name")}
        initialValue={renaming?.label ?? ""}
        placeholder={renaming ? terminalTitle(renaming) : ""}
        submitLabel={t("Rename")}
        onClose={() => setRenaming(null)}
        onSubmit={(value) => {
          // An empty name hands the row back to the program's own title.
          const label = value.trim() || null;
          if (renaming && label !== (renaming.label?.trim() || null))
            void store.renamePane(renaming.pane_id, label);
          setRenaming(null);
        }}
      />
    </>
  );
}
