import { hoverTerminal } from "../terminalHover";
import { useHostCapable, workspaceCan } from "../capabilities";
import { thyraLocalStorage, thyraStorageEventKey } from "../browserStorage";
import { store, useEndpointCreationReason, useStoreSelector } from "../store";
import type { GitStatusSummary, Pane, Tab, Workspace } from "../types";
import { t } from "../i18n";
import {
  clearTerminalComposerDrafts,
  terminalComposerCloseWarning,
  terminalComposerDraftPaneIds,
} from "../terminalComposer";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLongPress } from "./useLongPress";
import type { ContextMenuState } from "./ContextMenu";
import { Latched } from "./LazyBoundary";
import { createWorkspaceDialog } from "./lazyPanels";
import { lazyPanel } from "../lazyWithReload";
import { buildWorkspaceHierarchy, worktreeCreationSource } from "../worktree";
import { ChevronDown, ChevronRight, GitBranch, Pin, Plus } from "lucide-react";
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
import { workspaceDisplayName, workspaceGitTail } from "../workspaceTreeBadges";
import { workspaceTreeEntries } from "../workspaceTreeSessions";
import { pruneClosedWorkspacePreferenceKeys } from "../workspacePreferences";
import { connectionStorageKey } from "../connectionStorage";
import { selectPanesWithoutActivity } from "../agentOrder";
import { useConnectionClient } from "../useConnectionClient";
import { activePaneIdForSnapshot } from "../paneJump";
import {
  SessionContextMenu,
  type SessionMenuState,
  SessionRow,
} from "./WorkspaceSessionRows";
import {
  AgentIconStack,
  TabContextMenu,
  type TabMenuState,
  TabHeadingRow,
} from "./WorkspaceTabRows";
import {
  focusTreeItem,
  keyboardContextMenuPoint,
  treeKeyboardAction,
  workspaceTreeItemIsTabStop,
} from "./treeKeyboard";
import { TREE_DEPTH_INDENT, treeInset } from "./treeIndent";
import { terminalTitle } from "../tabIdentity";
import { IconButton } from "./ui/IconButton";
import { Token } from "./ui/Token";
import "./WorkspaceTree.css";
import { useShallow } from "zustand/react/shallow";

const EMPTY_PANES: Pane[] = [];
const EMPTY_TABS: Tab[] = [];

// Where rows start, in px before the UI scale. A workspace's label sits
// after its 16px disclosure column; tab headings line up with that label and
// sessions step in a little further, whether or not their tab has a heading.
const WORKSPACE_INSET = 8;
const TAB_HEADING_INSET = 30;
const SESSION_INSET = 36;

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

/**
 * A workspace's git tail after its name (repository and branch, only where
 * unusual, then commits ahead/behind), or "git?" when status failed. The
 * row's tooltip has the full status.
 */
function GitTail({
  status,
  tail,
}: {
  status?: GitStatusSummary;
  tail: string;
}) {
  if (status?.error) {
    return (
      <Token code tone="danger" title={gitStatusTitle(status)}>
        git?
      </Token>
    );
  }
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  if (!tail && !ahead && !behind) return null;
  return (
    <span className="git-tail" title={gitStatusTitle(status)}>
      {tail ? <span className="git-tail-where">{tail}</span> : null}
      {ahead > 0 ? <span>↑{ahead}</span> : null}
      {behind > 0 ? <span>↓{behind}</span> : null}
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
 * The sidebar's workspace tree: every workspace, its tabs (a heading per
 * tab, by herdr-app's rules), and under them each terminal by its own name
 * with its agent's icon and status. Selecting a session shows its tab with
 * that terminal focused; selecting a heading shows the tab.
 */
export function WorkspaceTree({
  heading,
  onSelect,
  onSelectTab,
  onOpenEditor,
  onSelectSession,
  onOpenEditorForSession,
}: {
  /** Leads the header in place of the "Workspaces" title. */
  heading?: ReactNode;
  onSelect?: (workspace: Workspace) => void;
  onSelectTab?: (tab: Tab) => void;
  onOpenEditor?: (workspace: Workspace) => void;
  onSelectSession?: (pane: Pane) => void;
  onOpenEditorForSession?: (pane: Pane) => void;
}) {
  const s = useStoreSelector(
    useShallow((state) => ({
      activeConnectionId: state.activeConnectionId,
      connectionGeneration: state.connectionGeneration,
      layout: state.layout,
      // Activity timestamps would re-render every row and are not shown.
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
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [tabMenu, setTabMenu] = useState<TabMenuState | null>(null);
  const [sessionMenu, setSessionMenu] = useState<SessionMenuState | null>(null);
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

  useEffect(() => {
    setMenu(null);
    setTabMenu(null);
    setSessionMenu(null);
    setPendingClosePane(null);
    setDraggedWorkspaceId(null);
    setWorkspaceDropTarget(null);
  }, [connectionClient]);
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
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [collapsedGroupsStorageKey, pinsStorageKey]);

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
  const workspaceDropPosition = (e: React.DragEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientY < rect.top + rect.height / 2 ? "before" : "after";
  };
  const onWorkspaceDragStart = useStableCallback(
    (workspace: Workspace, e: React.DragEvent<HTMLDivElement>) => {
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
  const selectWorkspace = useStableCallback((workspace: Workspace) =>
    onSelect?.(workspace),
  );
  const selectTab = useStableCallback((tab: Tab) => onSelectTab?.(tab));
  const selectSession = useStableCallback((pane: Pane) =>
    onSelectSession?.(pane),
  );
  const openTabMenu = useCallback(
    (tab: Tab, x: number, y: number) => setTabMenu({ tab, x, y }),
    [],
  );
  const openSessionMenu = useCallback(
    (pane: Pane, x: number, y: number) => setSessionMenu({ pane, x, y }),
    [],
  );
  const openWorkspaceMenu = useCallback(
    (workspace: Workspace, x: number, y: number) =>
      setMenu({ workspace, x, y }),
    [],
  );
  const handlers = useMemo<WorkspaceRowHandlers>(
    () => ({
      onCollapsedChange: updateCollapsedWorktreeGroup,
      onSelect: selectWorkspace,
      onSelectTab: selectTab,
      onSelectSession: selectSession,
      onContextMenu: openWorkspaceMenu,
      onTabContextMenu: openTabMenu,
      onSessionContextMenu: openSessionMenu,
    }),
    [
      openSessionMenu,
      openTabMenu,
      openWorkspaceMenu,
      selectSession,
      selectTab,
      selectWorkspace,
      updateCollapsedWorktreeGroup,
    ],
  );
  const { topLevel, childrenByParent } = useMemo(
    () => buildWorkspaceHierarchy(s.workspaces, pinnedWorkspaceSet),
    [pinnedWorkspaceSet, s.workspaces],
  );

  if (s.workspaces.length === 0) {
    return (
      <>
        <div className="panel tree workspace-tree-panel" tabIndex={-1}>
          <div className="panel-head">
            {heading ?? <h2>{t("Workspaces")}</h2>}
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

  return (
    <>
      <div className="panel tree workspace-tree-panel" tabIndex={-1}>
        <div className="panel-head">
          {heading ?? <h2>{t("Workspaces")}</h2>}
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
          aria-label={t("Workspaces, tabs and sessions")}
        >
          {topLevel.map((w) => (
            <WorkspaceRow
              key={w.workspace_id}
              w={w}
              depth={0}
              childrenByParent={childrenByParent}
              tabsByWorkspace={tabsByWorkspace}
              panesByTab={panesByTab}
              activePaneId={activePaneId}
              pinnedWorkspaceKeys={pinnedWorkspaceSet}
              collapsedWorktreeGroupKeys={collapsedWorktreeGroupSet}
              handlers={handlers}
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
      <SessionContextMenu
        state={sessionMenu}
        onClose={() => setSessionMenu(null)}
        onFocus={(pane) => {
          void store.focusPane(pane.pane_id);
          onSelectSession?.(pane);
        }}
        onOpenEditor={onOpenEditorForSession}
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

/** What every row does on selection and menus, with stable identities. */
type WorkspaceRowHandlers = {
  onCollapsedChange: (workspace: Workspace, collapsed: boolean) => void;
  onSelect: (workspace: Workspace) => void;
  onSelectTab: (tab: Tab) => void;
  onSelectSession: (pane: Pane) => void;
  onContextMenu: (w: Workspace, x: number, y: number) => void;
  onTabContextMenu: (tab: Tab, x: number, y: number) => void;
  onSessionContextMenu: (pane: Pane, x: number, y: number) => void;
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

/** The session row the browser has selected, as the tree marks it. */
function sessionIsSelected(pane: Pane, activePaneId: string | null) {
  return pane.pane_id === activePaneId || (!activePaneId && pane.focused);
}

/**
 * A workspace and, beneath it, its tab headings, its sessions, and its
 * worktree workspaces. Folded, it shows its tab count and its agents' icons
 * instead.
 */
const WorkspaceRow = memo(function WorkspaceRowView({
  w,
  depth,
  childrenByParent,
  tabsByWorkspace,
  panesByTab,
  activePaneId,
  pinnedWorkspaceKeys,
  collapsedWorktreeGroupKeys,
  handlers,
  workspaceDrag,
  isDragging = false,
  dropPosition = null,
}: {
  w: Workspace;
  depth: number;
  childrenByParent: Map<string, Workspace[]>;
  tabsByWorkspace: ReadonlyMap<string, Tab[]>;
  panesByTab: ReadonlyMap<string, Pane[]>;
  activePaneId: string | null;
  pinnedWorkspaceKeys: ReadonlySet<string>;
  collapsedWorktreeGroupKeys: ReadonlySet<string>;
  handlers: WorkspaceRowHandlers;
  workspaceDrag?: WorkspaceDragHandlers;
  isDragging?: boolean;
  dropPosition?: "before" | "after" | null;
}) {
  const children = childrenByParent.get(w.workspace_id) ?? [];
  const tabs = tabsByWorkspace.get(w.workspace_id) ?? EMPTY_TABS;
  const tabCount = tabs.length;
  const entries = useMemo(
    () => workspaceTreeEntries(tabs, panesByTab),
    [panesByTab, tabs],
  );
  const isChild = depth > 0;
  const hasNestedItems = children.length > 0 || entries.length > 0;
  const collapsed =
    hasNestedItems && isWorktreeGroupCollapsed(collapsedWorktreeGroupKeys, w);
  const selectedSessionShown =
    !collapsed &&
    entries.some(
      (entry) =>
        entry.kind === "session" && sessionIsSelected(entry.pane, activePaneId),
    );
  const hiddenDescendantActive = children.some((child) =>
    workspaceSubtreeIsFocused(child, childrenByParent),
  );
  // Folded, the row stands in for its sessions: their agents ride on it.
  const foldedAgents = useMemo(
    () =>
      collapsed
        ? tabs.flatMap((tab) => panesByTab.get(tab.tab_id) ?? EMPTY_PANES)
        : EMPTY_PANES,
    [collapsed, panesByTab, tabs],
  );
  const tabCountVisible = collapsed && tabCount > 1;
  const pinned = isWorkspacePinned(pinnedWorkspaceKeys, w);
  const canCreateTab = workspaceCan(w, "edit");
  const createReason = useEndpointCreationReason("tab.create", w.workspace_id);
  const openMenu = (x: number, y: number) => {
    handlers.onContextMenu(w, x, y);
  };
  const selectWorkspace = () => {
    store.focusWorkspace(w.workspace_id);
    handlers.onSelect(w);
  };
  const tabHeadingLevel = depth + 2;

  const longPress = useLongPress(openMenu);

  return (
    <>
      <div
        className={`tree-row workspace-row clickable-row ${w.focused ? "is-focused" : ""} ${
          w.focused && selectedSessionShown ? "has-active-child" : ""
        } ${isChild ? "is-child" : ""} ${pinned ? "is-pinned" : ""} ${
          tabCountVisible ? "has-tab-count" : ""
        } ${isDragging ? "is-dragging" : ""} ${
          dropPosition ? `drop-${dropPosition}` : ""
        }`}
        style={{
          paddingLeft: treeInset(WORKSPACE_INSET + depth * TREE_DEPTH_INDENT),
        }}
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
            activeChildShown: selectedSessionShown,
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
              handlers.onCollapsedChange(w, false);
            } else {
              focusTreeItem(event.currentTarget, "next");
            }
            return;
          }
          if (action === "collapse") {
            event.preventDefault();
            if (hasNestedItems && !collapsed) {
              handlers.onCollapsedChange(w, true);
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
              handlers.onCollapsedChange(w, !collapsed);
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
          <GitTail
            status={w.worktree.git_status}
            tail={workspaceGitTail(w, isChild && w.worktree.is_linked_worktree)}
          />
        ) : null}
        <AgentIconStack panes={foldedAgents} />
        {canCreateTab ? (
          <IconButton
            className="workspace-new-tab"
            tabIndex={-1}
            label={t("New tab in {name}", { name: workspaceDisplayName(w) })}
            tooltip={createReason ?? t("New tab")}
            icon={<Plus size={14} aria-hidden="true" />}
            disabled={!!createReason}
            onPointerDown={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
            onPointerCancel={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void store.createTab(w.workspace_id);
              handlers.onSelect(w);
            }}
          />
        ) : null}
      </div>
      {!collapsed ? (
        <>
          {entries.map((entry) =>
            entry.kind === "tab" ? (
              <TabHeadingRow
                key={`tab:${entry.tab.tab_id}`}
                tab={entry.tab}
                sessionCount={entry.sessionCount}
                inset={TAB_HEADING_INSET + depth * TREE_DEPTH_INDENT}
                level={tabHeadingLevel}
                current={w.focused && entry.tab.focused}
                onSelect={handlers.onSelectTab}
                onOpenMenu={handlers.onTabContextMenu}
              />
            ) : (
              <SessionRow
                key={entry.pane.pane_id}
                pane={entry.pane}
                inset={SESSION_INSET + depth * TREE_DEPTH_INDENT}
                level={tabHeadingLevel + (entry.underHeading ? 1 : 0)}
                selected={sessionIsSelected(entry.pane, activePaneId)}
                onSelect={handlers.onSelectSession}
                onOpenMenu={handlers.onSessionContextMenu}
              />
            ),
          )}
          {children.map((child) => (
            <WorkspaceRow
              key={child.workspace_id}
              w={child}
              depth={depth + 1}
              childrenByParent={childrenByParent}
              tabsByWorkspace={tabsByWorkspace}
              panesByTab={panesByTab}
              activePaneId={activePaneId}
              pinnedWorkspaceKeys={pinnedWorkspaceKeys}
              collapsedWorktreeGroupKeys={collapsedWorktreeGroupKeys}
              handlers={handlers}
            />
          ))}
        </>
      ) : null}
    </>
  );
});
