import type { PointerEvent } from "react";
import { agentStatusText } from "../agentOrder";
import { t } from "../i18n";
import { terminalTitle } from "../tabIdentity";
import type { Pane, PaneLayout } from "../types";
import { agentStateKind, paneHasAgent } from "./agentSession";
import "./SplitMiniMap.css";

/** A region's position in the map, in percent of the tab's area. */
function regionStyle(
  rect: PaneLayout["panes"][number]["rect"],
  area: PaneLayout["area"],
) {
  const width = Math.max(1, area.width);
  const height = Math.max(1, area.height);
  return {
    left: `${((rect.x - area.x) / width) * 100}%`,
    top: `${((rect.y - area.y) / height) * 100}%`,
    width: `${(rect.width / width) * 100}%`,
    height: `${(rect.height / height) * 100}%`,
  };
}

/**
 * A small map of a split tab: one region per terminal where the tab puts it,
 * the active one lit, agents marked with their status. Tapping a region
 * focuses that terminal.
 */
export function SplitMiniMap({
  layout,
  panes,
  activePaneId,
  onSelect,
  onPointerDown,
}: {
  layout: Pick<PaneLayout, "area" | "panes">;
  panes: readonly Pane[];
  activePaneId: string | null;
  onSelect: (paneId: string) => void;
  onPointerDown?: (event: PointerEvent<HTMLButtonElement>) => void;
}) {
  const byId = new Map(panes.map((pane) => [pane.pane_id, pane]));
  return (
    <div className="split-minimap" role="group" aria-label={t("Splits")}>
      {layout.panes.map((region) => {
        const pane = byId.get(region.pane_id);
        if (!pane) return null;
        const active = region.pane_id === activePaneId;
        const title = terminalTitle(pane);
        const agent = paneHasAgent(pane);
        return (
          <button
            key={region.pane_id}
            type="button"
            tabIndex={-1}
            className={`split-minimap-region ${active ? "is-active" : ""}`}
            style={regionStyle(region.rect, layout.area)}
            aria-pressed={active}
            aria-label={
              agent
                ? t("{name}, {agent}, status {status}", {
                    name: title,
                    agent: pane.agent ?? "",
                    status: agentStatusText(pane.agent_status),
                  })
                : title
            }
            title={title}
            onPointerDown={onPointerDown}
            onClick={() => onSelect(region.pane_id)}
          >
            {agent ? (
              <span
                className={`split-minimap-status is-${agentStateKind(pane.agent_status)}`}
                aria-hidden="true"
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
