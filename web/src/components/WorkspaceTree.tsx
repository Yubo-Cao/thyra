import { hoverTerminal } from "../terminalHover";
import { useHostCapable } from "../capabilities";
import { thyraLocalStorage, thyraStorageEventKey } from "../browserStorage";
import { store, useStoreSelector } from "../store";
import type { GitStatusSummary, Pane, Tab, Workspace } from "../types";
import { t } from "../i18n";
import {
  clearTerminalComposerDrafts,
  terminalComposerCloseWarning,
  terminalComposerDraftPaneIds,
} from "../terminalComposer";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLongPress } from "./useLongPress";
import type { ContextMenuState } from "./ContextMenu";
import { LazyThemedSelect } from "./LazyThemedSelect";
import { Latched } from "./LazyBoundary";
import { createWorkspaceDialog } from "./lazyPanels";
import { lazyPanel } from "../lazyWithReload";
import { buildWorkspaceHierarchy, worktreeCreationSource } from "../worktree";
import {
  ArrowDownWideNarrow,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Layers,
  Pin,
  Plus,
} from "lucide-react";
import { LazyWorktreeLifecycleDialog as WorktreeLifecycleDialog } from "./LazyWorktreeLifecycleDialog";
import {
  WORKSPACE_PINS_STORAGE_KEY,
  isWorkspacePinned,
  parseWorkspacePins,
  serializeWorkspacePins,
  setWorkspacePinned,
} from "../workspacePins";
import {
  COLLAPSED_WORKTREE_GROUPS_STORAGE_KEY,
  isWorktreeGroupCollapsed,
  parseCollapsedWorktreeGroups,
  serializeCollapsedWorktreeGroups,
  setWorktreeGroupCollapsed,
} from "../workspaceTreeCollapse";
import {
  showWorkspaceBranchBadge,
  workspaceDisplayName,
} from "../workspaceTreeBadges";
import { pruneClosedWorkspacePreferenceKeys } from "../workspacePreferences";
import { connectionStorageKey } from "../connectionStorage";
import {
  AGENT_ORDER_STORAGE_KEY,
  agentPaneOrderSelector,
  moveAgentPane,
  selectPanesWithoutActivity,
  groupOrderedAgentPanes,
  AGENT_LIST_PREFERENCES_STORAGE_KEY,
  parseAgentListPreferences,
  type AgentSort,
  type AgentGrouping,
  parseAgentOrder,
  serializeAgentOrder,
} from "../agentOrder";
import { useConnectionClient } from "../useConnectionClient";
import { activePaneIdForSnapshot } from "../paneJump";
import {
  AgentContextMenu,
  type AgentMenuState,
  AgentRow,
  type AgentRowDragHandlers,
} from "./WorkspaceAgentRows";
import { paneHasAgent } from "./agentSession";
import {
  AgentIconStack,
  TabContextMenu,
  type TabMenuState,
  TabRow,
} from "./WorkspaceTabRows";
import {
  focusTreeItem,
  keyboardContextMenuPoint,
  treeKeyboardAction,
  workspaceTreeItemIsTabStop,
} from "./treeKeyboard";
import { TREE_DEPTH_INDENT, treeInset } from "./treeIndent";
import { terminalTitle } from "../tabIdentity";
import { Button } from "./ui/Button";
import { IconButton } from "./ui/IconButton";
import { Token } from "./ui/Token";
import "./WorkspaceTree.css";
import { useShallow } from "zustand/react/shallow";

const EMPTY_PANES: Pane[] = [];
const EMPTY_TABS: Tab[] = [];
const EMPTY_AGENT_PANES: Pane[] = [];
const EMPTY_AGENT_PANE_IDS: string[] = [];
const EMPTY_AGENT_GROUPS: { key: string; label: string; panes: Pane[] }[] = [];
const selectNoAgentPaneIds = () => EMPTY_AGENT_PANE_IDS;

function stringArraysEqual(left: readonly string[], right: readonly string[]) {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

/** A callback with one identity that always runs the latest closure. */
function useStableCallback<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
) {
  const latest = useRef(callback);
  useLayoutEffect(() => {
    latest.current = callback;
  });
  return useCallback((...args: Args) => latest.current(...args), []);
}

function gitChangedCount(status: GitStatusSummary) {
  return status.staged + status.unstaged + status.untracked + status.conflicted;
}

function gitStatusTitle(status?: GitStatusSummary) {
  if (!status) return "";
  if (status.error)
    return t("git status unavailable: {error}", { error: status.error });
  const parts = [
    status.branch ? t("branch: {branch}", { branch: status.branch }) : null,
    status.upstream
      ? t("upstream: {upstream}", { upstream: status.upstream })
      : null,
    status.ahead ? t("ahead: {count}", { count: status.ahead }) : null,
    status.behind ? t("behind: {count}", { count: status.behind }) : null,
    status.staged ? t("staged: {count}", { count: status.staged }) : null,
    status.unstaged ? t("unstaged: {count}", { count: status.unstaged }) : null,
    status.untracked
      ? t("untracked: {count}", { count: status.untracked })
      : null,
    status.conflicted
      ? t("conflicted: {count}", { count: status.conflicted })
      : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

function GitStatusBadges({
  status,
  showBranch = true,
}: {
  status?: GitStatusSummary;
  showBranch?: boolean;
}) {
  if (!status) return null;
  if (status.error) {
    return (
      <Token code tone="danger" title={gitStatusTitle(status)}>
        git?
      </Token>
    );
  }

  const changed = gitChangedCount(status);
  const branch = status.branch || "git";
  const hasVisibleBadge =
    showBranch || changed > 0 || status.ahead > 0 || status.behind > 0;
  if (!hasVisibleBadge) return null;
  return (
    <span className="git-status" title={gitStatusTitle(status)}>
      {showBranch ? (
        <Token code className="git-branch">
          {branch}
        </Token>
      ) : null}
      {changed > 0 ? (
        <Token code tone="warning">
          Δ{changed}
        </Token>
      ) : null}
      {status.ahead > 0 ? (
        <Token code tone="accent">
          ↑{status.ahead}
        </Token>
      ) : null}
      {status.behind > 0 ? (
        <Token code tone="accent">
          ↓{status.behind}
        </Token>
      ) : null}
    </span>
  );
}

// Menus and dialogs load on first use; Latched keeps them mounted afterwards
// so follow-up dialogs survive the menu closing.
export const workspaceContextMenu = lazyPanel("workspace-context-menu", () =>
  import("./ContextMenu").then((module) => module.ContextMenu),
);
const confirmDialogPanel = lazyPanel("tree-confirm-dialog", () =>
  import("./ui/ConfirmDialog").then((module) => module.ConfirmDialog),
);
const ContextMenu = workspaceContextMenu.Component;
const ConfirmDialog = confirmDialogPanel.Component;
const CreateWorkspaceDialog = createWorkspaceDialog.Component;

/**
 * The sidebar: workspaces, each holding its tabs, and below them (or above,
 * per the layout preference) every agent terminal across workspaces.
 */
export function WorkspaceTree({
  hidden = false,
  agentsFirst = false,
  onSelect,
  onSelectTab,
  onOpenEditor,
  onSelectAgent,
  onOpenEditorForAgent,
}: {
  hidden?: boolean;
  agentsFirst?: boolean;
  onSelect?: (workspace: Workspace) => void;
  onSelectTab?: (tab: Tab) => void;
  onOpenEditor?: (workspace: Workspace) => void;
  onSelectAgent?: (pane: Pane) => void;
  onOpenEditorForAgent?: (pane: Pane) => void;
}) {
  const s = useStoreSelector(
    useShallow((state) => ({
      activeConnectionId: state.activeConnectionId,
      connectionGeneration: state.connectionGeneration,
      layout: state.layout,
      // Activity timestamps reach this tree only through the agent order.
      panes: selectPanesWithoutActivity(state),
      refreshed: state.lastRefresh !== 0,
      error: state.error,
      selectedPaneId: state.selectedPaneId,
      status: state.status,
      tabs: state.tabs,
      workspaces: state.workspaces,
    })),
  );
  const connectionClient = useConnectionClient();
  const host = useHostCapable();
  const agentOrderStorageKey = connectionStorageKey(
    s.activeConnectionId,
    AGENT_ORDER_STORAGE_KEY,
  );
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [tabMenu, setTabMenu] = useState<TabMenuState | null>(null);
  const [agentMenu, setAgentMenu] = useState<AgentMenuState | null>(null);
  const [pendingClosePane, setPendingClosePane] = useState<Pane | null>(null);
  // The confirmation keeps naming the terminal while it animates closed.
  const lastClosePaneRef = useRef<Pane | null>(null);
  if (pendingClosePane) lastClosePaneRef.current = pendingClosePane;
  const closePaneShown = pendingClosePane ?? lastClosePaneRef.current;
  const [draggedWorkspaceId, setDraggedWorkspaceId] = useState<string | null>(
    null,
  );
  const [workspaceDropTarget, setWorkspaceDropTarget] = useState<{
    workspaceId: string;
    position: "before" | "after";
  } | null>(null);
  const [draggedAgentPaneId, setDraggedAgentPaneId] = useState<string | null>(
    null,
  );
  const [agentDropTarget, setAgentDropTarget] = useState<{
    paneId: string;
    position: "before" | "after";
  } | null>(null);
  const [agentListPreferences, setAgentListPreferences] = useState(() =>
    parseAgentListPreferences(
      thyraLocalStorage.getItem(AGENT_LIST_PREFERENCES_STORAGE_KEY),
    ),
  );
  const [collapsedAgentGroups, setCollapsedAgentGroups] = useState<Set<string>>(
    new Set(),
  );
  const manualAgentOrder =
    agentListPreferences.sort === "manual" &&
    agentListPreferences.grouping === "none";
  const [agentPaneOrder, setAgentPaneOrder] = useState<string[]>(() =>
    parseAgentOrder(thyraLocalStorage.getItem(agentOrderStorageKey)),
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [lifecycleWorkspaceId, setLifecycleWorkspaceId] = useState<
    string | null
  >(null);
  const pinsStorageKey = connectionStorageKey(
    s.activeConnectionId,
    WORKSPACE_PINS_STORAGE_KEY,
  );
  const collapsedGroupsStorageKey = connectionStorageKey(
    s.activeConnectionId,
    COLLAPSED_WORKTREE_GROUPS_STORAGE_KEY,
  );
  const [pinnedWorkspaceKeys, setPinnedWorkspaceKeys] = useState<string[]>(() =>
    parseWorkspacePins(thyraLocalStorage.getItem(pinsStorageKey)),
  );
  const [collapsedWorktreeGroupKeys, setCollapsedWorktreeGroupKeys] = useState<
    string[]
  >(() =>
    parseCollapsedWorktreeGroups(
      thyraLocalStorage.getItem(collapsedGroupsStorageKey),
    ),
  );
  const pinnedWorkspaceSet = useMemo(
    () => new Set(pinnedWorkspaceKeys),
    [pinnedWorkspaceKeys],
  );
  const collapsedWorktreeGroupSet = useMemo(
    () => new Set(collapsedWorktreeGroupKeys),
    [collapsedWorktreeGroupKeys],
  );
  const activePaneId = activePaneIdForSnapshot(s) ?? null;
  // Tabs in tab order and terminals by tab, shared by every workspace row.
  const tabsByWorkspace = useMemo(() => {
    const grouped = new Map<string, Tab[]>();
    for (const tab of [...s.tabs].sort((a, b) => a.number - b.number)) {
      const tabs = grouped.get(tab.workspace_id);
      if (tabs) tabs.push(tab);
      else grouped.set(tab.workspace_id, [tab]);
    }
    return grouped;
  }, [s.tabs]);
  const panesByTab = useMemo(() => {
    const grouped = new Map<string, Pane[]>();
    for (const pane of s.panes) {
      const panes = grouped.get(pane.tab_id);
      if (panes) panes.push(pane);
      else grouped.set(pane.tab_id, [pane]);
    }
    return grouped;
  }, [s.panes]);
  // The order is selected on its own so that activity which leaves it
  // unchanged re-renders neither this tree nor its rows. Skip sorting and
  // grouping while the sidebar is hidden.
  const showAgents = !hidden;
  const selectAgentPaneOrder = useMemo(
    () =>
      showAgents
        ? agentPaneOrderSelector(agentPaneOrder, agentListPreferences.sort)
        : selectNoAgentPaneIds,
    [agentListPreferences.sort, agentPaneOrder, showAgents],
  );
  const agentPaneIds = useStoreSelector(selectAgentPaneOrder);
  const agentPanes = useMemo(() => {
    if (!showAgents || agentPaneIds.length === 0) return EMPTY_AGENT_PANES;
    const panesById = new Map(s.panes.map((pane) => [pane.pane_id, pane]));
    return agentPaneIds.flatMap((paneId) => panesById.get(paneId) ?? []);
  }, [agentPaneIds, s.panes, showAgents]);

  const agentGroups = useMemo(() => {
    if (!showAgents || agentPanes.length === 0) return EMPTY_AGENT_GROUPS;
    return groupOrderedAgentPanes(
      agentPanes,
      agentListPreferences.grouping,
      new Map(
        s.workspaces.map((workspace) => [
          workspace.workspace_id,
          workspaceDisplayName(workspace),
        ]),
      ),
    );
  }, [agentListPreferences.grouping, agentPanes, s.workspaces, showAgents]);
  useEffect(() => {
    thyraLocalStorage.setItem(
      AGENT_LIST_PREFERENCES_STORAGE_KEY,
      JSON.stringify(agentListPreferences),
    );
  }, [agentListPreferences]);

  useEffect(() => {
    setMenu(null);
    setTabMenu(null);
    setAgentMenu(null);
    setPendingClosePane(null);
    setDraggedWorkspaceId(null);
    setWorkspaceDropTarget(null);
    setDraggedAgentPaneId(null);
    setAgentDropTarget(null);
  }, [connectionClient]);
  useEffect(() => {
    thyraLocalStorage.setItem(
      agentOrderStorageKey,
      serializeAgentOrder(agentPaneOrder),
    );
  }, [agentOrderStorageKey, agentPaneOrder]);
  useEffect(() => {
    thyraLocalStorage.setItem(
      pinsStorageKey,
      serializeWorkspacePins(pinnedWorkspaceKeys),
    );
  }, [pinnedWorkspaceKeys, pinsStorageKey]);
  useEffect(() => {
    thyraLocalStorage.setItem(
      collapsedGroupsStorageKey,
      serializeCollapsedWorktreeGroups(collapsedWorktreeGroupKeys),
    );
  }, [collapsedGroupsStorageKey, collapsedWorktreeGroupKeys]);
  useEffect(() => {
    // Closed workspaces only show once a refresh has listed the open ones.
    if (s.status !== "connected" || !s.refreshed) return;
    setPinnedWorkspaceKeys((current) => {
      const next = pruneClosedWorkspacePreferenceKeys(current, s.workspaces);
      return stringArraysEqual(current, next) ? current : next;
    });
    setCollapsedWorktreeGroupKeys((current) => {
      const next = pruneClosedWorkspacePreferenceKeys(current, s.workspaces);
      return stringArraysEqual(current, next) ? current : next;
    });
  }, [s.refreshed, s.status, s.workspaces]);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const key = thyraStorageEventKey(event);
      if (key === pinsStorageKey) {
        setPinnedWorkspaceKeys(parseWorkspacePins(event.newValue));
      } else if (key === collapsedGroupsStorageKey) {
        setCollapsedWorktreeGroupKeys(
          parseCollapsedWorktreeGroups(event.newValue),
        );
      } else if (key === AGENT_LIST_PREFERENCES_STORAGE_KEY) {
        setAgentListPreferences(parseAgentListPreferences(event.newValue));
      } else if (key === agentOrderStorageKey) {
        setAgentPaneOrder(parseAgentOrder(event.newValue));
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [agentOrderStorageKey, collapsedGroupsStorageKey, pinsStorageKey]);

  const updatePinnedWorkspace = (workspace: Workspace, pinned: boolean) => {
    setPinnedWorkspaceKeys((current) =>
      setWorkspacePinned(current, workspace, pinned),
    );
    if (!pinned && workspace.worktree?.is_linked_worktree) {
      const parent = worktreeCreationSource(s.workspaces, workspace);
      if (parent) {
        setCollapsedWorktreeGroupKeys((current) =>
          setWorktreeGroupCollapsed(current, parent, false),
        );
      }
    }
  };
  const updateCollapsedWorktreeGroup = useCallback(
    (workspace: Workspace, collapsed: boolean) => {
      setCollapsedWorktreeGroupKeys((current) =>
        setWorktreeGroupCollapsed(current, workspace, collapsed),
      );
    },
    [],
  );

  const clearWorkspaceDrag = useCallback(() => {
    setDraggedWorkspaceId(null);
    setWorkspaceDropTarget(null);
  }, []);
  const clearAgentDrag = useCallback(() => {
    setDraggedAgentPaneId(null);
    setAgentDropTarget(null);
  }, []);
  const workspaceDropPosition = (e: React.DragEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientY < rect.top + rect.height / 2 ? "before" : "after";
  };
  const onWorkspaceDragStart = useStableCallback(
    (workspace: Workspace, e: React.DragEvent<HTMLDivElement>) => {
      clearAgentDrag();
      setDraggedWorkspaceId(workspace.workspace_id);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", workspace.workspace_id);
    },
  );
  const onWorkspaceDragOver = useStableCallback(
    (workspace: Workspace, e: React.DragEvent<HTMLDivElement>) => {
      if (
        !draggedWorkspaceId ||
        draggedWorkspaceId === workspace.workspace_id
      ) {
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const position = workspaceDropPosition(e);
      setWorkspaceDropTarget((current) =>
        current?.workspaceId === workspace.workspace_id &&
        current.position === position
          ? current
          : { workspaceId: workspace.workspace_id, position },
      );
    },
  );
  const onWorkspaceDrop = useStableCallback(
    (workspace: Workspace, e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      const draggedId = draggedWorkspaceId;
      const position = workspaceDropPosition(e);
      clearWorkspaceDrag();
      if (!draggedId || draggedId === workspace.workspace_id) return;
      const orderedIds = [...s.workspaces]
        .sort((a, b) => a.number - b.number)
        .map((candidate) => candidate.workspace_id);
      const from = orderedIds.indexOf(draggedId);
      const to = orderedIds.indexOf(workspace.workspace_id);
      if (from < 0 || to < 0) return;
      // workspace.move inserts before the entry currently at insert_index, so
      // an insertion point past the dragged row lands one slot earlier.
      const insertIndex = position === "before" ? to : to + 1;
      if (
        from < insertIndex ? insertIndex - 1 === from : insertIndex === from
      ) {
        return;
      }
      void store.moveWorkspace(draggedId, insertIndex);
    },
  );
  const onAgentDragStart = useStableCallback(
    (pane: Pane, e: React.DragEvent<HTMLDivElement>) => {
      clearWorkspaceDrag();
      setDraggedAgentPaneId(pane.pane_id);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", pane.pane_id);
    },
  );
  const onAgentDragOver = useStableCallback(
    (pane: Pane, e: React.DragEvent<HTMLDivElement>) => {
      if (!draggedAgentPaneId || draggedAgentPaneId === pane.pane_id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const position = workspaceDropPosition(e);
      setAgentDropTarget((current) =>
        current?.paneId === pane.pane_id && current.position === position
          ? current
          : { paneId: pane.pane_id, position },
      );
    },
  );
  const onAgentDrop = useStableCallback(
    (pane: Pane, e: React.DragEvent<HTMLDivElement>) => {
      if (!draggedAgentPaneId) return;
      e.preventDefault();
      const draggedPaneId = draggedAgentPaneId;
      const position = workspaceDropPosition(e);
      clearAgentDrag();
      if (draggedPaneId === pane.pane_id) return;
      setAgentPaneOrder(
        moveAgentPane(
          agentPanes.map((candidate) => candidate.pane_id),
          draggedPaneId,
          pane.pane_id,
          position,
        ),
      );
    },
  );
  // Rows are memoized: everything handed to them keeps its identity, and the
  // row an event came from arrives as an argument instead of a closure.
  const workspaceDrag = useMemo<WorkspaceDragHandlers>(
    () => ({
      onDragStart: onWorkspaceDragStart,
      onDragOver: onWorkspaceDragOver,
      onDrop: onWorkspaceDrop,
      onDragEnd: clearWorkspaceDrag,
    }),
    [
      clearWorkspaceDrag,
      onWorkspaceDragOver,
      onWorkspaceDragStart,
      onWorkspaceDrop,
    ],
  );
  const agentDrag = useMemo<AgentRowDragHandlers>(
    () => ({
      onDragStart: onAgentDragStart,
      onDragOver: onAgentDragOver,
      onDrop: onAgentDrop,
      onDragEnd: clearAgentDrag,
    }),
    [clearAgentDrag, onAgentDragOver, onAgentDragStart, onAgentDrop],
  );
  const selectWorkspace = useStableCallback((workspace: Workspace) =>
    onSelect?.(workspace),
  );
  const selectTab = useStableCallback((tab: Tab) => onSelectTab?.(tab));
  const selectAgent = useStableCallback((pane: Pane) => onSelectAgent?.(pane));
  const openTabMenu = useCallback(
    (tab: Tab, x: number, y: number) => setTabMenu({ tab, x, y }),
    [],
  );
  const openAgentMenu = useCallback(
    (pane: Pane, x: number, y: number) => setAgentMenu({ pane, x, y }),
    [],
  );
  const openWorkspaceMenu = useCallback(
    (workspace: Workspace, x: number, y: number) =>
      setMenu({ workspace, x, y }),
    [],
  );
  const { topLevel, childrenByParent } = useMemo(
    () => buildWorkspaceHierarchy(s.workspaces, pinnedWorkspaceSet),
    [pinnedWorkspaceSet, s.workspaces],
  );

  if (s.workspaces.length === 0) {
    return (
      <>
        <div
          key="workspaces"
          className="panel tree workspace-tree-panel"
          tabIndex={-1}
        >
          <div className="panel-head">
            <h2>{t("Workspaces")}</h2>
            {host ? (
              <IconButton
                label={t("New workspace")}
                icon={<Plus size={16} />}
                onClick={() => setCreateOpen(true)}
              />
            ) : null}
          </div>
          <div className="workspace-tree-content">
            {/* Until the first snapshot, an empty list is not "no workspaces". */}
            {!s.refreshed && !s.error ? null : (
              <p className="workspace-tree-empty muted">
                {s.status === "connected"
                  ? t("No workspaces.")
                  : t("Connect to the bridge to load workspaces.")}
              </p>
            )}
          </div>
        </div>
        <Latched open={createOpen}>
          <CreateWorkspaceDialog
            open={createOpen}
            onClose={() => setCreateOpen(false)}
          />
        </Latched>
      </>
    );
  }

  const focusedRepoWorkspace = s.workspaces.find(
    (workspace) => workspace.focused && workspace.worktree,
  );

  const workspacePanel = (
    <div
      key="workspaces"
      className="panel tree workspace-tree-panel"
      tabIndex={-1}
    >
      <div className="panel-head">
        <h2>{t("Workspaces")}</h2>
        {/* Creating workspaces and worktrees are instance-admin actions. */}
        {host ? (
          <div className="panel-actions">
            {focusedRepoWorkspace ? (
              <IconButton
                label={t("Open worktree lifecycle")}
                tooltip={t("Worktree lifecycle")}
                icon={<GitBranch size={14} />}
                onClick={() =>
                  setLifecycleWorkspaceId(focusedRepoWorkspace.workspace_id)
                }
              />
            ) : null}
            <IconButton
              label={t("New workspace")}
              icon={<Plus size={16} />}
              onClick={() => setCreateOpen(true)}
            />
          </div>
        ) : null}
      </div>
      <div
        className="workspace-tree-content"
        role="tree"
        aria-label={t("Workspaces and tabs")}
      >
        {topLevel.map((w) => (
          <WorkspaceRow
            key={w.workspace_id}
            w={w}
            depth={0}
            childrenByParent={childrenByParent}
            tabsByWorkspace={tabsByWorkspace}
            panesByTab={panesByTab}
            pinnedWorkspaceKeys={pinnedWorkspaceSet}
            collapsedWorktreeGroupKeys={collapsedWorktreeGroupSet}
            onCollapsedChange={updateCollapsedWorktreeGroup}
            onSelect={selectWorkspace}
            onSelectTab={selectTab}
            onTabContextMenu={openTabMenu}
            onContextMenu={openWorkspaceMenu}
            // Reordering changes every user's list: instance admins only.
            workspaceDrag={host ? workspaceDrag : undefined}
            isDragging={host && draggedWorkspaceId === w.workspace_id}
            dropPosition={
              host && workspaceDropTarget?.workspaceId === w.workspace_id
                ? workspaceDropTarget.position
                : null
            }
          />
        ))}
      </div>
    </div>
  );
  const agentSortLabels: Record<AgentSort, string> = {
    attention: t("Attention first"),
    workspace: t("Workspace order"),
    manual: t("Manual order"),
  };
  const agentGroupingLabels: Record<AgentGrouping, string> = {
    none: t("No grouping"),
    status: t("Status"),
    workspace: t("Workspace"),
    agent: t("Agent type"),
  };
  const agentsPanel = showAgents ? (
    <div key="agents" className="panel agents-panel">
      <div className="panel-head">
        <h2>{t("Agents")}</h2>
        <div className="panel-actions agent-list-controls">
          <LazyThemedSelect
            className="agent-list-control"
            icon={<ArrowDownWideNarrow size={15} aria-hidden="true" />}
            align="end"
            aria-label={t("Agent sort order")}
            title={t("Sort agents: {order}", {
              order: agentSortLabels[agentListPreferences.sort],
            })}
            value={agentListPreferences.sort}
            options={[
              { value: "attention", label: agentSortLabels.attention },
              { value: "workspace", label: agentSortLabels.workspace },
              { value: "manual", label: agentSortLabels.manual },
            ]}
            onChange={(sort) => {
              clearAgentDrag();
              setAgentListPreferences((current) => ({
                ...current,
                sort: sort as AgentSort,
              }));
            }}
          />
          <LazyThemedSelect
            className={`agent-list-control ${agentListPreferences.grouping !== "none" ? "is-active" : ""}`}
            icon={<Layers size={15} aria-hidden="true" />}
            align="end"
            aria-label={t("Agent grouping")}
            title={t("Group agents: {grouping}", {
              grouping: agentGroupingLabels[agentListPreferences.grouping],
            })}
            value={agentListPreferences.grouping}
            options={[
              { value: "none", label: agentGroupingLabels.none },
              { value: "status", label: agentGroupingLabels.status },
              { value: "workspace", label: agentGroupingLabels.workspace },
              { value: "agent", label: agentGroupingLabels.agent },
            ]}
            onChange={(grouping) => {
              clearAgentDrag();
              setAgentListPreferences((current) => ({
                ...current,
                grouping: grouping as AgentGrouping,
              }));
            }}
          />
        </div>
      </div>
      <div className="agents-list">
        {agentPanes.length > 0 ? (
          agentGroups.map((group) => {
            const groupKey = `${agentListPreferences.grouping}:${group.key}`;
            const collapsed = collapsedAgentGroups.has(groupKey);
            return (
              <div key={groupKey} className="agent-list-group">
                {agentListPreferences.grouping !== "none" ? (
                  <Button
                    fullWidth
                    className="agent-group-toggle"
                    aria-expanded={!collapsed}
                    onClick={() =>
                      setCollapsedAgentGroups((current) => {
                        const next = new Set(current);
                        if (next.has(groupKey)) next.delete(groupKey);
                        else next.add(groupKey);
                        return next;
                      })
                    }
                  >
                    {collapsed ? (
                      <ChevronRight size={13} />
                    ) : (
                      <ChevronDown size={13} />
                    )}
                    <span>{group.label}</span>
                    <Token>{group.panes.length}</Token>
                  </Button>
                ) : null}
                {(!collapsed || agentListPreferences.grouping === "none") &&
                  group.panes.map((pane) => {
                    const workspace = s.workspaces.find(
                      (candidate) =>
                        candidate.workspace_id === pane.workspace_id,
                    );
                    return (
                      <AgentRow
                        key={pane.pane_id}
                        pane={pane}
                        selected={
                          pane.pane_id === activePaneId ||
                          (!activePaneId && pane.focused)
                        }
                        workspaceLabel={
                          workspace
                            ? workspaceDisplayName(workspace)
                            : pane.workspace_id
                        }
                        onSelect={selectAgent}
                        onOpenMenu={openAgentMenu}
                        drag={manualAgentOrder ? agentDrag : undefined}
                        isDragging={
                          manualAgentOrder &&
                          draggedAgentPaneId === pane.pane_id
                        }
                        dropPosition={
                          manualAgentOrder &&
                          agentDropTarget?.paneId === pane.pane_id
                            ? agentDropTarget.position
                            : null
                        }
                      />
                    );
                  })}
              </div>
            );
          })
        ) : (
          <p className="agents-empty muted">{t("No agents.")}</p>
        )}
      </div>
    </div>
  ) : null;

  return (
    <>
      {agentsFirst ? agentsPanel : workspacePanel}
      {agentsFirst ? workspacePanel : agentsPanel}
      <Latched open={!!menu}>
        <ContextMenu
          state={menu}
          pinnedWorkspaceKeys={pinnedWorkspaceSet}
          onPinnedChange={updatePinnedWorkspace}
          onOpenEditor={onOpenEditor}
          onClose={() => setMenu(null)}
        />
      </Latched>
      <TabContextMenu
        state={tabMenu}
        onClose={() => setTabMenu(null)}
        onSelect={selectTab}
      />
      <AgentContextMenu
        state={agentMenu}
        onClose={() => setAgentMenu(null)}
        onFocus={(pane) => {
          void store.focusPane(pane.pane_id);
          onSelectAgent?.(pane);
        }}
        onOpenEditor={onOpenEditorForAgent}
        onClosePane={setPendingClosePane}
      />
      <Latched open={!!pendingClosePane}>
        <ConfirmDialog
          open={!!pendingClosePane}
          title={t("Close Terminal")}
          message={
            closePaneShown
              ? t('Close "{name}"?{warning}', {
                  name: terminalTitle(closePaneShown),
                  warning: terminalComposerCloseWarning(
                    terminalComposerDraftPaneIds(
                      s.activeConnectionId,
                      s.connectionGeneration,
                      [closePaneShown.pane_id],
                    ).length,
                  ),
                })
              : t("Close this terminal?")
          }
          confirmLabel={t("Close")}
          tone="danger"
          onOpenChange={(open) => {
            if (!open) setPendingClosePane(null);
          }}
          onConfirm={() => {
            if (pendingClosePane) {
              clearTerminalComposerDrafts(
                s.activeConnectionId,
                s.connectionGeneration,
                [pendingClosePane.pane_id],
              );
              store.closePane(pendingClosePane.pane_id);
            }
          }}
        />
      </Latched>
      <Latched open={createOpen}>
        <CreateWorkspaceDialog
          open={createOpen}
          onClose={() => setCreateOpen(false)}
        />
      </Latched>
      <WorktreeLifecycleDialog
        open={!!lifecycleWorkspaceId}
        workspaceId={lifecycleWorkspaceId}
        onClose={() => setLifecycleWorkspaceId(null)}
      />
    </>
  );
}

/** Drag handlers shared by every row; each is told which workspace it is for. */
type WorkspaceDragHandlers = {
  onDragStart: (w: Workspace, e: React.DragEvent<HTMLDivElement>) => void;
  onDragOver: (w: Workspace, e: React.DragEvent<HTMLDivElement>) => void;
  onDrop: (w: Workspace, e: React.DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
};

/** Whether a focused workspace hides under `workspace`'s worktree children. */
function workspaceSubtreeIsFocused(
  workspace: Workspace,
  childrenByParent: ReadonlyMap<string, Workspace[]>,
): boolean {
  if (workspace.focused) return true;
  return (childrenByParent.get(workspace.workspace_id) ?? []).some((child) =>
    workspaceSubtreeIsFocused(child, childrenByParent),
  );
}

/**
 * A workspace and, beneath it, its tabs and worktree workspaces. A workspace
 * with one tab is that tab: it lists no tab rows and shows the tab's agents
 * itself, as a collapsed workspace does.
 */
const WorkspaceRow = memo(function WorkspaceRowView({
  w,
  depth,
  childrenByParent,
  tabsByWorkspace,
  panesByTab,
  pinnedWorkspaceKeys,
  collapsedWorktreeGroupKeys,
  onCollapsedChange,
  onSelect,
  onSelectTab,
  onTabContextMenu,
  onContextMenu,
  workspaceDrag,
  isDragging = false,
  dropPosition = null,
}: {
  w: Workspace;
  depth: number;
  childrenByParent: Map<string, Workspace[]>;
  tabsByWorkspace: ReadonlyMap<string, Tab[]>;
  panesByTab: ReadonlyMap<string, Pane[]>;
  pinnedWorkspaceKeys: ReadonlySet<string>;
  collapsedWorktreeGroupKeys: ReadonlySet<string>;
  onCollapsedChange: (workspace: Workspace, collapsed: boolean) => void;
  onSelect?: (workspace: Workspace) => void;
  onSelectTab: (tab: Tab) => void;
  onTabContextMenu: (tab: Tab, x: number, y: number) => void;
  onContextMenu: (w: Workspace, x: number, y: number) => void;
  workspaceDrag?: WorkspaceDragHandlers;
  isDragging?: boolean;
  dropPosition?: "before" | "after" | null;
}) {
  const children = childrenByParent.get(w.workspace_id) ?? [];
  const tabs = tabsByWorkspace.get(w.workspace_id) ?? EMPTY_TABS;
  const tabCount = tabs.length;
  const showTabRows = tabCount > 1;
  const isChild = depth > 0;
  const hasChildren = children.length > 0;
  const hasNestedItems = hasChildren || showTabRows;
  const collapsed =
    hasNestedItems && isWorktreeGroupCollapsed(collapsedWorktreeGroupKeys, w);
  const tabRowsShown = showTabRows && !collapsed;
  const activeTabShown =
    tabRowsShown && w.focused && tabs.some((tab) => tab.focused);
  const hiddenDescendantActive = children.some((child) =>
    workspaceSubtreeIsFocused(child, childrenByParent),
  );
  // Without tab rows the workspace row carries its agents.
  const workspaceAgents = useMemo(
    () =>
      tabRowsShown
        ? EMPTY_AGENT_PANES
        : tabs.flatMap((tab) =>
            (panesByTab.get(tab.tab_id) ?? EMPTY_PANES).filter(paneHasAgent),
          ),
    [panesByTab, tabRowsShown, tabs],
  );
  const tabCountVisible = collapsed && tabCount > 1;
  const pinned = isWorkspacePinned(pinnedWorkspaceKeys, w);
  const openMenu = (x: number, y: number) => {
    onContextMenu(w, x, y);
  };
  const selectWorkspace = () => {
    store.focusWorkspace(w.workspace_id);
    onSelect?.(w);
  };

  const longPress = useLongPress(openMenu);

  return (
    <>
      <div
        className={`tree-row clickable-row ${w.focused ? "is-focused" : ""} ${
          activeTabShown ? "has-active-tab" : ""
        } ${isChild ? "is-child" : ""} ${pinned ? "is-pinned" : ""} ${
          tabCountVisible ? "has-tab-count" : ""
        } ${isDragging ? "is-dragging" : ""} ${
          dropPosition ? `drop-${dropPosition}` : ""
        }`}
        style={{ paddingLeft: treeInset(8 + depth * TREE_DEPTH_INDENT) }}
        role="treeitem"
        draggable={!!workspaceDrag}
        onDragStart={
          workspaceDrag ? (e) => workspaceDrag.onDragStart(w, e) : undefined
        }
        onDragOver={
          workspaceDrag ? (e) => workspaceDrag.onDragOver(w, e) : undefined
        }
        onDrop={workspaceDrag ? (e) => workspaceDrag.onDrop(w, e) : undefined}
        onDragEnd={workspaceDrag?.onDragEnd}
        tabIndex={
          workspaceTreeItemIsTabStop({
            workspaceFocused: w.focused,
            directTabActive: activeTabShown,
            collapsed,
            hiddenDescendantActive,
          })
            ? 0
            : -1
        }
        aria-level={depth + 1}
        aria-selected={w.focused}
        aria-expanded={hasNestedItems ? !collapsed : undefined}
        onPointerEnter={(event) =>
          hoverTerminal(event, { workspaceId: w.workspace_id })
        }
        onClick={(e) => {
          if (longPress.consumeClick(e)) return;
          selectWorkspace();
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          const action = treeKeyboardAction(event.key, event.shiftKey);
          if (!action) return;
          if (
            action === "next" ||
            action === "previous" ||
            action === "first" ||
            action === "last"
          ) {
            event.preventDefault();
            focusTreeItem(event.currentTarget, action);
            return;
          }
          if (action === "expand") {
            event.preventDefault();
            if (hasNestedItems && collapsed) {
              onCollapsedChange(w, false);
            } else {
              focusTreeItem(event.currentTarget, "next");
            }
            return;
          }
          if (action === "collapse") {
            event.preventDefault();
            if (hasNestedItems && !collapsed) {
              onCollapsedChange(w, true);
            } else {
              focusTreeItem(event.currentTarget, "previous");
            }
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          if (action === "activate") {
            selectWorkspace();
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
        title={
          w.worktree
            ? [
                `${w.worktree.repo_name} · ${w.worktree.checkout_path}`,
                gitStatusTitle(w.worktree.git_status),
              ]
                .filter(Boolean)
                .join("\n")
            : workspaceDisplayName(w)
        }
      >
        {hasNestedItems ? (
          <IconButton
            className="workspace-group-toggle"
            tabIndex={-1}
            label={collapsed ? t("Expand workspace") : t("Collapse workspace")}
            icon={
              collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />
            }
            aria-expanded={!collapsed}
            onPointerDown={(event) => event.stopPropagation()}
            onPointerMove={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
            onPointerCancel={(event) => event.stopPropagation()}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              openMenu(event.clientX, event.clientY);
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onCollapsedChange(w, !collapsed);
            }}
          />
        ) : (
          <span className="twisty" aria-hidden="true" />
        )}
        <strong className="ws-label" title={workspaceDisplayName(w)}>
          {workspaceDisplayName(w)}
        </strong>
        {tabCountVisible ? (
          <span
            className="workspace-tab-count"
            title={t("{count} tabs", { count: tabCount })}
            aria-label={t("{count} tabs", { count: tabCount })}
          >
            {tabCount}
          </span>
        ) : null}
        {pinned ? (
          <Pin
            className="workspace-pin"
            size={11}
            fill="currentColor"
            aria-label={t("Pinned")}
          />
        ) : null}
        {w.worktree ? (
          <GitStatusBadges
            status={w.worktree.git_status}
            showBranch={showWorkspaceBranchBadge(w)}
          />
        ) : null}
        <AgentIconStack panes={workspaceAgents} />
      </div>
      {!collapsed ? (
        <>
          {tabRowsShown
            ? tabs.map((tab) => (
                <TabRow
                  key={tab.tab_id}
                  tab={tab}
                  panes={panesByTab.get(tab.tab_id) ?? EMPTY_PANES}
                  depth={depth + 1}
                  current={w.focused && tab.focused}
                  onSelect={onSelectTab}
                  onOpenMenu={onTabContextMenu}
                />
              ))
            : null}
          {children.map((child) => (
            <WorkspaceRow
              key={child.workspace_id}
              w={child}
              depth={depth + 1}
              childrenByParent={childrenByParent}
              tabsByWorkspace={tabsByWorkspace}
              panesByTab={panesByTab}
              pinnedWorkspaceKeys={pinnedWorkspaceKeys}
              collapsedWorktreeGroupKeys={collapsedWorktreeGroupKeys}
              onCollapsedChange={onCollapsedChange}
              onSelect={onSelect}
              onSelectTab={onSelectTab}
              onTabContextMenu={onTabContextMenu}
              onContextMenu={onContextMenu}
            />
          ))}
        </>
      ) : null}
    </>
  );
});
