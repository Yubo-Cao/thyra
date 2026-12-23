import { workspaceCan } from "../capabilities";
import { openAgentBrowser, useAgentBrowserAvailable } from "../agentBrowser";
import {
  shortcutMatches,
  shortcutLabel,
  useShortcutPreferences,
} from "../shortcutPreferences";
import { SHORTCUT_NUMBERS, type ShortcutNumber } from "../shortcutBindings";
import { endpointCreationReason } from "../store";
import { agentStatusText, selectPanesWithoutActivity } from "../agentOrder";
import { msg, t } from "../i18n";
import { normalizeSearchText } from "../searchText";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Code,
  FileText,
  FolderPlus,
  FolderOpen,
  GitCommitHorizontal,
  GitBranch,
  Globe,
  Maximize2,
  MessageSquareText,
  PanelLeftClose,
  PanelLeftOpen,
  PanelTop,
  SplitSquareHorizontal,
  SplitSquareVertical,
  SquareTerminal,
  X,
} from "lucide-react";
import { setAgentPaneView, useAgentPaneView } from "../agentSessions";
import { store, useStoreSelector } from "../store";
import {
  clearTerminalComposerDrafts,
  terminalComposerCloseWarning,
  terminalComposerDraftPaneIds,
} from "../terminalComposer";
import type { Pane, Tab, Workspace } from "../types";
import { tabName, terminalTitle } from "../tabIdentity";
import { luckyWorktreeBranchName } from "../luckyName";
import { CreateWorkspaceDialog } from "./CreateWorkspaceDialog";
import { ConfirmDialog, TextInputDialog } from "./ModalDialogs";
import { WorktreeOpenDialog } from "./WorktreeOpenDialog";
import { AgentIcon } from "./AgentIcon";
import { CommandList, type CommandListItem } from "./ui/command";
import { Popover } from "./ui/Popover";
import { canCreateWorktree, worktreeCreationSource } from "../worktree";
import { LazyWorktreeLifecycleDialog as WorktreeLifecycleDialog } from "./LazyWorktreeLifecycleDialog";
import { CommandMenuTrigger, isCommandMenuShortcut } from "./CommandMenu";
import { useShallow } from "zustand/react/shallow";

type TextAction =
  | { type: "rename-workspace"; workspace: Workspace }
  | { type: "rename-tab"; tab: Tab }
  | { type: "create-worktree"; workspace: Workspace; branch: string };

type ActionDefinition = {
  key: string;
  icon: React.ReactNode;
  /** English source text marked with msg(); rendered through actionTitle(). */
  title: string;
  titleValues?: Record<string, string | number>;
  detail?: string;
  shortcut?: string;
  keywords?: string[];
  danger?: boolean;
  disabledReason?: string | null;
  run: () => void;
};

type ActionGroupDefinition = {
  heading: string;
  actions: ActionDefinition[];
};

/**
 * The capability each writing action needs (the first matching key wins):
 * `host` host-wide, `manage` and `edit` on the focused workspace. Actions
 * the caller lacks are hidden; the bridge would refuse them anyway.
 */
const ACTION_CAPABILITIES: [RegExp, "host" | "manage" | "edit"][] = [
  [
    /^(launch-agent|create-workspace|current-(new|open|remove)-worktree|current-worktree-|(new|open)-worktree-)/,
    "host",
  ],
  [/^(rename|close)-workspace/, "manage"],
  [
    /^(current-create-tab|create-tab$|current-toggle-pane-zoom|rename-|close-|split-|toggle-pane-zoom)/,
    "edit",
  ],
];

function workspaceName(workspace?: Workspace) {
  return workspace?.label || workspace?.workspace_id || "";
}

function agentName(pane: Pane) {
  return [pane.agent || "Agent", terminalTitle(pane)]
    .filter(Boolean)
    .join(" · ");
}

export { normalizeSearchText };

export function commandFilter(
  value: string,
  search: string,
  keywords?: string[],
) {
  const query = normalizeSearchText(search);
  if (!query) return 1;

  const haystack = normalizeSearchText(value);
  const keywordText = normalizeSearchText((keywords ?? []).join(" "));
  const combined = [haystack, keywordText].filter(Boolean).join(" ");

  if (haystack === query) return 1;
  if (haystack.includes(query)) return 0.95;
  if (keywordText.includes(query)) return 0.9;

  const tokens = query.split(" ").filter(Boolean);
  if (tokens.length === 0) return 1;
  if (tokens.every((token) => combined.includes(token))) return 0.75;
  if (tokens.some((token) => combined.includes(token))) return 0.35;

  return 0;
}

/** The action title in the interface language. */
function actionTitle(action: ActionDefinition) {
  return t(action.title, action.titleValues);
}

/** The English action title, so English queries keep matching. */
function actionSourceTitle(action: ActionDefinition) {
  const values = action.titleValues;
  if (!values) return action.title;
  return action.title.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in values ? String(values[name]) : match,
  );
}

function actionSearchValue(action: ActionDefinition) {
  const title = actionTitle(action);
  const sourceTitle = actionSourceTitle(action);
  return [
    title,
    sourceTitle === title ? "" : sourceTitle,
    action.detail,
    action.shortcut,
  ]
    .filter(Boolean)
    .join(" ");
}

function actionDisplaySignature(action: ActionDefinition) {
  return normalizeSearchText(
    [
      actionTitle(action),
      action.detail,
      action.shortcut,
      action.danger ? "danger" : "",
    ]
      .filter(Boolean)
      .join(" "),
  );
}

function rankAction(action: ActionDefinition, search: string) {
  return commandFilter(actionSearchValue(action), search, action.keywords);
}

function pathLeaf(path: string) {
  return path.split("/").filter(Boolean).pop() ?? path;
}

export function commandPathQuery(value: string) {
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) return "";
  const normalized = trimmed
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
  if (!normalized) return "";
  if (
    normalized.includes("/") ||
    normalized.startsWith(".") ||
    /\.[^/]+$/.test(normalized)
  ) {
    return normalized;
  }
  return "";
}

type CommandNumberShortcutModifiers = Pick<
  KeyboardEvent,
  "altKey" | "code" | "ctrlKey" | "key" | "metaKey" | "shiftKey"
>;

type CommandNumberShortcutEvent = CommandNumberShortcutModifiers &
  Pick<KeyboardEvent, "preventDefault" | "repeat" | "stopPropagation">;

export function commandNumberShortcutIndex(
  event: CommandNumberShortcutModifiers,
) {
  const number = SHORTCUT_NUMBERS.find((n) =>
    shortcutMatches(event, `command.${n}`),
  );
  return number === undefined ? null : number - 1;
}

export function commandNumberedActions<T>(
  groups: readonly { actions: readonly T[] }[],
) {
  return groups.flatMap((group) => group.actions).slice(0, 9);
}

export function commandNumberShortcutTarget<T>(
  event: CommandNumberShortcutModifiers,
  actions: readonly T[],
) {
  const index = commandNumberShortcutIndex(event);
  return index === null ? null : (actions[index] ?? null);
}

export function runCommandNumberShortcut<T>(
  event: CommandNumberShortcutEvent,
  actions: readonly T[],
  runAction: (action: T) => void,
) {
  if (event.repeat) return false;
  const action = commandNumberShortcutTarget(event, actions);
  if (action === null) return false;
  event.preventDefault();
  event.stopPropagation();
  runAction(action);
  return true;
}

type CommandListModel = {
  displayedActionGroups: ActionGroupDefinition[];
  numberedActions: ActionDefinition[];
  numberShortcutIndexByKey: Map<string, number>;
};

const EMPTY_COMMAND_LIST: CommandListModel = {
  displayedActionGroups: [],
  numberedActions: [],
  numberShortcutIndexByKey: new Map(),
};

export type CommandComboboxProps = {
  onOpenEditor?: (workspaceId?: string) => void;
  onOpenFile?: (workspaceId: string, entry: { path: string }) => void;
  onOpenProjectLauncher?: () => void;
  sidebarHidden?: boolean;
  onToggleSidebar?: () => void;
  /** Open on mount: the lazy shell mounts this on the first open request. */
  defaultOpen?: boolean;
};

export function CommandCombobox({
  onOpenEditor,
  onOpenFile,
  onOpenProjectLauncher,
  sidebarHidden = false,
  onToggleSidebar,
  defaultOpen = false,
}: CommandComboboxProps) {
  useShortcutPreferences();
  const s = useStoreSelector(
    useShallow((state) => ({
      activeConnectionId: state.activeConnectionId,
      connectionGeneration: state.connectionGeneration,
      layout: state.layout,
      panes: selectPanesWithoutActivity(state),
      selectedPaneId: state.selectedPaneId,
      tabs: state.tabs,
      workspaces: state.workspaces,
      endpointAvailability: state.endpointAvailability,
    })),
  );
  const [open, setOpen] = useState(defaultOpen);
  const [search, setSearch] = useState("");
  const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false);
  const [openWorktreeWorkspaceId, setOpenWorktreeWorkspaceId] = useState<
    string | null
  >(null);
  const [lifecycleWorkspaceId, setLifecycleWorkspaceId] = useState<
    string | null
  >(null);
  const [textAction, setTextAction] = useState<TextAction | null>(null);
  const [pendingCloseWorkspace, setPendingCloseWorkspace] =
    useState<Workspace | null>(null);
  const [pendingCloseTab, setPendingCloseTab] = useState<Tab | null>(null);
  const [pendingClosePane, setPendingClosePane] = useState<Pane | null>(null);
  const [pendingRemoveWorktree, setPendingRemoveWorktree] =
    useState<Workspace | null>(null);

  const composerDraftWarningFor = (paneIds: string[]) =>
    terminalComposerCloseWarning(
      terminalComposerDraftPaneIds(
        s.activeConnectionId,
        s.connectionGeneration,
        paneIds,
      ).length,
    );
  const clearComposerDraftsFor = (paneIds: string[]) =>
    clearTerminalComposerDrafts(
      s.activeConnectionId,
      s.connectionGeneration,
      paneIds,
    );

  const focusedWorkspace = s.workspaces.find((w) => w.focused);
  const activeTab =
    s.tabs.find((tab) => tab.tab_id === focusedWorkspace?.active_tab_id) ??
    s.tabs.find((tab) => tab.focused);
  const activePane =
    s.panes.find((p) => p.pane_id === s.selectedPaneId) ??
    s.panes.find((p) => p.pane_id === s.layout?.focused_pane_id) ??
    s.panes.find((p) => p.tab_id === activeTab?.tab_id && p.focused) ??
    s.panes.find((p) => p.tab_id === activeTab?.tab_id);
  const browserAvailable = useAgentBrowserAvailable(s.activeConnectionId);
  const activePaneView = useAgentPaneView(
    s.activeConnectionId,
    activePane?.pane_id,
  );
  const agents = useMemo(
    () =>
      s.panes
        .filter((p) => p.agent && p.agent_status !== "unknown")
        .sort((a, b) => agentName(a).localeCompare(agentName(b))),
    [s.panes],
  );
  const focusedWorkspaceTabs = useMemo(
    () =>
      s.tabs
        .filter((tab) => tab.workspace_id === focusedWorkspace?.workspace_id)
        .sort((a, b) => a.number - b.number),
    [focusedWorkspace?.workspace_id, s.tabs],
  );
  const activeAgent =
    activePane && activePane.agent && activePane.agent_status !== "unknown"
      ? activePane
      : null;
  const mainWorktreeWorkspaces = useMemo(
    () =>
      s.workspaces
        .filter(canCreateWorktree)
        .sort((a, b) => a.number - b.number),
    [s.workspaces],
  );
  const focusedWorktreeSource = useMemo(
    () =>
      focusedWorkspace
        ? worktreeCreationSource(s.workspaces, focusedWorkspace)
        : undefined,
    [focusedWorkspace, s.workspaces],
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isCommandMenuShortcut(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen((value) => {
        const next = !value;
        if (!next) setSearch("");
        return next;
      });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const run = (fn: () => void) => {
    setOpen(false);
    setSearch("");
    fn();
  };

  const submitTextAction = (value: string) => {
    const action = textAction;
    const trimmed = value.trim();
    if (!action) return;
    if (!trimmed) {
      setTextAction(null);
      return;
    }
    if (action.type === "rename-workspace") {
      store.renameWorkspace(action.workspace.workspace_id, trimmed);
    } else if (action.type === "rename-tab") {
      store.renameTab(action.tab.tab_id, trimmed);
    } else if (action.type === "create-worktree") {
      store.createWorktree(action.workspace.workspace_id, trimmed);
    }
    setTextAction(null);
  };

  const textDialogProps =
    textAction?.type === "rename-workspace"
      ? {
          title: t("Rename Workspace"),
          label: t("Name"),
          initialValue: workspaceName(textAction.workspace),
          submitLabel: t("Rename"),
        }
      : textAction?.type === "rename-tab"
        ? {
            title: t("Rename Tab"),
            label: t("Name"),
            initialValue: tabName(textAction.tab),
            submitLabel: t("Rename"),
          }
        : textAction?.type === "create-worktree"
          ? {
              title: t("New Worktree"),
              label: t("Branch"),
              initialValue: textAction.branch,
              placeholder: "my-branch",
              submitLabel: t("Create"),
            }
          : null;

  // Every action, ranked and filtered for the search. Built only while the
  // menu is open: the store re-renders this component far more often.
  const buildCommandList = (): CommandListModel => {
    const allWorkspaces = [...s.workspaces].sort((a, b) => a.number - b.number);
    const otherWorkspaces = focusedWorkspace
      ? allWorkspaces.filter(
          (workspace) =>
            workspace.workspace_id !== focusedWorkspace.workspace_id,
        )
      : allWorkspaces;

    const currentActions: ActionDefinition[] = [];
    if (focusedWorkspace && focusedWorktreeSource) {
      currentActions.push({
        key: "current-new-worktree",
        icon: <GitBranch size={15} />,
        title: msg("New worktree"),
        detail:
          focusedWorktreeSource.worktree?.checkout_path ??
          workspaceName(focusedWorktreeSource),
        keywords: [
          "create worktree",
          "add worktree",
          "branch",
          "new branch",
          workspaceName(focusedWorkspace),
          workspaceName(focusedWorktreeSource),
        ],
        run: () =>
          setTextAction({
            type: "create-worktree",
            workspace: focusedWorktreeSource,
            branch: luckyWorktreeBranchName(),
          }),
      });
    }
    if (focusedWorkspace) {
      currentActions.push({
        key: "current-editor",
        icon: <Code size={15} />,
        title: msg("Open Workspace Inspector"),
        detail:
          focusedWorkspace.worktree?.checkout_path ??
          focusedWorkspace.cwd ??
          workspaceName(focusedWorkspace),
        keywords: [
          "files",
          "file browser",
          "file tree",
          "explorer",
          "browse repository",
          "editor",
          "vs code",
          "diff",
          "changes",
          "source control",
        ],
        run: () => onOpenEditor?.(focusedWorkspace.workspace_id),
      });
    }
    if (focusedWorkspace?.worktree) {
      currentActions.push({
        key: "current-worktree-lifecycle",
        icon: <GitCommitHorizontal size={15} />,
        title: msg("Open worktree lifecycle"),
        detail: focusedWorkspace.worktree.repo_name,
        keywords: [
          "worktree center",
          "manage worktrees",
          "repository lifecycle",
          "git worktree status",
        ],
        run: () => setLifecycleWorkspaceId(focusedWorkspace.workspace_id),
      });
      currentActions.push({
        key: "current-open-worktree",
        icon: <FolderOpen size={15} />,
        title: msg("Open worktree"),
        detail: workspaceName(focusedWorkspace),
        keywords: ["existing worktree", "open existing", "checkout", "branch"],
        run: () => setOpenWorktreeWorkspaceId(focusedWorkspace.workspace_id),
      });
      if (focusedWorkspace.worktree.is_linked_worktree) {
        currentActions.push({
          key: "current-remove-worktree",
          icon: <X size={15} />,
          title: msg("Remove worktree"),
          detail: focusedWorkspace.worktree.checkout_path,
          keywords: [
            "delete worktree",
            "close worktree",
            "teardown worktree",
            "remove branch",
            workspaceName(focusedWorkspace),
            focusedWorkspace.worktree.repo_name,
          ],
          danger: true,
          run: () => setPendingRemoveWorktree(focusedWorkspace),
        });
      }
    }
    if (activeTab && focusedWorkspace) {
      currentActions.push({
        key: "current-create-tab",
        icon: <PanelTop size={15} />,
        title: msg("Create tab"),
        detail: workspaceName(focusedWorkspace),
        keywords: ["new tab", "add tab", "open tab"],
        disabledReason: endpointCreationReason(
          store.get(),
          "tab.create",
          focusedWorkspace.workspace_id,
        ),
        run: () => store.createTab(focusedWorkspace.workspace_id),
      });
    }
    if (activePane?.agent && browserAvailable) {
      currentActions.push({
        key: "current-agent-browser",
        icon: <Globe size={15} />,
        title: msg("Open agent browser"),
        detail: terminalTitle(activePane),
        keywords: ["browser", "chromium", "vnc", "review", "tab"],
        run: () =>
          openAgentBrowser({
            connectionId: s.activeConnectionId,
            workspaceId: activePane.workspace_id,
            paneId: activePane.pane_id,
          }),
      });
    }
    if (browserAvailable) {
      currentActions.push({
        key: "agent-browser-all",
        icon: <Globe size={15} />,
        title: msg("Open browser"),
        keywords: ["browser", "chromium", "vnc", "all tabs"],
        run: () => openAgentBrowser({ connectionId: s.activeConnectionId }),
      });
    }
    // The pane's agent view switch, also where the phone has no pane toolbar.
    if (activePane && activePaneView) {
      const next = activePaneView === "agent" ? "terminal" : "agent";
      currentActions.push({
        key: "current-pane-view",
        icon:
          next === "terminal" ? (
            <SquareTerminal size={15} />
          ) : (
            <MessageSquareText size={15} />
          ),
        title:
          next === "terminal"
            ? msg("Show the terminal")
            : msg("Show the agent view"),
        detail: terminalTitle(activePane),
        keywords: ["agent view", "terminal", "switch view", "pane view"],
        run: () =>
          setAgentPaneView(s.activeConnectionId, activePane.pane_id, next),
      });
    }
    if (activePane) {
      currentActions.push({
        key: "current-toggle-pane-zoom",
        icon: <Maximize2 size={15} />,
        title: msg("Toggle split zoom"),
        detail: terminalTitle(activePane),
        keywords: [
          "maximize split",
          "zoom split",
          "maximize pane",
          "unmaximize pane",
          "zoom pane",
        ],
        run: () => store.zoomPane(activePane.pane_id),
      });
    }
    if (onToggleSidebar) {
      currentActions.push({
        key: "toggle-sidebar",
        icon: sidebarHidden ? (
          <PanelLeftOpen size={15} />
        ) : (
          <PanelLeftClose size={15} />
        ),
        title: sidebarHidden ? msg("Show sidebar") : msg("Hide sidebar"),
        keywords: [
          "sidebar",
          "toggle sidebar",
          "collapse sidebar",
          "expand sidebar",
          "workspaces panel",
        ],
        run: onToggleSidebar,
      });
    }

    const directPathQuery = commandPathQuery(search);
    const fileActions: ActionDefinition[] =
      focusedWorkspace && onOpenFile && directPathQuery
        ? [
            {
              key: `quick-open-path-${focusedWorkspace.workspace_id}-${directPathQuery}`,
              icon: <FileText size={15} />,
              title: msg("Open path: {name}"),
              titleValues: { name: pathLeaf(directPathQuery) },
              detail: directPathQuery,
              keywords: [
                "quick open",
                "open file",
                "open path",
                "vs code",
                directPathQuery,
                pathLeaf(directPathQuery),
              ],
              run: () =>
                onOpenFile(focusedWorkspace.workspace_id, {
                  path: directPathQuery,
                }),
            },
          ]
        : [];

    const workspaceActions: ActionDefinition[] = [
      ...(onOpenProjectLauncher
        ? [
            {
              key: "launch-agent",
              icon: <FolderOpen size={15} />,
              title: msg("Launch agent in folder"),
              keywords: [
                "launcher",
                "project",
                "claude",
                "codex",
                "start agent",
              ],
              run: onOpenProjectLauncher,
            },
          ]
        : []),
      {
        key: "create-workspace",
        icon: <FolderPlus size={15} />,
        title: msg("Create workspace"),
        detail: t("Open a new Herdr workspace"),
        keywords: ["new workspace", "add workspace", "open workspace"],
        run: () => setCreateWorkspaceOpen(true),
      },
      ...(focusedWorkspace
        ? [
            {
              key: "rename-workspace",
              icon: <PanelTop size={15} />,
              title: msg("Rename workspace"),
              detail: workspaceName(focusedWorkspace),
              keywords: ["edit workspace", "workspace name"],
              run: () =>
                setTextAction({
                  type: "rename-workspace",
                  workspace: focusedWorkspace,
                }),
            },
            {
              key: "close-workspace",
              icon: <X size={15} />,
              title: msg("Close workspace"),
              detail: workspaceName(focusedWorkspace),
              keywords: [
                "delete workspace",
                "remove workspace",
                "close current workspace",
              ],
              danger: true,
              run: () => setPendingCloseWorkspace(focusedWorkspace),
            },
          ]
        : []),
      ...otherWorkspaces.map((workspace) => ({
        key: `focus-workspace-${workspace.workspace_id}`,
        icon: <PanelTop size={15} />,
        title: msg("Focus workspace: {name}"),
        titleValues: { name: workspaceName(workspace) },
        detail: workspace.group ?? workspace.workspace_id,
        keywords: [
          "switch workspace",
          "open workspace",
          workspaceName(workspace),
          workspace.group ?? "",
        ],
        run: () => store.focusWorkspace(workspace.workspace_id),
      })),
    ];

    const worktreeActions: ActionDefinition[] = [];
    for (const workspace of mainWorktreeWorkspaces.filter(
      (workspace) =>
        workspace.workspace_id !== focusedWorktreeSource?.workspace_id,
    )) {
      worktreeActions.push({
        key: `new-worktree-${workspace.workspace_id}`,
        icon: <GitBranch size={15} />,
        title:
          workspace.workspace_id === focusedWorkspace?.workspace_id
            ? msg("New worktree")
            : msg("New worktree: {name}"),
        titleValues: { name: workspaceName(workspace) },
        detail: workspace.worktree?.checkout_path,
        keywords: [
          "create worktree",
          "add worktree",
          "new branch",
          "branch",
          workspaceName(workspace),
          workspace.worktree?.repo_name ?? "",
        ],
        run: () =>
          setTextAction({
            type: "create-worktree",
            workspace,
            branch: luckyWorktreeBranchName(),
          }),
      });
    }
    for (const workspace of allWorkspaces.filter(
      (workspace) =>
        workspace.worktree &&
        workspace.workspace_id !== focusedWorkspace?.workspace_id,
    )) {
      worktreeActions.push({
        key: `open-worktree-${workspace.workspace_id}`,
        icon: <FolderOpen size={15} />,
        title:
          workspace.workspace_id === focusedWorkspace?.workspace_id
            ? msg("Open worktree")
            : msg("Open worktree: {name}"),
        titleValues: { name: workspaceName(workspace) },
        detail: workspace.worktree?.checkout_path,
        keywords: [
          "existing worktree",
          "open existing",
          "checkout",
          "branch",
          workspaceName(workspace),
          workspace.worktree?.repo_name ?? "",
        ],
        run: () => setOpenWorktreeWorkspaceId(workspace.workspace_id),
      });
    }
    const tabActions: ActionDefinition[] = [];
    if (focusedWorkspace) {
      tabActions.push({
        key: "create-tab",
        icon: <PanelTop size={15} />,
        title: msg("Create tab"),
        detail: workspaceName(focusedWorkspace),
        keywords: ["new tab", "add tab", "open tab"],
        disabledReason: endpointCreationReason(
          store.get(),
          "tab.create",
          focusedWorkspace.workspace_id,
        ),
        run: () => store.createTab(focusedWorkspace.workspace_id),
      });
      for (const workspace of otherWorkspaces) {
        tabActions.push({
          key: `create-tab-${workspace.workspace_id}`,
          icon: <PanelTop size={15} />,
          title: msg("Create tab: {name}"),
          titleValues: { name: workspaceName(workspace) },
          detail: workspace.workspace_id,
          keywords: [
            "new tab",
            "add tab",
            "open tab",
            workspaceName(workspace),
          ],
          disabledReason: endpointCreationReason(
            store.get(),
            "tab.create",
            workspace.workspace_id,
          ),
          run: () => store.createTab(workspace.workspace_id),
        });
      }
    }
    if (activeTab) {
      tabActions.push(
        {
          key: "rename-tab",
          icon: <PanelTop size={15} />,
          title: msg("Rename tab"),
          detail: tabName(activeTab),
          keywords: ["edit tab", "tab name"],
          run: () => setTextAction({ type: "rename-tab", tab: activeTab }),
        },
        {
          key: "close-active-tab",
          icon: <X size={15} />,
          title: msg("Close active tab"),
          detail: tabName(activeTab),
          keywords: ["delete tab", "remove tab"],
          danger: true,
          run: () => setPendingCloseTab(activeTab),
        },
      );
    }
    for (const tab of focusedWorkspaceTabs) {
      tabActions.push({
        key: `focus-tab-${tab.tab_id}`,
        icon: <PanelTop size={15} />,
        title: msg("Focus tab: {name}"),
        titleValues: { name: tabName(tab) },
        detail: tab.tab_id,
        keywords: ["switch tab", "open tab", "go tab", tabName(tab)],
        run: () => store.focusTab(tab.tab_id),
      });
    }
    for (const tab of focusedWorkspaceTabs.filter(
      (tab) => tab.tab_id !== activeTab?.tab_id,
    )) {
      tabActions.push({
        key: `close-tab-${tab.tab_id}`,
        icon: <X size={15} />,
        title: msg("Close tab: {name}"),
        titleValues: { name: tabName(tab) },
        detail: tab.tab_id,
        keywords: ["delete tab", "remove tab", tabName(tab)],
        danger: true,
        run: () => setPendingCloseTab(tab),
      });
    }

    const paneActions: ActionDefinition[] = activePane
      ? [
          {
            key: "focus-pane-left",
            icon: <ArrowLeft size={15} />,
            title: msg("Focus split left"),
            detail: terminalTitle(activePane),
            keywords: [
              "switch split left",
              "select terminal left",
              "switch pane left",
            ],
            run: () => store.focusPaneDirection(activePane.pane_id, "left"),
          },
          {
            key: "focus-pane-right",
            icon: <ArrowRight size={15} />,
            title: msg("Focus split right"),
            detail: terminalTitle(activePane),
            keywords: [
              "switch split right",
              "select terminal right",
              "switch pane right",
            ],
            run: () => store.focusPaneDirection(activePane.pane_id, "right"),
          },
          {
            key: "focus-pane-up",
            icon: <ArrowUp size={15} />,
            title: msg("Focus split up"),
            detail: terminalTitle(activePane),
            keywords: [
              "switch split up",
              "select terminal up",
              "switch pane up",
            ],
            run: () => store.focusPaneDirection(activePane.pane_id, "up"),
          },
          {
            key: "focus-pane-down",
            icon: <ArrowDown size={15} />,
            title: msg("Focus split down"),
            detail: terminalTitle(activePane),
            keywords: [
              "switch split down",
              "select terminal down",
              "switch pane down",
            ],
            run: () => store.focusPaneDirection(activePane.pane_id, "down"),
          },
          {
            key: "split-pane-right",
            icon: <SplitSquareHorizontal size={15} />,
            title: msg("Split right"),
            detail: terminalTitle(activePane),
            keywords: [
              "new terminal right",
              "new pane right",
              "vertical split",
            ],
            run: () => store.splitPane(activePane.pane_id, "right"),
          },
          {
            key: "split-pane-down",
            icon: <SplitSquareVertical size={15} />,
            title: msg("Split down"),
            detail: terminalTitle(activePane),
            keywords: [
              "new terminal down",
              "new pane down",
              "horizontal split",
            ],
            run: () => store.splitPane(activePane.pane_id, "down"),
          },
          {
            key: "toggle-pane-zoom",
            icon: <Maximize2 size={15} />,
            title: msg("Toggle split zoom"),
            detail: terminalTitle(activePane),
            keywords: [
              "maximize split",
              "zoom split",
              "maximize pane",
              "unmaximize pane",
              "zoom pane",
            ],
            run: () => store.zoomPane(activePane.pane_id),
          },
          {
            key: "close-pane",
            icon: <X size={15} />,
            title: msg("Close terminal"),
            detail: terminalTitle(activePane),
            keywords: ["close split", "close pane", "remove pane"],
            danger: true,
            run: () => setPendingClosePane(activePane),
          },
        ]
      : [];

    const agentActions: ActionDefinition[] = [];
    if (activeAgent) {
      agentActions.push({
        key: "close-active-agent-pane",
        icon: <X size={15} />,
        title: msg("Close active agent"),
        detail: agentName(activeAgent),
        keywords: [
          "close agent",
          "remove agent",
          "close terminal",
          "close pane",
        ],
        danger: true,
        run: () => setPendingClosePane(activeAgent),
      });
    }
    for (const pane of agents) {
      agentActions.push({
        key: `focus-agent-${pane.pane_id}`,
        icon: <AgentIcon agent={pane.agent} compact />,
        title: msg("Focus agent: {name}"),
        titleValues: { name: agentName(pane) },
        detail: agentStatusText(pane.agent_status),
        keywords: [
          "switch agent",
          "open agent",
          "select agent",
          pane.agent ?? "",
        ],
        run: () => store.focusPane(pane.pane_id),
      });
    }

    // Viewers (and share-link guests) keep navigation and reading only.
    const can = {
      host: store.get().host !== false,
      manage: workspaceCan(focusedWorkspace, "manage"),
      edit: workspaceCan(focusedWorkspace, "edit"),
    };
    const actionGroups: ActionGroupDefinition[] = [
      { heading: t("Current"), actions: currentActions },
      { heading: t("Files"), actions: fileActions },
      { heading: t("Workspaces"), actions: workspaceActions },
      { heading: t("Worktrees"), actions: worktreeActions },
      { heading: t("Tabs"), actions: tabActions },
      { heading: t("Splits"), actions: paneActions },
      { heading: t("Agents"), actions: agentActions },
    ]
      .map((group) => ({
        ...group,
        actions: group.actions.filter((action) => {
          const needs = ACTION_CAPABILITIES.find(([pattern]) =>
            pattern.test(action.key),
          )?.[1];
          return !needs || can[needs];
        }),
      }))
      .filter((group) => group.actions.length > 0);

    const normalizedSearch = normalizeSearchText(search);
    const rankedActions = normalizedSearch
      ? (() => {
          const seen = new Set<string>();
          return actionGroups
            .flatMap((group) =>
              group.actions.map((action) => ({
                action,
                group: group.heading,
                score: rankAction(action, search),
              })),
            )
            .filter((entry) => entry.score > 0)
            .sort(
              (a, b) =>
                b.score - a.score ||
                a.group.localeCompare(b.group) ||
                actionTitle(a.action).localeCompare(actionTitle(b.action)),
            )
            .filter((entry) => {
              const signature = actionDisplaySignature(entry.action);
              if (seen.has(signature)) return false;
              seen.add(signature);
              return true;
            })
            .slice(0, 3);
        })()
      : [];
    const topActionKeys = new Set(
      rankedActions.map((entry) => entry.action.key),
    );
    const displayedSignatures = new Set(
      rankedActions.map((entry) => actionDisplaySignature(entry.action)),
    );
    const displayedActionGroups: ActionGroupDefinition[] = [
      ...(rankedActions.length > 0
        ? [
            {
              heading:
                rankedActions.length === 1 ? t("Top result") : t("Top results"),
              actions: rankedActions.map((entry) => entry.action),
            },
          ]
        : []),
      ...actionGroups
        .map((group) => ({
          ...group,
          actions: group.actions.filter((action) => {
            if (topActionKeys.has(action.key)) return false;
            if (!normalizedSearch) return true;
            if (rankAction(action, search) <= 0) return false;
            const signature = actionDisplaySignature(action);
            if (displayedSignatures.has(signature)) return false;
            displayedSignatures.add(signature);
            return true;
          }),
        }))
        .filter((group) => group.actions.length > 0),
    ];
    const numberedActions = commandNumberedActions(displayedActionGroups);
    const numberShortcutIndexByKey = new Map(
      numberedActions.map((action, index) => [action.key, index]),
    );
    return { displayedActionGroups, numberedActions, numberShortcutIndexByKey };
  };
  // A closing menu keeps the list it showed while it animates out.
  const commandList = useRef(EMPTY_COMMAND_LIST);
  if (open) commandList.current = buildCommandList();
  const { displayedActionGroups, numberedActions, numberShortcutIndexByKey } =
    commandList.current;
  const setCommandOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setSearch("");
  };

  return (
    <>
      <Popover
        open={open}
        onOpenChange={setCommandOpen}
        aria-label={t("Actions")}
        placement="bottom end"
        className="command-popover"
        trigger={<CommandMenuTrigger active={open} />}
      >
        <div
          onKeyDownCapture={(event) => {
            runCommandNumberShortcut(
              event,
              numberedActions,
              (action) => !action.disabledReason && run(action.run),
            );
          }}
        >
          <CommandList
            search={search}
            onSearchChange={setSearch}
            placeholder={t("Search actions or enter file path...")}
            emptyText={t("No actions found.")}
            sections={displayedActionGroups.map((group) => ({
              heading: group.heading,
              items: group.actions.map((action) =>
                commandItem(action, numberShortcutIndexByKey.get(action.key)),
              ),
            }))}
            onAction={(key) => {
              const action = displayedActionGroups
                .flatMap((group) => group.actions)
                .find((candidate) => candidate.key === key);
              if (action && !action.disabledReason) run(action.run);
            }}
          />
        </div>
      </Popover>

      <CreateWorkspaceDialog
        open={createWorkspaceOpen}
        onClose={() => setCreateWorkspaceOpen(false)}
      />
      <WorktreeOpenDialog
        open={!!openWorktreeWorkspaceId}
        workspaceId={openWorktreeWorkspaceId}
        onClose={() => setOpenWorktreeWorkspaceId(null)}
      />
      <WorktreeLifecycleDialog
        open={!!lifecycleWorkspaceId}
        workspaceId={lifecycleWorkspaceId}
        onClose={() => setLifecycleWorkspaceId(null)}
      />
      <ConfirmDialog
        open={!!pendingCloseWorkspace}
        title={t("Close Workspace")}
        message={
          pendingCloseWorkspace
            ? t('Close workspace "{name}"?{warning}', {
                name: workspaceName(pendingCloseWorkspace),
                warning: composerDraftWarningFor(
                  s.panes
                    .filter(
                      (pane) =>
                        pane.workspace_id ===
                        pendingCloseWorkspace.workspace_id,
                    )
                    .map((pane) => pane.pane_id),
                ),
              })
            : t("Close this workspace?")
        }
        confirmLabel={t("Close")}
        danger
        onClose={() => setPendingCloseWorkspace(null)}
        onConfirm={() => {
          if (pendingCloseWorkspace) {
            clearComposerDraftsFor(
              s.panes
                .filter(
                  (pane) =>
                    pane.workspace_id === pendingCloseWorkspace.workspace_id,
                )
                .map((pane) => pane.pane_id),
            );
            store.closeWorkspace(pendingCloseWorkspace.workspace_id);
          }
        }}
      />
      <ConfirmDialog
        open={!!pendingCloseTab}
        title={t("Close Tab")}
        message={
          pendingCloseTab
            ? t('Close "{name}"?{warning}', {
                name: tabName(pendingCloseTab),
                warning: composerDraftWarningFor(
                  s.panes
                    .filter((pane) => pane.tab_id === pendingCloseTab.tab_id)
                    .map((pane) => pane.pane_id),
                ),
              })
            : t("Close this tab?")
        }
        confirmLabel={t("Close")}
        danger
        onClose={() => setPendingCloseTab(null)}
        onConfirm={() => {
          if (pendingCloseTab) {
            clearComposerDraftsFor(
              s.panes
                .filter((pane) => pane.tab_id === pendingCloseTab.tab_id)
                .map((pane) => pane.pane_id),
            );
            store.closeTab(pendingCloseTab.tab_id);
          }
        }}
      />
      <ConfirmDialog
        open={!!pendingClosePane}
        title={t("Close Terminal")}
        message={
          pendingClosePane
            ? t('Close "{name}"?{warning}', {
                name: terminalTitle(pendingClosePane),
                warning: composerDraftWarningFor([pendingClosePane.pane_id]),
              })
            : t("Close this terminal?")
        }
        confirmLabel={t("Close")}
        danger
        onClose={() => setPendingClosePane(null)}
        onConfirm={() => {
          if (pendingClosePane) {
            clearComposerDraftsFor([pendingClosePane.pane_id]);
            store.closePane(pendingClosePane.pane_id);
          }
        }}
      />
      <ConfirmDialog
        open={!!pendingRemoveWorktree}
        title={t("Remove Worktree")}
        message={
          pendingRemoveWorktree
            ? t('Remove worktree "{name}"?', {
                name: workspaceName(pendingRemoveWorktree),
              })
            : t("Remove this worktree?")
        }
        confirmLabel={t("Remove")}
        danger
        onClose={() => setPendingRemoveWorktree(null)}
        onConfirm={() => {
          if (pendingRemoveWorktree) {
            store.removeWorktree(pendingRemoveWorktree.workspace_id, false);
          }
        }}
      />
      {textDialogProps ? (
        <TextInputDialog
          open={!!textAction}
          {...textDialogProps}
          onClose={() => setTextAction(null)}
          onSubmit={submitTextAction}
        />
      ) : null}
    </>
  );
}

function commandItem(
  action: ActionDefinition,
  numberShortcutIndex?: number,
): CommandListItem {
  const title = actionTitle(action);
  const numberShortcut =
    numberShortcutIndex === undefined
      ? null
      : shortcutLabel(
          `command.${numberShortcutIndex + 1}` as `command.${ShortcutNumber}`,
        );
  const detail = action.disabledReason ?? action.detail;
  const shortcut = numberShortcut ?? action.shortcut;
  return {
    id: action.key,
    textValue: title,
    disabled: !!action.disabledReason,
    danger: action.danger,
    tooltip: action.disabledReason ?? undefined,
    children: (
      <>
        <span className="command-item-icon">{action.icon}</span>
        <span className="command-item-text">
          <span className="command-item-title">{title}</span>
          {detail ? (
            <span className="command-item-detail">{detail}</span>
          ) : null}
        </span>
        {shortcut ? <span className="command-shortcut">{shortcut}</span> : null}
      </>
    ),
  };
}
