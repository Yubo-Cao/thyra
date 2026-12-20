import { hoverTerminal } from "../terminalHover";
import { BellRing } from "lucide-react";
import { memo, useRef } from "react";
import { useLongPress } from "./useLongPress";
import { keyboardContextMenuPoint, treeKeyboardAction } from "./treeKeyboard";
import { useWorkspaceCan } from "../capabilities";
import { store, useStoreSelector } from "../store";
import type { Pane } from "../types";
import { formatMemoryLimit } from "../utils";
import { setPaneWatched, usePaneWatched } from "../paneWatch";
import { agentStatusText } from "../agentOrder";
import { t } from "../i18n";
import { terminalLocation, terminalTitle } from "../tabIdentity";
import {
  agentStateKind,
  shouldShowAgentStatusLabel,
  type AgentStateKind,
} from "./agentSession";
import { AgentStatusIcon } from "./AgentStatusIcon";
import { PanePresence } from "./PanePresence";
import { ContextMenu } from "./ui/ContextMenu";
import { Token, type TokenTone } from "./ui/Token";
import "./WorkspaceAgentRows.css";

const AGENT_STATUS_TONES: Record<AgentStateKind, TokenTone> = {
  working: "warning",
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

export interface AgentMenuState {
  pane: Pane;
  x: number;
  y: number;
}

/** Drag handlers shared by every row; each is told which agent it is for. */
export type AgentRowDragHandlers = {
  onDragStart: (pane: Pane, event: React.DragEvent<HTMLDivElement>) => void;
  onDragOver: (pane: Pane, event: React.DragEvent<HTMLDivElement>) => void;
  onDrop: (pane: Pane, event: React.DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
};

/**
 * One agent terminal in the Agents list: its icon and status, its title, and
 * where it lives (workspace / tab). Selecting it shows that tab with this
 * terminal focused. Memoized: pass handlers with a stable identity so a row
 * re-renders only when its own terminal does.
 */
export const AgentRow = memo(function AgentRow({
  pane,
  selected,
  workspaceLabel,
  onSelect,
  onOpenMenu,
  drag,
  isDragging = false,
  dropPosition = null,
}: {
  pane: Pane;
  selected: boolean;
  workspaceLabel: string;
  onSelect?: (pane: Pane) => void;
  onOpenMenu: (pane: Pane, x: number, y: number) => void;
  drag?: AgentRowDragHandlers;
  isDragging?: boolean;
  dropPosition?: "before" | "after" | null;
}) {
  const tab = useStoreSelector((state) =>
    state.tabs.find(
      (candidate) =>
        candidate.tab_id === pane.tab_id &&
        candidate.workspace_id === pane.workspace_id,
    ),
  );
  const connectionId = useStoreSelector((state) => state.activeConnectionId);
  const watched = usePaneWatched(connectionId, pane.pane_id);
  const openMenu = (x: number, y: number) => {
    onOpenMenu(pane, x, y);
  };
  const longPress = useLongPress(openMenu);
  const showStatus = shouldShowAgentStatusLabel(pane.agent_status);
  const title = terminalTitle(pane);
  const location = terminalLocation(workspaceLabel, tab);
  const agentName = pane.agent ?? t("Agent");
  const select = () => {
    void store.focusPane(pane.pane_id);
    onSelect?.(pane);
  };

  return (
    <div
      className={`agent-row ${selected ? "is-selected" : ""} ${
        pane.focused ? "is-focused" : ""
      } ${isDragging ? "is-dragging" : ""} ${
        dropPosition ? `drop-${dropPosition}` : ""
      }`}
      role="button"
      data-pane-id={pane.pane_id}
      draggable={!!drag}
      onDragStart={drag ? (event) => drag.onDragStart(pane, event) : undefined}
      onDragOver={drag ? (event) => drag.onDragOver(pane, event) : undefined}
      onDrop={drag ? (event) => drag.onDrop(pane, event) : undefined}
      onDragEnd={drag?.onDragEnd}
      tabIndex={0}
      aria-pressed={selected}
      onPointerEnter={(event) => hoverTerminal(event, { paneId: pane.pane_id })}
      onClick={(e) => {
        if (longPress.consumeClick(e)) return;
        select();
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        const action = treeKeyboardAction(event.key, event.shiftKey);
        if (action !== "activate" && action !== "context-menu") return;
        event.preventDefault();
        event.stopPropagation();
        if (action === "activate") {
          select();
        } else {
          const point = keyboardContextMenuPoint(event.currentTarget);
          openMenu(point.x, point.y);
        }
      }}
      {...longPress.handlers}
      onContextMenu={(e) => {
        e.preventDefault();
        openMenu(e.clientX, e.clientY);
      }}
      title={[title, agentName, location, pane.foreground_cwd ?? pane.cwd]
        .filter(Boolean)
        .join(" · ")}
      aria-label={t("{name}, {agent} in {location}, status {status}", {
        name: title,
        agent: agentName,
        location,
        status: agentStatusText(pane.agent_status),
      })}
    >
      <AgentStatusIcon agent={pane.agent} status={pane.agent_status} />
      <div className="agent-info">
        <div className="agent-title">
          <span className="agent-title-label">{title}</span>
          {pane.memory_incident ? (
            <Token
              tone="danger"
              className="agent-row-status"
              title={
                pane.memory_incident.processes === 1
                  ? t(
                      "The kernel killed {count} process in this terminal at its {limit} memory limit",
                      {
                        count: pane.memory_incident.processes,
                        limit: formatMemoryLimit(
                          pane.memory_incident.limit_bytes,
                        ),
                      },
                    )
                  : t(
                      "The kernel killed {count} processes in this terminal at its {limit} memory limit",
                      {
                        count: pane.memory_incident.processes,
                        limit: formatMemoryLimit(
                          pane.memory_incident.limit_bytes,
                        ),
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
              className="agent-row-status"
            >
              {agentStatusText(pane.agent_status)}
            </Token>
          ) : null}
          <PanePresence paneIds={[pane.pane_id]} />
          {watched ? (
            <BellRing
              className="agent-row-watched"
              size={12}
              aria-label={t("Watched")}
            />
          ) : null}
        </div>
        <div className="agent-sub muted">{location}</div>
      </div>
    </div>
  );
});

export function AgentContextMenu({
  state,
  onClose,
  onFocus,
  onOpenEditor,
  onClosePane,
}: {
  state: AgentMenuState | null;
  onClose: () => void;
  onFocus: (pane: Pane) => void;
  onOpenEditor?: (pane: Pane) => void;
  onClosePane: (pane: Pane) => void;
}) {
  // The last agent keeps the menu's content while it animates closed.
  const lastPaneRef = useRef<Pane | null>(null);
  if (state) lastPaneRef.current = state.pane;
  const pane = lastPaneRef.current;
  const canEdit = useWorkspaceCan(pane?.workspace_id, "edit");
  const connectionId = useStoreSelector((state) => state.activeConnectionId);
  const watched = usePaneWatched(connectionId, pane?.pane_id ?? "");
  if (!pane) return null;

  return (
    <ContextMenu
      position={state ? { x: state.x, y: state.y } : null}
      onClose={onClose}
      aria-label={t("Agent actions")}
      header={{
        title: terminalTitle(pane),
        subtitle: [pane.agent ?? t("Agent"), agentStatusText(pane.agent_status)]
          .filter(Boolean)
          .join(" · "),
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
                danger: true,
                items: [
                  {
                    id: "close-pane",
                    label: t("Close terminal"),
                    onAction: () => onClosePane(pane),
                  },
                ],
              },
            ]
          : []),
      ]}
    />
  );
}
