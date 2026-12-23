import { hoverTerminal } from "../terminalHover";
import { BellRing, SquareTerminal } from "lucide-react";
import { memo } from "react";
import { useLongPress } from "./useLongPress";
import { handleTreeRowKey } from "./treeKeyboard";
import { treeInset } from "./treeIndent";
import { store, useStoreSelector } from "../store";
import type { Pane, Tab } from "../types";
import { formatMemoryLimit } from "../utils";
import { usePaneWatched } from "../paneWatch";
import { paneStatusText, paneWaitDetail } from "../agentOrder";
import { t } from "../i18n";
import { terminalTitle } from "../tabIdentity";
import {
  agentStateKind,
  paneHasAgent,
  shouldShowAgentStatusLabel,
  type AgentStateKind,
} from "./agentSession";
import { AgentStatusIcon } from "./AgentStatusIcon";
import { PanePresence } from "./PanePresence";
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
  /** Its tab, when the row stands for that as well. */
  tab?: Tab;
  x: number;
  y: number;
}

/**
 * One terminal in the workspace tree, with its tab's name above its own or
 * under its split tab's heading: the agent's icon with its status dot (or a
 * terminal glyph), the session's own name (the agent's task title, the
 * terminal's title, else its folder), and the agent's status while it is not
 * idle. Selecting it shows its tab with this terminal
 * focused. Memoized: pass handlers with a stable identity so a row
 * re-renders only when its own terminal does.
 */
export const SessionRow = memo(function SessionRow({
  pane,
  tab,
  tabTitle,
  inset,
  level,
  selected,
  onSelect,
  onOpenMenu,
}: {
  pane: Pane;
  /** The tab the terminal has to itself: the row stands for both. */
  tab?: Tab;
  tabTitle: string;
  /** Left padding in px, before the UI scale. */
  inset: number;
  /** aria-level of the row. */
  level: number;
  selected: boolean;
  onSelect?: (pane: Pane) => void;
  onOpenMenu: (pane: Pane, x: number, y: number, tab?: Tab) => void;
}) {
  const connectionId = useStoreSelector((state) => state.activeConnectionId);
  const watched = usePaneWatched(connectionId, pane.pane_id);
  const openMenu = (x: number, y: number) => {
    onOpenMenu(pane, x, y, tab);
  };
  const longPress = useLongPress(openMenu);
  const agent = paneHasAgent(pane) && pane.agent;
  const showStatus = agent && shouldShowAgentStatusLabel(pane.agent_status);
  const killed = pane.memory_incident;
  const title = terminalTitle(pane);
  const name = tabTitle ? `${title}, ${tabTitle}` : title;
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
      onKeyDown={(event) =>
        handleTreeRowKey(event, { onActivate: select, onOpenMenu: openMenu })
      }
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
              name,
              agent,
              status: paneStatusText(pane),
            })
          : name
      }
    >
      <span className="session-row-icon">
        {agent ? (
          <AgentStatusIcon agent={agent} status={pane.agent_status} />
        ) : (
          <SquareTerminal size={14} aria-hidden="true" />
        )}
      </span>
      <span className="session-row-names">
        {tabTitle ? (
          <span className="tab-heading-label">{tabTitle}</span>
        ) : null}
        <span className="session-row-label">{title}</span>
      </span>
      {killed ? (
        <Token
          tone="danger"
          className="session-row-status"
          title={t(
            "Stopped by the kernel at its {limit} memory limit (processes: {count})",
            {
              count: killed.processes,
              limit: formatMemoryLimit(killed.limit_bytes),
            },
          )}
        >
          {t("killed")}
        </Token>
      ) : null}
      {showStatus ? (
        <Token
          tone={agentStatusTone(pane.agent_status)}
          className={`session-row-status is-${agentStateKind(pane.agent_status)}`}
          title={paneWaitDetail(pane)}
        >
          {paneStatusText(pane)}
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
