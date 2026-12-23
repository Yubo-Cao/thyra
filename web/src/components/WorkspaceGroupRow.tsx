import { ChevronDown, ChevronRight, Folder, Plus } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { t } from "../i18n";
import type { Pane, Tab } from "../types";
import type { WorkspaceGroupNode } from "../workspaceGroups";
import { TREE_DEPTH_INDENT, treeInset } from "./treeIndent";
import { handleTreeRowKey } from "./treeKeyboard";
import { IconButton } from "./ui/IconButton";
import { useLongPress } from "./useLongPress";
import { AgentIconStack } from "./WorkspaceTabRows";

/**
 * A folder of workspaces. Folded, it shows how many it holds and their
 * agents' icons, and carries the selection for the workspace it hides.
 */
export function WorkspaceGroupRow({
  node,
  inset,
  depth,
  collapsed,
  tabsByWorkspace,
  panesByTab,
  dropClass,
  dragProps,
  onCollapsedChange,
  onOpenMenu,
  onCreate,
  children,
}: {
  node: WorkspaceGroupNode;
  inset: number;
  depth: number;
  collapsed: boolean;
  tabsByWorkspace: ReadonlyMap<string, Tab[]>;
  panesByTab: ReadonlyMap<string, Pane[]>;
  dropClass: string;
  dragProps: React.HTMLAttributes<HTMLDivElement> & { draggable: boolean };
  onCollapsedChange: (path: string, collapsed: boolean) => void;
  onOpenMenu: (path: string, x: number, y: number) => void;
  onCreate: (path: string) => void;
  children: ReactNode;
}) {
  const openMenu = (x: number, y: number) => onOpenMenu(node.path, x, y);
  const longPress = useLongPress(openMenu);
  const holdsFocus =
    collapsed && node.workspaces.some((workspace) => workspace.focused);
  const panes = useMemo(
    () =>
      collapsed
        ? node.workspaces.flatMap((workspace) =>
            (tabsByWorkspace.get(workspace.workspace_id) ?? []).flatMap(
              (tab) => panesByTab.get(tab.tab_id) ?? [],
            ),
          )
        : [],
    [collapsed, node, panesByTab, tabsByWorkspace],
  );
  const count = t("{count} workspaces", { count: node.workspaces.length });
  const toggle = () => onCollapsedChange(node.path, !collapsed);
  return (
    <>
      <div
        {...dragProps}
        className={`tree-row workspace-row workspace-group-row clickable-row ${
          holdsFocus ? "is-focused" : ""
        } ${collapsed ? "has-tab-count" : ""} ${dropClass}`}
        style={{ paddingLeft: treeInset(inset + depth * TREE_DEPTH_INDENT) }}
        role="treeitem"
        tabIndex={holdsFocus ? 0 : -1}
        aria-level={depth + 1}
        aria-expanded={!collapsed}
        aria-label={`${node.name}, ${count}`}
        title={node.path}
        onClick={(event) => {
          if (!longPress.consumeClick(event)) toggle();
        }}
        onKeyDown={(event) =>
          handleTreeRowKey(event, {
            collapsed,
            onCollapsedChange: toggle,
            onActivate: toggle,
            onOpenMenu: openMenu,
          })
        }
        {...longPress.handlers}
        onContextMenu={(event) => {
          event.preventDefault();
          openMenu(event.clientX, event.clientY);
        }}
      >
        <span className="twisty" aria-hidden="true">
          {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
        </span>
        <Folder className="workspace-group-icon" size={13} aria-hidden="true" />
        <strong className="ws-label">{node.name}</strong>
        {collapsed ? (
          <span className="workspace-tab-count" title={count}>
            {node.workspaces.length}
          </span>
        ) : null}
        <AgentIconStack panes={panes} />
        <IconButton
          className="workspace-new-tab"
          tabIndex={-1}
          label={t("New workspace in {name}", { name: node.name })}
          tooltip={t("New workspace")}
          icon={<Plus size={14} aria-hidden="true" />}
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onPointerCancel={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onCreate(node.path);
          }}
        />
      </div>
      {collapsed ? null : children}
    </>
  );
}
