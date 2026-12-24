import { hoverTerminal } from "../terminalHover";
import { useHostCapable, workspaceCan } from "../capabilities";
import { thyraLocalStorage, thyraStorageEventKey } from "../browserStorage";
import { store, useEndpointCreationReason, useStoreSelector } from "../store";
import type { GitStatusSummary, Pane, Tab, Workspace } from "../types";
import { msg, t } from "../i18n";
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
import { worktreeCreationSource } from "../worktree";
import {
  buildWorkspaceTree,
  nestedIn,
  type TreeDropPosition,
  type TreeItemRef,
  treeItemKey,
  type WorkspaceTreeNode,
} from "../workspaceGroups";
import { groupPreferenceKey } from "../workspaceIdentity";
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
import {
  pruneClosedWorkspacePreferenceKeys,
  setWorkspacePreferenceKey,
} from "../workspacePreferences";
import { connectionStorageKey } from "../connectionStorage";
import { selectPanesWithoutActivity } from "../agentOrder";
import { useConnectionClient } from "../useConnectionClient";
import { activePaneIdForSnapshot } from "../paneJump";
import { type SessionMenuState, SessionRow } from "./WorkspaceSessionRows";
import type { GroupMenuState } from "./WorkspaceGroupMenu";
import { WorkspaceGroupRow } from "./WorkspaceGroupRow";
import {
  AgentIconStack,
  type TabMenuState,
  TabHeadingRow,
} from "./WorkspaceTabRows";
import { handleTreeRowKey, workspaceTreeItemIsTabStop } from "./treeKeyboard";
import { TREE_DEPTH_INDENT, treeInset } from "./treeIndent";
import { requestClosePane } from "./TabBar";
import { IconButton } from "./ui/IconButton";
import { Token } from "./ui/Token";
import "./WorkspaceTree.css";
import { useShallow } from "zustand/react/shallow";

const EMPTY_PANES: Pane[] = [];
const EMPTY_TABS: Tab[] = [];

// Where rows start, in px before the UI scale. A workspace's label sits
// after its 16px disclosure column; sessions step in a little further.
const WORKSPACE_INSET = 8;
const SESSION_INSET = 32;
// Past a session's icon: tab names and session names share one left edge.
const TAB_HEADING_INSET = SESSION_INSET + 26;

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

const GIT_PARTS = [
  ["branch", msg("branch: {branch}")],
  ["upstream", msg("upstream: {upstream}")],
  ["ahead", msg("ahead: {count}")],
  ["behind", msg("behind: {count}")],
  ["staged", msg("staged: {count}")],
  ["unstaged", msg("unstaged: {count}")],
  ["untracked", msg("untracked: {count}")],
  ["conflicted", msg("conflicted: {count}")],
] as const;

function gitStatusTitle(status?: GitStatusSummary) {
  if (!status) return "";
  if (status.error)
    return t("git status unavailable: {error}", { error: status.error });
  return GIT_PARTS.flatMap(([key, text]) => {
    const value = status[key];
    return value
      ? [t(text, { branch: value, upstream: value, count: value })]
      : [];
  }).join(" · ");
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
const workspaceGroupMenu = lazyPanel("workspace-group-menu", () =>
  import("./WorkspaceGroupMenu").then((module) => module.WorkspaceGroupMenu),
);
const tabMenuPanel = lazyPanel("workspace-tab-menu", () =>
  import("./WorkspaceTreeMenus").then((module) => module.TabContextMenu),
);
const sessionMenuPanel = lazyPanel("workspace-session-menu", () =>
  import("./WorkspaceTreeMenus").then((module) => module.SessionContextMenu),
);
const WorkspaceGroupMenu = workspaceGroupMenu.Component;
const TabContextMenu = tabMenuPanel.Component;
const SessionContextMenu = sessionMenuPanel.Component;
const ContextMenu = workspaceContextMenu.Component;
const CreateWorkspaceDialog = createWorkspaceDialog.Component;

/**
 * The sidebar's workspace tree: every workspace and its terminals, each by its
 * own name with its agent's icon and status. A split tab has a heading over its
 * terminals; one with a single terminal shares that terminal's row. Selecting a session shows its tab with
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
  const nesting = useStoreSelector((state) => state.nesting === true);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [tabMenu, setTabMenu] = useState<TabMenuState | null>(null);
  const [sessionMenu, setSessionMenu] = useState<SessionMenuState | null>(null);
  const [groupMenu, setGroupMenu] = useState<GroupMenuState | null>(null);
  const [dragged, setDragged] = useState<TreeItemRef | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createGroup, setCreateGroup] = useState("");
  const createIn = (group: string) => {
    setCreateGroup(group);
    setCreateOpen(true);
  };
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
    setGroupMenu(null);
    setDragged(null);
    setDropTarget(null);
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
    for (const set of [setPinnedWorkspaceKeys, setCollapsedWorktreeGroupKeys])
      set((current) => {
        const next = pruneClosedWorkspacePreferenceKeys(current, s.workspaces);
        // It only drops keys.
        return next.length === current.length ? current : next;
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
    if (
      !pinned &&
      workspace.worktree?.is_linked_worktree &&
      !tree.parentOf.has(workspace.workspace_id)
    ) {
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

  const tree = useMemo(
    () => buildWorkspaceTree(s.workspaces, pinnedWorkspaceSet),
    [pinnedWorkspaceSet, s.workspaces],
  );
  const { childrenByParent } = tree;
  const collapseGroup = useCallback((path: string, collapsed: boolean) => {
    setCollapsedWorktreeGroupKeys((current) =>
      setWorkspacePreferenceKey(current, groupPreferenceKey(path), collapsed),
    );
  }, []);

  const edits = useRef<typeof import("../workspaceGroupEdits") | null>(null);
  const arrangementAt = (
    target: TreeItemRef | null,
    position: TreeDropPosition,
  ) =>
    (dragged &&
      edits.current?.dropInTree(
        tree,
        s.workspaces,
        dragged,
        target,
        position,
      )) ??
    null;
  const positionAt = (
    target: TreeItemRef | null,
    e: React.DragEvent<HTMLElement>,
  ) => dropPosition(target, e, nesting && !!dragged && !("group" in dragged));
  const clearWorkspaceDrag = useCallback(() => {
    setDragged(null);
    setDropTarget(null);
  }, []);
  const onDragStart = useStableCallback(
    (item: TreeItemRef, e: React.DragEvent<HTMLElement>) => {
      setDragged(item);
      void import("../workspaceGroupEdits").then((module) => {
        edits.current = module;
      });
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", treeItemKey(item));
    },
  );
  const onDragOver = useStableCallback(
    (target: TreeItemRef | null, e: React.DragEvent<HTMLElement>) => {
      const position = positionAt(target, e);
      if (!arrangementAt(target, position)) {
        setDropTarget(null);
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const key = target ? treeItemKey(target) : null;
      setDropTarget((current) =>
        current?.key === key && current.position === position
          ? current
          : { key, position },
      );
    },
  );
  const onDrop = useStableCallback(
    (target: TreeItemRef | null, e: React.DragEvent<HTMLElement>) => {
      e.preventDefault();
      store.arrangeWorkspaces(arrangementAt(target, positionAt(target, e)));
      clearWorkspaceDrag();
    },
  );
  // Rows are memoized: everything handed to them keeps its identity, and the
  // row an event came from arrives as an argument instead of a closure.
  const workspaceDrag = useMemo<WorkspaceDragHandlers>(
    () => ({ onDragStart, onDragOver, onDrop, onDragEnd: clearWorkspaceDrag }),
    [clearWorkspaceDrag, onDragOver, onDragStart, onDrop],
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
    (pane: Pane, x: number, y: number, tab?: Tab) =>
      setSessionMenu({ pane, tab, x, y }),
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
  const empty = s.workspaces.length === 0;
  const focusedRepoWorkspace = s.workspaces.find(
    (workspace) => workspace.focused && workspace.worktree,
  );

  const draggedKey = dragged ? treeItemKey(dragged) : null;
  const renderNodes = (nodes: WorkspaceTreeNode[], depth: number): ReactNode =>
    nodes.map((node) => {
      if (node.kind === "workspace") {
        const w = node.workspace;
        return (
          <WorkspaceRow
            key={w.workspace_id}
            w={w}
            depth={depth}
            childrenByParent={childrenByParent}
            tabsByWorkspace={tabsByWorkspace}
            panesByTab={panesByTab}
            activePaneId={activePaneId}
            pinnedWorkspaceKeys={pinnedWorkspaceSet}
            collapsedWorktreeGroupKeys={collapsedWorktreeGroupSet}
            handlers={handlers}
            // Reordering changes every user's list: instance admins only.
            workspaceDrag={host ? workspaceDrag : undefined}
            draggedKey={draggedKey}
            dropTarget={dropTarget}
            nesting={nesting}
          />
        );
      }
      const item = { group: node.path };
      const key = treeItemKey(item);
      return (
        <WorkspaceGroupRow
          key={key}
          node={node}
          inset={WORKSPACE_INSET}
          depth={depth}
          collapsed={collapsedWorktreeGroupSet.has(
            groupPreferenceKey(node.path),
          )}
          tabsByWorkspace={tabsByWorkspace}
          panesByTab={panesByTab}
          dropClass={`${dropClass(dropTarget, key)} ${draggedKey === key ? "is-dragging" : ""}`}
          dragProps={{
            draggable: host,
            onDragStart: (e) => onDragStart(item, e),
            onDragOver: (e) => onDragOver(item, e),
            onDrop: (e) => onDrop(item, e),
            onDragEnd: clearWorkspaceDrag,
          }}
          onCollapsedChange={collapseGroup}
          onOpenMenu={(path, x, y) => setGroupMenu({ path, x, y })}
          onCreate={createIn}
        >
          {renderNodes(node.nodes, depth + 1)}
        </WorkspaceGroupRow>
      );
    });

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
                onClick={() => createIn("")}
              />
            </div>
          ) : null}
        </div>
        <div
          className="workspace-tree-content"
          role={empty ? undefined : "tree"}
          aria-label={empty ? undefined : t("Workspaces, tabs and sessions")}
        >
          {/* Until the first snapshot, an empty list is not "no workspaces". */}
          {empty && (s.refreshed || s.error) ? (
            <p className="workspace-tree-empty muted">
              {s.status === "connected"
                ? t("No workspaces.")
                : t("Connect to the bridge to load workspaces.")}
            </p>
          ) : null}
          {renderNodes(tree.nodes, 0)}
          {/* Past the last row: the end of the top level. */}
          {host && dragged ? (
            <div
              className={`workspace-tree-end ${dropTarget && !dropTarget.key ? "drop-before" : ""}`}
              onDragOver={(e) => onDragOver(null, e)}
              onDrop={(e) => onDrop(null, e)}
            />
          ) : null}
        </div>
      </div>
      <Latched open={!!menu}>
        <ContextMenu
          state={menu}
          tree={tree}
          pinnedWorkspaceKeys={pinnedWorkspaceSet}
          onPinnedChange={updatePinnedWorkspace}
          onOpenEditor={onOpenEditor}
          onClose={() => setMenu(null)}
        />
      </Latched>
      <Latched open={!!groupMenu}>
        <WorkspaceGroupMenu
          state={groupMenu}
          onClose={() => setGroupMenu(null)}
          onCreate={createIn}
          tree={tree}
        />
      </Latched>
      <Latched open={!!tabMenu}>
        <TabContextMenu
          state={tabMenu}
          onClose={() => setTabMenu(null)}
          onSelect={selectTab}
        />
      </Latched>
      <Latched open={!!sessionMenu}>
        <SessionContextMenu
          state={sessionMenu}
          onClose={() => setSessionMenu(null)}
          onFocus={(pane) => {
            void store.focusPane(pane.pane_id);
            onSelectSession?.(pane);
          }}
          onOpenEditor={onOpenEditorForSession}
          onClosePane={(pane) => requestClosePane(pane.pane_id)}
        />
      </Latched>
      <Latched open={createOpen}>
        <CreateWorkspaceDialog
          open={createOpen}
          initialGroup={createGroup}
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

/** The row a drop would land by; a null key is the end of the tree. */
type DropTarget = { key: string | null; position: TreeDropPosition };

function dropClass(target: DropTarget | null, key: string): string {
  return target?.key === key ? `drop-${target.position}` : "";
}

/**
 * A folder's upper edge drops before it, the rest of its row into it. A
 * workspace's edges drop beside it and, with `nesting`, its middle into it.
 */
function dropPosition(
  target: TreeItemRef | null,
  e: React.DragEvent<HTMLElement>,
  nesting: boolean,
): TreeDropPosition {
  if (!target) return "before";
  const rect = e.currentTarget.getBoundingClientRect();
  const at = (e.clientY - rect.top) / rect.height;
  if ("group" in target) return at < 0.3 ? "before" : "into";
  if (nesting && at >= 0.3 && at <= 0.7) return "into";
  return at < 0.5 ? "before" : "after";
}

/** Drag handlers shared by every row; each is told which row it is for. */
type WorkspaceDragHandlers = {
  onDragStart: (item: TreeItemRef, e: React.DragEvent<HTMLElement>) => void;
  onDragOver: (item: TreeItemRef, e: React.DragEvent<HTMLElement>) => void;
  onDrop: (item: TreeItemRef, e: React.DragEvent<HTMLElement>) => void;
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
  onSessionContextMenu: (pane: Pane, x: number, y: number, tab?: Tab) => void;
};

/** The session row the browser has selected, as the tree marks it. */
function sessionIsSelected(pane: Pane, activePaneId: string | null) {
  return pane.pane_id === activePaneId || (!activePaneId && pane.focused);
}

/**
 * A workspace and, beneath it, its tab headings, its sessions, and the
 * workspaces nested in it with its worktrees. Folded, it shows its tab count
 * and its agents' icons instead; with `nesting` they include what is nested,
 * and it carries the selection for the workspace it hides.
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
  draggedKey,
  dropTarget,
  nesting,
  parent,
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
  draggedKey: string | null;
  dropTarget: DropTarget | null;
  /** The server nests workspaces, so rows under a parent can be dragged. */
  nesting: boolean;
  /** The workspace it shows under. */
  parent?: Workspace;
}) {
  const item = { workspaceId: w.workspace_id };
  const children = childrenByParent.get(w.workspace_id) ?? [];
  const tabs = tabsByWorkspace.get(w.workspace_id) ?? EMPTY_TABS;
  const entries = useMemo(
    () => workspaceTreeEntries(tabs, panesByTab),
    [panesByTab, tabs],
  );
  const hasNestedItems = children.length > 0 || entries.length > 0;
  const collapsed =
    hasNestedItems && isWorktreeGroupCollapsed(collapsedWorktreeGroupKeys, w);
  const selectedSessionShown =
    !collapsed &&
    entries.some(
      (entry) =>
        entry.kind === "session" && sessionIsSelected(entry.pane, activePaneId),
    );
  const nested = useMemo(
    () => nestedIn(childrenByParent, w.workspace_id),
    [childrenByParent, w.workspace_id],
  );
  const hiddenDescendantActive = nested.some((each) => each.focused);
  const marked = w.focused || (nesting && collapsed && hiddenDescendantActive);
  // Folded, the row stands in for its sessions: their agents ride on it.
  const foldedTabs = useMemo(
    () =>
      collapsed && nesting
        ? [
            ...tabs,
            ...nested.flatMap(
              (each) => tabsByWorkspace.get(each.workspace_id) ?? EMPTY_TABS,
            ),
          ]
        : tabs,
    [collapsed, nested, nesting, tabs, tabsByWorkspace],
  );
  const tabCount = foldedTabs.length;
  const foldedAgents = useMemo(
    () =>
      collapsed
        ? foldedTabs.flatMap((tab) => panesByTab.get(tab.tab_id) ?? EMPTY_PANES)
        : EMPTY_PANES,
    [collapsed, foldedTabs, panesByTab],
  );
  const tabCountVisible = collapsed && tabCount > 1;
  const tabsText = t("{count} tabs", { count: tabCount });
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
        className={`tree-row workspace-row clickable-row ${marked ? "is-focused" : ""} ${
          w.focused && selectedSessionShown ? "has-active-child" : ""
        } ${parent ? "is-child" : ""} ${
          tabCountVisible ? "has-tab-count" : ""
        } ${draggedKey === w.workspace_id ? "is-dragging" : ""} ${dropClass(dropTarget, w.workspace_id)}`}
        style={{
          paddingLeft: treeInset(WORKSPACE_INSET + depth * TREE_DEPTH_INDENT),
        }}
        role="treeitem"
        draggable={!!workspaceDrag}
        onDragStart={
          workspaceDrag ? (e) => workspaceDrag.onDragStart(item, e) : undefined
        }
        onDragOver={
          workspaceDrag ? (e) => workspaceDrag.onDragOver(item, e) : undefined
        }
        onDrop={
          workspaceDrag ? (e) => workspaceDrag.onDrop(item, e) : undefined
        }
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
        onKeyDown={(event) =>
          handleTreeRowKey(event, {
            collapsed: hasNestedItems ? collapsed : undefined,
            onCollapsedChange: (next) => handlers.onCollapsedChange(w, next),
            onActivate: selectWorkspace,
            onOpenMenu: openMenu,
          })
        }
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
            title={tabsText}
            aria-label={tabsText}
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
            tail={workspaceGitTail(
              w,
              w.worktree.is_linked_worktree &&
                parent?.worktree?.repo_key === w.worktree.repo_key,
            )}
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
                tab={entry.underHeading ? undefined : entry.tab}
                tabTitle={entry.tabTitle}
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
              parent={w}
              childrenByParent={childrenByParent}
              tabsByWorkspace={tabsByWorkspace}
              panesByTab={panesByTab}
              activePaneId={activePaneId}
              pinnedWorkspaceKeys={pinnedWorkspaceKeys}
              collapsedWorktreeGroupKeys={collapsedWorktreeGroupKeys}
              handlers={handlers}
              workspaceDrag={nesting ? workspaceDrag : undefined}
              draggedKey={draggedKey}
              dropTarget={dropTarget}
              nesting={nesting}
            />
          ))}
        </>
      ) : null}
    </>
  );
});
